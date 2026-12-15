# Northwind onboarding + KYC on Temporal

One workflow, `onboardingWorkflow`: **application submitted → KYC check (async vendor webhook) → manual review → activate account**.
TypeScript SDK 1.28. The KYC vendor, review queue and account service are faked as tables in
one Postgres database (`src/fake-systems.ts`).

The demo runs in the cloud:

|                       | Temporal                          | Workers                         | Postgres       |
| --------------------- | --------------------------------- | ------------------------------- | -------------- |
| **Demo day (AWS)**    | Temporal Cloud namespace          | 2 pods on EKS (`infra/`, CDK)   | RDS            |
| **Fallback (laptop)** | the same Temporal Cloud namespace | `npm run fallback`              | docker compose |

The demo app (a web page plus a small Hono server, `npm run app`) always runs on the laptop. It talks only to
Temporal Cloud, never to Postgres, so it works the same whichever workers are up. It and the fallback worker read the
Temporal Cloud settings from `.env` (see `.env.example` and `src/connection.ts`).

## What to look at (in this order)

| File                          | What it shows                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/onboarding.ts`           | The whole business process: retry policy, KYC check, reviewer Update + validator, review timer, status Query, Search Attribute. |
| `src/activities.ts`           | Every side effect, each idempotent: a vendor idempotency key, a review-queue row and an account keyed on application ID. |
| `src/worker.ts`               | Worker setup. Its identity includes the pod name, so the Temporal UI shows which pod ran each task.            |
| `src/server.ts`               | The demo app's backend: the Temporal Client. Start, reviewer Update, status Query, and a visibility list.     |
| `ui/main.ts`                  | The demo page: applicant form, reviewer queue with Approve/Reject, live status. Polls the server every second. |
| `infra/lib/kyc-demo-stack.ts` | VPC, EKS, RDS, the worker image and Deployment, and IRSA access to two secrets.                                  |

---

## 1. Deploy to AWS (Temporal Cloud + EKS)

Prereqs: Node 22, a Temporal Cloud namespace with **API key** auth, Docker Desktop running (CDK builds the image),
`kubectl`, and AWS credentials. Roughly $6/day while it is up: EKS control plane, 2 × t4g.medium, 1 NAT gateway,
and a db.t4g.micro. Run `npm run destroy` in `infra/` when you're done.

```bash
npm install              # repo root, once: the cloud:* scripts and the demo app run from here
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

Before you start, put `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` and `TEMPORAL_API_KEY` in `.env`, then run the demo app
on the laptop and open http://localhost:3000:

```bash
npm run app              # builds the page (Vite), then starts the Hono server on port 3000
```

Keep the Temporal Cloud UI open beside it (the "Ops view" link in the page header). The page has three parts:

- **Submit applications** has a slider for 1 to 10 and a **Submit batch** button: it starts one workflow per application, with names from Faker and generated IDs.
  **Submit same batch again** resends the same IDs, and Temporal ignores every one as a duplicate.
- **Status** shows the selected application, read with the `getState` Query once a second.
- **Approval queue (last hour)** lists onboardings from Temporal's visibility store, with their `OnboardingStatus`.
  Rows waiting on the vendor (`KYC_CHECKING`) get a **Trigger webhook response from vendor** button, which plays the KYC vendor's webhook:
  the server sends the `kycCompleted` Signal with the result. Rows that are `AWAITING_REVIEW` get Approve and Reject buttons, which send the `submitReview` Update with the
  decision. Click any row to show its status.

The KYC check is asynchronous, as with real vendors: the workflow submits it, then waits (for hours, in real life) until
the vendor's webhook arrives. Application IDs end in a random hex character. The mock vendor scores an ID ending in
0, 9, a or b (about 1 in 4) at 72, over the review threshold of 40, so it goes to a human. Every other ID scores 18 and
is auto-approved.

**Act 1: happy path with a human in the loop (4 min)**

1. Submit a batch of 4. Every application goes to `KYC_CHECKING`: each check is submitted and its workflow waits for the vendor.
2. Click **Submit same batch again**: "duplicates ignored". The workflow ID is the application ID.
3. Click **Trigger webhook response from vendor** on each row. About 1 in 4 goes to `AWAITING_REVIEW` with risk 72;
   the rest are auto-approved and go to `ACTIVE`. (If none is flagged, submit another batch.)
4. UI: filter on `OnboardingStatus = "AWAITING_REVIEW"` and point at the 2-day review timer. No worker is holding it.
5. Click **Approve**. The page shows "Recorded APPROVE for …", and status moves to `ACTIVE` with the audit trail.

**Act 2: failure and recovery (3 min)**

1. Submit a batch of 10. They all wait on the KYC vendor.
2. In a terminal: `npm run cloud:kill-pod && npm run cloud:pods`. Kubernetes replaces the pod.
3. Right away, click **Trigger webhook response from vendor** on several rows. The webhooks are accepted even while a
   pod is down, because a Signal is stored durably by Temporal, not by a worker. They carry on to `ACTIVE` or review.
4. UI: one of their histories. The tasks after the kill ran on the surviving pod, and no finished step ran again.

**Fallback if the cluster misbehaves.** Copy `.env.example` to `.env` and fill in the Temporal Cloud values ahead of time.
On the day, with Docker Desktop running, one command switches over: `npm run fallback` starts the local Postgres
(if it isn't up already), waits until it accepts connections, then starts the laptop worker. Keep `npm run app` running
in a second terminal: the page doesn't change, because it only talks to Temporal Cloud. Same namespace and UI, with a
laptop worker and local Postgres.

## Design decisions baked into the code

- **One workflow per application, and the workflow ID is the application ID.** Double-submits are rejected by the server (`REJECT_DUPLICATE`, enforced for as long as the closed run is within the namespace retention period; one-account-per-application in Postgres backs it up after that).
- **Every activity retries with backoff until it succeeds.** An outage pauses onboarding instead of failing it, and if a pod dies mid-call the attempt is retried on another pod.
- **Every side effect is keyed.** Activities run at least once, so the KYC call sends an idempotency key and the review-queue row and account are keyed on application ID.
- **The KYC vendor's webhook is a Signal.** The webhook receiver only needs Temporal to accept the result durably and return 200, even if every worker is down. A duplicate webhook is ignored (first result wins).
- **Reviewer decisions are an Update with a validator, not a Signal.** The reviewer UI gets a synchronous accept or reject. Bad or duplicate decisions never reach history.
- **A timer models the review SLA directly.** No decision in 2 days expires the application. No cron job sweeps for stuck rows.
- **No status table.** Status lives in the workflow: the `getState` Query serves it live, the `OnboardingStatus` Search Attribute indexes it, and the workflow history is the audit record. Temporal Cloud keeps closed histories for at most 90 days, so long-term compliance retention comes from [Workflow History Export](https://docs.temporal.io/cloud/export) to S3, not from code.
- **No secrets in manifests.** Pods read the Temporal API key and the database credentials from Secrets Manager through an IAM role bound to their service account.
