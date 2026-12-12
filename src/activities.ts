// Activities = every side effect. Each one is written to be safe to run more
// than once, because a worker can crash after the side effect but before
// Temporal records the result, and then Temporal will retry it.
import { ApplicationFailure, Context, log } from '@temporalio/activity';
import { randomUUID } from 'node:crypto';
import { FakeSystems } from './fake-systems';
import type { Application, KycResult, Policy, Status } from './shared';

export function createActivities(sys: FakeSystems = new FakeSystems()) {
  return {
    /** Postgres: create the application row (no-op if it already exists). */
    async recordApplication(app: Application): Promise<void> {
      await sys.query(
        `INSERT INTO applications (application_id, applicant_name, country, status, updated_at)
         VALUES ($1, $2, $3, 'SUBMITTED', now()) ON CONFLICT DO NOTHING`,
        [app.applicationId, app.applicantName, app.country],
      );
    },

    /**
     * Postgres: append to the compliance audit log and update the status
     * projection that other teams read. The idempotency key is the workflow run
     * + activity ID, which stays the same across retries of this call, so a
     * retry can never write a duplicate audit row.
     */
    async recordTransition(applicationId: string, status: Status, detail: string): Promise<void> {
      const { activityId } = Context.current().info;
      const workflowExecution = Context.current().info.workflowExecution!;
      const key = `${workflowExecution.workflowId}/${workflowExecution.runId}/${activityId}`;
      await sys.query(
        `INSERT INTO audit_log (idempotency_key, application_id, status, detail, at)
         VALUES ($1, $2, $3, $4, now()) ON CONFLICT DO NOTHING`,
        [key, applicationId, status, detail],
      );
      await sys.query('UPDATE applications SET status = $1, updated_at = now() WHERE application_id = $2', [
        status,
        applicationId,
      ]);
    },

    /** Postgres: current policy values. */
    async loadPolicy(): Promise<Policy> {
      const [row] = await sys.query<{ version: string; review_threshold: number }>(
        'SELECT version, review_threshold FROM policy WHERE id = 1',
      );
      return { version: row.version, reviewThreshold: row.review_threshold };
    },

    /**
     * Document store + KYC vendor. Two kinds of failure, handled differently:
     *  - documents missing  -> non-retryable business error (retrying won't help)
     *  - vendor 5xx/timeout -> plain error, Temporal retries with backoff
     */
    async runKycCheck(app: Application): Promise<KycResult> {
      const { attempt } = Context.current().info;
      const workflowExecution = Context.current().info.workflowExecution!;
      const stored = await sys.count('documents', app.applicationId);
      if (app.documentIds.length === 0 || stored < app.documentIds.length) {
        throw ApplicationFailure.nonRetryable(
          `Expected ${app.documentIds.length} documents, found ${stored}`,
          'MissingDocuments',
        );
      }
      if (await sys.vendorIsDown()) {
        log.warn('KYC vendor unavailable', { attempt });
        throw new Error('KYC vendor returned 503 Service Unavailable');
      }
      // Idempotency key sent to the vendor: one KYC check per onboarding.
      // Real vendors (Onfido, Persona, Alloy...) accept a key like this; if
      // ours didn't, we'd look up "existing check for this applicant" first.
      const idempotencyKey = `${workflowExecution.workflowId}:kyc`;
      const [existing] = await sys.query<{ vendor_reference: string; risk_score: number; flags: string }>(
        'UPDATE kyc_requests SET calls = calls + 1 WHERE idempotency_key = $1 RETURNING vendor_reference, risk_score, flags',
        [idempotencyKey],
      );
      if (existing) {
        return { vendorReference: existing.vendor_reference, riskScore: existing.risk_score, flags: JSON.parse(existing.flags) };
      }
      // Fake scoring so the demo is deterministic: "risky" in the name -> high risk.
      const riskScore = /risky/i.test(app.applicantName) ? 72 : 18;
      const flags = ['IR', 'KP', 'SY'].includes(app.country) ? ['SANCTIONED_JURISDICTION'] : [];
      const vendorReference = `kyc_${randomUUID().slice(0, 8)}`;
      await sys.query(
        `INSERT INTO kyc_requests (idempotency_key, vendor_reference, risk_score, flags) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [idempotencyKey, vendorReference, riskScore, JSON.stringify(flags)],
      );
      log.info('KYC check complete', { attempt, riskScore });
      return { vendorReference, riskScore, flags };
    },

    /** Compliance review queue: one row per application, however often we retry. */
    async enqueueForReview(applicationId: string, reason: string): Promise<void> {
      const { workflowId } = Context.current().info.workflowExecution!;
      await sys.query(
        `INSERT INTO review_queue (application_id, workflow_id, reason, priority, created_at)
         VALUES ($1, $2, $3, 'NORMAL', now()) ON CONFLICT DO NOTHING`,
        [applicationId, workflowId, reason],
      );
    },

    /** Compliance review queue: bump priority and page the senior reviewer rota. */
    async escalateReview(applicationId: string): Promise<void> {
      await sys.query(`UPDATE review_queue SET priority = 'ESCALATED' WHERE application_id = $1`, [applicationId]);
      log.warn('Review SLA breached, escalated', { applicationId });
    },

    /** Added by the Dec 2026 policy change: sanctions/PEP re-screen before activation. */
    async runEnhancedDueDiligence(app: Application): Promise<{ passed: boolean; detail: string }> {
      const pep = /\bpep\b/i.test(app.applicantName);
      return pep
        ? { passed: false, detail: 'EDD: politically exposed person match, requires board sign-off' }
        : { passed: true, detail: 'EDD: no sanctions or PEP matches' };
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

    /** Notification service (email/SMS). Out of scope; we just log. */
    async notifyApplicant(applicationId: string, outcome: string): Promise<void> {
      log.info('Notify applicant', { applicationId, outcome });
    },
  };
}

export type OnboardingActivities = ReturnType<typeof createActivities>;
