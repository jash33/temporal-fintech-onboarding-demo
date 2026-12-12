import { NativeConnection, Worker } from '@temporalio/worker';
import os from 'node:os';
import path from 'node:path';
import { createActivities } from './activities';
import { connectionOptions, temporalConfig } from './connection';
import { FakeSystems } from './fake-systems';
import { loadSecretsIntoEnv } from './secrets';
import { TASK_QUEUE } from './shared';

async function main() {
  const prePolicyChange = process.argv.includes('--pre-policy-change') || process.env.PRE_POLICY_CHANGE === 'true';
  await loadSecretsIntoEnv();
  const cfg = temporalConfig();
  const sys = new FakeSystems(process.env.DATABASE_URL);
  await sys.init();
  const connection = await NativeConnection.connect(connectionOptions(cfg));
  const worker = await Worker.create({
    connection,
    namespace: cfg.namespace,
    taskQueue: TASK_QUEUE,
    // Shows up in the Temporal UI on every task this worker ran. On EKS that is
    // the pod name, so you can see a task move to a new pod after a kill.
    identity: `${process.env.HOSTNAME ?? os.hostname()}@${prePolicyChange ? 'pre-policy-change' : 'current'}`,
    // Prebuilt in the container image (npm run bundle); bundled on the fly in dev.
    ...(process.env.WORKFLOW_BUNDLE_DIR
      ? {
          workflowBundle: {
            codePath: path.join(
              process.env.WORKFLOW_BUNDLE_DIR,
              prePolicyChange ? 'workflows-pre-policy-change.js' : 'workflows.js',
            ),
          },
        }
      : { workflowsPath: path.join(__dirname, prePolicyChange ? 'workflows-pre-policy-change.ts' : 'workflows.ts') }),
    activities: createActivities(sys),
  });
  console.log(
    `Worker ${worker.options.identity} polling "${TASK_QUEUE}" on ${cfg.address}/${cfg.namespace} ` +
      `(${prePolicyChange ? 'BEFORE' : 'AFTER'} the Dec 2026 policy change)`,
  );
  // SIGINT/SIGTERM (Ctrl-C, or Kubernetes stopping the pod) drain in-flight tasks, then exit.
  await worker.run();
  await sys.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
