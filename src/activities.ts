// Activities: every side effect the workflow has. Each one is a plain exported
// function; the worker registers them all with `import * as activities`.
// Retry policy and timeouts are set by the caller (proxyActivities in onboarding.ts), not here.
import { Context } from "@temporalio/activity";
import { randomUUID } from "node:crypto";
import { db } from "./fake-systems";
import type { Application, KycResult } from "./shared";

/**
 * KYC vendor: run the check. We send an idempotency key, so however often
 * this activity is retried, the vendor runs one check per onboarding and
 * returns the same result.
 */
export async function runKycCheck(app: Application): Promise<KycResult> {
  const { workflowId } = Context.current().info.workflowExecution!;
  const idempotencyKey = `${workflowId}:kyc`;
  // Fake scoring so the demo is deterministic: "risky" in the name -> high risk.
  const riskScore = /risky/i.test(app.applicantName) ? 72 : 18;
  const [row] = await db().query<{ vendor_reference: string; risk_score: number }>(
    `INSERT INTO kyc_requests (idempotency_key, vendor_reference, risk_score)
     VALUES ($1, $2, $3)
     ON CONFLICT (idempotency_key) DO UPDATE SET calls = kyc_requests.calls + 1
     RETURNING vendor_reference, risk_score`,
    [idempotencyKey, `kyc_${randomUUID().slice(0, 8)}`, riskScore],
  );
  return { checkId: row.vendor_reference, riskScore: row.risk_score };
}

/** Compliance review queue: one row per application, however often we retry. */
export async function enqueueForReview(applicationId: string, reason: string): Promise<void> {
  const { workflowId } = Context.current().info.workflowExecution!;
  await db().query(
    `INSERT INTO review_queue (application_id, workflow_id, reason, created_at)
     VALUES ($1, $2, $3, now()) ON CONFLICT DO NOTHING`,
    [applicationId, workflowId, reason],
  );
}

/**
 * Account service: keyed on application ID, so a retry returns the account
 * that was already created instead of opening a second one.
 */
export async function activateAccount(applicationId: string): Promise<string> {
  await db().query(
    `INSERT INTO accounts (application_id, account_id, created_at) VALUES ($1, $2, now())
     ON CONFLICT DO NOTHING`,
    [applicationId, `acct_${randomUUID().slice(0, 8)}`],
  );
  const [row] = await db().query<{ account_id: string }>(
    "SELECT account_id FROM accounts WHERE application_id = $1",
    [applicationId],
  );
  return row.account_id;
}
