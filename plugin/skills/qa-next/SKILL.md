---
name: qa-next
description: Summarize what the v2 QA knowledge graph, active audits, open release plans, latest executions, and unpublished bug drafts are waiting on.
disable-model-invocation: true
---

# /qa-next

`/qa-next [<feature>] [--html]`

Summarize pending v2 QA work across uncovered **Rules**, open **Audits**, open **Release Plans**, latest **Execution records**, unpublished **Bug drafts**, unautomated **Test Cases**, and tests without an Automation key, with optional read-only HTML snapshot output.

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

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop. When the project isn't set up, end with `/qa-init` as the starting command.

## Steps

1. **Run `qa.mjs next summary`.** Pass `<feature>` (or `--feature <slug>`) when scoping to one Feature, and add `--html` when the engineer asks for a browser-viewable read-only HTML snapshot. Apply the returned Conventions (`## General`) from `qa.mjs next summary` and follow [the shared wording rules](../references/wording-rules.md).
2. **Summarize pending work in plain language.** Present each category clearly from the CLI result without treating the informational counts (the last two) as blockers:
   - **Uncovered Rules**: list `rule_<8>`, Feature, title, and `.qa/features/` path, recommending `/qa-design <feature>`.
   - **Open Audits**: list `.qa/audits/<TASK-ID>.md`, status, open risk counts, audited tiers or code-audit coverage state, and the count of pending settlements (`V-xx [pending-rule]`, `W-xx [resolved:promote-to-rule]`, and bare `[resolved]` findings still waiting for a Rule, even on a `clean` audit).
     - When a Shift-Left pre-dev audit ran without Tier 3 code inspection and is waiting on implementation, note that its code audit is pending (blocking Rule settlement and release close) and recommend `/qa-audit <TASK-ID>` once code is ready before running `/qa-deep-dive <TASK-ID>`.
     - When committed Feature Rules in `.qa/features/` changed after an active audit's last digest, flag Rule drift and recommend re-running `/qa-audit <TASK-ID>` to review the updated Rules before settling.
     - When `next summary` surfaces a legacy single-repo migration notice (an active audit from before source-repository decoupling while no source repositories are configured in `.qa/project.md`), explain that `.qa/` is no longer implicitly treated as the application source repository and recommend running `/qa-init` to declare external source repositories or opt in as a same-repo monorepo.
     - For pending settlements once code is audited, recommend `/qa-deep-dive <TASK-ID>` to settle them, or `/qa-audit <TASK-ID>` to record `[resolved:no-rule]` on a finding or `[invalidated]` on a `V-xx` when no Rule applies; a release close refuses shipped tasks with pending settlements or pending code audits unless the engineer accepts the risk.
   - **Open Release Plans**: list `.qa/plans/<release-id>.md` and active tasks, recommending `/qa-plan` or `/qa-execute --plan <release-id>`.
   - **Latest Executions**: list recent `.qa/executions/<run-id>.md` records with target, mode, clean/dirty state, and passed/failed/blocked/incomplete/skipped/flaky/total counts, the record's `results` lines as returned (such as failed rows and their Rules, or the responses a Tester mocked and whether each endpoint was named), and the line about which build was tested when a record has one, recommending `/qa-codefix --execution <path>` or `/qa-bug --execution <path>` on failures.
   - **Unpublished Bug Drafts**: list `.qa/bugs/<bg_8>.md` drafts with provenance and linked case/features, recommending `/qa-publish`.
   - **Unautomated Test Cases**: report the count for information only, and separately how many cases are marked `automation: never` and so stay manual.
   - **Tests without an Automation key**: when there are any, report the count (it covers the whole repository, even when scoped to one Feature) and recommend `/qa-adopt <feature>` to bring them into `.qa/`. Leave this out when there are none or the test code can't be read.
3. **Surface `snapshot_path` when `--html` is used.** Report the returned `snapshot_path` and the shell-quoted OS open command for the engineer to run:
   - macOS: `open '<path>'`
   - Linux: `xdg-open '<path>'`
   - Windows PowerShell: `Invoke-Item -LiteralPath '<path>'`

   For POSIX single quotes inside the path, use `'\''`; for PowerShell, double them.
4. **End with one concrete starting command**, taken from the informational counts only when nothing else is pending (or state that nothing is pending) and stop.
   - **First step on a new project:** when nothing else is pending and the result says no Feature has a Rule, say so and offer the ways to start: `/qa-audit <TASK-ID>` for a task or ticket, `/qa-deep-dive <feature>` for written requirements, `/qa-adopt <feature>` for existing automated tests. End with `/qa-adopt <feature>` when tests without an Automation key are counted, `/qa-audit <TASK-ID>` otherwise. An unknown count is evidence neither way: claim neither that tests exist nor that none do.
