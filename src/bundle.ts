// Prebuilds the workflow bundles for the container image, so pods start fast
// and run exactly the code that was reviewed. Run by the Dockerfile.
import { bundleWorkflowCode } from '@temporalio/worker';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function main() {
  const out = process.argv[2] ?? 'dist';
  await mkdir(out, { recursive: true });
  for (const [name, file] of [
    ['workflows', 'workflows.ts'],
    ['workflows-pre-policy-change', 'workflows-pre-policy-change.ts'],
  ]) {
    const { code } = await bundleWorkflowCode({ workflowsPath: path.join(__dirname, file) });
    await writeFile(path.join(out, `${name}.js`), code);
    console.log(path.join(out, `${name}.js`));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
