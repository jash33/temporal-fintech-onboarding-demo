// The onboarding workflow: application submitted -> KYC -> manual review -> activate.
//
// This file is the business process, written as ordinary code. Temporal
// persists every step in the workflow's event history, so this function can
// wait for days for a reviewer and survive worker crashes and deploys while it
// waits. Nothing in here does I/O directly: every side effect is an activity.
import * as wf from '@temporalio/workflow';
import { ActivityFailure, ApplicationFailure } from '@temporalio/common';
import type { OnboardingActivities } from './activities';
import {
  DEFAULT_TIMEOUTS,
  ONBOARDING_STATUS,
  POLICY_VERSION,
  type KycResult,
  type KycWebhook,
  type OnboardingInput,
  type OnboardingResult,
  type OnboardingState,
  type ReviewDecision,
  type Status,
  type Timeouts,
} from './shared';

// ---- Messages: how the outside world talks to a running onboarding --------
// Update (not Signal) for reviewer decisions: the reviewer UI gets a
// synchronous yes/no, and the validator rejects bad or duplicate decisions
// *before* they reach history (a rejected Update leaves no event at all).
// Trade-off: an Update needs a worker to be up to run the validator, so the
// caller waits (the client keeps retrying) while every worker is down.
export const submitReview = wf.defineUpdate<string, [ReviewDecision]>('submitReview');
// Query: read-only, never written to history. Powers "where is my application?"
// A worker answers it by running the handler, and it also works on closed runs.
export const getState = wf.defineQuery<OnboardingState>('getState');
// Signal (not Update) for the KYC vendor's webhook: the webhook handler just
// needs Temporal to durably accept it and return 200 to the vendor. A Signal is
// stored in history even if every worker is down at that moment, so a webhook
// that lands mid-outage is never lost. Signals can, rarely, be delivered twice,
// so the handler below is idempotent (it adds to a Set).
export const kycCompleted = wf.defineSignal<[KycWebhook]>('kycCompleted');

// ---- Activity options: one retry policy per dependency, chosen on purpose ----
// Internal systems (Postgres, review queue, account service): retry with
// backoff until they come back. No max attempts. An outage pauses onboarding
// instead of failing it. No heartbeats: every call finishes in well under the
// 30 s startToClose, so if a pod dies mid-call, the attempt times out after
// 30 s and Temporal retries it on a surviving pod.
const internal = wf.proxyActivities<OnboardingActivities>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '1 minute' },
});

// External KYC vendor API (create a check, fetch a result): retry with longer
// backoff, but give up after a bounded window and fall back to a human.
// scheduleToCloseTimeout caps one activity call *including all its retries*;
// when it expires the workflow gets an ActivityFailure (cause: TimeoutFailure).
// MissingDocuments and UnknownCheck are business errors, so retrying them would
// be pointless. (The activity also throws them as nonRetryable; listing them
// here keeps the policy readable from the workflow side.)
const kycVendor = (giveUpAfter: Timeouts['kycGiveUpAfter']) =>
  wf.proxyActivities<OnboardingActivities>({
    startToCloseTimeout: '30 seconds',
    scheduleToCloseTimeout: giveUpAfter,
    retry: {
      initialInterval: '2 seconds',
      backoffCoefficient: 2,
      maximumInterval: '5 minutes',
      nonRetryableErrorTypes: ['MissingDocuments', 'UnknownCheck'],
    },
  });

// Patch ID for the Dec 2026 policy change (see policyChangeApplies()).
export const EDD_POLICY_PATCH = 'policy-2026-12-edd-before-activation';

export class Onboarding {
  private readonly t: Timeouts;
  private readonly state: OnboardingState;
  private decision?: ReviewDecision;
  private kycCheckId?: string;
  private readonly kycWebhooks = new Set<string>();

