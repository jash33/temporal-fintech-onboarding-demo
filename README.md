# Northwind onboarding and KYC on Temporal

This is the demo for **Scenario 2, Fintech Onboarding and KYC**. It is one Temporal workflow that takes a customer
from **application submitted → KYC check → manual compliance review → account activated**, written with the
TypeScript SDK (1.28).

It is deliberately thin. The KYC vendor, the compliance review queue and the account service are stand-ins (tables in
one Postgres database), so the code that remains is the orchestration itself: a couple of hundred lines of workflow in
[`src/onboarding.ts`](src/onboarding.ts).

## The problem it addresses

Northwind's onboarding runs for hours or days, waits on an outside KYC vendor and on a human reviewer, and sometimes
gets stuck. Today that kind of process is usually a status table, a queue, a webhook handler and a cron job that
sweeps for stuck rows, each owned by someone different. The questions that are hard to answer are "where is
application X, and why?", "what happens if the vendor's webhook arrives while we are deploying?" and "did we just
run that KYC check twice?".

In this design the workflow is the process. Its state, its timers and its history live in Temporal, so the process
survives restarts and outages, and the history is the audit trail.

## The workflow

```mermaid
flowchart LR
    signup([Signup service]) -- "start workflow<br/>(ID = application ID)" --> submit

    subgraph WF["onboardingWorkflow (one per application)"]
        submit["Submit KYC check<br/><i>activity, idempotency key</i>"]
        waitKyc{{"Wait for vendor webhook<br/><i>durable timer, 3-day SLA</i>"}}
        enqueue["Add to review queue<br/><i>activity</i>"]
        waitReview{{"Wait for reviewer decision<br/><i>durable timer, 2-day SLA</i>"}}
        activate["Open account<br/><i>activity</i>"]
        submit --> waitKyc --> enqueue --> waitReview
        waitReview -- approve --> activate --> active([ACTIVE])
        waitReview -- reject --> rejected([REJECTED])
        waitReview -- "no decision in 2 days" --> expired([EXPIRED])
    end

    vendor([KYC vendor]) -- "webhook → Signal" --> waitKyc
    reviewer([Compliance reviewer]) -- "decision → Update<br/>(validated)" --> waitReview
    ops([Support / ops]) -. "status Query,<br/>OnboardingStatus search" .-> WF
```

| Step | How it's built | Where |
| --- | --- | --- |
| Application submitted | The signup service starts one workflow per application. The workflow ID is derived from the application ID (`onboarding-<application ID>`), so a double submit is refused by Temporal itself. | [`src/server.ts`](src/server.ts) `/runWorkflow` |
| KYC check | A short activity submits the check with an idempotency key, then the workflow waits for the vendor's webhook, which arrives as a **Signal**. No answer in 3 days sends the application to a human rather than rejecting it. | [`src/onboarding.ts`](src/onboarding.ts), [`src/activities.ts`](src/activities.ts) |
| Manual review | Every application goes to a reviewer. The decision arrives as an **Update** with a validator, so the reviewer gets an immediate yes or no and invalid or duplicate decisions never reach history. No decision in 2 days expires the application. | [`src/onboarding.ts`](src/onboarding.ts) |
| Activate account | An activity keyed on application ID, so a retry returns the account it already created. | [`src/activities.ts`](src/activities.ts) |

## How it handles the things the scenario asks about

**Timers.** Both SLAs are durable timers (`condition(..., KYC_SLA)` and `condition(..., REVIEW_SLA)`). A workflow
waiting three days for a vendor holds no worker, thread or connection, and no cron job sweeps for stuck applications.

**Human in the loop.** The reviewer's decision is an Update. The validator rejects a bad decision, a decision on an
application that isn't awaiting review, and a second decision, without writing anything to history.

**Retries and partial failure.** Every activity retries with backoff and no attempt limit, so an outage at the
vendor or the database pauses onboarding instead of failing it. If a worker dies mid-call, the attempt is retried
on another worker.

**Idempotency.** Temporal runs activities at least once, so every side effect is keyed on something stable:

- The KYC submission sends `onboarding-<application ID>:kyc` as the vendor's idempotency key. If the vendor times
  out after it already opened the check, the retry gets the same check back: one check, billed once. The audit
  trail records how many requests the vendor received against how many checks it opened.
