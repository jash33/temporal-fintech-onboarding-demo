// Tiny operator/demo CLI. Stands in for: the signup service (start), the
// compliance reviewer UI (review), and an ops dashboard (status, list).
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { connectionOptions, temporalConfig } from './connection';
import { FakeSystems } from './fake-systems';
import { loadSecretsIntoEnv } from './secrets';
import { getState, kycCompleted, submitReview } from './onboarding';
import { ONBOARDING_STATUS, TASK_QUEUE, workflowIdFor, type OnboardingInput, type OnboardingResult } from './shared';

const usage = `Usage:
  npm run cloud:cli -- start <applicationId> "<name>" [--country GB] [--fast] [--missing-docs]
  npm run cloud:cli -- review <applicationId> approve|reject <reviewerId> "<reason>"
  npm run cloud:cli -- status <applicationId>
  npm run cloud:cli -- result <applicationId>
  npm run cloud:cli -- list [STATUS]              e.g. list AWAITING_REVIEW
  npm run cloud:cli -- vendor down|up             simulate a KYC vendor outage
  npm run cloud:cli -- vendor webhook <applicationId> [--lost]   vendor finishes the check and calls our webhook
                                            (--lost: it finishes, but the webhook never arrives)
  npm run cloud:cli -- policy <version> <reviewThreshold>`;

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const flag = (name: string) => args.includes(name);
  const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  await loadSecretsIntoEnv();
  const sys = new FakeSystems(process.env.DATABASE_URL);

  try {
    await run(cmd, args, flag, opt, sys);
  } finally {
    await sys.close();
  }
}

async function run(
  cmd: string,
  args: string[],
  flag: (name: string) => boolean,
  opt: (name: string) => string | undefined,
  sys: FakeSystems,
) {
  if (cmd === 'vendor' && args[0] !== 'webhook') {
    await sys.setVendorDown(args[0] === 'down');
    return console.log(`KYC vendor is now ${args[0] === 'down' ? 'DOWN (503s)' : 'UP'}`);
  }
  if (cmd === 'policy') {
    await sys.setPolicy(args[0], Number(args[1]));
    return console.log(`Policy ${args[0]}: review threshold = ${args[1]} (no deploy needed)`);
  }

  const cfg = temporalConfig();
  const connection = await Connection.connect(connectionOptions(cfg));
  const client = new Client({ connection, namespace: cfg.namespace });

  switch (cmd) {
    case 'start': {
      const [applicationId, applicantName] = args;
      const documentIds = [`${applicationId}-passport`, `${applicationId}-selfie`];
      // Signup service: upload docs to the document store, then start onboarding.
      if (!flag('--missing-docs')) await sys.uploadDocuments(applicationId, documentIds);
      const input: OnboardingInput = {
        application: { applicationId, applicantName, country: opt('--country') ?? 'GB', documentIds },
        timeouts: flag('--fast') ? { reviewSla: '45 seconds', reviewDeadline: '2 minutes', kycGiveUpAfter: '2 minutes', kycResultDeadline: '1 minute' } : undefined,
      };
      try {
        const handle = await client.workflow.start('onboardingWorkflow', {
          taskQueue: TASK_QUEUE,
          workflowId: workflowIdFor(applicationId),
          // While a run is open, a second start with the same ID always fails.
          // REJECT_DUPLICATE extends that to closed runs, within the retention period.
          workflowIdReusePolicy: 'REJECT_DUPLICATE',
          args: [input],
        });
        console.log(`Started ${handle.workflowId}`);
      } catch (err) {
        if (err instanceof WorkflowExecutionAlreadyStartedError) console.log(`Already onboarding ${applicationId}: duplicate ignored`);
        else throw err;
      }
      break;
    }
    case 'review': {
      const [applicationId, decision, reviewerId, ...reason] = args;
      const handle = client.workflow.getHandle(workflowIdFor(applicationId));
      try {
        // Waits until the workflow has run the validator and the handler. A
        // validator rejection comes back as WorkflowUpdateFailedError.
        const msg = await handle.executeUpdate(submitReview, {
          args: [{ reviewerId, decision: decision.toUpperCase() as 'APPROVE' | 'REJECT', reason: reason.join(' ') }],
        });
        console.log(msg);
      } catch (err) {
        console.log(`Rejected: ${(err as Error).cause ? ((err as Error).cause as Error).message : (err as Error).message}`);
      }
      break;
    }
    case 'vendor': {
      // Stands in for the webhook endpoint the vendor calls: look up the check,
      // forward it to the workflow as a Signal, return 200. Same as sending the
      // kycCompleted Signal from the Temporal UI with {"checkId": "..."}.
      const workflowId = workflowIdFor(args[1]);
      const checkId = await sys.completeKycCheck(workflowId);
      if (!checkId) {
        console.log(`No KYC check submitted for ${args[1]} yet`);
        break;
      }
      if (flag('--lost')) {
        console.log(`Vendor finished check ${checkId}, but its webhook was lost. The workflow will poll at its deadline.`);
        break;
      }
      // Returns as soon as the server has written the Signal to history; it
      // doesn't wait for a worker.
      await client.workflow.getHandle(workflowId).signal(kycCompleted, { checkId });
      console.log(`Webhook delivered: check ${checkId} completed -> ${workflowId}`);
      break;
    }
    case 'status': {
      // Query: answered from the workflow's in-memory state by a worker.
      const s = await client.workflow.getHandle(workflowIdFor(args[0])).query(getState);
      console.log(`${s.applicationId}  status=${s.status}  policy=${s.policyVersion ?? '-'}  risk=${s.riskScore ?? '-'}`);
      console.table(s.audit);
      break;
    }
    case 'result': {
      const r: OnboardingResult = await client.workflow.getHandle(workflowIdFor(args[0])).result();
      console.log(r);
      break;
    }
    case 'list': {
      // Visibility query over search attributes. Eventually consistent: a status
      // change can take a moment to show up here, unlike the Query above.
      const query = args[0] ? `OnboardingStatus = "${args[0]}"` : `WorkflowType = "onboardingWorkflow"`;
      console.log(`Visibility query: ${query}`);
      for await (const wf of client.workflow.list({ query })) {
        const sa = wf.typedSearchAttributes;
        console.log(`  ${wf.workflowId.padEnd(28)} ${wf.status.name.padEnd(10)} ${sa.get(ONBOARDING_STATUS) ?? ''}`);
      }
      break;
    }
    default:
      console.log(usage);
  }
  await connection.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
