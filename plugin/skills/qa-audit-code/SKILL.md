---
name: qa-audit-code
description: Audit branch and working-tree code changes against specs and .qa/ Rules with 1-hop verification, printing findings in chat.
disable-model-invocation: true
---

# /qa-audit-code

`/qa-audit-code [<ref>...] [--committed-only] [--base <ref>] [--head <ref>]` audits Tier 3
(Source Code / Diff) changes against specs, prompts, and committed `.qa/features/` Rules. By
default it inspects commits since `merge-base` with the default branch plus uncommitted working-tree
and untracked source files outside `.qa/`, printing an explicit scope banner and findings in chat.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never stage or commit directly, and never write `.qa/`.** Standalone `/qa-audit-code` reports
  findings in chat only without creating or editing `.qa/audits/` or `.qa/features/`.
- **Keep credentials with the engineer: never ask for a credential or secret.**
- **The tracker is read-only except `/qa-publish`.**
- **Verify 1-hop deep before flagging.** Read referenced callers, validators, and configs before
  reporting a gap or white-box risk.

## Run

Run each read-only CLI query from the repository root (`--root` defaults to `./.qa`) as one plain
`node` command—never pipe, heredoc, chain with `&&`/`;`, prefix variables, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs <command> [--root <qa-dir>]
```

| Command | Purpose |
|---|---|
| `graph search <query...>` | Search committed `.qa/features/` Rules using domain synonyms |
| `graph lookup <rule-or-case-id>` | Inspect a `rule_<8>` or `tc_<8>` node and its dependency edges |
| `show <feature>` | Summarize a Feature's Rules, Test Cases, and uncovered Rules |
| `audit deferred [--feature <slug>]` | List active deferred questions across `.qa/audits/` |

**`ok: false`**: explain each refusal in plain words from its `hint` and facts without citing
internal refusal codes, and stop.

## Steps

Follow [the audit format contract](../references/audit-format.md) and
[the code audit procedure](../references/audit-code.md):

1. Read `.qa/conventions.md` (`## General` and `## Audit`) directly if present, and apply it to audit
   workflow, scope focus, finding-priority rubric (`P0`–`P3` criteria in `## Audit`, otherwise the
   built-in rubric in the audit format contract), and phrasing only. It never overrides Invariants, the 4-Tier Source
   Authority Ladder, or committed `.qa/features/` Rules.
2. Determine the diff scope: default to `merge-base(<default>, HEAD)..working-tree` (including
   staged, unstaged, and untracked non-ignored files outside `.qa/`), or apply `--committed-only`
   or `--base <ref>` / `--head <ref>` if requested. If the diff is empty, ask the engineer for a
   ref or PR instead of reporting zero findings.
3. Query `.qa/features/` with `graph search`, `show <feature>`, `graph lookup <rule-or-case-id>`, and `audit deferred`, and inspect
   referenced dependencies 1-hop deep before raising findings.
4. Print the mandatory scope banner (confirming whether local uncommitted edits are included and
   noting `--committed-only`), followed by structured `C-xx`, `G-xx`, `W-xx` (`[open]`,
   `[resolved:promote-to-rule]`, `[resolved:defect]`, `[resolved:defect-fixed]`,
   `[resolved:test-hint]`), and `Q-xx` findings, each with a `P0`–`P3` priority, followed by any
   Verified behaviors (`V-xx` as `[pending-rule]` or `[matches:...]`) in chat only.
