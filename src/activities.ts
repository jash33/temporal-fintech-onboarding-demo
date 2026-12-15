// Activities: every side effect the workflow has. Each one is a plain exported
// function; the worker registers them all with `import * as activities`.
// Retry policy and timeouts are set by the caller (proxyActivities in onboarding.ts), not here.
import { Context } from "@temporalio/activity";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { db } from "./fake-systems";
import { KYC_VENDOR_SECONDS, type Application, type KycResult } from "./shared";

/**
 * KYC vendor: run the check and wait for the answer, which takes about
 * KYC_VENDOR_SECONDS. We send an idempotency key, so however often this
 * activity is retried (say the pod dies mid-call), the vendor runs ONE check
 * per onboarding and bills once: a retry just picks up the check already
 * running. The mock vendor lives in Postgres and counts every request.
 */
export async function runKycCheck(app: Application): Promise<KycResult> {
  const ctx = Context.current();
  const idempotencyKey = `${ctx.info.workflowExecution!.workflowId}:kyc`;
  const [check] = await db().query<{ vendor_reference: string; risk_score: number; calls: number; wait_ms: number }>(
    `INSERT INTO kyc_requests (idempotency_key, vendor_reference, risk_score, created_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (idempotency_key) DO UPDATE SET calls = kyc_requests.calls + 1
     RETURNING vendor_reference, risk_score, calls,
       GREATEST(0, EXTRACT(EPOCH FROM created_at + make_interval(secs => $4) - now()) * 1000)::int AS wait_ms`,
    [idempotencyKey, `kyc_${randomUUID().slice(0, 8)}`, app.mockRiskScore, KYC_VENDOR_SECONDS],
  );

  // Waiting on the vendor. The heartbeat tells Temporal this worker is alive:
  // if the pod dies, the heartbeats stop and Temporal retries on another pod
  // within the heartbeat timeout, instead of waiting out the whole call.
  const done = Date.now() + check.wait_ms;
  while (Date.now() < done) {
    ctx.heartbeat();
    await ctx.sleep(Math.min(1000, done - Date.now()));
  }
  return {
    vendorReference: check.vendor_reference,
    riskScore: check.risk_score,
    vendorRequests: check.calls,
    attempt: ctx.info.attempt,
    worker: `${process.pid}@${hostname()}`, // same as the worker identity in the Temporal UI
  };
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
