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
import { Context } from '@temporalio/activity';
import { randomInt, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { db } from './fake-systems';
import type { Application, KycResult } from './shared';

// ─── KYC vendor ──────────────────────────────────────────────────────────────

/**
 * Send the KYC check with our idempotency key, then wait for the vendor's
 * answer for as long as it takes.
 *
 * However often this is retried (say the pod dies mid-call), every request
 * carries the same key, so the vendor runs ONE check per onboarding and bills
 * once: a retry just re-attaches to the check already running.
 */
export async function runKycCheck(application: Application): Promise<KycResult> {
  const context = Context.current();
  const { workflowId } = context.info.workflowExecution!;

  const idempotencyKey = `${workflowId}:kyc`;
  const check = await sendKycRequest(idempotencyKey);

  const riskScore = await whileHeartbeating(context, () =>
    waitForVendorResponse(context, idempotencyKey),
  );

  return {
    vendorReference: check.vendor_reference,
    riskScore,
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
 * database, not ours: the first request creates the check with no answer yet,
 * and a retry with the same key finds it and only adds to the request count.
 *
 * So `calls` is the vendor counting requests it received, which is why we keep
 * it rather than leaning on Temporal. Our own retry count is
 * `context.info.attempt`; the gap between the two is the thing worth seeing.
 */
async function sendKycRequest(idempotencyKey: string): Promise<KycCheckRow> {
  const [check] = await db().query<KycCheckRow>(
    `INSERT INTO kyc_requests (idempotency_key, vendor_reference)
     VALUES ($1, $2)
     ON CONFLICT (idempotency_key) DO UPDATE SET calls = kyc_requests.calls + 1
     RETURNING vendor_reference, calls`,
    [idempotencyKey, `kyc_${randomUUID().slice(0, 8)}`],
  );
  return check;
}

/**
 * Long-poll the vendor for the answer to a check we submitted.
 *
 * The vendor has no webhook, so we ask it once a second until `risk_score` is
 * filled in. Holding a worker on a poll like this is what heartbeating
 * Activities are for; the heartbeats run on their own timer, so a slow poll
 * can't look like a dead worker.
 */
async function waitForVendorResponse(context: Context, idempotencyKey: string): Promise<number> {
  for (;;) {
    const [answer] = await db().query<{ risk_score: number | null }>(
      `SELECT risk_score FROM kyc_requests WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    if (answer?.risk_score !== null && answer?.risk_score !== undefined) return answer.risk_score;
    await context.sleep(1000);
  }
}

/**
 * DEMO ONLY. Plays the vendor finishing its check, by writing the answer the
 * real vendor would have written. Nothing in production calls this: the page's
 * "Simulate KYC response" button does, through the kycVendorResponded Signal.
 *
 * Only the first call sets a score, so repeats can't change an answer already given.
 */
export async function simulateVendorAnswer(idempotencyKey: string): Promise<void> {
  await db().query(
    `UPDATE kyc_requests SET risk_score = $2
     WHERE idempotency_key = $1 AND risk_score IS NULL`,
    [idempotencyKey, randomInt(0, 101)],
  );
}

/**
 * Heartbeat every second while `work` runs. Heartbeats tell Temporal this
 * worker is alive: if the pod dies they stop, and Temporal retries the activity
 * on another pod within the heartbeat timeout. They run on their own timer, so
 * a slow poll can't look like a dead worker.
 */
async function whileHeartbeating<T>(context: Context, work: () => Promise<T>): Promise<T> {
  context.heartbeat();
  const timer = setInterval(() => context.heartbeat(), 1000);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

// ─── Compliance review queue ─────────────────────────────────────────────────

/** Add the application to the reviewers' queue: one row per application, however often we retry. */
export async function enqueueForReview(applicationId: string, reason: string): Promise<void> {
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
    'SELECT account_id FROM accounts WHERE application_id = $1',
    [applicationId],
  );
  return account.account_id;
}
