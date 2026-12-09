---
name: qa-next
description: Summarize what the v2 QA knowledge graph, active audits, open release plans, latest executions, and unpublished bug drafts are waiting on.
disable-model-invocation: true
---

# /qa-next

`/qa-next [<feature>] [--html]`

Summarize pending v2 QA work across uncovered **Rules**, open **Audits**, open **Release Plans**, latest **Execution records**, unpublished **Bug drafts**, and unautomated **Test Cases**, with optional read-only HTML snapshot output.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself, and never write `.qa/` or the repository.** With `--html`, `qa.mjs next summary` writes only a read-only HTML snapshot under the OS temp directory.
- **The tracker is read-only except `/qa-publish`.** Never fetch or mutate a remote tracker from `/qa-next`.
- **Run only `qa.mjs next summary`**, displaying recommended `/qa-*` commands without auto-invoking other skills.
- **Report the open command for the engineer to run;** never open a browser yourself.

## The CLI

Run from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs next summary [<feature>] [--html] [--root <qa-dir>]
```

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Run `qa.mjs next summary`.** Read `.qa/conventions.md` (`## General`) if present and follow [the shared wording rules](../references/wording-rules.md). Pass `<feature>` (or `--feature <slug>`) when scoping to one Feature, and add `--html` when the engineer asks for a browser-viewable read-only HTML snapshot.
2. **Summarize pending work in plain language.** Present each category clearly from the CLI result without treating informational unautomated counts as blockers:
   - **Uncovered Rules**: list `rule_<8>`, Feature, title, and `.qa/features/` path, recommending `/qa-design <feature>`.
   - **Open Audits**: list `.qa/audits/<TASK-ID>.md`, status, open risk counts, and the count of pending settlements (`V-xx [pending-rule]`, `W-xx [resolved:promote-to-rule]`, and bare `[resolved]` findings still waiting for a Rule, even on a `clean` audit). Recommend `/qa-deep-dive <TASK-ID>` to settle them, or `/qa-audit <TASK-ID>` to record `[resolved:no-rule]` on a finding or `[invalidated]` on a `V-xx` when no Rule applies; a release close refuses shipped tasks with pending settlements unless the engineer accepts the risk.
   - **Open Release Plans**: list `.qa/plans/<release-id>.md` and active tasks, recommending `/qa-plan` or `/qa-execute --plan <release-id>`.
   - **Latest Executions**: list recent `.qa/executions/<run-id>.md` records with target, mode, clean/dirty state, and passed/failed/blocked counts, recommending `/qa-codefix --execution <path>` or `/qa-bug --execution <path>` on failures.
   - **Unpublished Bug Drafts**: list `.qa/bugs/<bg_8>.md` drafts with provenance and linked case/features, recommending `/qa-publish`.
   - **Unautomated Test Cases**: report the count for information only.
3. **Surface `snapshot_path` when `--html` is used.** Report the returned `snapshot_path` and the shell-quoted OS open command for the engineer to run:
   - macOS: `open '<path>'`
   - Linux: `xdg-open '<path>'`
   - Windows PowerShell: `Invoke-Item -LiteralPath '<path>'`

   For POSIX single quotes inside the path, use `'\''`; for PowerShell, double them.
4. **End with one concrete starting command** (or state that nothing is pending) and stop.
