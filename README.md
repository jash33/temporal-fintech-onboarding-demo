# Northwind onboarding + KYC on Temporal

One workflow, `onboardingWorkflow`: **application submitted → KYC checks → manual review → activate account**.
TypeScript SDK 1.28. The KYC vendor, document store, review queue and account service are faked as tables in
one Postgres database (`src/fake-systems.ts`).

The demo runs in the cloud:

|                       | Temporal                          | Workers                         | Postgres       |
| --------------------- | --------------------------------- | ------------------------------- | -------------- |
| **Demo day (AWS)**    | Temporal Cloud namespace          | 2 pods on EKS (`infra/`, CDK)   | RDS            |
| **Fallback (laptop)** | the same Temporal Cloud namespace | `npm run fallback`              | docker compose |

The fallback reads the same Temporal Cloud settings from `.env` (see `.env.example` and `src/connection.ts`).

## What to look at (in this order)

| File                          | What it shows                                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/onboarding.ts`           | The whole business process. Retry policy per dependency, durable review timers, reviewer Update + validator, status Query, Search Attributes, the policy-change patch. |
| `src/activities.ts`           | Every side effect, each idempotent: `ON CONFLICT DO NOTHING`, a vendor idempotency key, an account keyed on application ID, and audit rows keyed on run + activity ID. |
| `src/worker.ts`               | Worker setup. Its identity is the pod name, so the Temporal UI shows which pod ran each task.                                                                          |
| `infra/lib/kyc-demo-stack.ts` | VPC, EKS, RDS, the worker image and Deployment, and IRSA access to two secrets.                                                                                        |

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

- **The Temporal Cloud custom search attributes** `OnboardingStatus` and `PolicyVersion` (Keyword) must exist on the
  namespace. Add them in the Cloud UI when you manage the namespace, or with
  `temporal cloud namespace search-attribute create --namespace <ns>.<acct> --name OnboardingStatus --type Keyword`
  (needs the Temporal Cloud CLI extension).
- **`CDK_ADMIN_PRINCIPAL_ARN`** is what lets _your_ kubectl in. For an SSO user, use the role ARN
  (`arn:aws:iam::<acct>:role/<RoleName>`), not the `assumed-role/...` session ARN that `aws sts get-caller-identity` prints.
- **Intel Mac?** Set `CDK_NODE_ARCH=x86_64` so the image and nodes are amd64.
- **Pods start on the pre-policy-change code** (`PRE_POLICY_CHANGE=true`), ready for act 3 below.

## 2. Demo script (~8 min, against the cloud)

One happy path and one failure path, then the policy change held back for the panel's follow-up.
The CLI runs _inside_ a worker pod (`npm run cloud:cli -- …` is `kubectl exec`), because RDS is private.
Keep the Temporal Cloud UI open on the namespace.

The KYC vendor is **asynchronous**, like real ones (Onfido, Sumsub, Persona): the workflow creates a check,
then waits durably for the vendor's "check completed" webhook, fetches the result, and polls once if the
webhook never comes. In the demo you play the vendor: `vendor webhook <id>` finishes the check and calls
the webhook. You can also send it from the Temporal UI: **Send Signal** `kycCompleted` with
`{"checkId": "kyc_…"}` (the check ID is in the workflow's history). The mock vendor finishes a check
on its own after 5 seconds (`VENDOR_PROCESSING_SECONDS`), so a UI webhook works on its own.

**Act 1: happy path with a human in the loop (4 min)**

```bash
npm run cloud:cli -- start a-100 "Risky Rita"     # KYC_PENDING: check created, waiting on the vendor
npm run cloud:cli -- start a-103 "Risky Ravi"     # leave this one in review for the follow-up
npm run cloud:cli -- vendor webhook a-100         # vendor calls back: risk 72 >= 40 -> AWAITING_REVIEW
npm run cloud:cli -- vendor webhook a-103
npm run cloud:cli -- review a-100 approve "" "ok"             # validator rejects: reviewerId required
npm run cloud:cli -- review a-100 approve amy "Docs verified" # -> ACTIVE
npm run cloud:cli -- status a-100                 # Query: live state + audit trail
```

UI: a-100 waiting on the vendor, then on the reviewer. No pod is holding it either time.

**Act 2: failure and recovery (3 min)**

```bash
npm run cloud:cli -- vendor down                   # vendor API returns 503s
npm run cloud:cli -- start a-102 "Olivia Outage"  # creating the check retries with backoff
npm run cloud:kill-pod && npm run cloud:pods      # Kubernetes replaces the pod
npm run cloud:cli -- vendor up                     # next retry creates the check on whichever pod is alive
npm run cloud:cli -- vendor webhook a-102
npm run cloud:cli -- status a-102
```

UI: a-102's retries and the vendor's error, then completion after the pod died. Nothing lost, nothing run twice.

**Held for the follow-up: the policy change lands while a-103 is in review (2 min)**

```bash
npm run cloud:deploy-policy-change                # rolling update: new pods run the new code
npm run cloud:cli -- review a-103 approve amy "Docs verified"
npm run cloud:cli -- status a-103                 # ENHANCED_DUE_DILIGENCE ran before activation
```

UI: the `core_patch` marker in a-103's history is where the new code took over.

**Extra, if asked "what if the webhook never arrives?"** `start a-104 "Larry Lost" --fast`, then
`vendor webhook a-104 --lost`. After its 1-minute deadline the workflow asks the vendor directly and carries on.

Reset for the next rehearsal with `npm run cloud:reset-policy-change`, and use new application IDs.

**Fallback if the cluster misbehaves.** Copy `.env.example` to `.env` and fill in the Temporal Cloud values ahead of time.
On the day, with Docker Desktop running, one command switches over: `npm run fallback` starts the local Postgres
(if it isn't up already), waits until it accepts connections, then starts the laptop worker. In a second terminal, use
`npm run cli:cloud-fallback -- start a-200 "Risky Rita"` in place of `npm run cloud:cli -- …`.
Same namespace and UI, with a laptop worker and local Postgres. Start new application IDs, because the RDS data isn't on your laptop.

## Design decisions baked into the code

- **One workflow per application, and the workflow ID is the application ID.** Double-submits are rejected by the server (`REJECT_DUPLICATE`, enforced for as long as the closed run is within the namespace retention period; one-account-per-application in Postgres backs it up after that).
- **Retries are set per dependency, not globally.** Internal systems retry until they're back. Calls to the KYC vendor's API retry with backoff for a bounded window (6 h by default), then the application goes to a human instead of failing. Missing documents is a non-retryable business error.
- **The KYC vendor is asynchronous.** Create the check (idempotency key `workflowId:kyc`), then wait durably for its webhook, which arrives as a Signal: Temporal stores it even if every worker is down. Fetch the result from the vendor API; if no webhook within 24 h, poll once, then hand to a human.
- **Reviewer decisions are an Update with a validator, not a Signal.** The reviewer UI gets a synchronous accept or reject. Bad or duplicate decisions never reach history.
- **Timers model the SLA directly.** No decision in 2 days escalates the review, and no decision 5 days after that expires the application. No cron job sweeps for stuck rows.
- **Audit uses two layers.** Temporal history is the operational record. The append-only `audit_log` table in Postgres is the long-retention compliance record, because Temporal Cloud keeps closed histories for at most 90 days.
- **Policy values are data, and policy steps are code.** Thresholds are loaded at decision time and stamped with a policy version. A new step ships behind `patched()`, so runs that already passed that point replay the old path.
- **No secrets in manifests.** Pods read the Temporal API key and the database credentials from Secrets Manager through an IAM role bound to their service account.
