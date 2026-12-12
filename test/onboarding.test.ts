// End-to-end tests against a real local Temporal dev server.
// Each test is one of the demo stories: happy path, vendor outage, review SLA,
// bad reviewer input, duplicate submit, and a policy change mid-flight.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { WorkflowExecutionAlreadyStartedError, type WorkflowHandle } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DeterminismViolationError } from '@temporalio/workflow';
import { bundleWorkflowCode, Runtime, DefaultLogger, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';
import { createActivities } from '../src/activities';
import { FakeSystems } from '../src/fake-systems';
import { EDD_POLICY_PATCH, getState, submitReview } from '../src/onboarding';
import {
  ONBOARDING_STATUS, POLICY_VERSION, TASK_QUEUE, workflowIdFor,
  type OnboardingInput, type OnboardingResult, type Status, type Timeouts,
} from '../src/shared';

Runtime.install({ logger: new DefaultLogger('WARN') });

let env: TestWorkflowEnvironment;
let current: WorkflowBundleWithSourceMap;
let prePolicyChange: WorkflowBundleWithSourceMap;
let unsafeChange: WorkflowBundleWithSourceMap;
// Needs a Postgres you can throw away: `docker compose up -d postgres` gives one.
const sys = new FakeSystems(
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/northwind',
);

before(async () => {
  const cli = process.env.TEMPORAL_CLI_PATH;
  env = await TestWorkflowEnvironment.createLocal({
    server: {
      executable: cli ? { type: 'existing-path', path: cli } : undefined,
      searchAttributes: [ONBOARDING_STATUS, POLICY_VERSION],
    },
  });
  const quiet = { logger: new DefaultLogger('WARN') };
  await sys.init();
  await sys.setVendorDown(false);
  current = await bundleWorkflowCode({ workflowsPath: require.resolve('../src/workflows'), ...quiet });
  prePolicyChange = await bundleWorkflowCode({ workflowsPath: require.resolve('../src/workflows-pre-policy-change'), ...quiet });
  unsafeChange = await bundleWorkflowCode({ workflowsPath: require.resolve('../src/workflows-unsafe-change'), ...quiet });
});

after(async () => {
  await sys.setVendorDown(false);
  await sys.close();
  await env?.teardown();
});

async function withWorker<T>(bundle: WorkflowBundleWithSourceMap, fn: () => Promise<T>): Promise<T> {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: TASK_QUEUE,
    workflowBundle: bundle,
    activities: createActivities(sys),
  });
  return worker.runUntil(fn);
}

async function start(name: string, timeouts?: Partial<Timeouts>) {
  const applicationId = `app-${randomUUID().slice(0, 6)}`;
  const documentIds = [`${applicationId}-passport`, `${applicationId}-selfie`];
  await sys.uploadDocuments(applicationId, documentIds);
  const input: OnboardingInput = { application: { applicationId, applicantName: name, country: 'GB', documentIds }, timeouts };
  const handle = await env.client.workflow.start('onboardingWorkflow', {
    taskQueue: TASK_QUEUE, workflowId: workflowIdFor(applicationId), workflowIdReusePolicy: 'REJECT_DUPLICATE', args: [input],
  });
  return { applicationId, input, handle: handle as WorkflowHandle };
}

