/**
 * Activities: every side effect the onboarding workflow has.
 *
 * Each one is a plain exported function. The worker registers them all with
 * `import * as activities`, so the function name is the activity type.
 * Retries and timeouts are set by the caller (proxyActivities in onboarding.ts).
 *
 * Temporal runs an activity at least once, so every write here is idempotent:
 * keyed on something stable, and safe to repeat.
 */
import { Context } from "@temporalio/activity";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { db } from "./fake-systems";
import type { Application, KycSubmission } from "./shared";

// ─── KYC vendor ──────────────────────────────────────────────────────────────

/**
 * Submit the KYC check. The vendor acknowledges at once and answers later by
 * webhook (see `kycResultReceived` in onboarding.ts), so this is a short call.
 *
 * However often this is retried (say the vendor timed out after it had already
 * opened the check), every request carries the same key, so the vendor opens
 * ONE check per onboarding and bills once: a retry gets the existing check back.
 */
export async function submitKycCheck(
  application: Application,
): Promise<KycSubmission> {
  const context = Context.current();
  const { workflowId } = context.info.workflowExecution!;

  const check = await sendKycRequest({
    idempotencyKey: `${workflowId}:kyc`,
    clientReference: workflowId, // the vendor echoes it in the webhook
    applicantName: application.applicantName,
  });

  return {
    vendorReference: check.vendor_reference,
    vendorRequests: check.calls,
    attempt: context.info.attempt,
    worker: `${process.pid}@${hostname()}`, // matches the worker identity in the Temporal UI
  };
}

interface KycCheckRow {
  vendor_reference: string;
  calls: number;
}

/**
 * The mock vendor's "POST /checks". `kyc_requests` stands in for the VENDOR's
 * database, not ours: the first request opens the check, and a retry with the
 * same key finds it and only adds to the request count.
 *
 * So `calls` is the vendor counting requests it received, which is why we keep
 * it rather than leaning on Temporal. Our own retry count is
 * `context.info.attempt`; the gap between the two is the thing worth seeing.
 */
async function sendKycRequest(req: {
  idempotencyKey: string;
  clientReference: string;
  applicantName: string;
}): Promise<KycCheckRow> {
  const [check] = await db().query<KycCheckRow>(
    `INSERT INTO kyc_requests (idempotency_key, vendor_reference, client_reference)
     VALUES ($1, $2, $3)
     ON CONFLICT (idempotency_key) DO UPDATE SET calls = kyc_requests.calls + 1
     RETURNING vendor_reference, calls`,
    [
      req.idempotencyKey,
      `kyc_${randomUUID().slice(0, 8)}`,
      req.clientReference,
    ],
  );
  return check;
}

// ─── Compliance review queue ─────────────────────────────────────────────────

/** Add the application to the reviewers' queue: one row per application, however often we retry. */
export async function enqueueForReview(
  applicationId: string,
  reason: string,
): Promise<void> {
  const { workflowId } = Context.current().info.workflowExecution!;
  await db().query(
    `INSERT INTO review_queue (application_id, workflow_id, reason, created_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT DO NOTHING`,
    [applicationId, workflowId, reason],
  );
}

// ─── Account service ─────────────────────────────────────────────────────────

/**
 * Open the customer's account and return its ID. Keyed on application ID, so a
 * retry returns the account that was already created instead of opening a second one.
 */
export async function activateAccount(applicationId: string): Promise<string> {
  await db().query(
    `INSERT INTO accounts (application_id, account_id, created_at)
     VALUES ($1, $2, now())
     ON CONFLICT DO NOTHING`,
    [applicationId, `acct_${randomUUID().slice(0, 8)}`],
  );
  const [account] = await db().query<{ account_id: string }>(
    "SELECT account_id FROM accounts WHERE application_id = $1",
    [applicationId],
  );
  return account.account_id;
}
