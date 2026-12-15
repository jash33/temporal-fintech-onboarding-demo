# CLAUDE.md

## Context

This repo is James's take-home assignment for **Stage 6 (the panel presentation) of the interview loop for a
Solutions Architect role at Temporal**. Everything here (the code, the demo app, the infra) exists to support a
60-minute panel: a short presentation (5 slides max), a thin live demo, and a role-play Q&A where the interviewers
play a skeptical fintech customer.

The hard requirements below are copied from the "Stage 6: Hard Requirements" page in Notion. They are the
assignment. When you work in this repo, treat them as the definition of done:

- Keep it to **one workflow**: one happy path and one failure or recovery path. Do not add workflows, features or
  options the requirements don't ask for.
- Prefer a clear recommendation over a list of options.
- James must be able to explain every line, so keep the code small, readable and conventional.
- Anything uncertain about Temporal is an assumption: say so, and say how it would be validated.
- Stay inside the scenario's systems (signup service, document store, KYC vendor, compliance review queue, account
  service, Postgres).

See `README.md` for how the demo runs and which files to read first. Project skills (Temporal SDK guidance,
observability, ops, and a prototyping skill) live in `.claude/skills/`.

---

# Stage 6: Hard Requirements

## Timeline

| Time | Segment |
| --- | --- |
| **5 min** | Intros and reframing of the premise. |
| **10 min** | Candidate presentation: problem and value framing. Why is this a Temporal-shaped problem? |
| **12 min** | Candidate presentation: solution walkthrough. Happy path for one workflow, system boundaries, key design decisions. |
| **8 min** | Thin demo or code walkthrough. |
| **18 min** | Role-play Q&A. The interviewer will stay in character as a customer or technical stakeholder and challenge assumptions. |
| **7 min** | Closing remarks / next steps. |

## Suggested Structure

1. Clarifying questions and a brief restatement of the customer problem.
2. Presentation stating the value of Temporal in relation to the customer problem.
3. One workflow diagram with system boundaries and key decisions.
4. Failure handling, idempotency, observability.
5. A short demo or code walkthrough.
6. Next steps, assumptions and closing remarks.

## Given Scenario

Scenario 2 - Fintech Onboarding and KYC

---

**Customer problem:** Customer onboarding can run for hours or days, depends on external checks and manual compliance
review, and sometimes gets stuck. Policy changes may happen while workflows are already in flight.

**Systems in scope:** Signup service, document store, KYC vendor, compliance review queue, account service, Postgres.

**Your task:** Design a Temporal-based workflow from application submitted -> KYC checks -> manual review -> activate
account.

**Be ready to address:** Timers, human-in-the-loop review, audit trail, and operator visibility.

**Potential follow-up:** A policy change lands while many onboarding workflows are already running.

**Generic Assumptions:** a modern service-oriented environment on Kubernetes with managed cloud services. Services can
be written in TypeScript. Postgres, Redis, Kafka, and centralized logs or metrics exist. Observability may be uneven.
The customer is not convinced that Temporal is the solution.

---

## Rules

- 5 slide limit.
- Must ask clarifying questions before presenting solution (must have a discovery phase).
- One workflow only. One happy path, one failure or recovery path.
- Short demo must be included.
- Must explain how you would start to build this out and provide recommendations around a successful approach.
- State your assumptions and open questions clearly.
- Do not cover multi-region disaster recovery cost programs or org redesign.
- Do not turn the exercise into a generic overview of Temporal features.
- Do not give the customer a large list of options. Give them a clear recommendation.
- You must understand the code.
- Anything I don't know about Temporal needs to be stated as an assumption and explained how it would be validated.

## How I will be Judged

- Did I frame the customer problem and ask good clarifying questions?
- Did I demonstrate understanding of Temporal and distributed systems thinking and propose a reasonable solution to a
  workflow problem?
- Did I cover retries, timeouts, idempotency, partial failures, visibility, and ownership?
- Did I respond well to objections, unknowns, and changing requirements?
