/**
 * The worker: a long-running process that polls one task queue and runs both
 *
 *  - workflow tasks: replaying onboarding.ts in a sandbox, and
 *  - activity tasks: calling the functions in activities.ts.
 *
 * Workers are stateless and interchangeable. All durable state lives in
 * Temporal, so any pod can pick up any onboarding.
 *
 * The worker's default identity is "<pid>@<hostname>", and on EKS the hostname
 * is the pod name, so the Temporal UI shows which pod ran each task.
 */
import { NativeConnection, Worker, type WorkerOptions } from '@temporalio/worker';
import path from 'node:path';
import * as activities from './activities';
import { connectionOptions, temporalConfig } from './connection';
import { db } from './fake-systems';
import { loadSecretsIntoEnv } from './secrets';
import { TASK_QUEUE } from './shared';

async function main() {
  await loadSecretsIntoEnv();
  const config = temporalConfig();

  await db().init(); // fail fast if Postgres is unreachable

  const connection = await NativeConnection.connect(connectionOptions(config));
  const worker = await Worker.create({
    connection,
    namespace: config.namespace,
    taskQueue: TASK_QUEUE,
    ...workflowCode(),
    activities, // every exported function in activities.ts, registered by name
  });

  console.log(`Worker ${worker.options.identity} polling "${TASK_QUEUE}" on ${config.address}/${config.namespace}`);

  // The SDK installs its own SIGINT/SIGTERM handlers: run() resolves once the worker has drained.
  await worker.run();
  await db().close();
}

/**
 * Where the workflow code comes from. In the container image it is prebuilt
 * (see Dockerfile and bundle.ts); on a laptop it is bundled on the fly.
 */
function workflowCode(): Pick<WorkerOptions, 'workflowBundle' | 'workflowsPath'> {
  const bundleDir = process.env.WORKFLOW_BUNDLE_DIR;
  if (bundleDir) {
    return { workflowBundle: { codePath: path.join(bundleDir, 'workflows.js') } };
  }
  return { workflowsPath: path.join(__dirname, 'onboarding.ts') };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
