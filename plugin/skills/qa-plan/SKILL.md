---
name: qa-plan
description: Synthesize sprint and release test plans across active task audits, detect graph collisions and unaudited changes, gate verified skips, and archive closed releases.
disable-model-invocation: true
---

# /qa-plan

`/qa-plan [<release-id>] [<TASK-ID>...]` synthesizes sprint and release integration plans across
active task audits (`.qa/audits/<TASK-ID>.md`) and the v2 knowledge graph (`.qa/features/`). It
tracks open releases in lean `.qa/plans/<release-id>.md` manifests, flags cross-task collisions
and unaudited changes, gates verified skips on commit-pinned execution proof, renders read-only
HTML views outside the repository, and archives closed releases into immutable
`.qa/audits/archive/<release-id>/` bundles.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Only write `.qa/plans/` and `.qa/audits/archive/`
  through `qa.mjs plan`, and leave `.qa/features/` and active `.qa/audits/<TASK-ID>.md` files
  untouched.
- **Keep credentials with the engineer: never ask for a credential or secret.**
- **The tracker is read-only except `/qa-publish`.**
- **Release decisions are the engineer's: never roll over tasks, accept open risks, or close a
  release without explicit engineer confirmation.**
- **Keep active manifests free of derived case tables.** Never hand-edit `.qa/plans/<release-id>.md`
  or write inside `.qa/audits/archive/`; let `qa.mjs plan` manage them.

## The CLI

