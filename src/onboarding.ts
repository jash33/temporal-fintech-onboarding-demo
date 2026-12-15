// The onboarding workflow: application submitted -> KYC check (async vendor) -> manual review -> activate.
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
  type KycResult,
} from './shared';

// ---- Messages: how the outside world talks to a running onboarding --------
// Update (not Signal) for reviewer decisions: the reviewer UI gets a
// synchronous yes/no, and the validator rejects bad or duplicate decisions
// *before* they reach history (a rejected Update leaves no event at all).
export const submitReview = wf.defineUpdate<string, [ReviewDecision]>('submitReview');
// Query: read-only, never written to history. Powers "where is application X?"
export const getState = wf.defineQuery<OnboardingState>('getState');
// Signal (not Update) for the KYC vendor's webhook: the webhook receiver only
// needs Temporal to durably accept it and return 200 to the vendor. A Signal is
// stored in history even if every worker is down at that moment, so a webhook
// that lands mid-outage is never lost.
export const kycCompleted = wf.defineSignal<[KycResult]>('kycCompleted');

// ---- Activity options: retries and timeouts --------------------------------
// Every call retries with backoff until it succeeds (no max attempts), so an
// outage pauses onboarding instead of failing it. If a pod dies mid-call, the
// attempt times out after 30 s and Temporal retries it on a surviving pod.
const acts = wf.proxyActivities<typeof activities>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '1 minute' },
});

export async function onboardingWorkflow(app: Application): Promise<OnboardingResult> {
  const state: OnboardingState = { applicationId: app.applicationId, status: 'SUBMITTED', audit: [] };
  let decision: ReviewDecision | undefined;
  let kyc: KycResult | undefined;

  // Handlers are registered before the first await, so a Query or Update that
  // arrives with the first workflow task is handled from the start.
  wf.setHandler(getState, () => state);
  // Vendors can send a webhook twice; only the first result counts.
  wf.setHandler(kycCompleted, (result) => {
    kyc ??= result;
  });
  wf.setHandler(
    submitReview,
    (d) => {
      decision = d;
      state.reviewer = d.reviewerId;
      return `Recorded ${d.decision} by ${d.reviewerId} for ${app.applicationId}`;
    },
    {
      validator: (d) => {
        if (state.status !== 'AWAITING_REVIEW') throw new Error(`Application is ${state.status}, not awaiting review`);
        if (decision) throw new Error(`Already decided by ${decision.reviewerId}`);
        if (d.decision !== 'APPROVE' && d.decision !== 'REJECT') throw new Error('decision must be APPROVE or REJECT');
        if (!d.reviewerId || !d.reason) throw new Error('reviewerId and reason are required for the audit trail');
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

  function finish(status: 'ACTIVE' | 'REJECTED' | 'EXPIRED', detail: string, accountId?: string) {
    transition(status, detail);
    return { applicationId: app.applicationId, outcome: status === 'ACTIVE' ? 'ACTIVATED' : status, accountId } as const;
  }

  transition('SUBMITTED', 'Application received from signup service');

  // ---- 1. KYC check (asynchronous vendor) ------------------------------------
  // Submit the check, then wait for the vendor's webhook. In real life that can
  // take hours (a vendor analyst reviews the documents); the workflow just waits,
  // with no worker holding anything.
  const checkId = await acts.submitKycCheck(app);
  transition('KYC_CHECKING', `KYC check ${checkId} submitted, waiting for the vendor`);
  await wf.condition(() => kyc !== undefined);
  state.riskScore = kyc!.riskScore;

  // ---- 2. Manual compliance review (human in the loop + durable timer) -----
  if (kyc!.riskScore >= REVIEW_THRESHOLD) {
    transition('AWAITING_REVIEW', `Risk ${kyc!.riskScore} >= threshold ${REVIEW_THRESHOLD}`);
    await acts.enqueueForReview(app.applicationId, `Risk ${kyc!.riskScore}`);

    // A durable timer: this can wait 2 days with no worker holding anything.
    // The reviewer's Update sets `decision`, which unblocks the condition.
    if (!(await wf.condition(() => decision !== undefined, REVIEW_SLA))) {
      return finish('EXPIRED', `No reviewer decision within ${REVIEW_SLA}`);
    }
    if (decision!.decision === 'REJECT') return finish('REJECTED', `Rejected by ${decision!.reviewerId}: ${decision!.reason}`);
    transition('APPROVED', `Approved by ${decision!.reviewerId}: ${decision!.reason}`);
  } else {
    transition('APPROVED', `Auto-approved: risk ${kyc!.riskScore} < ${REVIEW_THRESHOLD}`);
  }

  // ---- 3. Activate ---------------------------------------------------------
  transition('ACTIVATING', 'Opening account');
  const accountId = await acts.activateAccount(app.applicationId);
  return finish('ACTIVE', `Account ${accountId} opened`, accountId);
}
