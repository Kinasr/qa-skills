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
| `check <task-id>` | Read and validate `.qa/audits/<TASK-ID>.md`, returning findings, verified behaviors, impact entries and summary counts, open counts, pending settlements, priority order, matched Rules that no longer exist, and scrubbed `conventions` (pass `audit check <task-id> [--summary]` to omit settled/inactive bodies and input digests and cap recent facts/decisions) |
| `digest <task-id> [--source <slug>=<path>...] [--repos <slug>...] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...] [--committed-only] [--code-less] [--input <file>]` | Compute rebase-resilient digests across Tier 1–2 inputs, Rules, and resolved SUT source checkouts or external PR diffs, and diff changed keys against the stored audit |
| `reconcile <task-id> --input <file> [--source <slug>=<path>...]` | Merge findings, verified behaviors, impact entries (`upsert_impacts` / `dismiss_impacts`), observed facts, digests, touched lists (`<slug>:<posix-path>` code paths), multi-repo watermarks (`source_commits`, `source_statuses`, `tiers_audited`, `code_status`), and decisions atomically |
| `deferred [--feature <slug>]` | List active deferred questions across `.qa/audits/` |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what
failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Resolve task ID and external inputs.** If `<TASK-ID>` was omitted, derive or ask the engineer
   to confirm a valid task ID (letters, digits, `.`, `_`, `-`, up to 64 characters). Fetch any
   referenced external tracker issues (including every comment, and any `` `[qa-skills] Parked questions:` ``
   or `` `[qa-skills] Audit findings:` `` comment) or remote PR diffs using host tools; `qa.mjs` stays strictly offline.
   - When auditing a remote PR without a local checkout, fetch the patch via host tools and
     stream or write it directly into an OS temp or scratch JSON `--input` file (`external_diffs`
     entries with `slug`, optional `head_sha`/`base_ref`, and `diff`) via shell/host commands—never
     paste multi-MB patches into LLM context. Do not combine `external_diffs` with `--code-less` or
     with `--source` for the same repository slug.
2. **Initialize or inspect the audit record.** Follow [the audit format contract](../references/audit-format.md).
   If `.qa/audits/<TASK-ID>.md` does not exist yet, call `audit init <TASK-ID>` (optionally seeding
   initial metadata via `--input <file>`). Otherwise call `audit check <TASK-ID> --summary` and
   `audit deferred` to inspect existing findings and active deferred questions (full
   `audit check <TASK-ID>` remains available when full historical facts, decisions, input digests,
   or settled/inactive details are needed).
   Apply the returned `conventions` (`## General` and `## Audit` from `.qa/conventions.md`; the
   `## Audit` section may hold the team's `P0`–`P3` finding-priority rubric, which replaces the
   built-in rubric in the audit format contract) to audit
   workflow, scope focus, finding-priority rubric, and phrasing only. They never override Invariants, the 4-Tier Source
   Authority Ladder, or committed `.qa/features/` Rules.
