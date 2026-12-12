#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { KycDemoStack } from '../lib/kyc-demo-stack';

const app = new cdk.App();
const ctx = (key: string) => app.node.tryGetContext(key) as string | undefined;

new KycDemoStack(app, 'KycOnboardingDemo', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' },
  description: 'Temporal KYC onboarding demo: workers on EKS, connected to Temporal Cloud, with RDS Postgres',
  // Namespace endpoint (Temporal's recommended one): <namespace>.<account>.tmprl.cloud:7233
  temporalAddress: ctx('temporalAddress') || `${ctx('temporalNamespace')}.tmprl.cloud:7233`,
  temporalNamespace: ctx('temporalNamespace')!,
  temporalApiKeySecretName: ctx('temporalApiKeySecretName')!,
  adminPrincipalArn: ctx('adminPrincipalArn') || undefined,
  nodeArch: ctx('nodeArch') === 'x86_64' ? 'x86_64' : 'arm64',
});
