// Force-kills the worker pod that is running a KYC check right now, so the demo
// always kills the pod doing the work, not its idle twin.
//
//   npm run cloud:kill-pod             -> the newest application in KYC_CHECKING
//   npm run cloud:kill-pod a-1234abcd  -> that application
//
// It asks Temporal which worker started the pending KYC activity. The worker
// identity is "<pid>@<hostname>", and on EKS the hostname is the pod name.
// A Node script rather than shell $(...) so it works in PowerShell/cmd too.
import { Client, Connection } from '@temporalio/client';
import { execFileSync } from 'node:child_process';
import { connectionOptions, temporalConfig } from './connection';
import { ONBOARDING_STATUS, workflowIdFor } from './shared';

const kubectl = (...args: string[]) => execFileSync('kubectl', ['-n', 'kyc', ...args], { encoding: 'utf8' }).trim();

async function main() {
  const cfg = temporalConfig();
  const connection = await Connection.connect(connectionOptions(cfg));
  const client = new Client({ connection, namespace: cfg.namespace });

  let workflowIds = process.argv[2] ? [workflowIdFor(process.argv[2])] : [];
  if (!workflowIds.length) {
    for await (const wf of client.workflow.list({
      query: `WorkflowType = "onboardingWorkflow" AND ExecutionStatus = "Running" AND ${ONBOARDING_STATUS.name} = "KYC_CHECKING"`,
    })) workflowIds.push(wf.workflowId); // newest first
  }

  for (const workflowId of workflowIds) {
    const { raw } = await client.workflow.getHandle(workflowId).describe();
    const kyc = raw.pendingActivities?.find((a) => a.activityType?.name === 'runKycCheck');
    const pod = kyc?.lastWorkerIdentity?.split('@')[1];
    if (!pod) continue; // not picked up by a worker yet
    console.log(`${workflowId}: KYC check attempt ${kyc!.attempt} is running on ${pod}`);
    console.log(`Killing pod/${pod}`);
    console.log(kubectl('delete', `pod/${pod}`, '--grace-period=0', '--force'));
    await connection.close();
    return;
  }
  await connection.close();
  throw new Error('No KYC check is running right now. Generate an application, then run this before you click Trigger vendor response.');
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