3. **Compute rebase-resilient digests across single-pass or Shift-Left workflows.** Write normalized
   Tier 1–2 inputs (`prompt`, `tracker`/`trackers` with normalized `comments: [{ body: "..." }]` plain text so outbound `[qa-skills]` bot comments are filtered cleanly, `specs`) and any `external_diffs` to an OS temp
   or scratch JSON file and run
   `audit digest <TASK-ID> [--source <slug>=<path>...] [--repos <slug>...] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...] [--committed-only] [--code-less] --input "<file>"`:
   - **Worktree and multi-repo scoping:** pass `--source <slug>=<path>` to point a configured or
     ad-hoc slug at a local checkout or worktree (local paths are scrubbed to `<source:<slug>>`);
     pass `--repos <slug>` to restrict the audit to a subset of configured repositories, and qualify
     `--base <slug>=<ref>` / `--head <slug>=<ref>` whenever more than one local repo is in scope.
   - **Two-stage Shift-Left vs. single-pass post-dev:**
     - *Stage 1 (pre-dev, spec-only):* pass `--code-less` before implementation exists. This digests
       Tier 1–2 inputs and Rules without requiring SUT checkouts or code changes (`code_status` is
       `pending` when `source_repos` are configured, or `not_applicable` when none are configured).
       Pending code blocks Rule settlement via `/qa-deep-dive` until Tier 3 runs (or unless
       non-code work is reconciled as `not_applicable`).
     - *Stage 2 (post-dev re-audit) or single-pass post-dev:* run `audit digest` without
       `--code-less` once code is available locally or via `external_diffs`. When transitioning from
       a pending pre-dev audit, `audit digest` marks the code lens stale so Tier 3 runs and updates
       `tiers_audited`, `source_commits`, `source_statuses`, and `code_status`, unblocking Rule
       settlement.
   - **Source status, warnings, and unconfigured setups:**
     - If `audit digest` reports an `unconfigured` `code_status` (no `source_repos` configured and no
       `--source` or `external_diffs` given), audit the specification only: rerun the same digest
       with `--code-less`, and tell the engineer, then and in the step 6 summary, that this audit
       covers the specification only, that code was not audited, and that `/qa-init` can add source
       repositories.
       Ask instead of rerunning when skipping code would hide a gap: the request mentions a code change,
       pull request, diff, checkout, or git ref or range (including `--base`, `--head` or
       `--committed-only`); the digest notes a prior single-repo audit without `source_repos`
       (`legacy_same_repo_audit_detected`); or the existing audit expects or covers code
       (`code_status` is `pending`, `partial` or `audited`, `tiers_audited` includes `code`, or a
       `source_statuses` entry is other than `pending`). Tell the engineer that `.qa/` is decoupled
       from SUT code by default and prompt them to run `/qa-init` to declare `source_repos` (and local
       paths in `.qa/project.local.md`), or pass `--source <slug>=<path>`, `external_diffs`, or
       `--code-less`. Offer `--code-less` only when nothing has audited code: no prior single-repo
       notice, `code_status` neither `audited` nor `partial`, no `code` in `tiers_audited`, and every
       `source_statuses` entry `pending`. When offering it for a `pending` audit, say that it marks
       the work as non-code and lifts the pending-code gate. For a prior single-repo audit, explain
       that monorepo setups must explicitly opt in with `same_repo: true` under `source_repos` in
       `.qa/project.md` via `/qa-init`.
     - If a configured repository is unavailable locally, prompt the engineer to map its checkout in
       `.qa/project.local.md`, pass `--source <slug>=<path>`, or supply `external_diffs`. Surface any
       remote URL mismatch warnings returned by the digest.
   - **No-op delta re-audits:** if the audit is already settled, `audit digest` reports zero
     changed keys and no stale lenses, and there are no new prompt overrides or unresolved
     findings, skip dispatching audit lenses. Call
     `audit reconcile <TASK-ID> --input "<file>" [--source <slug>=<path>...]` with
     `delta_kind: "non_behavioral"`, the current `source_commits` / `head_sha`, and a brief
     `decisions` note so the audit stays settled.
   - Otherwise, note which audit lenses are marked stale because their inputs changed or they have not run yet.
4. **Dispatch fresh isolated lens subagents for stale inputs.** Never chain slash skills; spawn
   fresh subagents for each needed lens (`spec`, `code` when not `--code-less` and Tier 3 is in
   scope, and optional `probe`), passing the task context, the existing `.qa/audits/<TASK-ID>.md`
   summary from `audit check <TASK-ID> --summary`, the digest scope summary and per-repo statuses,
   the returned `conventions`, and the shared reference files.
   Summarize existing findings, `V-xx`, and `I-xx` entries compactly (ID, status or tier token, one-line
   summary; `audit check <TASK-ID> --summary` already omits bodies for `[settled:...]`, `[invalidated]`,
   and `[dismissed]` entries, and full `audit check <TASK-ID>` remains available when full history
   or settled/inactive details are needed) so lenses do not re-report behaviors or impacts already recorded.
   Each lens:
   - **Spec lens (Tiers 1–2):** reads [the audit format contract](../references/audit-format.md) and
     [the spec audit procedure](../references/audit-spec.md).
   - **Code lens (Tier 3):** reads [the audit format contract](../references/audit-format.md) and
     [the code audit procedure](../references/audit-code.md), inspecting resolved SUT checkout(s)
     or external PR diffs (never `.qa/` unless `same_repo: true`) and returning findings plus
     repo-qualified `<slug>:<posix-path>` `code_touched` and `inspected_files` paths.
   - **Live probe lens (Tier 4, optional):** when a non-production target is configured (read the active Target origin from `qa.mjs` CLI output rather than reading `.qa/project.md` directly so `.qa/project.local.md` overrides apply) and reachable, reads [the audit format contract](../references/audit-format.md)
     and [the live probe procedure](../references/audit-probe.md), using read-only `qa.mjs probe`
     within the 40-action cap and returning scrubbed single-line observed facts plus findings.