- The review-queue row and the account are both keyed on application ID.
- Vendors deliver webhooks at least once. The first KYC answer wins and a repeat is only noted in the audit trail.

**Audit trail and operator visibility.** There is no status table. The workflow's event history is the audit
record. A `getState` Query serves live status and a human-readable audit list, and an `OnboardingStatus` custom
Search Attribute lets support filter the Temporal UI, for example `OnboardingStatus = "AWAITING_REVIEW"`.

**Ownership.** Workers are stateless and interchangeable, and their identity includes the pod name, so the Temporal
UI shows which pod ran each step. The team that owns onboarding owns this workflow and its task queue. The vendor,
review queue and account service stay behind activities their own teams can change.

## The failure path the demo shows

The case that loses work today: **the KYC vendor's webhook arrives while every worker is down** (an outage, or
mid-deploy).

1. An application is waiting on the vendor in `KYC_CHECKING`.
2. The worker Deployment is scaled to zero. Nothing is running anywhere.
3. The vendor's webhook arrives. The receiver turns it into a Signal, and `signal()` returns as soon as Temporal has
   stored it, so the vendor gets a 200 straight away. A redelivered webhook is stored too.
4. Workers come back. Within seconds one picks up the workflow, it processes the first answer, notes the duplicate
   in the audit trail, and moves to `AWAITING_REVIEW`. There is no retry or replay code in the repository.

The happy path is the same flow with workers up the whole time: generate an application, send the KYC webhook,
approve it, and the account is `ACTIVE`.

## Code tour

| File | What it shows |
| --- | --- |
| [`src/onboarding.ts`](src/onboarding.ts) | The whole business process: retry policy, KYC submit, webhook Signal and SLA timer, reviewer Update and validator, review timer, status Query and Search Attribute. |
| [`src/activities.ts`](src/activities.ts) | Every side effect, each idempotent. |
| [`src/shared.ts`](src/shared.ts) | Policy values (the two SLAs), the workflow ID scheme, and the data types. |
| [`src/server.ts`](src/server.ts) | The Temporal Client side: starting onboarding, the KYC webhook receiver, reviewer decisions, status and list. It stands in for the signup service, the reviewer tool and a support dashboard. |
| [`src/worker.ts`](src/worker.ts) | Worker setup. |
| [`infra/`](infra/lib/kyc-demo-stack.ts) | AWS CDK for the live demo: EKS for the workers, RDS for the stand-in systems, and IRSA so pods read the Temporal Cloud API key from Secrets Manager. No secrets in manifests. |

The demo page (`ui/`) is a thin front end on `server.ts`: generate an application, play the vendor's webhook,
approve or reject, and watch live status.

## Assumptions and what's out of scope

- **The KYC vendor answers by webhook**, as most do, and echoes a client reference (our workflow ID) so the receiver
  can signal the right workflow without a lookup table. If a vendor only offered polling, the standard alternative
  is an activity that checks once and fails if the answer isn't ready, with the retry policy as the polling interval.
- **Every application gets a human review.** There is no auto-approval path; KYC risk only informs the reviewer.
- **Stand-ins, not integrations.** The vendor, review queue and account service are Postgres tables. The document
  store from the scenario card isn't modelled.
- **Retention.** Temporal Cloud keeps closed histories for a limited period (up to 90 days), so long-term compliance
  retention would come from Workflow History Export to S3, not from application code.
- **Policy changes in flight.** Policy values live in one place (`src/shared.ts`). A change that only affects new
  applications can ship as-is. A change to the shape of the process for applications already running needs
  versioning (Worker Versioning, or `patched()` in the workflow). That is a discussion point; it is not implemented
  in this repo.

## Running it

The live demo runs workers on EKS against a Temporal Cloud namespace. To try it on a laptop instead, you need
Node 22, Docker and the [Temporal CLI](https://docs.temporal.io/cli):

```bash
temporal server start-dev --search-attribute OnboardingStatus=Keyword   # terminal 1
npm install && cp .env.example .env                                     # defaults point at localhost
npm run fallback                                                        # terminal 2: local Postgres + worker
npm run app                                                             # terminal 3: demo page on http://localhost:3000
```

Stop the worker with Ctrl+C and start it again to reproduce the failure path above. The AWS deployment and the
presenter's run sheet are in [`docs/RUNBOOK.md`](docs/RUNBOOK.md).
