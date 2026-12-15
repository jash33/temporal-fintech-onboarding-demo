// The onboarding workflow: application submitted -> KYC check -> manual review -> activate.
//
// This file is the business process, written as ordinary code. Temporal
// persists every step in the workflow's event history, so this function can
// wait for days for a reviewer and survive worker crashes while it waits.
// Nothing in here does I/O directly: every side effect is an activity.
// The exported function's name is the workflow type: "onboardingWorkflow".
import * as wf from '@temporalio/workflow';
import type * as activities from './activities';
import {
  ONBOARDING_STATUS,
  REVIEW_SLA,
  REVIEW_THRESHOLD,
  type OnboardingResult,
  type OnboardingState,
  type ReviewDecision,
  type Status,
  type Application,
} from './shared';

// ---- Messages: how the outside world talks to a running onboarding --------
// Update (not Signal) for reviewer decisions: the reviewer UI gets a
// synchronous yes/no, and the validator rejects bad or duplicate decisions
// *before* they reach history (a rejected Update leaves no event at all).
export const submitReview = wf.defineUpdate<string, [ReviewDecision]>('submitReview');
// Query: read-only, never written to history. Powers "where is application X?"
export const getState = wf.defineQuery<OnboardingState>('getState');
// Demo only: the page's "Trigger vendor response" button. It plays the KYC
// vendor finishing the check; runKycCheck sees it through getState and returns.
// (In production the vendor's webhook would carry the result itself.)
export const kycVendorResponded = wf.defineSignal('kycVendorResponded');

// ---- Activity options: retries and timeouts --------------------------------
// Every call retries with backoff until it succeeds (no max attempts), so an
// outage pauses onboarding instead of failing it. If a pod dies mid-call, the
// attempt times out after 30 s and Temporal retries it on a surviving pod.
const retry: wf.RetryPolicy = { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '1 minute' };
const acts = wf.proxyActivities<typeof activities>({ startToCloseTimeout: '30 seconds', retry });
// The KYC call waits on the vendor for as long as it takes (up to 10 minutes per
// attempt) and heartbeats every second. If the pod running it dies, the
// heartbeats stop, and after 3 s Temporal retries it on another pod. Without a
// heartbeat it would wait out the full 10 minutes.
const kycActs = wf.proxyActivities<typeof activities>({
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '3 seconds',
  retry,
});

export async function onboardingWorkflow(app: Application): Promise<OnboardingResult> {
  const state: OnboardingState = { applicationId: app.applicationId, status: 'SUBMITTED', audit: [], kycVendorResponded: false };
  let decision: ReviewDecision | undefined;

  // Handlers are registered before the first await, so a Query or Update that
  // arrives with the first workflow task is handled from the start.
  wf.setHandler(getState, () => state);
  wf.setHandler(kycVendorResponded, () => void (state.kycVendorResponded = true));
  wf.setHandler(
    submitReview,
    (d) => {
      decision = d;
      return `Recorded ${d.decision} for ${app.applicationId}`;
    },
    {
      validator: (d) => {
        if (state.status !== 'AWAITING_REVIEW') throw new Error(`Application is ${state.status}, not awaiting review`);
        if (decision) throw new Error('A decision was already recorded');
      },
    },
  );

  // A status change lives only in workflow state: no activity, no status table.
  // The Query serves it live, and the workflow history is the audit record.
  function transition(status: Status, detail: string): void {
    state.status = status;
    // Date is safe here: in workflow code the SDK replaces it with the workflow
    // task's start time, which is recorded, so replay produces the same value.
    state.audit.push({ at: new Date().toISOString(), status, detail });
    // Search attribute upsert: indexed so operators can filter by status.
    wf.upsertSearchAttributes([{ key: ONBOARDING_STATUS, value: status }]);
  }

  // An audit line that doesn't change the status.
  function note(detail: string): void {
    state.audit.push({ at: new Date().toISOString(), status: state.status, detail });
  }

  function finish(status: 'ACTIVE' | 'REJECTED' | 'EXPIRED', detail: string, accountId?: string) {
    transition(status, detail);
    return { applicationId: app.applicationId, outcome: status === 'ACTIVE' ? 'ACTIVATED' : status, accountId } as const;
  }

  transition('SUBMITTED', 'Application received from signup service');

  // ---- 1. KYC check -----------------------------------------------------------
  // One activity calls the vendor and waits for the answer. If the pod dies
  // mid-call, Temporal retries it on another pod with the same idempotency key,
  // so the vendor still runs one check. The result is recorded in history once.
  transition('KYC_CHECKING', 'KYC check sent to the vendor');
  const kyc = await kycActs.runKycCheck(app);
  state.riskScore = kyc.riskScore;
  note(
    `KYC check ${kyc.vendorReference}: risk ${kyc.riskScore}. Answered on attempt ${kyc.attempt} (${kyc.worker}); ` +
      `the vendor got ${kyc.vendorRequests} request${kyc.vendorRequests === 1 ? '' : 's'} with one key and ran 1 check`,
  );

  // ---- 2. Manual compliance review (human in the loop + durable timer) -----
  if (kyc.riskScore >= REVIEW_THRESHOLD) {
    transition('AWAITING_REVIEW', `Risk ${kyc.riskScore} >= threshold ${REVIEW_THRESHOLD}`);
    await acts.enqueueForReview(app.applicationId, `Risk ${kyc.riskScore}`);

    // A durable timer: this can wait 2 days with no worker holding anything.
    // The reviewer's Update sets `decision`, which unblocks the condition.
    if (!(await wf.condition(() => decision !== undefined, REVIEW_SLA))) {
      return finish('EXPIRED', `No reviewer decision within ${REVIEW_SLA}`);
    }
    if (decision!.decision === 'REJECT') return finish('REJECTED', 'Rejected by reviewer');
    transition('APPROVED', 'Approved by reviewer');
  } else {
    transition('APPROVED', `Auto-approved: risk ${kyc.riskScore} < ${REVIEW_THRESHOLD}`);
  }

  // ---- 3. Activate ---------------------------------------------------------
  transition('ACTIVATING', 'Opening account');
  const accountId = await acts.activateAccount(app.applicationId);
  return finish('ACTIVE', `Account ${accountId} opened`, accountId);
}
