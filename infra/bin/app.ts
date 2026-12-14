#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { KycDemoStack } from '../lib/kyc-demo-stack';

// Settings come from the repo-root .env (gitignored), so `npm run deploy` needs no flags.
// A -c flag on the command line still wins, e.g. `npm run deploy -- -c nodeArch=x86_64`.
const envFile = path.join(__dirname, '..', '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const app = new cdk.App();
const fromEnv: Record<string, string | undefined> = {
  temporalAddress: process.env.TEMPORAL_ADDRESS,
  temporalNamespace: process.env.TEMPORAL_NAMESPACE,
  adminPrincipalArn: process.env.CDK_ADMIN_PRINCIPAL_ARN,
  nodeArch: process.env.CDK_NODE_ARCH,
};
const ctx = (key: string) => (app.node.tryGetContext(key) as string | undefined) || fromEnv[key] || undefined;

const temporalNamespace = ctx('temporalNamespace');
if (!temporalNamespace) {
  throw new Error('Set TEMPORAL_NAMESPACE in the repo-root .env (see .env.example), or pass -c temporalNamespace=<ns>.<acct>.');
}

new KycDemoStack(app, 'KycOnboardingDemo', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' },
  description: 'Temporal KYC onboarding demo: workers on EKS, connected to Temporal Cloud, with RDS Postgres',
  // Namespace endpoint (Temporal's recommended one): <namespace>.<account>.tmprl.cloud:7233
  temporalAddress: ctx('temporalAddress') || `${temporalNamespace}.tmprl.cloud:7233`,
  temporalNamespace,
  temporalApiKeySecretName: ctx('temporalApiKeySecretName')!,
  adminPrincipalArn: ctx('adminPrincipalArn'),
  nodeArch: ctx('nodeArch') === 'x86_64' ? 'x86_64' : 'arm64',
});
