# Northwind onboarding + KYC on Temporal

One workflow, `onboardingWorkflow`: **application submitted → KYC checks → manual review → activate account**.
TypeScript SDK 1.28. The KYC vendor, document store, review queue and account service are faked as tables in
one Postgres database (`src/fake-systems.ts`).

The same code runs two ways:

| | Temporal | Workers | Postgres |
|---|---|---|---|
| **Local dev** | `temporal server start-dev` on localhost:7233 | `npm run worker` in a terminal | docker compose |
| **Demo day (AWS)** | Temporal Cloud namespace | 2 pods on EKS (`infra/`, CDK) | RDS |

The only difference is configuration: `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` and an API key (`src/connection.ts`).

## What to look at (in this order)

| File | What it shows |
|---|---|
| `src/onboarding.ts` | The whole business process. Retry policy per dependency, durable review timers, reviewer Update + validator, status Query, Search Attributes, the policy-change patch. |
| `src/activities.ts` | Every side effect, each idempotent: `ON CONFLICT DO NOTHING`, a vendor idempotency key, an account keyed on application ID, and audit rows keyed on run + activity ID. |
| `src/worker.ts` | Worker setup. Its identity is the pod name, so the Temporal UI shows which pod ran each task. |
| `infra/lib/kyc-demo-stack.ts` | VPC, EKS, RDS, the worker image and Deployment, and IRSA access to two secrets. |
| `test/onboarding.test.ts` | 9 end-to-end tests against a real dev server, including a replay test that catches an unsafe deploy. |

---

## 1. Local development (VS Code)

Prereqs: Node 22, Docker Desktop, the Temporal CLI (`brew install temporal`).

```bash
npm install
npm run db          # Postgres in docker
npm run server      # terminal 1: Temporal dev server, UI at http://localhost:8233
npm run worker      # terminal 2: the worker (restart it to pick up code changes)
npm run cli -- start a-100 "Risky Rita"   # terminal 3: drive it
npm test            # 9 end-to-end tests (needs `npm run db`)
```

## 2. Deploy to AWS (Temporal Cloud + EKS)

Prereqs: a Temporal Cloud namespace with **API key** auth, Docker Desktop running (CDK builds the image),
`kubectl`, and AWS credentials. Roughly $6/day while it is up: EKS control plane, 2 × t4g.medium, 1 NAT gateway,
and a db.t4g.micro. Run `npm run destroy` in `infra/` when you're done.

```bash
# 1. Store the Temporal Cloud API key in Secrets Manager (never in code or CloudFormation)
aws secretsmanager create-secret --name kyc-demo/temporal-api-key --secret-string '<your api key>'

# 2. Deploy (about 20 minutes, mostly EKS)
cd infra && npm install
npx cdk bootstrap        # once per account/region, skip if already done
npx cdk deploy \
  -c temporalNamespace=<namespace>.<account-id> \
  -c adminPrincipalArn=<your IAM user or role ARN>

# 3. Point kubectl at the cluster (the command is also a stack output)
aws eks update-kubeconfig --region us-east-1 --name kyc-onboarding-demo
npm run cloud:pods       # from the repo root: two kyc-worker pods, Running
```

* **The Temporal Cloud custom search attributes** `OnboardingStatus` and `PolicyVersion` (Keyword) must exist on the
  namespace. Add them in the Cloud UI when you manage the namespace, or with
  `temporal cloud namespace search-attribute create --namespace <ns>.<acct> --name OnboardingStatus --type Keyword`
  (needs the Temporal Cloud CLI extension).
* **`adminPrincipalArn`** is what lets *your* kubectl in. For an SSO user, use the role ARN
  (`arn:aws:iam::<acct>:role/<RoleName>`), not the `assumed-role/...` session ARN that `aws sts get-caller-identity` prints.
* **Intel Mac?** Add `-c nodeArch=x86_64` so the image and nodes are amd64.
* **Pods start on the pre-policy-change code** (`PRE_POLICY_CHANGE=true`), ready for act 3 below.

## 3. Demo script (~8 min, against the cloud)

The CLI runs *inside* a worker pod (`npm run cloud:cli -- …` is `kubectl exec`), because RDS is private.
Keep the Temporal Cloud UI open on the namespace.

**Act 1: happy path + human in the loop (3 min)**
```bash
npm run cloud:cli -- start a-100 "Risky Rita"     # risk 72 >= 40 -> manual review
npm run cloud:cli -- start a-100 "Risky Rita"     # duplicate submit -> ignored
npm run cloud:cli -- start a-101 "Larry Low"      # risk 18 -> auto-approved, ACTIVE
npm run cloud:cli -- list AWAITING_REVIEW         # operator view (Search Attributes)
npm run cloud:cli -- status a-100                 # Query: live state + audit trail
```
UI: open `onboarding-a-100`. It is waiting on a durable timer, and no pod is holding it.

**Act 2: failure and recovery (2 min). Pick one or both.**
```bash
# Kill a worker pod mid-onboarding
npm run cloud:cli -- vendor down                   # makes KYC retry, so the run is mid-flight
npm run cloud:cli -- start a-102 "Olivia Outage"
npm run cloud:kill-pod && npm run cloud:pods      # Kubernetes replaces the pod
npm run cloud:cli -- vendor up                     # next retry succeeds on whichever pod is alive
npm run cloud:cli -- status a-102
```
UI: in a-102's history, the activity attempts show different worker identities (pod names), with no lost progress.

**Act 3: the policy change lands while a-100 is in review (3 min)**
```bash
npm run cloud:deploy-policy-change                # rolling update: new pods run the new code
npm run cloud:cli -- review a-100 approve "" "ok"           # validator rejects: reviewerId required
npm run cloud:cli -- review a-100 approve amy "Docs verified"
npm run cloud:cli -- status a-100                 # ENHANCED_DUE_DILIGENCE ran before activation
npm run cloud:cli -- policy 2026-12-v2 30         # threshold change = data, no deploy
```
UI: the `core_patch` marker in a-100's history is where the new code took over.
Reset for the next rehearsal with `npm run cloud:reset-policy-change`, and use new application IDs.

**Fallback if the cluster misbehaves.** Copy `.env.example` to `.env`, fill in the Temporal Cloud values, then run
`npm run db`, `npm run worker:cloud-fallback` and `npm run cli:cloud-fallback -- start a-200 "Risky Rita"`.
Same namespace and UI, with a laptop worker and local Postgres. Start new application IDs, because the RDS data isn't on your laptop.

## Design decisions baked into the code

* **One workflow per application, and the workflow ID is the application ID.** Double-submits are rejected by the server (`REJECT_DUPLICATE`).
* **Retries are set per dependency, not globally.** Internal systems retry until they're back. The KYC vendor retries with backoff for a bounded window (6 h by default), then the application goes to a human instead of failing. Missing documents is a non-retryable business error.
* **Reviewer decisions are an Update with a validator, not a Signal.** The reviewer UI gets a synchronous accept or reject. Bad or duplicate decisions never reach history.
* **Timers model the SLA directly.** No decision in 2 days escalates the review, and no decision 5 days after that expires the application. No cron job sweeps for stuck rows.
* **Audit uses two layers.** Temporal history is the operational record. The append-only `audit_log` table in Postgres is the long-retention compliance record, because Temporal Cloud keeps closed histories for at most 90 days.
* **Policy values are data, and policy steps are code.** Thresholds are loaded at decision time and stamped with a policy version. A new step ships behind `patched()`, and a replay test in CI proves it is safe.
* **No secrets in manifests.** Pods read the Temporal API key and the database credentials from Secrets Manager through an IAM role bound to their service account.
