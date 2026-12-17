# Northwind onboarding + KYC on Temporal

One workflow, `onboardingWorkflow`: **application submitted → KYC check (vendor call) → manual review → activate account**.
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
| `src/onboarding.ts`           | The whole business process: retry policy, KYC check, reviewer Update + validator, review timer, status Query, Search Attribute, and the Query/Update/Signal definitions the server and KYC activity import. |
| `src/activities.ts`           | Every side effect, each idempotent: a KYC call that heartbeats and sends an idempotency key, a review-queue row and an account keyed on application ID. |
| `src/worker.ts`               | Worker setup. Its identity includes the pod name, so the Temporal UI shows which pod ran each task.            |
| `src/server.ts`               | The demo app's backend: the Temporal Client. Start, reviewer Update, status Query, and a visibility list.     |
| `ui/main.ts`                  | The demo page: Generate Application, reviewer queue with Approve/Reject, live status. Polls the server every second. |
| `src/kill-pod.ts`             | `npm run cloud:kill-pod`: asks Temporal which pod is running a KYC check and force-deletes that pod.           |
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
- **Synth output lives outside the repo.** `infra/cdk.json` sets `"output": "../../cdk-out"`, so CDK writes its assets
  to a `cdk-out` folder next to the repo instead of `infra/cdk.out`. Inside the repo, VS Code's file watcher holds
  the asset folders open on Windows and `cdk deploy` fails with `EPERM: operation not permitted, rename ...asset.<hash>.tmp`.
  Safe to delete that folder any time.
- **Intel Mac?** Set `CDK_NODE_ARCH=x86_64` so the image and nodes are amd64.

## 2. Demo script (~8 min, against the cloud)

One happy path and one failure path, as the kit asks.

Before you start, put `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` and `TEMPORAL_API_KEY` in `.env`, then run the demo app
on the laptop and open http://localhost:3000:

```bash
npm run app              # builds the page (Vite), then starts the Hono server on port 3000
```

Keep the Temporal Cloud UI open beside it (the "Ops view" link in the page header). The page has three parts:

- **Generate Application** has a **Generate** button. Each click starts one workflow, with a name from Faker and a generated ID. Click it as often as you like.
- **Details** shows the selected application, read with the `getState` Query once a second.
- **Submitted Applications (last hour)** lists onboardings from Temporal's visibility store, with their `OnboardingStatus`.
  Rows in `KYC_CHECKING` get a **Simulate KYC response** button, which tells the mock vendor to answer.
  Rows that are `AWAITING_REVIEW` get Approve and Reject buttons, which send the `submitReview` Update with the
  decision. Click any row to show its status.

The KYC check is one activity, `runKycCheck`. It submits the check to the mock vendor with the idempotency key
`onboarding-<application ID>:kyc`, then long-polls the vendor once a second for the answer, because this vendor has no
webhook. The vendor returns a random risk score, which the reviewer sees. Every application then goes to manual
review: there is no auto-approval.

Holding a worker on that poll is what heartbeating Activities are for: it heartbeats every second against a 3-second
heartbeat timeout, so a dead pod is noticed in three seconds (start-to-close is 10 minutes per attempt). The whole
check, retries included, is capped by `scheduleToCloseTimeout: KYC_SLA` (3 days). If the vendor never answers, the
application goes to a human reviewer rather than being rejected or chased forever.

The mock vendor is the `kyc_requests` table: one check per key, with a count of every request it receives and a
`risk_score` that starts empty. The button plays the vendor finishing the check: the server sends the
`kycVendorResponded` Signal, whose handler runs the demo-only `simulateVendorAnswer` activity to write the score the
real vendor would have written. `runKycCheck`'s poll then finds it and returns. (The page's server can reach Temporal
Cloud but not the private database, so the button goes through Temporal and the write happens on a worker.)

**Act 1: the happy path, one application through all four steps (4 min)**

1. Click **Generate**. One workflow starts, with the application ID as its workflow ID. It goes to `KYC_CHECKING` and
   waits on the vendor.
