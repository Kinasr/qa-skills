---
name: qa-audit
description: Audit a task across prompt, spec, code, and live app into .qa/audits/<TASK-ID>.md with rebase-resilient delta re-audits.
disable-model-invocation: true
---

# /qa-audit

(`/qa-audit [<TASK-ID>] [<ref>...]`) evaluates a task against the 4-Tier Source Authority Ladder
(`User Prompt > Feature Spec/Ticket > Source Code/Diff > Live App Probe`) and cross-checks
committed `.qa/features/` Rules. It records verified behaviors (`V-xx`), open conflicts, gaps,
white-box risks, questions (each optionally ranked `P0`–`P3`), non-blocking task impact pointers
(`I-xx` across `direct_change`, `cross_feature_regression`, and `sanity_check`), observed facts,
and decisions in `.qa/audits/<TASK-ID>.md`.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Only write `.qa/audits/<TASK-ID>.md` through
  `qa.mjs audit`, and leave `.qa/features/` untouched (Rule settlement runs through `/qa-deep-dive`).
- **Keep credentials with the engineer: never ask for a credential or secret.**
- **The tracker is read-only except `/qa-publish`.**
- **Answers are the engineer's: never resolve an open finding or answer a question yourself.** Only
  update a finding's status after the engineer answers or confirms in chat.
- **Keep `.qa/observations/` untouched.** Record live probe evidence solely in `## Observed Facts`
  inside `.qa/audits/<TASK-ID>.md`.

## The CLI

Every deterministic audit operation runs from the repository root (`--root` defaults to `./.qa`)
through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`,
prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs audit <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch
directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Action | Purpose |
|---|---|
| `init <task-id> [--input <file>]` | Create `.qa/audits/<TASK-ID>.md` at open status, returning scrubbed `conventions` |
| `check <task-id>` | Read and validate `.qa/audits/<TASK-ID>.md`, returning findings, verified behaviors, impact entries and summary counts, open counts, pending settlements, priority order, matched Rules that no longer exist, and scrubbed `conventions` |
| `digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>]` | Compute rebase-resilient input digests and diff changed keys against the stored audit |
| `reconcile <task-id> --input <file>` | Merge findings, verified behaviors, impact entries (`upsert_impacts` / `dismiss_impacts`), observed facts, digests, touched lists, and decisions atomically |
| `deferred [--feature <slug>]` | List active deferred questions across `.qa/audits/` |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what
failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Resolve task ID and external inputs.** If `<TASK-ID>` was omitted, derive or ask the engineer
   to confirm a valid task ID (letters, digits, `.`, `_`, `-`, up to 64 characters). Fetch any
   referenced external tracker issues (including every comment, and any `` `[qa-skills] Parked questions:` ``
   comment) or sibling-repo PR diffs using host tools; `qa.mjs` stays strictly offline.
2. **Initialize or inspect the audit record.** Follow [the audit format contract](../references/audit-format.md).
   If `.qa/audits/<TASK-ID>.md` does not exist yet, call `audit init <TASK-ID>` (optionally seeding
   initial metadata via `--input <file>`). Otherwise call `audit check <TASK-ID>` and
   `audit deferred` to inspect existing findings and active deferred questions.
   Apply the returned `conventions` (`## General` and `## Audit` from `.qa/conventions.md`; the
   `## Audit` section may hold the team's `P0`–`P3` finding-priority rubric, which replaces the
   built-in rubric in the audit format contract) to audit
   workflow, scope focus, finding-priority rubric, and phrasing only. They never override Invariants, the 4-Tier Source
   Authority Ladder, or committed `.qa/features/` Rules.
3. **Compute rebase-resilient digests and handle no-op delta re-audits.** Write normalized prompt
   and fetched tracker payloads to an OS temp JSON file and run
   `audit digest <TASK-ID> [--base <ref>] [--head <ref>] [--committed-only] --input "<file>"`.
   - If the audit is already settled, `audit digest` reports zero changed keys, and there are no new
     prompt overrides or unresolved findings, skip dispatching audit lenses. Call
     `audit reconcile <TASK-ID> --input "<file>"` with `delta_kind: "non_behavioral"`, the current
     head commit, and a brief `decisions` note so the audit stays settled.
   - Otherwise, note which lenses have changed inputs or have not run yet.
