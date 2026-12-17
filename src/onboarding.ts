/**
 * The onboarding workflow:
 *
 * application submitted → KYC check → manual review → activate account
 *
 * The KYC vendor works like most real ones: we submit a check, it answers
 * minutes to days later by webhook, and the webhook reaches this workflow as a
 * Signal. While it waits, no worker is holding anything.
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
  KYC_SLA,
  ONBOARDING_STATUS,
  REVIEW_SLA,
  describeKycSubmission,
  type Application,
  type KycWebhook,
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

// Every activity is a short call to another system, so one setting covers them all.
const { submitKycCheck, enqueueForReview, activateAccount } = proxyActivities<
  typeof activities
>({
  startToCloseTimeout: "30 seconds",
  retry: retryForever,
});

// Query workflow state
export const getState = defineQuery<OnboardingState>("getState");

// For people submitting manual reviews.
export const submitReview = defineUpdate<string, [ReviewDecision]>(
  "submitReview",
);

// The KYC vendor's webhook, delivered by the webhook receiver (server.ts).
// A Signal, not an Update: Temporal stores it durably even when no worker is
// running, so the receiver can acknowledge the vendor straight away.
export const kycResultReceived = defineSignal<[KycWebhook]>("kycResultReceived");

// ─── The workflow ──────

export async function onboardingWorkflow(
  application: Application,
): Promise<OnboardingResult> {
  const { applicationId } = application;

  const state: OnboardingState = {
    applicationId,
    status: "SUBMITTED",
    audit: [],
  };

  let reviewDecision: ReviewDecision | undefined;
  let kycAnswer: KycWebhook | undefined;

  // Query
  setHandler(getState, () => state);

  // Signal. Vendors deliver webhooks at least once, so the first answer wins
  // and a repeat is only noted in the audit trail.
  setHandler(kycResultReceived, (webhook) => {
    if (kycAnswer) {
      state.audit.push({
        at: new Date().toISOString(),
        status: state.status,
        detail: `Duplicate KYC webhook ignored (risk ${webhook.riskScore})`,
      });
      return;
    }
    kycAnswer = webhook;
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

  // Step 1: KYC check. Submit it (a quick call with an idempotency key), then
  // wait for the vendor's webhook. The wait is a durable timer, not a worker:
  // pods can restart or all be down while the vendor works.
  setStatus("KYC_CHECKING", "Sending KYC check to the vendor");
  const submitted = await submitKycCheck(application);
  state.audit.push({
    at: new Date().toISOString(), // new Date() is safe here because the TS SDK runs this workflow code in a sandbox where this becomes deterministic.
    status: state.status,
    detail: describeKycSubmission(submitted),
  });

  const answered = await condition(() => kycAnswer !== undefined, KYC_SLA);
  const kyc = answered ? kycAnswer : undefined;
  if (kyc) state.riskScore = kyc.riskScore;
  state.audit.push({
    at: new Date().toISOString(),
    status: state.status,
    detail: kyc
      ? `KYC webhook for ${submitted.vendorReference}: risk ${kyc.riskScore}`
      : // Not a rejection: a human looks at it instead of chasing the vendor forever.
        `KYC vendor did not answer within ${KYC_SLA}`,
  });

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
