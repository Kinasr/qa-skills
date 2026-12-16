---
name: qa-execute
description: Execute prioritized Release Plan or scoped Test Cases against an application target, record immutable execution records, and export commit-pinned proof JSON.
disable-model-invocation: true
---

# /qa-execute

`/qa-execute [--plan <release-id> | --task <task-id> [--depth <direct|regression|full>] | <scope...>] [--risk <high|medium|baseline>...] [--priority <P0|P1|P2|P3|unclassified>...] [--disposition <manual_required|automated_conditional>...] [--feature <slug>...] [--target <name>] [--mode <auto|browser|api>] [--role <name> | --default-role <name> | --unauthenticated]`

Plans **Automations** and **Test Cases** from an open **Release Plan** (`qa.mjs plan cases <release-id>`), an active task audit (`execute task-plan <task-id>` or `execute plan --task <task-id>`), or explicit scope (including standalone static `P0` sanity runs with `--priority P0`) against a configured application **Target**, runs automated suites, dispatches **Tester** subagents for manual cases (with per-case `## Impact Context` on `--task` runs), ingests immutable `.qa/executions/<run-id>.md` records (preserving optional `task_id` provenance), and exports commit-pinned **Execution Proof** JSON for `/qa-plan`.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Only write `.qa/executions/` through `qa.mjs execute ingest`, and leave `.qa/features/`, `.qa/plans/`, and `.qa/audits/` untouched.
- **Keep credentials with the engineer: never ask for a credential or secret.** Never read `<run-dir>/auth/`, and never repeat or request a secret, token, or password.
- **The tracker is read-only except `/qa-publish`.**
- **Confirm before dispatching live Testers.** Run `execute plan` first, present the planned Target, Mode, Roles, automated outcomes, and any uncommitted non-`.qa/` working-tree warning, and wait for the engineer's confirmation before spawning Tester subagents.
- **Never auto-chain failed automated tests to live Testers, and never invoke other skills yourself.** When automated tests fail, stop and print `/qa-codefix --run "<dir>"` or `/qa-bug --run "<dir>"` for the engineer.

## The CLI

Every deterministic execution operation runs from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs execute <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

