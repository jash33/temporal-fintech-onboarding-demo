/**
 * The onboarding workflow:
 *
 * application submitted → KYC check → manual review → activate account
 *
 * the workflow doesn't really start in earnest until line 170. Everything above that is defining helper functions and setting up handlers.
 */

import {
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
  ONBOARDING_STATUS,
  REVIEW_SLA,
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

/**
 * Quick calls. If a pod dies mid-call, the attempt times out after 30 seconds
 * and Temporal retries it on a surviving pod.
 */
const { enqueueForReview, activateAccount } = proxyActivities<
  typeof activities
>({
  startToCloseTimeout: "30 seconds",
  retry: retryForever,
});

/**
 * The KYC call waits on the vendor for as long as it takes (up to 10 minutes
 * per attempt) and heartbeats every second. If its pod dies, the heartbeats
 * stop, and after 3 seconds Temporal retries it on another pod. Without the
 * heartbeat, Temporal would wait out the full 10 minutes.
 */
const { runKycCheck } = proxyActivities<typeof activities>({
  startToCloseTimeout: "10 minutes",
  heartbeatTimeout: "3 seconds",
  retry: retryForever,
});

// Query workflow state
export const getState = defineQuery<OnboardingState>("getState");

/**
 * An Update (not a Signal) so the reviewer gets an answer right away, and the
 * validator turns away bad or duplicate decisions before they reach history:
 * a rejected Update leaves no event at all.
 */
export const submitReview = defineUpdate<string, [ReviewDecision]>(
  "submitReview",
);

/**
 * Demo only: the page's "Simulate KYC response" button, playing the vendor
 * finishing its check. In production the vendor's webhook would carry the result.
 */
export const kycVendorResponded = defineSignal("kycVendorResponded");

// ─── The workflow ────────────────────────────────────────────────────────────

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
  setHandler(kycVendorResponded, () => {
    state.kycVendorResponded = true;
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
  // The status lives only in workflow state: no activity, no status table.
  // The Query serves it live, and the workflow history is the audit record.

  /** Move to a new status, log it, and update the Search Attribute. */
  function setStatus(status: Status, detail: string): void {
    state.status = status;
    // `new Date()` is safe in workflow code: the SDK replaces it with the
    // workflow task's start time, which is recorded, so replay gets the same value.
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

  // Step 1: KYC check.
  setStatus("KYC_CHECKING", "KYC check sent to the vendor");
  const kyc = await runKycCheck(application);
  state.riskScore = kyc.riskScore;
  state.audit.push({
    at: new Date().toISOString(), // new Date() is safe here because the TS SDK runs this workflow ode in a sandbox where this becomes deterministic.
    status: state.status,
    detail: describeKycResult(kyc),
  });

  // Step 2: manual compliance review.
  await enqueueForReview(applicationId, `Risk ${kyc.riskScore}`);
  setStatus(
    "AWAITING_REVIEW",
    `Queued for compliance review (risk ${kyc.riskScore})`,
  );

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

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** The audit line for a finished KYC check, showing how many retries it took. */
function describeKycResult(kyc: KycResult): string {
  const requests =
    kyc.vendorRequests === 1 ? "1 request" : `${kyc.vendorRequests} requests`;
  return (
    `KYC check ${kyc.vendorReference}: risk ${kyc.riskScore}. ` +
    `Answered on attempt ${kyc.attempt} (${kyc.worker}); ` +
    `the vendor got ${requests} with one key and ran 1 check`
  );
}