5. **Reconcile findings, impacts, watermarks, and digests.** If the code lens read 1-hop repository
   files outside the diff, re-run `audit digest <TASK-ID>` with those `<slug>:<posix-path>`
   `inspected_files` so their `file:<slug>:<path>` digests are recorded.
   Deduplicate `V-xx` and `I-xx` candidates across lenses (same behavior or impact area reported by
   Spec, Code, or Probe becomes one entry), assign each finding a `P0`–`P3` priority per the `## Audit` rubric or the built-in
   rubric (omitting `priority` on delta updates where severity is unchanged; never attach priorities to
   `V-xx` or `I-xx`), and write
   a temp JSON payload with `source_commits`, `source_statuses`, `tiers_audited` (the tiers actually
   audited, such as `["prompt", "spec"]` for pre-dev `--code-less` or adding `"code"` / `"probe"`
   after Tier 3 / 4), `code_status`, `upsert_findings` (including `implicates` targets on `C-xx` conflicts;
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
   edits leave a `"settled"` audit settled), `observed_facts`, `features_touched`, `rules_touched`,
   `code_touched` (`<slug>:<posix-path>` entries), `input_digests`,
   `delta_kind`, and `decisions`, then run `audit reconcile <TASK-ID> --input "<file>" [--source <slug>=<path>...]`.
6. **Handle chat answers in-turn, settlement readiness, and Rule drift recovery.** Summarize the
   audit status, `code_status` and per-repo `source_statuses` / `source_commits`, open risks by prefix
   (`C-xx`, `G-xx`, `W-xx`, `Q-xx`, highest priority first), verified behaviors (`V-xx`), active
   task impact entries (`I-xx` by tier with `Affects:` pointers; these never block settlement), any
   conflicts blocking settlement, and observed facts. Surface any `priority_changes` the reconcile
   reported, any `missing_matched_rules` (a `V-xx [matches:...]` whose Rule no longer exists; offer to
   mark it `[invalidated]`), and every item in `pending_settlements` (what still needs a Rule or a
   `[resolved:no-rule]` / `[invalidated]` decision). Record an engineer's priority override from chat
   by reconciling the finding with the new `priority`. When the
   engineer answers open questions, triages findings, or dismisses/adjusts `I-xx` impacts in chat, record their exact answers in-turn
   by running `audit reconcile <TASK-ID> --input "<file>"` (updating statuses—such as resolving `C-xx`,
   `G-xx`, or `Q-xx`, deferring `Q-xx`, or triaging `W-xx`—updating or dismissing `I-xx`, and appending a `decisions` entry).
   - If `code_status` is `pending` (Shift-Left pre-dev audit), explain that Rule settlement waits
     until a post-dev Tier 3 code audit is run and reconciled (or until non-code work is explicitly
     reconciled as `not_applicable`).
   - If committed Rules in `.qa/features/` changed on disk after the last digest and block Rule
     settlement later, recover by re-running `audit digest`, re-auditing the affected stale lenses
     against the updated Rules, and running `audit reconcile` before retrying `/qa-deep-dive`.
   - When findings or `V-xx [pending-rule]` behaviors are ready to become Rules, let the engineer
     know they can run `/qa-deep-dive <TASK-ID>`.
