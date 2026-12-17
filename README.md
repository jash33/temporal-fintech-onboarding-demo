# Northwind onboarding and KYC on Temporal

This demo covers **Scenario 2, Fintech Onboarding and KYC**: one Temporal workflow takes a customer from
application submitted, through a KYC check with an outside vendor and a manual compliance review, to an activated
account. The KYC vendor answers by webhook, which reaches the workflow as a Signal, and the reviewer's decision is
an Update. Both waits are durable timers, so an application can sit for days without holding a worker. The workflow
is in `src/onboarding.ts` and its side effects are in `src/activities.ts`.

**Where it runs:** Temporal Cloud hosts the namespace. The workers run as two pods on AWS EKS, and the stand-in
KYC vendor, review queue and account service are tables in one RDS Postgres database (`infra/` is the CDK for this).
The demo page and its small server (`ui/`, `src/server.ts`) run locally and talk only to Temporal Cloud.
