# Runbook: deploying and presenting the demo

Operator notes for standing the demo up on AWS and running it live. The [README](../README.md) explains what the demo is and how it is built.

## Deploy to AWS (Temporal Cloud + EKS)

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

## Demo script (~8 min, against the cloud)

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
  Rows in `KYC_CHECKING` get a **Send KYC webhook** button, which plays the vendor finishing its check.
  Rows that are `AWAITING_REVIEW` get Approve and Reject buttons, which send the `submitReview` Update with the
  decision. Click any row to show its status.

The KYC check works the way most KYC vendors do: submit now, answer later by webhook.

- `submitKycCheck` is a short activity. It opens the check at the mock vendor with the idempotency key
  `onboarding-<application ID>:kyc` and our workflow ID as `clientReference`, and returns once the vendor has
  acknowledged it. If the vendor times out after it already opened the check, the retry sends the same key and gets
  the same check back: one check, billed once.
- The workflow then waits on `condition(() => kycAnswer !== undefined, KYC_SLA)`: a durable timer, with no worker
  holding anything. Pods can restart, or all be down, while the vendor works.
- The vendor's webhook hits `POST /webhooks/kyc` on the server, which signals the workflow named by `clientReference`
  (`kycResultReceived`). `signal()` returns once Temporal has stored it, worker or no worker, so the receiver can
  answer 200 right away; on an error it answers 5xx and the vendor redelivers. Vendors deliver at least once, so the
  first answer wins and a repeat is only noted in the audit trail.
- No answer within `KYC_SLA` (3 days) is not a rejection: the application goes to a human reviewer. Every
  application goes to manual review either way; there is no auto-approval.

The button calls `POST /simulateKycWebhook`, which sends the same webhook the vendor would, with a random risk score.

**Act 1: the happy path, one application through all four steps (4 min)**

1. Click **Generate**. One workflow starts, with the application ID as its workflow ID. It submits the KYC check
   (one short activity) and goes to `KYC_CHECKING`.
2. UI: open the run. Nothing is pending: no activity, no worker. Just a timer for the vendor's 3-day SLA.
3. Click **Send KYC webhook**. The history shows `WorkflowExecutionSignaled` with the risk score, and the
   application goes to `AWAITING_REVIEW`.
4. UI: filter on `OnboardingStatus = "AWAITING_REVIEW"`, open the run and point at the 2-day review timer. (Say the
   other outcome in one line: no decision in 2 days expires the application.)
5. Click **Approve**. The page shows "Recorded APPROVE for …", and status moves to `ACTIVE`.
6. Show the audit trail on the page, then the event history in the UI.

**Act 2: the vendor's webhook arrives while every worker is down (3 min)**

This is the case that loses webhooks today: the receiver takes the callback, but whatever was meant to act on it is
down or mid-deploy.

1. Click **Generate**. It goes to `KYC_CHECKING` and waits on the vendor.
2. In a terminal: `npm run cloud:workers-down && npm run cloud:pods`. The Deployment scales to zero. No worker is
   running anywhere. (Laptop fallback: Ctrl+C the worker.)
3. Click **Send KYC webhook**. The server answers right away: Temporal has stored it. UI: the history shows
   `WorkflowExecutionSignaled` with the score, and a workflow task nobody has picked up. Click it a second time:
   the vendor redelivered, and that is stored too. (The page's Details panel stalls here: a Query needs a worker.
   The list still updates, because it reads Temporal's visibility store.)
4. `npm run cloud:workers-up`. Within a few seconds a new pod picks up the workflow task and the application moves
   to `AWAITING_REVIEW`. Nobody wrote retry or replay code.
5. The audit trail shows the first webhook's risk score and "Duplicate KYC webhook ignored" for the second.
6. Click **Approve**: `ACTIVE`. After recovery it is the happy path again.

Before you deploy this version, terminate any onboardings still in `KYC_CHECKING` from the older long-polling code:
the KYC step changed shape, so they would fail to replay. (That is the versioning question in the kit's follow-up.)

**Fallback if the cluster misbehaves.** Copy `.env.example` to `.env` and fill in the Temporal Cloud values ahead of time.
On the day, with Docker Desktop running, one command switches over: `npm run fallback` starts the local Postgres
(if it isn't up already), waits until it accepts connections, then starts the laptop worker. Keep `npm run app` running
in a second terminal: the page doesn't change, because it only talks to Temporal Cloud. Same namespace and UI, with a
laptop worker and local Postgres.

