---
name: qa-audit-code
description: Audit branch and working-tree code changes against specs and .qa/ Rules with 1-hop verification, printing findings in chat.
disable-model-invocation: true
---

# /qa-audit-code

`/qa-audit-code [<ref>...] [--source <slug>=<path>...] [--repos <slug>...] [--committed-only] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...]` audits Tier 3
(Source Code / Diff) changes in resolved SUT source repository checkout(s) or worktree(s) (or an
external PR diff) against specs, prompts, and committed `.qa/features/` Rules. By default it
inspects commits since `merge-base` with each repo's default branch plus uncommitted working-tree
and untracked source files (excluding `.qa/` whenever `same_repo: true` applies), printing an
explicit scope banner and findings in chat.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never stage or commit directly, and never write `.qa/`.** Standalone `/qa-audit-code` reports
  findings in chat only without creating or editing `.qa/audits/` or `.qa/features/`.
- **Never diff `.qa/`'s automation repository as SUT source code** unless `.qa/project.md`
  explicitly opts in with `same_repo: true` under `source_repos` (and still exclude `.qa/` itself).
- **Keep credentials with the engineer: never ask for a credential or secret.**
- **The tracker is read-only except `/qa-publish`.**
- **Verify 1-hop deep before flagging.** Read referenced callers, validators, and configs inside the
  resolved SUT repo(s) before reporting a gap or white-box risk.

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
[the code audit procedure](../references/audit-code.md):

1. Run `conventions --topic general --topic audit`, and apply the returned Conventions (`## General` and `## Audit`) to audit
   workflow, scope focus, finding-priority rubric (`P0`–`P3` criteria in `## Audit`, otherwise the
   built-in rubric in the audit format contract), and phrasing only. They never override Invariants, the 4-Tier Source
   Authority Ladder, or committed `.qa/features/` Rules.
2. Resolve the in-scope SUT source repository checkout(s) or worktree(s) mapped by `<slug>` (precedence: `--source <slug>=<path>` > `.qa/project.local.md` > `same_repo: true` in `.qa/project.md` > external PR diff fetched via host tools), filtering by `--repos <slug>` when provided. If no `source_repos` are configured and no `--source` or PR diff was given, stop and prompt the engineer to run `/qa-init`, pass `--source <slug>=<path>`, or supply a PR diff rather than diffing `.qa/`. For each resolved repo, default to `merge-base(<default>, HEAD)..working-tree` (including staged, unstaged, and untracked non-ignored files, excluding `.qa/` when `same_repo: true` or sharing git common dir), or apply `--committed-only` or `--base` / `--head` (qualified as `<slug>=<ref>` when multiple local repos are active). If all scoped diffs are empty, ask the engineer for a ref or PR instead of reporting zero findings.
3. Query `.qa/features/` with `graph search`, `show <feature>`, `graph lookup <rule-or-case-id>`, and `audit deferred`, and inspect referenced dependencies 1-hop deep inside the corresponding SUT checkout(s) before raising findings.
4. Print the mandatory scope banner (naming each inspected repo `<slug>`, its range/merge-base or external PR diff, and whether local uncommitted edits are included or `--committed-only`), tag referenced files as `<slug>:<posix-path>` (never raw local checkout paths), and print structured `C-xx`, `G-xx`, `W-xx` (`[open]`, `[resolved:promote-to-rule]`, `[resolved:defect]`, `[resolved:defect-fixed]`, `[resolved:test-hint]`), and `Q-xx` findings, each with a `P0`–`P3` priority, followed by any Verified behaviors (`V-xx` as `[pending-rule]` or `[matches:...]`) in chat only.