2. Click **Simulate KYC response**. The risk score lands in the audit trail and it goes to `AWAITING_REVIEW`.
3. UI: filter on `OnboardingStatus = "AWAITING_REVIEW"`, open the run and point at the 2-day review timer. No worker
   is holding it. (Say the other outcome in one line: no decision in 2 days expires the application.)
4. Click **Approve**. The page shows "Recorded APPROVE for …", and status moves to `ACTIVE`.
5. Show the audit trail on the page, then the event history in the UI.

**Act 2: a pod dies in the middle of the KYC call (3 min)**

This is the "crash between doing the work and recording it" case: the vendor has the request, but the worker dies
before it can record the answer.

1. Click **Generate**. It is in `KYC_CHECKING`, and the vendor call stays open until you click the button.
   Take your time.
2. UI: open the workflow. Under Pending Activities, `runKycCheck` is on attempt 1; its last worker identity
   (`pid@pod`) names the pod that is mid-call.
3. In a terminal: `npm run cloud:kill-pod && npm run cloud:pods`. The script asks Temporal for the pending KYC
   activity's last worker identity (the newest application in `KYC_CHECKING`, or pass an application ID) and
   force-deletes that pod with `--grace-period=0`. Kubernetes replaces the pod.
4. UI: a few seconds later the pending activity shows attempt 2 with a different worker identity, the other pod.
   Nobody wrote retry code.
5. Click **Simulate KYC response**. The audit line on the page reads "Answered on attempt 2 (…); the vendor got 2
   requests with one key and ran 1 check". The retry sent the same key, so the vendor ran one check and bills once.
6. It goes to `AWAITING_REVIEW` like any other application. Click **Approve**: `ACTIVE`. After recovery it is the
   happy path again.
7. UI: the history shows one completed KYC activity, then the rest of the run on the surviving pod.

**Fallback if the cluster misbehaves.** Copy `.env.example` to `.env` and fill in the Temporal Cloud values ahead of time.
On the day, with Docker Desktop running, one command switches over: `npm run fallback` starts the local Postgres
(if it isn't up already), waits until it accepts connections, then starts the laptop worker. Keep `npm run app` running
in a second terminal: the page doesn't change, because it only talks to Temporal Cloud. Same namespace and UI, with a
laptop worker and local Postgres.

## Design decisions baked into the code

- **One workflow per application, and the workflow ID is the application ID.** Double-submits are rejected by the server (`REJECT_DUPLICATE`, enforced for as long as the closed run is within the namespace retention period; one-account-per-application in Postgres backs it up after that).
- **Every activity retries with backoff until it succeeds.** An outage pauses onboarding instead of failing it, and if a pod dies mid-call the attempt is retried on another pod.
- **Every side effect is keyed.** Activities run at least once, so the KYC call sends an idempotency key and the review-queue row and account are keyed on application ID.
- **The KYC call heartbeats.** A 3-second heartbeat timeout means a dead pod is noticed in seconds, not after the 60-second start-to-close timeout.
- **The demo's KYC call is synchronous.** Real vendors often answer hours later by webhook. In production that webhook would arrive as a Signal, which Temporal stores durably even if every worker is down. The demo calls and waits instead, so there is a call in flight to kill.
- **Reviewer decisions are an Update with a validator, not a Signal.** The reviewer UI gets a synchronous accept or reject. Bad or duplicate decisions never reach history.
- **A timer models the review SLA directly.** No decision in 2 days expires the application. No cron job sweeps for stuck rows.
- **No status table.** Status lives in the workflow: the `getState` Query serves it live, the `OnboardingStatus` Search Attribute indexes it, and the workflow history is the audit record. Temporal Cloud keeps closed histories for at most 90 days, so long-term compliance retention comes from [Workflow History Export](https://docs.temporal.io/cloud/export) to S3, not from code.
- **No secrets in manifests.** Pods read the Temporal API key and the database credentials from Secrets Manager through an IAM role bound to their service account.