  // Handlers are registered in the constructor, before run() awaits anything,
  // so a Signal, Update or Query that arrives with the first workflow task is
  // handled from the start.
  constructor(
    private readonly input: OnboardingInput,
    // Demo-only switch so we can run "the code before the policy change" and
    // "the code after" side by side. In real life this is two git commits.
    private readonly opts: { policyChangeDeployed: boolean } = { policyChangeDeployed: true },
  ) {
    this.t = { ...DEFAULT_TIMEOUTS, ...input.timeouts };
    this.state = { applicationId: input.application.applicationId, status: 'SUBMITTED', audit: [] };

    wf.setHandler(getState, () => this.state);
    // Remember every "check completed" webhook. A stray or duplicate one for
    // another check is harmless: the wait below only looks for our check ID.
    wf.setHandler(kycCompleted, (w) => {
      if (w?.checkId) this.kycWebhooks.add(w.checkId);
    });
    wf.setHandler(
      submitReview,
      (d) => {
        this.decision = d;
        this.state.reviewer = d.reviewerId;
        return `Recorded ${d.decision} by ${d.reviewerId} for ${this.state.applicationId}`;
      },
      {
        validator: (d) => {
          if (this.state.status !== 'AWAITING_REVIEW' && this.state.status !== 'REVIEW_ESCALATED') {
            throw new Error(`Application is ${this.state.status}, not awaiting review`);
          }
          if (this.decision) throw new Error(`Already decided by ${this.decision.reviewerId}`);
          if (!d.reviewerId) throw new Error('reviewerId is required');
          if (d.decision !== 'APPROVE' && d.decision !== 'REJECT') throw new Error('decision must be APPROVE or REJECT');
          if (!d.reason) throw new Error('reason is required for the audit trail');
        },
      },
    );
  }

  async run(): Promise<OnboardingResult> {
    const app = this.input.application;
    await internal.recordApplication(app);
    await this.transition('SUBMITTED', 'Application received from signup service');

    // ---- 1. KYC checks (asynchronous vendor) --------------------------------
    await this.transition('KYC_CHECKING', 'Submitting to KYC vendor');
    let kyc: KycResult | undefined;
    let reviewReason: string | undefined;
    const vendor = kycVendor(this.t.kycGiveUpAfter);
    try {
      const { checkId } = await vendor.submitKycCheck(app);
      this.kycCheckId = checkId;
      await this.transition('KYC_PENDING', `Vendor check ${checkId} created; waiting for its webhook (up to ${this.t.kycResultDeadline})`);

      // A durable wait on an external system: no pod is held while the vendor works.
      // condition() with a timeout starts a server-side timer and resolves to
      // false if the timer fires first. The webhook may even arrive before this
      // line runs (while submitKycCheck is returning); the Set already has it.
      const webhookArrived = await wf.condition(() => this.kycWebhooks.has(checkId), this.t.kycResultDeadline);
      if (!webhookArrived) {
        await this.transition('KYC_PENDING', `No webhook within ${this.t.kycResultDeadline}; asking the vendor directly`);
      }
      // The webhook only says "done"; the result itself comes from the vendor API.
      kyc = (await vendor.fetchKycResult(checkId, webhookArrived)) ?? undefined;
      if (kyc) this.state.riskScore = kyc.riskScore;
      else reviewReason = `Vendor check ${checkId} still not finished after ${this.t.kycResultDeadline}; manual identity verification needed`;
    } catch (err) {
      if (isActivityError(err, 'MissingDocuments')) {
        return this.finish('REJECTED', `KYC could not start: ${(err as ActivityFailure).cause?.message}`);
      }
      // Anything that isn't an activity failure (e.g. workflow cancellation)
      // propagates, so cancelling an onboarding still works.
      if (!(err instanceof ActivityFailure)) throw err;
      // Don't fail the onboarding: hand it to a human with the reason attached.
      reviewReason = isActivityError(err, 'UnknownCheck')
        ? `Vendor has no record of check ${this.kycCheckId}; manual identity verification needed`
        : // Retries ran out inside the give-up window (vendor down, or timing out).
          `KYC vendor unavailable for ${this.t.kycGiveUpAfter} (${err.cause?.message}); manual identity verification needed`;
    }

    // ---- 2. Route on policy (values are data, loaded now) -------------------
    // Loaded through an activity, not read in workflow code: the result is
    // recorded in history, so a replay sees the same policy even if it changed.
    const policy = await internal.loadPolicy();
    this.state.policyVersion = policy.version;
    wf.upsertSearchAttributes([{ key: POLICY_VERSION, value: policy.version }]);
    if (kyc && kyc.flags.length > 0) reviewReason = `Vendor flags: ${kyc.flags.join(', ')}`;
    else if (kyc && kyc.riskScore >= policy.reviewThreshold)
      reviewReason = `Risk ${kyc.riskScore} >= threshold ${policy.reviewThreshold} (policy ${policy.version})`;

    // ---- 3. Manual compliance review (human in the loop + durable timers) ---
    if (reviewReason) {
      await this.transition('AWAITING_REVIEW', reviewReason);
      await internal.enqueueForReview(app.applicationId, reviewReason);

      // A durable timer: this can wait 2 days with no worker holding anything.
      // The reviewer's Update sets this.decision, which unblocks the condition.
      if (!(await wf.condition(() => this.decision !== undefined, this.t.reviewSla))) {
        await this.transition('REVIEW_ESCALATED', `No decision within ${this.t.reviewSla}; escalated to senior compliance`);
        await internal.escalateReview(app.applicationId);
        if (!(await wf.condition(() => this.decision !== undefined, this.t.reviewDeadline))) {
          return this.finish('EXPIRED', `No decision within a further ${this.t.reviewDeadline}; application expired`);
        }
      }
      const d = this.decision!;
      if (d.decision === 'REJECT') return this.finish('REJECTED', `Rejected by ${d.reviewerId}: ${d.reason}`);
      await this.transition('APPROVED', `Approved by ${d.reviewerId}: ${d.reason}`);
    } else {
      await this.transition('APPROVED', `Auto-approved: risk ${kyc!.riskScore} < ${policy.reviewThreshold} (policy ${policy.version})`);
    }

    // ---- 4. Policy change that adds a STEP (code, so it needs versioning) ---
    if (this.policyChangeApplies()) {
      await this.transition('ENHANCED_DUE_DILIGENCE', 'Policy 2026-12: sanctions/PEP re-screen before activation');
      const edd = await internal.runEnhancedDueDiligence(app);
      if (!edd.passed) return this.finish('REJECTED', edd.detail);
    }

    // ---- 5. Activate --------------------------------------------------------
    await this.transition('ACTIVATING', 'Opening account');
    const accountId = await internal.activateAccount(app.applicationId);
    return this.finish('ACTIVE', `Account ${accountId} opened`, accountId);
  }

