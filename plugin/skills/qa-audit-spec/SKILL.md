---
name: qa-audit-spec
description: Audit a task prompt and spec or ticket against existing .qa/ Rules and active deferred questions, printing findings in chat.
disable-model-invocation: true
---

# /qa-audit-spec

`/qa-audit-spec [<ref>...]` evaluates Tier 1 (User Prompt) and Tier 2 (Feature Spec / Ticket)
inputs for contradictions, ambiguities, missing failure paths, and parked questions, cross-checked
against committed `.qa/features/` Rules. Output stays in chat only.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never stage or commit directly, and never write `.qa/`.** Standalone `/qa-audit-spec` reports
  findings in chat only without creating or editing `.qa/audits/` or `.qa/features/`.
- **Keep credentials with the engineer: never ask for a credential or secret.**
- **The tracker is read-only except `/qa-publish`.**
- **Answers are the engineer's: never invent requirements or resolve conflicts yourself.**

## Run

Run each read-only CLI query from the repository root (`--root` defaults to `./.qa`) as one plain
`node` command—never pipe, heredoc, chain with `&&`/`;`, prefix variables, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs <command> [--root <qa-dir>]
```

| Command | Purpose |
|---|---|
| `graph search <query...>` | Search committed `.qa/features/` Rules with one 1–2 keyword synonym per call (AND-matched) |
| `graph lookup <rule-or-case-id>` | Inspect a `rule_<8>` or `tc_<8>` node and its dependency edges |
| `show <feature>` | Summarize a Feature's Rules, Test Cases, and uncovered Rules |
| `audit deferred [--feature <slug>]` | List active deferred questions across `.qa/audits/` |
| `conventions --topic general --topic audit` | Load scrubbed team `## General` and `## Audit` Conventions |

**`ok: false`**: explain each refusal in plain words from its `hint` and facts without citing
internal refusal codes, and stop.

## Steps

Follow [the audit format contract](../references/audit-format.md) and
[the spec audit procedure](../references/audit-spec.md):

1. Run `conventions --topic general --topic audit`, and apply the returned Conventions (`## General` and `## Audit`) to audit
   workflow, scope focus, finding-priority rubric (`P0`–`P3` criteria in `## Audit`, otherwise the
   built-in rubric in the audit format contract), and phrasing only. They never override Invariants, the 4-Tier Source
   Authority Ladder, or committed `.qa/features/` Rules.
2. Fetch any referenced external tracker issues (including every comment and any
   `` `[qa-skills] Parked questions:` `` or `` `[qa-skills] Audit findings:` `` comment) via host tools, and read local spec files in full.
3. Search `.qa/features/` via `graph search` using separate 1–2 keyword per-synonym queries (since all tokens in one query are AND-matched), inspect candidate
   Features with `show <feature>` and matched Rules with `graph lookup <rule-or-case-id>`, and check active deferred questions via `audit deferred`.
4. Report Findings (`C-xx` conflicts with implicated Rules/Features, `G-xx` gaps, `Q-xx` questions),
   each with a `P0`–`P3` priority, followed by any Verified behaviors (`V-xx` as `[pending-rule]` or
   `[matches:...]`) in chat only.