- `execute task-plan <task-id> [--depth <direct|regression|full>] [--feature <slug>...] [--out <file>]`: synthesize a read-only **Task Execution Plan** Markdown file under `$TMPDIR/qa-skills/task-plans/` (or `--out` outside the repository root) and structured summary without creating a run directory or mutating `.qa/`.
- `execute plan [--plan <release-id> | --task <task-id> [--depth <direct|regression|full>] | <scope...>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>...] [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>...] [--target <name>] [--mode <auto|browser|api>] [--role <name> | --default-role <name> | --unauthenticated]`: plan execution from a Release Plan, an active task audit, or standalone scope, run eligible Automations, and prepare the manual queue.
- `execute next --dir <run-dir>`: acquire the next per-Access-note lock and write `<run-dir>/brief.md` for a Tester subagent.
- `execute record --dir <run-dir> --input <file>`: validate a completed Tester result, record the outcome, and release its Access-note lock.
- `execute ingest --dir <run-dir>`: re-verify `HEAD` and clean non-`.qa/` git status, scrub evidence, and write `.qa/executions/<run-id>.md`.
- `execute proof --execution <path>... [--out <file>]`: merge clean same-commit execution records and emit Execution Proof JSON (outside `.qa/` when `--out` is set).

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Plan the run and follow returned conventions (`execute task-plan` or `execute plan`).** Apply active team guidance from the Conventions (`## General` and `## Test Data & Execution`) returned by `execute task-plan` or `execute plan` when it does not conflict with Invariants or Case rules.
   - When the engineer asks for a read-only **Task Execution Plan** (or wants to preview a task's scope before running live tests), run `execute task-plan <task-id> [--depth <direct|regression|full>] [--feature <slug>...] [--out <file>]` (requiring `--out` to sit outside the repository root). Present the pre-run Card showing total and per-tier counts, depth/feature exclusions, the written Markdown path, any non-blocking warnings in plain words, and every uncovered impact grouped by reason with its recommended follow-up (`/qa-deep-dive`, `/qa-design`, `/qa-audit`, or exploratory human verification).
   - For a live run, invoke `execute plan` with `--plan <release-id>`, `--task <task-id> [--depth <direct|regression|full>]`, or standalone `<scope...>` (never combining them; `--depth` requires `--task`):
     - Use repeatable static `--priority` (`P0`, `P1`, `P2`, `P3`, or `unclassified`, case-insensitive) in `--plan`, `--task`, or standalone mode (for example, `execute plan --priority P0` runs a standalone static `P0` sanity pass). Use repeatable `--risk` (`high`, `medium`, `baseline`) and `--disposition` (`manual_required`, `automated_conditional`) only with `--plan <release-id>` or `--task <task-id>`—standalone runs cannot filter by release risk or disposition, and verified-skip cases are not valid execution targets.
     - Pass `--target <name>` to scope execution to runnable cases mapped to that Target (excluding cases mapped to other Targets cleanly); if zero runnable cases remain on a `--task` run (either before or after `--target` filtering), no run directory is created—report the excluded summary and any uncovered impacts, and stop cleanly. If `--target` is omitted on a multi-target scope, follow the refusal hint to split runs per Target.
     - If `execute plan` reports that unclassified Test Cases were dropped by a static `--priority` filter, state the excluded case count and IDs in plain words.
     - On the pre-run Card (and before dispatching Testers or reporting automated results), render Target and Access-note provenance from `execute plan` output: show `<target> → <origin> (local, .qa/project.local.md)` when the selected Target comes from `.qa/project.local.md` (or `(shared, .qa/project.md)` when shared), and mark each scheduled local Access note as `(local, .qa/access.local.md)` (or `(local, replaces shared)` when overriding a shared slug). If `execute plan` reports a linked-worktree notice about local files in the main checkout, state in plain words that this worktree is using shared values.
     - If the CLI warns that the non-`.qa/` working tree has uncommitted changes, explain in plain words that the run can still execute for local verification, but its execution record will be marked dirty and cannot be used for release proof export later.
     - Cases already verified and skipped by the Release Plan require no run.
     - If any automated test fails because of a product or test defect (`failure_kind: "test_failure"`), report the failing Automations and stop without dispatching Testers for them; keep the run ready for `execute ingest` and print `/qa-codefix --run "<dir>"` or `/qa-bug --run "<dir>"`. When automated suites are blocked solely because the application target server or network was unreachable (`failure_kind: "target_unreachable"` or target-unreachable warning), do **not** recommend `/qa-codefix` or `/qa-bug`; tell the engineer the target was unreachable and ask them to verify server startup, Target URL, or network/sandbox access.
     - If manual cases remain in the queue, summarize the Target (with its local/shared provenance banner), Mode, resolved Roles and Access-note provenance, scheduled case IDs (and any uncovered impacts on `--task` runs), and wait for explicit confirmation before starting Testers.
2. **Execute manual cases (`execute next` → `tester` → `execute record`).** Loop until `execute next --dir "<dir>"` reports no remaining work:
   - Call `execute next --dir "<dir>"`. When an execution is returned, read its `<run-dir>/brief.md` file (which carries the pinned Case steps, active team Conventions, Role session, any per-case filtered `## Impact Context` on `--task` runs, and any scrubbed white-box test hints) and pass that content verbatim as the `tester` subagent's prompt (`plugin/agents/tester.md`).
   - Wait for the Tester subagent to finish (`tester do`, `tester request`, and `tester report`).
   - Write the outcome payload (`{ "execution_id": "...", "status": "passed|failed|blocked|incomplete", "cases": [{ "id": "...", "status": "passed|failed|blocked|incomplete", "seen": "...", "actual": "..." }], "summary": "...", "report_path": "..." }`) to an OS temp or scratch JSON file (never inside `.qa/` or the repository) and run `execute record --dir "<dir>" --input "<file>"` (keep `seen` and `actual` concise within 2,000 characters each; longer values are refused).
3. **Ingest the immutable execution record (`execute ingest`).** Run `execute ingest --dir "<dir>"` once automated-only or manual executions finish (or if stopped early by the engineer). `execute ingest` re-checks `HEAD` and non-`.qa/` git cleanliness, scrubs secrets and URL query strings, and writes `.qa/executions/<run-id>.md` once (recording `task_id` provenance on `--task` runs).
   - Report the written `.qa/executions/<run-id>.md` path, whether the record is clean or dirty, counts of automated and manual results, any remaining uncovered impacts from `--task` runs (suggesting `/qa-deep-dive`, `/qa-design`, `/qa-audit`, or exploratory human checks), and (when local Target or Access overrides were active) note that local-only note keys were omitted and overridden local origins were aliased in the committed record.
   - When genuine product or test failures remain (`failure_kind: "test_failure"`), print bare `/qa-codefix --run "<dir>"` or `/qa-bug --run "<dir>"` for the engineer and stop without invoking other skills or staging git commits; if runs stopped solely because the target was unreachable, recommend checking Target connectivity instead of `/qa-codefix` or `/qa-bug`.
4. **Export Execution Proof when needed (`execute proof`).** Run `execute proof --execution "<path>"... [--out "<file>"]` over one or more clean same-commit `.qa/executions/<run-id>.md` records (passing `--out` outside `.qa/` and the repository when writing a proof JSON file). If any record is dirty or commits differ, explain in plain words and stop; otherwise report the exported proof summary and remind the engineer to pass `--proof <file>` to `/qa-plan`.