4. **Dispatch fresh isolated lens subagents for stale inputs.** Never chain slash skills; spawn
   fresh subagents for each needed lens, passing the task context, existing `.qa/audits/<TASK-ID>.md`
   summary, the returned `conventions`, and the shared reference files. Summarize existing findings,
   `V-xx`, and `I-xx` entries compactly (ID, status or tier token, one-line summary; for
   `[settled:...]`, `[invalidated]`, and `[dismissed]` entries, omit the body) so lenses do not
   re-report behaviors or impacts already recorded.
   Each lens:
   - **Spec lens (Tiers 1–2):** reads [the audit format contract](../references/audit-format.md) and
     [the spec audit procedure](../references/audit-spec.md).
   - **Code lens (Tier 3):** reads [the audit format contract](../references/audit-format.md) and
     [the code audit procedure](../references/audit-code.md), returning findings and inspected
     1-hop file paths.
   - **Live probe lens (Tier 4, optional):** when a non-production target is configured (read the active Target origin from `qa.mjs` CLI output rather than reading `.qa/project.md` directly so `.qa/project.local.md` overrides apply) and reachable, reads [the audit format contract](../references/audit-format.md)
     and [the live probe procedure](../references/audit-probe.md), using read-only `qa.mjs probe`
     within the 40-action cap and returning scrubbed single-line observed facts plus findings.
5. **Reconcile findings, impacts, and digests.** If the code lens read 1-hop repository files outside the diff,
   re-run `audit digest <TASK-ID>` with those `inspected_files` so their digests are recorded.
   Deduplicate `V-xx` and `I-xx` candidates across lenses (same behavior or impact area reported by
   Spec, Code, or Probe becomes one entry), assign each finding a `P0`–`P3` priority per the `## Audit` rubric or the built-in
   rubric (omitting `priority` on delta updates where severity is unchanged; never attach priorities to
   `V-xx` or `I-xx`), and write
   a temp JSON payload with `upsert_findings` (including `implicates` targets on `C-xx` conflicts;
   omit `status` when updating a `[settled:...]` finding, since reconcile never changes it, and for a
   regression against one pass an `[open]` `C-xx` with `Implicates:` naming its settled Rule(s) in
   the same payload and explain the break in `decisions`),
   `upsert_verified` (`V-xx` entries as `[pending-rule]` or `[matches:...]`, or `[invalidated]` when
   a follow-up change broke one; when invalidating a `V-xx` that carried `[matches:...]` or
   `[settled:...]`, pass an `[open]` `C-xx` with `Implicates:` naming that Rule in the same payload,
   and explain the break in `decisions`; for a scope cut, also replace `rules_touched` to drop the
   cut Rule), `upsert_impacts` (`I-xx` entries across `direct_change`, `cross_feature_regression`, and
   `sanity_check` with optional syntax-valid `affects`: `feature:<slug>`, `rule_<8>`, `tc_<8>`),
   `dismiss_impacts` (retiring obsolete `I-xx` IDs to terminal `[dismissed]`; non-blocking impact
   edits leave a `"settled"` audit settled), `observed_facts`, `features_touched`, `rules_touched`, `code_touched`, `input_digests`,
   `delta_kind`, and `decisions`, then run `audit reconcile <TASK-ID> --input "<file>"`.
6. **Handle chat answers in-turn and report.** Summarize the audit status, open risks by prefix
   (`C-xx`, `G-xx`, `W-xx`, `Q-xx`, highest priority first), verified behaviors (`V-xx`), active
   task impact entries (`I-xx` by tier with `Affects:` pointers; these never block settlement), any
   conflicts blocking settlement, and observed facts. Surface any `priority_changes` the reconcile
   reported, any `missing_matched_rules` (a `V-xx [matches:...]` whose Rule no longer exists; offer to
   mark it `[invalidated]`), and every item in `pending_settlements` (what still needs a Rule or a
   `[resolved:no-rule]` / `[invalidated]` decision). Record an engineer's priority override from chat
   by reconciling the finding with the new `priority`. When the
   engineer answers open questions, triages findings, or dismisses/adjusts `I-xx` impacts in chat, record their exact answers in-turn
   by running `audit reconcile <TASK-ID> --input "<file>"` (updating statuses—such as resolving `C-xx`,
   `G-xx`, or `Q-xx`, deferring `Q-xx`, or triaging `W-xx`—updating or dismissing `I-xx`, and appending a `decisions` entry). When
   findings or `V-xx [pending-rule]` behaviors are ready to become Rules, let the engineer know they can run
   `/qa-deep-dive <TASK-ID>`.
