// Tiny demo CLI. Stands in for: the signup service (start), the compliance
// reviewer UI (review), and a support tool (status).
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { connectionOptions, temporalConfig } from './connection';
import { loadSecretsIntoEnv } from './secrets';
import { getState, submitReview } from './onboarding';
import { TASK_QUEUE, workflowIdFor, type Application } from './shared';

const usage = `Usage:
  npm run cloud:cli -- start <applicationId> "<name>"
  npm run cloud:cli -- review <applicationId> approve|reject <reviewerId> "<reason>"
  npm run cloud:cli -- status <applicationId>`;

async function main() {
  const [cmd, applicationId, ...args] = process.argv.slice(2);
  await loadSecretsIntoEnv();
  const cfg = temporalConfig();
  const connection = await Connection.connect(connectionOptions(cfg));
  const client = new Client({ connection, namespace: cfg.namespace });
  const handle = client.workflow.getHandle(workflowIdFor(applicationId ?? ''));

  switch (cmd) {
    case 'start': {
      const app: Application = { applicationId, applicantName: args[0] };
      try {
        await client.workflow.start('onboardingWorkflow', {
          taskQueue: TASK_QUEUE,
          workflowId: workflowIdFor(applicationId),
          // While a run is open, a second start with the same ID always fails.
          // REJECT_DUPLICATE extends that to closed runs, within the retention period.
          workflowIdReusePolicy: 'REJECT_DUPLICATE',
          args: [app],
        });
        console.log(`Started ${workflowIdFor(applicationId)}`);
      } catch (err) {
        if (err instanceof WorkflowExecutionAlreadyStartedError) console.log(`Already onboarding ${applicationId}: duplicate ignored`);
        else throw err;
      }
      break;
    }
    case 'review': {
      const [decision, reviewerId, ...reason] = args;
      try {
        // Waits until the workflow has run the validator and the handler. A
        // validator rejection comes back as WorkflowUpdateFailedError.
        const msg = await handle.executeUpdate(submitReview, {
          args: [{ reviewerId, decision: decision?.toUpperCase() as 'APPROVE' | 'REJECT', reason: reason.join(' ') }],
        });
        console.log(msg);
      } catch (err) {
        console.log(`Rejected: ${(err as Error).cause ? ((err as Error).cause as Error).message : (err as Error).message}`);
      }
      break;
    }
    case 'status': {
      // Query: answered from the workflow's in-memory state by a worker.
      const s = await handle.query(getState);
      console.log(`${s.applicationId}  status=${s.status}  risk=${s.riskScore ?? '-'}  reviewer=${s.reviewer ?? '-'}`);
      console.table(s.audit);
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
