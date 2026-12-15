# Project skills

Claude Code loads these automatically from `.claude/skills/`. Each is vendored unchanged from upstream, with its MIT licence.

| Skill | Source | Why it's here |
| --- | --- | --- |
| `prototype` | [mattpocock/skills](https://github.com/mattpocock/skills) `skills/engineering/prototype` @ `4cf254e` | Throwaway prototypes to answer a design question (state model or UI) fast. |
| `temporal-developer` | [temporalio/agent-skills](https://github.com/temporalio/agent-skills) `skills/temporal-developer` @ `51bf87d` | TypeScript SDK patterns, determinism, versioning (policy changes in flight), signals/updates/queries, gotchas. |
| `temporal-observability` | same repo, `skills/temporal-observability` | Operator visibility: Cloud metrics, SDK metrics, dashboards, alerts. |
| `temporal-ops` | same repo, `skills/temporal-ops` | Stuck-workflow triage, batch reset/terminate, search attributes, Cloud namespace and API-key ops. Invoke manually (`/temporal-ops`). |

Left out on purpose: `temporal-cloud-setup` (the namespace already exists) and `temporal-serverless` (workers run on EKS).

To update: re-copy the folder from upstream and bump the commit above.
