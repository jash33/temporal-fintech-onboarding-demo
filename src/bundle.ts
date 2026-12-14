// Prebuilds the workflow bundle for the container image, so pods start fast
// and run exactly the code that was reviewed. Run by the Dockerfile.
import { bundleWorkflowCode } from '@temporalio/worker';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function main() {
  const out = process.argv[2] ?? 'dist';
  await mkdir(out, { recursive: true });
  const { code } = await bundleWorkflowCode({ workflowsPath: path.join(__dirname, 'onboarding.ts') });
  await writeFile(path.join(out, 'workflows.js'), code);
  console.log(path.join(out, 'workflows.js'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