  /**
   * The Dec 2026 policy change adds a step, so it is a code change. patched()
   * writes a marker into history the first time a run reaches this line on
   * the new code:
   *  - New applications always take the new branch.
   *  - In-flight applications that have NOT reached this line yet (e.g. sitting
   *    in review) also take it when they get here: the rule applies to anything
   *    not yet activated.
   *  - Runs whose history already went past this line replay the old path, so
   *    nothing breaks.
   * If compliance wanted "new applications only", we'd call patched() at the
   * top of run() and keep the boolean instead.
   *
   * In history the marker is a MarkerRecorded event named "core_patch", and
   * the SDK also tags the run's TemporalChangeVersion search attribute, so
   * operators can list which runs took the new path. During a rolling deploy an
   * old pod that replays a history containing the marker fails that workflow
   * task (non-determinism) rather than taking the wrong path; the task is
   * retried and succeeds once it lands on a new pod.
   * Lifecycle: once no pre-change run is still open, swap patched() for
   * deprecatePatch(); once no run with the marker is open, delete it.
   */
  private policyChangeApplies(): boolean {
    if (!this.opts.policyChangeDeployed) return false;
    return wf.patched(EDD_POLICY_PATCH);
  }

  private async transition(status: Status, detail: string): Promise<void> {
    this.state.status = status;
    // Date is safe here: in workflow code the SDK replaces it with the workflow
    // task's start time, which is recorded, so replay produces the same value.
    this.state.audit.push({ at: new Date().toISOString(), status, detail });
    // Search attribute upsert: a command recorded in history, then indexed for
    // `temporal workflow list` (visibility is eventually consistent).
    wf.upsertSearchAttributes([{ key: ONBOARDING_STATUS, value: status }]);
    // The long-retention audit record lives in Postgres (see activities.ts).
    await internal.recordTransition(this.state.applicationId, status, detail);
  }

  private async finish(status: 'ACTIVE' | 'REJECTED' | 'EXPIRED', detail: string, accountId?: string) {
    await this.transition(status, detail);
    const outcome = status === 'ACTIVE' ? 'ACTIVATED' : status;
    await internal.notifyApplicant(this.state.applicationId, outcome);
    return { applicationId: this.state.applicationId, outcome, accountId } satisfies OnboardingResult;
  }
}

function isActivityError(err: unknown, type: string): boolean {
  return err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.type === type;
}
