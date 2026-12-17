/**
 * The onboarding workflow:
 *
 * application submitted → KYC check → manual review → activate account
 *
 * the workflow doesn't really start in earnest until line 170. Everything above that is defining helper functions and setting up handlers.
 */

import {
  ActivityFailure,
  condition,
  defineQuery,
  defineSignal,
  defineUpdate,
  proxyActivities,
  setHandler,
  upsertSearchAttributes,
  type RetryPolicy,
} from "@temporalio/workflow";
import type * as activities from "./activities";
import {
  KYC_SLA,
  ONBOARDING_STATUS,
  REVIEW_SLA,
  describeKycResult,
  workflowIdFor,
  type Application,
  type KycResult,
  type OnboardingResult,
  type OnboardingState,
  type ReviewDecision,
  type Status,
} from "./shared";

/**
 * Retry every activity with backoff until it succeeds (no maximum attempts),
 * so an outage pauses onboarding instead of failing it.
 */
const retryForever: RetryPolicy = {
  initialInterval: "1 second",
  backoffCoefficient: 2,
  maximumInterval: "1 minute",
};

const { enqueueForReview, activateAccount } = proxyActivities<
  typeof activities
>({
  startToCloseTimeout: "30 seconds",
  retry: retryForever,
});

/**
 * The KYC poll holds a worker, so it heartbeats: three seconds of silence means
 * the pod is gone and Temporal retries on another one. scheduleToCloseTimeout
 * caps the WHOLE thing, retries included, so a vendor that never answers runs
 * out of road instead of being chased forever.
 */
const { runKycCheck } = proxyActivities<typeof activities>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: KYC_SLA,
  heartbeatTimeout: "3 seconds",
  retry: retryForever,
});

/** Demo only: the "Simulate KYC response" button, run from the Signal handler. */
const { simulateVendorAnswer } = proxyActivities<typeof activities>({
  startToCloseTimeout: "30 seconds",
  retry: retryForever,
});

// Query workflow state
export const getState = defineQuery<OnboardingState>("getState");

// For people submitting manual reviews.
export const submitReview = defineUpdate<string, [ReviewDecision]>(
  "submitReview",
);

// our UI button fires this "response".
export const kycVendorResponded = defineSignal("kycVendorResponded");

// ─── The workflow ──────

export async function onboardingWorkflow(
  application: Application,
): Promise<OnboardingResult> {
  const { applicationId } = application;

  const state: OnboardingState = {
    applicationId,
    status: "SUBMITTED",
    audit: [],
    kycVendorResponded: false,
  };

  let reviewDecision: ReviewDecision | undefined;

  // Query
  setHandler(getState, () => state);

  // Signal
  setHandler(kycVendorResponded, async () => {
    state.kycVendorResponded = true;
    await simulateVendorAnswer(`${workflowIdFor(applicationId)}:kyc`);
  });

  // Update
  setHandler(
    submitReview,
    (decision) => {
      reviewDecision = decision;
      return `Recorded ${decision.decision} for ${applicationId}`;
    },
    {
      // Runs first. Throwing here rejects the Update without touching history.
      validator: (decision) => {
        if (
          decision?.decision !== "APPROVE" &&
          decision?.decision !== "REJECT"
        ) {
          throw new Error("Invalid review decision");
        }
        if (state.status !== "AWAITING_REVIEW") {
          throw new Error(
            `Application is ${state.status}, not awaiting review`,
          );
        }
        if (reviewDecision) {
          throw new Error("A decision was already recorded");
        }
      },
    },
  );

  // ── Status and audit trail ──

  /** Update the workflow's state variable and the Search Attribute. */
  function setStatus(status: Status, detail: string): void {
    state.status = status;
    state.audit.push({ at: new Date().toISOString(), status, detail });
    upsertSearchAttributes([{ key: ONBOARDING_STATUS, value: status }]);
  }

  /** Set the final status and build the workflow's result. */
  function finish(
    status: "ACTIVE" | "REJECTED" | "EXPIRED",
    detail: string,
    accountId?: string,
  ): OnboardingResult {
    setStatus(status, detail);
    const outcome = status === "ACTIVE" ? "ACTIVATED" : status;
    return { applicationId, outcome, accountId };
  }

  // ── The process ──

  setStatus("SUBMITTED", "Application received from signup service");

  // Step 1: KYC check. The Activity long-polls the vendor and heartbeats while
  // it does, so a dead pod is noticed in three seconds and retried on another.
  setStatus("KYC_CHECKING", "KYC check sent to the vendor");
  let kyc: KycResult | undefined;
  try {
    kyc = await runKycCheck(application);
    state.riskScore = kyc.riskScore;
    state.audit.push({
      at: new Date().toISOString(), // new Date() is safe here because the TS SDK runs this workflow code in a sandbox where this becomes deterministic.
      status: state.status,
      detail: describeKycResult(kyc),
    });
  } catch (err) {
    // Timed out: the vendor never answered, so put a human on it. Adding
    // nonRetryableErrorTypes would land "answered no" here too.
    if (!(err instanceof ActivityFailure)) throw err;
    state.audit.push({
      at: new Date().toISOString(), // new Date() is safe here because the TS SDK runs this workflow code in a sandbox where this becomes deterministic.
      status: state.status,
      detail: `KYC vendor did not answer within ${KYC_SLA}`,
    });
  }

  // Step 2: manual compliance review, whichever way KYC went.
  const reason = kyc ? `risk ${kyc.riskScore}` : "no KYC answer";
  await enqueueForReview(applicationId, reason);
  setStatus("AWAITING_REVIEW", `Queued for compliance review (${reason})`);

  // A durable timer: the workflow can wait 2 days here with no worker holding
  // anything. The reviewer's Update sets `reviewDecision`, which ends the wait.
  const decidedInTime = await condition(
    () => reviewDecision !== undefined,
    REVIEW_SLA,
  );

  if (!decidedInTime) {
    return finish("EXPIRED", `No reviewer decision within ${REVIEW_SLA}`);
  }

  if (reviewDecision!.decision === "REJECT") {
    return finish("REJECTED", "Rejected by reviewer");
  }

  setStatus("APPROVED", "Approved by reviewer");

  // Step 3: open the account.
  setStatus("ACTIVATING", "Opening account");
  const accountId = await activateAccount(applicationId);
  return finish("ACTIVE", `Account ${accountId} opened`, accountId);
}
