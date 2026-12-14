// The worker: a long-running process that polls one task queue and runs both
// workflow tasks (replaying onboarding.ts in a sandbox) and activity tasks
// (activities.ts). Workers are stateless and interchangeable: all durable state
// is in Temporal, so any pod can pick up any onboarding.
import { NativeConnection, Worker } from '@temporalio/worker';
import os from 'node:os';
import path from 'node:path';
import { createActivities } from './activities';
import { connectionOptions, temporalConfig } from './connection';
import { FakeSystems } from './fake-systems';
import { loadSecretsIntoEnv } from './secrets';
import { TASK_QUEUE } from './shared';

async function main() {
  const prePolicyChange = process.env.PRE_POLICY_CHANGE === 'true';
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
    // Prebuilt in the container image (see Dockerfile); bundled on the fly on a laptop.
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
    // Activities get the Postgres pool injected; workflow code never sees it.
    activities: createActivities(sys),
    // On SIGTERM the worker stops polling, then lets in-flight activities finish
    // for up to this long before cancelling them. Kept under the pod's 30 s
    // terminationGracePeriodSeconds so a rolling deploy drains cleanly. (The SDK
    // default is 0. A force-killed pod skips this; its activities are retried
    // after their startToClose timeout instead.)
    shutdownGraceTime: '20 seconds',
  });
  console.log(
    `Worker ${worker.options.identity} polling "${TASK_QUEUE}" on ${cfg.address}/${cfg.namespace} ` +
      `(${prePolicyChange ? 'BEFORE' : 'AFTER'} the Dec 2026 policy change)`,
  );
  // The SDK installs SIGINT/SIGTERM handlers itself (Ctrl-C, or Kubernetes
  // stopping the pod): run() resolves once the worker has drained.
  await worker.run();
  await sys.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
