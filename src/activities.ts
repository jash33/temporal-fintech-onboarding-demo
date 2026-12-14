// Activities = every side effect. Each one is written to be safe to run more
// than once, because a worker can crash after the side effect but before
// Temporal records the result, and then Temporal will retry it.
// Activities are plain Node code: unlike workflow code they can do I/O and be
// non-deterministic. Retry policy and timeouts are set by the caller
// (proxyActivities in onboarding.ts), not here.
import { Context } from '@temporalio/activity';
import { randomUUID } from 'node:crypto';
import { FakeSystems } from './fake-systems';
import type { Application, KycResult, Status } from './shared';

export function createActivities(sys: FakeSystems = new FakeSystems()) {
  return {
    /**
     * Postgres: append to the compliance audit log. The idempotency key is the
     * workflow run + activity ID, which stays the same across retries of this
     * call, so a retry can never write a duplicate audit row.
     */
    async recordTransition(applicationId: string, status: Status, detail: string): Promise<void> {
      const { activityId, workflowExecution } = Context.current().info;
      const key = `${workflowExecution!.workflowId}/${workflowExecution!.runId}/${activityId}`;
      await sys.query(
        `INSERT INTO audit_log (idempotency_key, application_id, status, detail, at)
         VALUES ($1, $2, $3, $4, now()) ON CONFLICT DO NOTHING`,
        [key, applicationId, status, detail],
      );
    },

    /**
     * KYC vendor: run the check. We send an idempotency key, so however often
     * this activity is retried, the vendor runs one check per onboarding and
     * returns the same result.
     */
    async runKycCheck(app: Application): Promise<KycResult> {
      const { workflowId } = Context.current().info.workflowExecution!;
      const idempotencyKey = `${workflowId}:kyc`;
      // Fake scoring so the demo is deterministic: "risky" in the name -> high risk.
      const riskScore = /risky/i.test(app.applicantName) ? 72 : 18;
      const [row] = await sys.query<{ vendor_reference: string; risk_score: number }>(
        `INSERT INTO kyc_requests (idempotency_key, vendor_reference, risk_score)
         VALUES ($1, $2, $3)
         ON CONFLICT (idempotency_key) DO UPDATE SET calls = kyc_requests.calls + 1
         RETURNING vendor_reference, risk_score`,
        [idempotencyKey, `kyc_${randomUUID().slice(0, 8)}`, riskScore],
      );
      return { checkId: row.vendor_reference, riskScore: row.risk_score };
    },

    /** Compliance review queue: one row per application, however often we retry. */
    async enqueueForReview(applicationId: string, reason: string): Promise<void> {
      const { workflowId } = Context.current().info.workflowExecution!;
      await sys.query(
        `INSERT INTO review_queue (application_id, workflow_id, reason, created_at)
         VALUES ($1, $2, $3, now()) ON CONFLICT DO NOTHING`,
        [applicationId, workflowId, reason],
      );
    },

    /**
     * Account service: keyed on application ID, so a retry returns the account
     * that was already created instead of opening a second one.
     */
    async activateAccount(applicationId: string): Promise<string> {
      await sys.query(
        `INSERT INTO accounts (application_id, account_id, created_at) VALUES ($1, $2, now())
         ON CONFLICT DO NOTHING`,
        [applicationId, `acct_${randomUUID().slice(0, 8)}`],
      );
      const [row] = await sys.query<{ account_id: string }>('SELECT account_id FROM accounts WHERE application_id = $1', [
        applicationId,
      ]);
      return row.account_id;
    },
  };
}

export type OnboardingActivities = ReturnType<typeof createActivities>;