async function waitForStatus(handle: WorkflowHandle, status: Status, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await handle.query(getState).catch(() => undefined);
    if (s?.status === status) return s;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${status}, last saw ${s?.status}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const approve = (handle: WorkflowHandle, reviewerId = 'reviewer-amy') =>
  handle.executeUpdate(submitReview, { args: [{ reviewerId, decision: 'APPROVE', reason: 'ID and address verified' }] });

test('happy path: high-risk applicant goes to manual review, reviewer approves, account activated', async () => {
  await withWorker(current, async () => {
    const { applicationId, handle } = await start('Risky Rita');
    const waiting = await waitForStatus(handle, 'AWAITING_REVIEW');
    assert.match(waiting.audit.at(-1)!.detail, /Risk 72 >= threshold 40/);
    await approve(handle);
    const result: OnboardingResult = await handle.result();
    assert.equal(result.outcome, 'ACTIVATED');
    assert.equal(await sys.count('accounts', applicationId), 1);
    const s = await handle.query(getState);
    assert.deepEqual(
      s.audit.map((a) => a.status),
      ['SUBMITTED', 'KYC_CHECKING', 'AWAITING_REVIEW', 'APPROVED', 'ENHANCED_DUE_DILIGENCE', 'ACTIVATING', 'ACTIVE'],
    );
    assert.equal(await sys.count('audit_log', applicationId), 7, 'one audit row per transition, no duplicates');
  });
});

test('low-risk applicant is auto-approved under the current policy', async () => {
  await withWorker(current, async () => {
    const { handle } = await start('Low Risk Larry');
    const result: OnboardingResult = await handle.result();
    assert.equal(result.outcome, 'ACTIVATED');
    const s = await handle.query(getState);
    assert.ok(!s.audit.some((a) => a.status === 'AWAITING_REVIEW'));
  });
});

test('recovery: KYC vendor outage is retried with backoff and the workflow resumes when it recovers', async () => {
  await sys.setVendorDown(true);
  try {
    await withWorker(current, async () => {
      const { handle } = await start('Outage Olivia');
      // Wait until Temporal has retried the vendor call a few times.
      for (;;) {
        const d = await handle.describe();
        const attempt = d.raw.pendingActivities?.[0]?.attempt ?? 0;
        if (attempt >= 3) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      await sys.setVendorDown(false); // vendor comes back
      const result: OnboardingResult = await handle.result();
      assert.equal(result.outcome, 'ACTIVATED');
    });
  } finally {
    await sys.setVendorDown(false);
  }
});

test('recovery: if the vendor stays down past the window, a human verifies instead', async () => {
  await sys.setVendorDown(true);
  try {
    await withWorker(current, async () => {
      const { handle } = await start('Patient Pat', { kycGiveUpAfter: '4 seconds' });
      const s = await waitForStatus(handle, 'AWAITING_REVIEW');
      assert.match(s.audit.at(-1)!.detail, /KYC vendor unavailable/);
      await approve(handle);
      assert.equal(((await handle.result()) as OnboardingResult).outcome, 'ACTIVATED');
    });
  } finally {
    await sys.setVendorDown(false);
  }
});

test('timer: no reviewer decision within the SLA escalates, and a later approval still completes', async () => {
  await withWorker(current, async () => {
    const { handle } = await start('Risky Rob', { reviewSla: '2 seconds', reviewDeadline: '1 minute' });
    await waitForStatus(handle, 'REVIEW_ESCALATED');
    await approve(handle, 'senior-reviewer-sam');
    assert.equal(((await handle.result()) as OnboardingResult).outcome, 'ACTIVATED');
  });
});

test('timer: no decision even after escalation expires the application', async () => {
  await withWorker(current, async () => {
    const { handle } = await start('Risky Ruth', { reviewSla: '1 second', reviewDeadline: '2 seconds' });
    assert.equal(((await handle.result()) as OnboardingResult).outcome, 'EXPIRED');
  });
});

test('guardrails: duplicate submit is rejected and the validator blocks bad or second decisions', async () => {
  await withWorker(current, async () => {
    const { handle, input } = await start('Risky Rhea');
    await assert.rejects(
      env.client.workflow.start('onboardingWorkflow', {
        taskQueue: TASK_QUEUE, workflowId: handle.workflowId, workflowIdReusePolicy: 'REJECT_DUPLICATE', args: [input],
      }),
      WorkflowExecutionAlreadyStartedError,
    );
    await waitForStatus(handle, 'AWAITING_REVIEW');
    await assert.rejects(
      handle.executeUpdate(submitReview, { args: [{ reviewerId: 'amy', decision: 'APPROVE', reason: '' }] }),
      (err: Error) => /reason is required/.test(String((err.cause as Error)?.message)),
    );
    await approve(handle);
    await assert.rejects(approve(handle, 'second-reviewer'), (err: Error) =>
      /Already decided|not awaiting review/.test(String((err.cause as Error)?.message)),
    );
    assert.equal(((await handle.result()) as OnboardingResult).outcome, 'ACTIVATED');
  });
});

test('policy change mid-flight: apps waiting in review pick up the new EDD step after the deploy', async () => {
  // 1. Old code is running. An application reaches manual review and waits.
  const { handle } = await withWorker(prePolicyChange, async () => {
    const started = await start('Risky Reggie');
    await waitForStatus(started.handle, 'AWAITING_REVIEW');
    return started;
  });
  // A threshold change is just data: no deploy, picked up at the next decision.
  // 2. Deploy: the old worker is gone, the new worker replays the history and carries on.
  await withWorker(current, async () => {
    await approve(handle);
    const result: OnboardingResult = await handle.result();
    assert.equal(result.outcome, 'ACTIVATED');
  });
  const history = await handle.fetchHistory();
  const marker = history.events?.find((e) => e.markerRecordedEventAttributes?.markerName === 'core_patch');
  assert.ok(marker, `expected a ${EDD_POLICY_PATCH} patch marker in history`);
  // 3. The check you'd run in CI before every deploy: new code must replay old histories.
  await Worker.runReplayHistory({ workflowBundle: current }, history);
});

test('replay check: shipping the policy change WITHOUT a patch breaks workflows that already ran the old path', async () => {
  // An application fully onboarded on the old code (no EDD step in its history).
  const history = await withWorker(prePolicyChange, async () => {
    const { handle } = await start('Low Risk Lena');
    await handle.result();
    return handle.fetchHistory();
  });
  // The patched code replays it fine...
  await Worker.runReplayHistory({ workflowBundle: current }, history);
  // ...the naive change does not: this is the error a CI replay test catches.
  await assert.rejects(Worker.runReplayHistory({ workflowBundle: unsafeChange }, history), DeterminismViolationError);
});
