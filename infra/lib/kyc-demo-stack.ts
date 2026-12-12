// The demo's cloud footprint, kept deliberately small:
//
//   Temporal Cloud (managed)  <--TLS + API key--  EKS: Deployment "kyc-worker" (2 pods)
//                                                   |
//                                                   +--> RDS Postgres (the fake Northwind systems)
//
// Secrets never appear in manifests or CloudFormation: pods read them from
// Secrets Manager at startup, using an IAM role bound to their service account.
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { DockerImageAsset, Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as eks from 'aws-cdk-lib/aws-eks-v2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { KubectlV35Layer } from '@aws-cdk/lambda-layer-kubectl-v35';
import { Construct } from 'constructs';
import path from 'node:path';

export interface KycDemoStackProps extends cdk.StackProps {
  temporalAddress: string; // e.g. kyc-demo.a1b2c.tmprl.cloud:7233
  temporalNamespace: string; // e.g. kyc-demo.a1b2c
  temporalApiKeySecretName: string; // created by hand: aws secretsmanager create-secret ...
  adminPrincipalArn?: string; // your IAM user/role, so kubectl works from your laptop
  nodeArch: 'arm64' | 'x86_64';
}

const K8S_NAMESPACE = 'kyc';
const APP = 'kyc-worker';

export class KycDemoStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: KycDemoStackProps) {
    super(scope, id, props);
    if (props.temporalNamespace.startsWith('REPLACE_ME')) {
      throw new Error('Set the temporalNamespace context: cdk deploy -c temporalNamespace=<ns>.<account>');
    }
    const arm = props.nodeArch === 'arm64';

    // ---- Network: 2 AZs, one NAT so nodes reach Temporal Cloud and ECR -------
    const vpc = new ec2.Vpc(this, 'Vpc', { maxAzs: 2, natGateways: 1 });

    // ---- EKS: small managed node group -------------------------------------
    const cluster = new eks.Cluster(this, 'Cluster', {
      clusterName: 'kyc-onboarding-demo',
      version: eks.KubernetesVersion.V1_35,
      vpc,
      defaultCapacityType: eks.DefaultCapacityType.NODEGROUP,
      defaultCapacity: 0,
      kubectlProviderOptions: { kubectlLayer: new KubectlV35Layer(this, 'Kubectl') },
    });
    // The default node group uses AL2 AMIs, which EKS rejects above Kubernetes 1.32.
    cluster.addNodegroupCapacity('Workers', {
      instanceTypes: [new ec2.InstanceType(arm ? 't4g.medium' : 't3.medium')],
      amiType: arm ? eks.NodegroupAmiType.AL2023_ARM_64_STANDARD : eks.NodegroupAmiType.AL2023_X86_64_STANDARD,
      minSize: 2,
      desiredSize: 2,
      maxSize: 2,
    });
    if (props.adminPrincipalArn) {
      cluster.grantAccess('Admin', props.adminPrincipalArn, [
        eks.AccessPolicy.fromAccessPolicyName('AmazonEKSClusterAdminPolicy', {
          accessScopeType: eks.AccessScopeType.CLUSTER,
        }),
      ]);
    }

    // ---- RDS Postgres: stands in for Northwind's Postgres and fake services --
    const db = new rds.DatabaseInstance(this, 'Postgres', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: new ec2.InstanceType(arm ? 't4g.micro' : 't3.micro'),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      credentials: rds.Credentials.fromGeneratedSecret('northwind'),
      databaseName: 'northwind',
      allocatedStorage: 20,
      storageEncrypted: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // demo data only
      deletionProtection: false,
    });
    db.connections.allowDefaultPortFrom(cluster.clusterSecurityGroup, 'EKS nodes');

    // ---- Worker image, built from the repo root ------------------------------
    const image = new DockerImageAsset(this, 'WorkerImage', {
      directory: path.join(__dirname, '..', '..'),
      platform: arm ? Platform.LINUX_ARM64 : Platform.LINUX_AMD64,
    });

    // ---- Kubernetes objects --------------------------------------------------
    const ns = cluster.addManifest('Namespace', {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: K8S_NAMESPACE },
    });

    // IAM role for the pods (IRSA): read exactly two secrets, nothing else.
    const sa = cluster.addServiceAccount('WorkerServiceAccount', { name: APP, namespace: K8S_NAMESPACE });
    sa.node.addDependency(ns);
    const apiKey = secretsmanager.Secret.fromSecretNameV2(this, 'TemporalApiKey', props.temporalApiKeySecretName);
    apiKey.grantRead(sa);
    db.secret!.grantRead(sa);

    const deployment = cluster.addManifest('WorkerDeployment', {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: APP, namespace: K8S_NAMESPACE, labels: { app: APP } },
      spec: {
        replicas: 2,
        selector: { matchLabels: { app: APP } },
        template: {
          metadata: { labels: { app: APP } },
          spec: {
            serviceAccountName: APP,
            // Kubernetes sends SIGTERM; the worker stops polling and finishes in-flight tasks.
            terminationGracePeriodSeconds: 30,
            containers: [
              {
                name: 'worker',
                image: image.imageUri,
                env: [
                  { name: 'AWS_REGION', value: this.region },
                  { name: 'TEMPORAL_ADDRESS', value: props.temporalAddress },
                  { name: 'TEMPORAL_NAMESPACE', value: props.temporalNamespace },
                  { name: 'TEMPORAL_API_KEY_SECRET', value: props.temporalApiKeySecretName },
                  { name: 'DATABASE_SECRET', value: db.secret!.secretArn },
                  // Flip to "false" with kubectl set env to "deploy" the policy change.
                  { name: 'PRE_POLICY_CHANGE', value: 'true' },
                ],
                resources: { requests: { cpu: '250m', memory: '384Mi' }, limits: { memory: '768Mi' } },
              },
            ],
          },
        },
      },
    });
    deployment.node.addDependency(sa);

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'KubeconfigCommand', {
      value: `aws eks update-kubeconfig --region ${this.region} --name ${cluster.clusterName}`,
    });
    new cdk.CfnOutput(this, 'DatabaseSecretArn', { value: db.secret!.secretArn });
  }
}