Every deterministic release-planning operation runs from the repository root (`--root` defaults to
`./.qa`) through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with
`&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs plan <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch
directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Action | Purpose |
|---|---|
| `create <release-id> [--task <id>]... [--base <ref>] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--include-feature <slug>]... [--input <file>]` | Create an open release plan manifest at `.qa/plans/<release-id>.md` (defaults to `all` baseline `P0` cases) |
| `update <release-id> [--add-task <id>]... [--remove-task <id>]... [--base <ref>] [--clear-base] [--baseline <all|automated|impacted|none>] [--include-case <tc_8>]... [--remove-case <tc_8>]... [--include-feature <slug>]... [--remove-feature <slug>]... [--input <file>]` | Update tasks, base ref, baseline mode, explicit inclusions, or notes on an open plan |
| `list [--archived]` | List open release plans, or closed releases with `--archived` |
| `cancel <release-id>` | Remove an open release plan manifest while leaving active audits intact |
| `cases <release-id> [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>] [--risk <high|medium|baseline>]... [--priority <P0|P1|P2|P3|unclassified>]... [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>]... [--summary-only]` | Compute live release cases (contract v2) by risk tier, static priority, disposition, collisions, test hints, multi-repo staleness, and scope warnings |
| `close <release-id> [--rollover <task-id>]... [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>] [--accept-risk <reason>]` | Validate close gates and atomically archive the materialized plan and shipped audits |
| `view <release-id> [--base <ref>] [--source <slug>=<path>]... [--source-base <slug>=<ref>]... [--proof <file>]` | Write a read-only HTML view under the OS temp directory (omit `--base`, `--source`, `--source-base`, and `--proof` for archived releases), adding an open audit findings and pending settlements table when any exist |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what
failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Review open plans first.** Follow [the release plan format contract](references/plan-format.md).
   Run `plan list` to inspect existing open plans. If an earlier release plan is still open, prompt
   the engineer to confirm whether to close it first or open a parallel release plan. If `plan list`
   warns that a legacy open plan omits `baseline` in frontmatter (which reads as `none` so existing
   in-flight releases do not silently expand), surface the warning and offer to set it explicitly
   with `plan update <release-id> --baseline <mode>`.
2. **Collect task IDs and verify active audits.** Gather task IDs from the request or by checking
   active files directly in `.qa/audits/` (excluding `.qa/audits/archive/`). Flag any task ID that
   lacks an active audit file—or any task already archived under an earlier release, which requires
   a reopened revision suffix via `/qa-audit`—and wait for the engineer's decision before running
   `plan create` or `plan update`.
3. **Create or update the open manifest.** Either command takes an optional `.qa/` base git ref
   (`--base <ref>`, scoped strictly to `.qa/features/` Rule diffs in the `.qa/` repository),
   baseline mode (`--baseline all | automated | impacted | none`; new plans default to `all`, while
   updating a legacy open plan without `--baseline` persists `none` to preserve its scope), explicit
   case or feature inclusions, and single-line release notes (written to an OS temp or scratch JSON
   file and passed with `--input <file>`).
   - **New plan:** once steps 1 and 2 are clear and the request gives a release ID, run
     `plan create` without confirming the values, since the plan is a draft: pass the step 2 task
     IDs and what the request gives, and leave the rest at the CLI defaults. A missing release ID
     is the one value to ask for. Then report the release ID, tasks, base ref (or none),
     baseline mode, and any concurrent-plan overlap notices returned, and that
     `plan update <release-id>` changes the tasks, base ref, baseline mode, inclusions, or notes.
   - **Existing open plan:** confirm the changes with the engineer, run `plan update`, and report
     the active baseline mode and any concurrent-plan overlap notices returned.
4. **Fetch the summary first, then targeted slices or HTML view.** Run
   `plan cases <release-id> --summary-only` (passing `--base <ref>` for `.qa/features/` graph diffs,
   repeatable `--source <slug>=<path>` for runtime SUT checkout or worktree overrides, repeatable
   `--source-base <slug>=<ref>` for unaudited SUT source-code checks, or `--proof <file>` pinned to
   the QA/automation repository commit when supplied) before requesting case rows so large releases
   do not overflow chat context. Report the contract v2 summary counts (total, active `baseline`
   mode, by risk tier — `high`, `medium`, `baseline` — by disposition — `manual_required`,
   `automated_conditional`, `verified_skip` — and by static Test Case priority — `P0`–`P3` and
   `unclassified` — plus any `unautomated_baseline_p0` gap count), QA-repo proof pinning status and
   rejection reasons, uncovered affected Rules, unscoped feature risks, advisory file overlaps,
   unaudited source files or Rules, per-task staleness across SUT repositories (flagging stale SUT
   commits, pending pre-dev code audits waiting on post-dev Tier 3 verification, unconfigured source
   repositories, unavailable local checkouts that need mapping in `.qa/project.local.md` or
   `--source`, and external PR diffs that cannot be verified for drift locally without a checkout),
   white-box test hints (each carrying its `finding_priority`, `P0`–`P3` or `null`), and any
   plain-language warnings (such as decoupled source repositories left unchecked without
   `--source-base`, unautomated baseline `P0` cases skipped under `automated` mode (suggest
   automating only those not marked `automation: never`, which are run by hand), unclassified
   Test Cases left unassessed under an active baseline, `P0` baseline inflation above suite
   thresholds, open audit regressions escalating cases to manual review along with the escalating
   task ID, unmodeled or uncovered audit impact pointers noted without blocking close, legacy open
   plans defaulting omitted `baseline` to `none`, or static `--priority` filtering excluding
   unclassified cases). Then fetch targeted slices using repeatable `--risk`, `--disposition`,
   static `--priority` (`P0`–`P3` or `unclassified`), or `--feature` filters (inspecting
   `inclusion_sources` to see whether a row came from `impact`, `audit_impact`, `explicit_include`,
   or `baseline_p0`), or invoke `plan view <release-id>` when the engineer wants the full read-only
   HTML page.
   - Keep the two priorities apart when reporting: **Test Case Priority** (`P0`–`P3` on a Test Case)
     drives case selection and `--priority` filtering, while **Finding Priority** (`P0`–`P3` on an
     audit finding or white-box test hint) only orders triage. Finding Priority never changes a
     case's disposition, risk tier, or any close gate.
   - Freshly dismissed impact candidates saved by `/qa-impact` (`--persist`) drop out of the manual
     execution queue whenever their Rule base/target digests and Case edge digests remain valid and no
     collision or explicit/`P0` baseline inclusion applies, and are summarized separately via
     `dismissed_impact_count` / `dismissed_impact_cases` (while stale dismissals or missing base comparisons warn and keep those Cases in scope).
   - Direct the engineer to `/qa-deep-dive <TASK-ID>` when unscoped features or pending settlements
     (`V-xx [pending-rule]`, `W-xx [resolved:promote-to-rule]`, or bare `[resolved]` findings)
     need a Rule, `/qa-audit <TASK-ID>` when open findings, unfixed defects, pending pre-dev code
     audits, or stale code changes need verification, and `/qa-execute` when planned release cases
     are ready to run.
5. **Confirm close parameters and archive atomically.** Before running `plan close`, explicitly
   confirm with the engineer:
   - which tasks ship in this release versus which move to `--rollover <task-id>`,
   - whether `--base <ref>` (`.qa/` Rule diffs), `--source <slug>=<path>` / `--source-base <slug>=<ref>`
     (SUT source checks), and QA-repo commit-pinned `--proof <file>` should gate the close, and
   - any `--accept-risk "<reason>"` rationale if shipped tasks carry open risks, unfixed defects,
     pending code audits, or pending settlements.
   Close refuses a shipped task with a pending pre-dev Shift-Left code audit (cannot ship until
   Tier 3 code inspection is audited and reconciled, rolled over with `--rollover`, or explicitly
   risk-accepted) and refuses any shipped task with a pending settlement, even when its audit is
   `clean` with zero findings. Name every blocking or pending item the refusal lists and offer
   these paths, each a decision for the engineer: run post-dev `/qa-audit <TASK-ID>` for a pending
   code audit (or reconcile non-code work), settle a pending Rule with `/qa-deep-dive <TASK-ID>`,
   mark a finding `[resolved:no-rule]` or a `V-xx` `[invalidated]` through `/qa-audit <TASK-ID>`,
   roll the task over, or accept the risk. Detach any shipped task still listed in another open plan
   (via `plan update` or `plan cancel`), then run `plan close` to archive the materialized release
   bundle and shipped audits under `.qa/audits/archive/<release-id>/` (where archived `plan.md`
   records the QA/automation repository commit and proof commit, while each archived task audit
   retains its SUT `source_commits`). Report the archived paths and any close warnings (including
   warnings when Tier 3 code auditing was skipped or partial for unconfigured or unavailable source
   repositories, or when `.qa/` or decoupled source base diffs were unchecked).
