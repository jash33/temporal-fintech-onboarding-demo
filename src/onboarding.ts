/**
 * The onboarding workflow:
 *
 *     application submitted → KYC check → manual review → activate account
 *
 * This is the business process, written as ordinary code. Temporal records
 * every step in the workflow's event history, so this function can wait days
 * for a reviewer and survive worker crashes while it waits.
 *
 * Nothing in here does I/O directly: every side effect is an activity.
 * The exported function's name is the workflow type: "onboardingWorkflow".
 */
import { condition, proxyActivities, setHandler, upsertSearchAttributes, type RetryPolicy } from '@temporalio/workflow';
import type * as activities from './activities';
import { getState, kycVendorResponded, submitReview } from './messages';
import {
  ONBOARDING_STATUS,
  REVIEW_SLA,
  type Application,
  type KycResult,
  type OnboardingResult,
  type OnboardingState,
  type ReviewDecision,
  type Status,
} from './shared';

// ─── Activities: retries and timeouts ────────────────────────────────────────

/**
 * Retry every activity with backoff until it succeeds (no maximum attempts),
 * so an outage pauses onboarding instead of failing it.
 */
const retryForever: RetryPolicy = {
  initialInterval: '1 second',
  backoffCoefficient: 2,
  maximumInterval: '1 minute',
};

/**
 * Quick calls. If a pod dies mid-call, the attempt times out after 30 seconds
 * and Temporal retries it on a surviving pod.
 */
const { enqueueForReview, activateAccount } = proxyActivities<typeof activities>({
  startToCloseTimeout: '30 seconds',
  retry: retryForever,
});

/**
 * The KYC call waits on the vendor for as long as it takes (up to 10 minutes
 * per attempt) and heartbeats every second. If its pod dies, the heartbeats
 * stop, and after 3 seconds Temporal retries it on another pod. Without the
 * heartbeat, Temporal would wait out the full 10 minutes.
 */
const { runKycCheck } = proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '3 seconds',
  retry: retryForever,
});

// ─── The workflow ────────────────────────────────────────────────────────────

export async function onboardingWorkflow(application: Application): Promise<OnboardingResult> {
  const { applicationId } = application;

  const state: OnboardingState = {
    applicationId,
    status: 'SUBMITTED',
    audit: [],
    kycVendorResponded: false,
  };
  let reviewDecision: ReviewDecision | undefined;

  // ── Message handlers ──
  // Registered before the first `await`, so a Query or Update that arrives
  // with the very first workflow task is handled.

  setHandler(getState, () => state);

  setHandler(kycVendorResponded, () => {
    state.kycVendorResponded = true;
  });

  setHandler(
    submitReview,
    (decision) => {
      reviewDecision = decision;
      return `Recorded ${decision.decision} for ${applicationId}`;
    },
    {
      // Runs first. Throwing here rejects the Update without touching history.
      validator: (decision) => {
        // The TypeScript type isn't checked at runtime, and the workflow treats
        // anything other than REJECT as approval, so reject any other value here.
        if (decision?.decision !== 'APPROVE' && decision?.decision !== 'REJECT') {
          throw new Error('Invalid review decision');
        }
        if (state.status !== 'AWAITING_REVIEW') {
          throw new Error(`Application is ${state.status}, not awaiting review`);
        }
        if (reviewDecision) {
          throw new Error('A decision was already recorded');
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
    addAuditEntry(detail);
    upsertSearchAttributes([{ key: ONBOARDING_STATUS, value: status }]);
  }

  /** Add an audit line under the current status. */
  function addAuditEntry(detail: string): void {
    // `new Date()` is safe in workflow code: the SDK replaces it with the
    // workflow task's start time, which is recorded, so replay gets the same value.
    state.audit.push({ at: new Date().toISOString(), status: state.status, detail });
  }

  /** Set the final status and build the workflow's result. */
  function finish(status: 'ACTIVE' | 'REJECTED' | 'EXPIRED', detail: string, accountId?: string): OnboardingResult {
    setStatus(status, detail);
    const outcome = status === 'ACTIVE' ? 'ACTIVATED' : status;
    return { applicationId, outcome, accountId };
  }

  // ── The process ──

  setStatus('SUBMITTED', 'Application received from signup service');

  // Step 1: KYC check.
  // One activity calls the vendor and waits for its answer. If the pod dies
  // mid-call, Temporal retries on another pod with the same idempotency key,
  // so the vendor still runs a single check. The result is recorded in history once.
  setStatus('KYC_CHECKING', 'KYC check sent to the vendor');
  const kyc = await runKycCheck(application);
  state.riskScore = kyc.riskScore;
  addAuditEntry(describeKycResult(kyc));

  // Step 2: manual compliance review. Every application gets one; the
  // reviewer sees the vendor's risk score. The status changes only once the
  // queue write succeeds, so the workflow never shows AWAITING_REVIEW (or
  // accepts a decision) while the item isn't in the queue yet.
  await enqueueForReview(applicationId, `Risk ${kyc.riskScore}`);
  setStatus('AWAITING_REVIEW', `Queued for compliance review (risk ${kyc.riskScore})`);

  // A durable timer: the workflow can wait 2 days here with no worker holding
  // anything. The reviewer's Update sets `reviewDecision`, which ends the wait.
  const decidedInTime = await condition(() => reviewDecision !== undefined, REVIEW_SLA);

  if (!decidedInTime) {
    return finish('EXPIRED', `No reviewer decision within ${REVIEW_SLA}`);
  }
  if (reviewDecision!.decision === 'REJECT') {
    return finish('REJECTED', 'Rejected by reviewer');
  }
  setStatus('APPROVED', 'Approved by reviewer');

  // Step 3: open the account.
  setStatus('ACTIVATING', 'Opening account');
  const accountId = await activateAccount(applicationId);
  return finish('ACTIVE', `Account ${accountId} opened`, accountId);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** The audit line for a finished KYC check, showing how many retries it took. */
function describeKycResult(kyc: KycResult): string {
  const requests = kyc.vendorRequests === 1 ? '1 request' : `${kyc.vendorRequests} requests`;
  return (
    `KYC check ${kyc.vendorReference}: risk ${kyc.riskScore}. ` +
    `Answered on attempt ${kyc.attempt} (${kyc.worker}); ` +
    `the vendor got ${requests} with one key and ran 1 check`
  );
}
