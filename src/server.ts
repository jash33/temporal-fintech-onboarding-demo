// The demo web app's backend: a small Hono server that holds the Temporal Client.
// It stands in for the signup service (start), the compliance reviewer tool
// (review) and a support dashboard (status + list). The browser never talks to
// Temporal directly; it calls these endpoints, and this server calls Temporal.
// Like Temporal's money-transfer demo, it also serves the built page (ui/dist).
//
// It needs only Temporal, not Postgres, so it runs on the laptop against
// Temporal Cloud whichever workers (EKS pods or the laptop fallback) are up.
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { Hono } from 'hono';
import { connectionOptions, temporalConfig } from './connection';
import { getState, kycCompleted, submitReview } from './onboarding';
import { loadSecretsIntoEnv } from './secrets';
import { mockVendorScore, ONBOARDING_STATUS, TASK_QUEUE, workflowIdFor, type Application, type ReviewDecision } from './shared';

const PORT = Number(process.env.PORT ?? 3000);

// Error messages from Temporal: a failed Update wraps the validator's error in `cause`.
const messageOf = (err: unknown) => {
  const e = err as Error;
  return e.cause instanceof Error ? e.cause.message : e.message;
};

async function main() {
  await loadSecretsIntoEnv();
  const cfg = temporalConfig();
  // One connection for the life of the server, shared by every request.
  const connection = await Connection.connect(connectionOptions(cfg));
  const client = new Client({ connection, namespace: cfg.namespace });

  const app = new Hono();

  // Which namespace the page is talking to, and a link to it in the Temporal Cloud UI.
  app.get('/serverinfo', (c) =>
    c.json({
      address: cfg.address,
      namespace: cfg.namespace,
      url: cfg.address.endsWith('.tmprl.cloud:7233')
        ? `https://cloud.temporal.io/namespaces/${cfg.namespace}/workflows`
        : `http://localhost:8233/namespaces/${cfg.namespace}/workflows`,
    }),
  );

  // Start onboarding. The workflow ID is the application ID, so submitting the
  // same application twice is rejected by the Temporal server itself.
  app.post('/runWorkflow', async (c) => {
    const app: Application = await c.req.json();
    const workflowId = workflowIdFor(app.applicationId);
    try {
      await client.workflow.start('onboardingWorkflow', {
        taskQueue: TASK_QUEUE,
        workflowId,
        // While a run is open, a second start with the same ID always fails.
        // REJECT_DUPLICATE extends that to closed runs, within the retention period.
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
        args: [app],
        // Memo: unindexed metadata shown in the list below and in the Temporal UI.
        memo: { applicantName: app.applicantName },
      });
      // start() returns as soon as the server has recorded the start; it doesn't wait for the result.
      return c.json({ workflowId, message: `Application ${app.applicationId} submitted` });
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError) {
        return c.json({ workflowId, message: `Application ${app.applicationId} was already submitted: duplicate ignored` });
      }
      return c.json({ error: messageOf(err) }, 500);
    }
  });

  // Reviewer decision, sent as an Update. executeUpdate waits until a worker has
  // run the validator and the handler, so the reviewer gets a yes or no right
  // away. A validator rejection comes back as WorkflowUpdateFailedError and
  // leaves nothing in the workflow's history.
  app.post('/submitReview', async (c) => {
    const { applicationId, ...decision }: { applicationId: string } & ReviewDecision = await c.req.json();
    try {
      const handle = client.workflow.getHandle(workflowIdFor(applicationId));
      const message = await handle.executeUpdate(submitReview, { args: [decision] });
      return c.json({ message });
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400);
    }
  });

  // Stands in for the KYC vendor calling our webhook when a check finishes. The
  // receiver's only job is to hand the result to the workflow as a Signal:
  // signal() returns once Temporal has durably stored it, even if no worker is up.
  app.post('/kycWebhook', async (c) => {
    const { applicationId }: { applicationId: string } = await c.req.json();
    try {
      const handle = client.workflow.getHandle(workflowIdFor(applicationId));
      // The mock vendor scores the applicant by name (from the memo set at start).
      const { memo } = await handle.describe();
      const riskScore = mockVendorScore(String(memo?.applicantName ?? ''));
      await handle.signal(kycCompleted, { riskScore });
      return c.json({ message: `KYC vendor responded for ${applicationId}: risk ${riskScore}` });
    } catch (err) {
      return c.json({ error: messageOf(err) }, 400);
    }
  });

  // Live status: a Query, answered by a worker from the workflow's in-memory
  // state. Nothing is written to history, so the page can poll it every second.
  app.post('/runQuery', async (c) => {
    const { applicationId }: { applicationId: string } = await c.req.json();
    try {
      const state = await client.workflow.getHandle(workflowIdFor(applicationId)).query(getState);
      return c.json(state);
    } catch (err) {
      return c.json({ error: messageOf(err) }, 500);
    }
  });

  // Every onboarding started in the last hour, from Temporal's visibility store.
  // OnboardingStatus is our custom Search Attribute, so this is the same list
  // you get by filtering the Temporal UI. Visibility is eventually consistent:
  // it can trail the workflow by a second or so.
  app.get('/listWorkflows', async (c) => {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const rows = [];
    for await (const wf of client.workflow.list({
      query: `WorkflowType = "onboardingWorkflow" AND StartTime > "${since}"`,
    })) {
      rows.push({
        workflowId: wf.workflowId,
        applicationId: wf.workflowId.replace(/^onboarding-/, ''),
        applicantName: wf.memo?.applicantName ?? '',
        workflowStatus: wf.status.name, // RUNNING, COMPLETED, ...
        onboardingStatus: wf.typedSearchAttributes.get(ONBOARDING_STATUS) ?? '',
      });
      if (rows.length >= 20) break;
    }
    return c.json(rows);
  });

  // The built page (npm run ui:build). Requests that aren't API calls land here.
  app.use('/*', serveStatic({ root: './ui/dist' }));

  serve({ fetch: app.fetch, port: PORT }, () =>
    console.log(`Demo app on http://localhost:${PORT}, talking to ${cfg.address}/${cfg.namespace}`),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
