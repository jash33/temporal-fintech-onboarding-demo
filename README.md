# Northwind onboarding + KYC on Temporal

One workflow, `onboardingWorkflow`: **application submitted → KYC check → manual review → activate account**.
TypeScript SDK 1.28. The KYC vendor, review queue, account service and audit log are faked as tables in
one Postgres database (`src/fake-systems.ts`).

The demo runs in the cloud:

|                       | Temporal                          | Workers                         | Postgres       |
| --------------------- | --------------------------------- | ------------------------------- | -------------- |
| **Demo day (AWS)**    | Temporal Cloud namespace          | 2 pods on EKS (`infra/`, CDK)   | RDS            |
| **Fallback (laptop)** | the same Temporal Cloud namespace | `npm run fallback`              | docker compose |

The fallback reads the same Temporal Cloud settings from `.env` (see `.env.example` and `src/connection.ts`).

## What to look at (in this order)

| File                          | What it shows                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/onboarding.ts`           | The whole business process: retry policy, KYC check, reviewer Update + validator, review timer, status Query, Search Attribute. |
| `src/activities.ts`           | Every side effect, each idempotent: a vendor idempotency key, an account keyed on application ID, and audit rows keyed on run + activity ID. |
| `src/worker.ts`               | Worker setup. Its identity includes the pod name, so the Temporal UI shows which pod ran each task.            |
| `infra/lib/kyc-demo-stack.ts` | VPC, EKS, RDS, the worker image and Deployment, and IRSA access to two secrets.                                  |

---

## 1. Deploy to AWS (Temporal Cloud + EKS)

Prereqs: Node 22, a Temporal Cloud namespace with **API key** auth, Docker Desktop running (CDK builds the image),
`kubectl`, and AWS credentials. Roughly $6/day while it is up: EKS control plane, 2 × t4g.medium, 1 NAT gateway,
and a db.t4g.micro. Run `npm run destroy` in `infra/` when you're done.

```bash
npm install              # repo root, once: the cloud:* scripts run from here
cp .env.example .env     # then set TEMPORAL_NAMESPACE and CDK_ADMIN_PRINCIPAL_ARN (CDK_NODE_ARCH=x86_64 on an Intel Mac)

# 1. Store the Temporal Cloud API key in Secrets Manager (never in code or CloudFormation)
aws secretsmanager create-secret --name kyc-demo/temporal-api-key --secret-string '<your api key>'

# 2. Deploy (about 20 minutes, mostly EKS). Settings come from the repo-root .env.
cd infra && npm install
npx cdk bootstrap        # once per account/region, skip if already done
npm run deploy           # a -c flag still overrides .env, e.g. npm run deploy -- -c nodeArch=x86_64

# 3. Point kubectl at the cluster (the command is also a stack output)
aws eks update-kubeconfig --region us-east-1 --name kyc-onboarding-demo
npm run cloud:pods       # from the repo root: two kyc-worker pods, Running
```

- **The Temporal Cloud custom search attribute** `OnboardingStatus` (Keyword) must exist on the
  namespace. Add them in the Cloud UI when you manage the namespace, or with
  `temporal cloud namespace search-attribute create --namespace <ns>.<acct> --name OnboardingStatus --type Keyword`
  (needs the Temporal Cloud CLI extension).
- **`CDK_ADMIN_PRINCIPAL_ARN`** is what lets _your_ kubectl in. For an SSO user, use the role ARN
  (`arn:aws:iam::<acct>:role/<RoleName>`), not the `assumed-role/...` session ARN that `aws sts get-caller-identity` prints.
- **Intel Mac?** Set `CDK_NODE_ARCH=x86_64` so the image and nodes are amd64.

## 2. Demo script (~8 min, against the cloud)

One happy path and one failure path, as the kit asks.
The CLI runs _inside_ a worker pod (`npm run cloud:cli -- …` is `kubectl exec`), because RDS is private.
Keep the Temporal Cloud UI open on the namespace. Every application ID can be used once per namespace, so pick
a new prefix for every run.

The mock KYC vendor scores any name containing "Risky" at 72, which is over the review threshold of 40, so those
applications go to a human. Any other name scores 18 and is auto-approved.

**Act 1: happy path with a human in the loop (4 min)**

```bash
npm run cloud:cli -- start a-100 "Risky Rita"     # KYC risk 72 >= 40 -> AWAITING_REVIEW
npm run cloud:cli -- review a-100 approve amy "Docs verified"   # -> ACTIVE
npm run cloud:cli -- status a-100                 # Query: live state + audit trail
```

UI: filter on `OnboardingStatus = "AWAITING_REVIEW"` while a-100 waits, and point at its 2-day review timer.
No pod is holding it.

**Act 2: failure and recovery (3 min)**

```bash
npm run cloud:cli -- start a-102 "Risky Olivia"   # waits in review
npm run cloud:kill-pod && npm run cloud:pods      # Kubernetes replaces the pod
npm run cloud:cli -- review a-102 approve amy "Docs verified"
npm run cloud:cli -- status a-102                 # ACTIVE
```

UI: a-102's history. The tasks after the kill ran on the surviving pod, and no finished step ran again.

**Fallback if the cluster misbehaves.** Copy `.env.example` to `.env` and fill in the Temporal Cloud values ahead of time.
On the day, with Docker Desktop running, one command switches over: `npm run fallback` starts the local Postgres
(if it isn't up already), waits until it accepts connections, then starts the laptop worker. In a second terminal, use
`npm run cli:cloud-fallback -- start a-200 "Risky Rita"` in place of `npm run cloud:cli -- …`.
Same namespace and UI, with a laptop worker and local Postgres. Start new application IDs, because the RDS data isn't on your laptop.

## Design decisions baked into the code

- **One workflow per application, and the workflow ID is the application ID.** Double-submits are rejected by the server (`REJECT_DUPLICATE`, enforced for as long as the closed run is within the namespace retention period; one-account-per-application in Postgres backs it up after that).
- **Every activity retries with backoff until it succeeds.** An outage pauses onboarding instead of failing it, and if a pod dies mid-call the attempt is retried on another pod.
- **Every side effect is keyed.** Activities run at least once, so the KYC call sends an idempotency key, the account is keyed on application ID, and audit rows are keyed on run + activity ID.
- **Reviewer decisions are an Update with a validator, not a Signal.** The reviewer UI gets a synchronous accept or reject. Bad or duplicate decisions never reach history.
- **A timer models the review SLA directly.** No decision in 2 days expires the application. No cron job sweeps for stuck rows.
- **Audit uses two layers.** Temporal history is the operational record. The append-only `audit_log` table in Postgres is the long-retention compliance record, because Temporal Cloud keeps closed histories for at most 90 days.
- **No secrets in manifests.** Pods read the Temporal API key and the database credentials from Secrets Manager through an IAM role bound to their service account.
