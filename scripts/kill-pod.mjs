// Force-kills one worker pod so Kubernetes replaces it mid-onboarding.
// A Node script rather than shell $(...) so `npm run cloud:kill-pod` works in PowerShell/cmd too.
import { execFileSync } from 'node:child_process';

const kubectl = (...args) => execFileSync('kubectl', ['-n', 'kyc', ...args], { encoding: 'utf8' }).trim();
const pods = kubectl('get', 'pods', '-l', 'app=kyc-worker', '-o', 'name').split(/\s+/).filter(Boolean);
if (pods.length === 0) throw new Error('No kyc-worker pods found. Is kubectl pointed at the cluster?');
console.log(`Killing ${pods[0]}`);
console.log(kubectl('delete', pods[0], '--grace-period=0', '--force'));
