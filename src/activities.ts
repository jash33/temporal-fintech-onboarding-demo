// Activities: every side effect the workflow has. Each one is a plain exported
// function; the worker registers them all with `import * as activities`.
// Retry policy and timeouts are set by the caller (proxyActivities in onboarding.ts), not here.
import { Context } from "@temporalio/activity";
import { WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { db } from "./fake-systems";
import { mockKycVendor, vendorCheck, vendorRequest } from "./mock-vendor";
import { TASK_QUEUE, type Application, type KycResult } from "./shared";

/**
 * KYC vendor: send the check with our idempotency key, then wait for the answer,
 * for as long as it takes. In the demo the vendor answers when the page's
 * "Trigger vendor response" button is clicked.
 *
 * However often this activity is retried (say the pod dies mid-call), every
 * request carries the same key, so the vendor runs ONE check per onboarding and
 * bills once: a retry just re-attaches to the check already running.
 */
export async function runKycCheck(app: Application): Promise<KycResult> {
  const ctx = Context.current();
  const idempotencyKey = `${ctx.info.workflowExecution!.workflowId}:kyc`;
  // "POST /checks" to the vendor, with the key. The mock vendor is a workflow
  // (see mock-vendor.ts), so this is signal-with-start on the key: the first
  // request starts the check, and later ones reach the same check.
  let vendor;
  try {
    vendor = await ctx.client.workflow.signalWithStart(mockKycVendor, {
      workflowId: idempotencyKey,
      taskQueue: TASK_QUEUE,
      args: [app.mockRiskScore],
      signal: vendorRequest,
      workflowIdReusePolicy: 'REJECT_DUPLICATE', // a key never starts a second check
    });
  } catch (err) {
    // The check already finished (we died just after it answered): read its answer.
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
    vendor = ctx.client.workflow.getHandle(idempotencyKey);
  }

  // Waiting on the vendor. The heartbeat tells Temporal this worker is alive:
  // if the pod dies, the heartbeats stop and Temporal retries the call on
  // another pod within the heartbeat timeout. It runs on its own timer, so a
  // slow answer from the vendor can't look like a dead worker.
  ctx.heartbeat();
  const beat = setInterval(() => ctx.heartbeat(), 1000);
  try {
    for (;;) {
      const check = await vendor.query(vendorCheck); // "GET /checks/{key}"
      if (check.responded) {
        return {
          vendorReference: check.checkId,
          riskScore: check.riskScore,
          vendorRequests: check.requests,
          attempt: ctx.info.attempt,
          worker: `${process.pid}@${hostname()}`, // same as the worker identity in the Temporal UI
        };
      }
      await ctx.sleep(1000);
    }
  } finally {
    clearInterval(beat);
  }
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
