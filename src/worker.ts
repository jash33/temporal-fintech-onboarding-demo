// The worker: a long-running process that polls one task queue and runs both
// workflow tasks (replaying onboarding.ts in a sandbox) and activity tasks
// (activities.ts). Workers are stateless and interchangeable: all durable state
// is in Temporal, so any pod can pick up any onboarding. The worker's default
// identity is "<pid>@<hostname>", and on EKS the hostname is the pod name, so
// the Temporal UI shows which pod ran each task.
import { NativeConnection, Worker } from "@temporalio/worker";
import path from "node:path";
import * as activities from "./activities";
import { connectionOptions, temporalConfig } from "./connection";
import { db } from "./fake-systems";
import { loadSecretsIntoEnv } from "./secrets";
import { TASK_QUEUE } from "./shared";

async function main() {
  await loadSecretsIntoEnv();
  const cfg = temporalConfig();
  await db().init(); // fail fast if Postgres is unreachable
  const connection = await NativeConnection.connect(connectionOptions(cfg));
  const worker = await Worker.create({
    connection,
    namespace: cfg.namespace,
    taskQueue: TASK_QUEUE,
    // Prebuilt in the container image (see Dockerfile); bundled on the fly on a laptop.
    ...(process.env.WORKFLOW_BUNDLE_DIR
      ? {
          workflowBundle: {
            codePath: path.join(
              process.env.WORKFLOW_BUNDLE_DIR,
              "workflows.js",
            ),
          },
        }
      : { workflowsPath: path.join(__dirname, "onboarding.ts") }),
    // Every exported function in activities.ts becomes an activity, by name.
    activities,
  });
  console.log(
    `Worker ${worker.options.identity} polling "${TASK_QUEUE}" on ${cfg.address}/${cfg.namespace}`,
  );
  // The SDK installs SIGINT/SIGTERM handlers itself: run() resolves once the worker has drained.
  await worker.run();
  await db().close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
