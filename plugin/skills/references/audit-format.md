# Audit Format and Authority Contract

Shared specification for `.qa/audits/<TASK-ID>.md`, the 4-Tier Source Authority Ladder, finding states, and delta re-audit rules.

## 1. Active Path and Task ID

- Active per-task audits live at one permanent path: `.qa/audits/<TASK-ID>.md`.
- `<TASK-ID>` must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (for example `DEMO-101` or `auth-token-refresh`).
- Active audit files never move into release subdirectories while open, clean, or settled.

## 2. Frontmatter Schema

Frontmatter uses flat YAML scalars and flat lists only (all string scalars and list items double-quoted, `null` for absent nullable scalars, `[]` for empty lists). Do not add nested maps, `open_risks`, or `blast_radius`:

```yaml
---
task_id: "DEMO-101"
status: "open"
head_sha: "0123456789abcdef0123456789abcdef01234567"
ticket_updated_at: "2026-12-01T18:00:00Z"
code_status: "audited"
features_touched:
  - "auth"
rules_touched:
  - "rule_1a2b3c4d"
code_touched:
  - "api:src/auth/login.ts"
source_commits:
  - "api=0123456789abcdef0123456789abcdef01234567"
tiers_audited:
  - "prompt"
  - "spec"
  - "code"
source_statuses:
  - "api=audited"
input_digests:
  - "code:api:repo=sha256:..."
  - "file:api:src/auth/session.ts=sha256:..."
  - "prompt:user=sha256:..."
  - "rules:auth=sha256:..."
  - "spec:docs/auth.md=sha256:..."
  - "tracker:DEMO-101=sha256:..."
---
```

- **Required keys:** `task_id`, `status` (`"open" | "clean" | "settled"`), `head_sha` (40-char commit SHA when a single source commit is active, or `null` when multi-repo or pre-dev), `input_digests` (`"<kind>:<id>=sha256:<hex>"` entries).
- **Optional nullable scalars:** `ticket_updated_at` (`string | null`), `code_status` (`"audited" | "partial" | "pending" | "unconfigured" | "not_applicable" | null`; omitted when `null`).
- **Optional list keys:** `features_touched`, `rules_touched`, `code_touched` (`"<slug>:<posix-path>"` entries, scrubbed of local checkout prefixes to `<source:<slug>>`), `source_commits` (`"<slug>=<40-char-sha>"`), `tiers_audited` (`"prompt" | "spec" | "code" | "probe"`), `source_statuses` (`"<slug>=<audited|external_diff|pending|empty_diff|unavailable>"`).
- `open_risks` is never stored in frontmatter; `qa.mjs` derives open counts directly from `## Findings` headings outside fenced code blocks.

## 3. Body Sections

An audit file has up to five top-level sections in canonical order on write (accepted in any order on read):

1. `## Verified` (optional) — `V-xx` behaviors confirmed to work, recorded alongside problems (see section 5a). The CLI omits the section while empty.
2. `## Findings` — structured finding headings (`### <ID> (<Label>) [<P0-P3>]? [<token>] <summary>`, where the optional `[P0]`–`[P3]` priority sits before the status token) with optional `Implicates:` metadata on `C-xx` and evidence prose below.
3. `## Impact` (optional) — non-blocking `I-xx` task-scoped change and cross-feature regression pointers (see section 5d). The CLI omits the section while empty.
4. `## Observed Facts` — chronological, secret-scrubbed observations recorded from live probing via `audit reconcile`.
5. `## Decisions` — one flat chronological bullet list (`- <note>`) recording status transitions, engineer answers, overrides, and no-op delta refreshes.

Do not add `## Unverified Hints` or duplicate deferred questions into `.qa/features/<slug>/rules.md`. Unverified leads remain in `## Findings` as `W-xx [resolved:test-hint]` or `Q-xx`.

## 4. 4-Tier Source Authority Ladder

Evaluate truth in strict descending order when sources disagree:

1. **Tier 1 — User Prompt:** explicit instructions or overrides stated by the engineer for the active task.
2. **Tier 2 — Feature Spec / Ticket:** requirements in product docs, linked issues, or local Markdown specs.
3. **Tier 3 — Source Code / Diff:** actual implementation, types, validation logic, and error paths on the branch.
4. **Tier 4 — Live App Probe:** read-only observed DOM and HTTP behavior from a running target.

Cross-check all four tiers against existing committed `.qa/features/<slug>/rules.md` Rules. Surface contradictions as `C-xx` findings instead of silently overwriting committed Rules.

## 5. Finding Prefixes, Tokens, and Deferral Rules

Every finding uses a machine-checked heading outside fenced code blocks:

- `### C-01 (Conflict) [open] <Short summary>`
- `### G-01 (Gap) [open] <Short summary>`
- `### W-01 (White-Box Risk) [open] <Short summary>`
- `### Q-01 (Question) [open] <Short summary>`
- `### G-02 (Gap) [P1] [open] <Short summary>` (with a Finding Priority)

Per-prefix suffix numbers (`01`, `02`, ...) increment monotonically (`max(existing) + 1`) and are never recycled. Omit `id` and supply `prefix` when creating a new finding in `audit reconcile`; pass `id` to update an existing finding.

`[settled:...]` on a finding is stamped only by `audit settle`; `audit reconcile` never writes it on any prefix, even when the value is unchanged. A settled `C/G/W/Q` finding's status is immutable through `audit reconcile`: omit `status` to edit its summary, body, priority, or implicates. When a later change regresses a settled finding, leave it settled and open a new `[open]` `C-xx` whose `Implicates:` names the settled Rule(s), recording the link in `## Decisions` (the same companion `C-xx` used for a broken `V-xx`).

| Prefix | Label | Allowed Status Tokens | Deferral Permitted? | Settlement Rule |
|---|---|---|---|---|
| `C-xx` | `Conflict` | `[open]`, `[resolved]`, `[resolved:no-rule]`, `[settled:rule_<8>[,rule_<8>...]]` | No | Blocks implicated Rules/Features (or all Feature writes/settlements when `Implicates:` is missing/empty) while `[open]`. |
| `G-xx` | `Gap` | `[open]`, `[resolved]`, `[resolved:no-rule]`, `[settled:rule_<8>[,rule_<8>...]]` | No | Blocks `settled` while `[open]`; requires `[resolved]` before settling into `rule_<8>`. |
| `W-xx` | `White-Box Risk` | `[open]`, `[resolved:promote-to-rule]`, `[resolved:defect]`, `[resolved:defect-fixed]`, `[resolved:test-hint]`, `[settled:rule_<8>[,rule_<8>...]]` | No (bare `[resolved]` and `[resolved:no-rule]` forbidden) | Only `[resolved:promote-to-rule]` becomes a Rule; `[resolved:defect]` (bug confirmed, not yet fixed), `[resolved:defect-fixed]` (the defect is fixed), and `[resolved:test-hint]` never block `settled` and never become Rules. An unfixed `[resolved:defect]` blocks closing a release unless the risk is accepted. |
| `Q-xx` | `Question` | `[open]`, `[resolved]`, `[resolved:no-rule]`, `[deferred]`, `[settled:rule_<8>[,rule_<8>...]]` | Yes | Only `Q-xx` may carry `[deferred]` without blocking `settled`. Deferred questions stay in `.qa/audits/<TASK-ID>.md` only. |

`[resolved:no-rule]` (on `C-xx`, `G-xx`, `Q-xx`) records that the engineer answered the finding and no Rule should be written. It never settles into a Rule and never counts as a pending settlement. A bare `[resolved]` `C-xx`/`G-xx`/`Q-xx` is a pending settlement: settle it into one or more Rules or mark it `[resolved:no-rule]`.

### 5a. Verified Behaviors (`V-xx`)

`## Verified` records behaviors the audit confirmed working, so settlement can turn them into Rules without waiting on a problem. Each entry uses `### V-01 (Verified) [<token>] <Short summary>` with optional evidence prose below. `V-xx` never carries a `[P0]`–`[P3]` priority or `Implicates:`. Numbers increment monotonically (`max(existing) + 1`) and are never recycled.

| Token | Meaning |
|---|---|
| `[pending-rule]` | Behavior verified across Prompt, Spec, and Code with no committed Rule yet; awaits a Rule via `audit settle`. |
| `[matches:rule_<8>[,rule_<8>...]]` | Behavior verified against existing committed Rule(s) that the task diff directly exercises. |
| `[settled:rule_<8>[,rule_<8>...]]` | Settled into the listed Rule(s) via `audit settle` (stamped by the CLI; `audit reconcile` never writes it on any prefix). |
| `[invalidated]` | Terminal: a later change broke the behavior or a scope cut dropped the requirement. Never leave `[invalidated]`; allocate a new `V-xx` instead. |

Inclusion bar (diff-scoped): record a `V-xx` only for behavior the task's change directly exercises or introduces. Never record passive baseline invariants the diff does not touch. Use `[pending-rule]` when no committed Rule covers the behavior and `[matches:...]` when one does. Several lenses may report the same behavior, so deduplicate `V-xx` candidates before reconciling.

Invalidation: when a later commit breaks a `V-xx`, set it `[invalidated]` and record why in `## Decisions`. If the `V-xx` carried `[matches:...]` or `[settled:...]`, the break contradicts a committed Rule, so open an `[open]` `C-xx` in the same reconcile with `Implicates:` naming that Rule. If it was an unsettled `[pending-rule]`, open a `G-xx` or `W-xx` without `Implicates:` instead. When a scope cut drops a Rule from the task, remove it from `rules_touched` with `{ "mode": "replace", "items": [...] }`; `[matches:...]` Rules are otherwise unioned into `rules_touched` automatically.

### 5b. Finding Priority and the Built-in Rubric

Finding Priority is an optional triage tag on `C-xx`/`G-xx`/`W-xx`/`Q-xx` findings (not `V-xx`): `[P0]`–`[P3]` written before the status token, such as `### C-02 (Conflict) [P0] [open] <summary>`. Omit it to leave the finding unprioritized. It only orders triage output (`audit check` `priority_order`, `audit view`, `audit deferred`, and `plan view`); it never changes status, settlement, or `/qa-plan` release gates, and it is distinct from a Test Case's static Test Case Priority. Audit headings keep the `[P0]` form; tracker comments write `Finding Priority P0`.

Assign priority by the `## Audit` team rubric in the returned Conventions when one is defined; otherwise use this built-in rubric:

| Finding Priority | Default criteria |
|---|---|
| `P0` (Critical / Blocker) | Security or auth bypass, data loss or corruption, broken core workflow, billing or payment integrity defect, or unhandled 500/crash on a primary path. |
| `P1` (High / Major) | Broken secondary workflow, incorrect business-rule calculation, missing required validation or permission guard, or clear Spec-vs-Code contradiction. |
| `P2` (Medium / Normal) | Edge-case defect with a workaround, non-critical specification gap, or ambiguous requirement needing confirmation before release. |
| `P3` (Low / Minor) | Cosmetic, copy, or minor UX polish, low-impact question, or defensive white-box test hint. |

On a delta re-audit, omit `priority` for findings whose severity has not changed so the existing value stays. Supply `priority` (or `null` to clear it) only to change it deliberately, such as when the engineer reprioritizes in chat; `audit reconcile` reports every change in `priority_changes` (`{ id, from, to }`).

### 5c. Pending Settlements

A pending settlement is a `V-xx [pending-rule]`, a `W-xx [resolved:promote-to-rule]`, or a bare `[resolved]` `C-xx`/`G-xx`/`Q-xx`. `audit check`, `audit init`, `audit reconcile`, `audit settle`, and `next summary` report them as `pending_settlements`. An audit becomes `settled` only when no finding is open and nothing is pending. Clear each pending item by settling it, marking a finding `[resolved:no-rule]`, or marking a `V-xx` `[invalidated]`.

### 5d. Audit Impact (`I-xx`)

**Audit Impact** (`## Impact` / `I-xx`) records pre-settlement task-scoped change and regression hypotheses in `.qa/audits/<TASK-ID>.md`—distinct from **Rule-Graph Impact** (`/qa-impact`, post-settlement `.qa/features/` Rule diffs via `depends_on` edges). Each entry uses a fixed `(Impact)` heading outside fenced code blocks:

- Active: `### I-01 (Impact) [<tier>] <Short summary>`
- Dismissed (terminal): `### I-01 (Impact) [<tier>] [dismissed] <Short summary>`

Allowed `<tier>` values: `direct_change`, `cross_feature_regression`, and `sanity_check`. Numbers (`I-01`+) increment monotonically (`max(existing) + 1`) and are never recycled; `[P0]`–`[P3]` Finding Priority brackets and finding status tokens are forbidden on `I-xx`, and `[dismissed]` entries cannot be edited.

- **`Affects:` metadata:** list affected graph targets immediately on the line below the heading (no blank line) via `affects` in `audit reconcile`:

  ```markdown
  ### I-02 (Impact) [cross_feature_regression] Invoice totals read checkout discount state
  Affects: feature:invoices, rule_1a2b3c4d
  ```

  Every token must match `feature:<slug>`, `rule_<8>`, or `tc_<8>` (validated by syntax only so unmodeled Features can be recorded prior to `/qa-deep-dive`). Never put `Implicates:` on `I-xx` or `Affects:` on `C/G/W/Q/V-xx`.
- **Non-blocking & lifecycle:** `I-xx` entries never enter `open_risks` or `pending_settlements` and never block `audit settle` or `plan close`. Updating or dismissing `I-xx` entries does not downgrade a `"settled"` audit unless behavioral fields change. Modeled `direct_change` and `cross_feature_regression` pointers feed `/qa-plan` without triggering Graph Collisions, while `sanity_check` stays per-task in `/qa-execute`.
- **Cross-lens deduplication:** When multiple audit lenses report the same impact area, merge them into one `I-xx` entry before reconciling; in delta re-audit prompts, summarize existing `I-xx` entries compactly and omit `body` for `[dismissed]` items.

## 6. `Implicates:` Metadata on Conflicts (`C-xx`)

When raising or updating a `C-xx` conflict, list every affected Rule or Feature immediately on the line below the heading (with no blank line) via `implicates` in `audit reconcile`:

```markdown
### C-01 (Conflict) [open] Session timeout differs from existing login Rule
Implicates: rule_1a2b3c4d, feature:auth
```

- Every target must match `rule_<8>` or `feature:<slug>` (`^[a-z0-9][a-z0-9-]*$`).
- Never put `Implicates:` on `G-xx`, `W-xx`, or `Q-xx` findings.
- Any `[open]` `C-xx` with missing or empty `Implicates:` blocks all Feature writes and Rule settlements unconditionally.

## 7. Lifecycle States and `delta_kind` Transitions

- `audit init <task-id> [--input <file>]`: creates `.qa/audits/<TASK-ID>.md` at `status: "open"`.
- `audit check <task-id> [--summary]`: validates frontmatter, findings, verified items, impacts, and `[settled:rule_<8>[,...]]` existence, returning derived `open_risks`, `verified`, `impacts`, `impact_summary`, `pending_settlements`, `priority_order` (finding IDs ordered P0 first), `priority_counts` (`P0`–`P3` and `unprioritized`), and `missing_matched_rules` (`V-xx [matches:...]` Rules that no longer exist, reported without blocking so the `V-xx` can be marked `[invalidated]`). When `--summary` is passed, terminal/inactive items (`[settled:...]`, `[resolved:no-rule]`, and `[resolved:defect-fixed]` findings; `[settled:...]`, `[matches:...]`, and `[invalidated]` `V-xx` items; and `[dismissed]` `I-xx` items) return `body: null` while active items keep full bodies, `decisions` is capped to the last 5 with `decisions_total`, `observed_facts` is capped to the last 20 with `observed_facts_total`, and `input_digests` is omitted.
- `audit digest <task-id> [--source <slug>=<path>...] [--repos <slug>...] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...] [--committed-only] [--code-less] [--input <file>]`: computes rebase-resilient SHA-256 digests (`prompt:user`, `tracker:<id>`, `spec:<path>`, `rules:<feature>`, `code:<slug>:<scope>`, `code:<slug>:external`, and `file:<slug>:<posix-path>`), excluding `.qa/` when `same_repo: true` or sharing `--git-common-dir` with `.qa/`.
  - `--source <slug>=<path>` overrides a configured checkout with a local worktree/clone or introduces an ad-hoc runtime source repo; local paths are scrubbed to `<source:<slug>>`.
  - `--repos <slug>` scopes the digest to specific source repos; qualify `--base <slug>=<ref>` / `--head <slug>=<ref>` when more than one local repo is active.
  - `--code-less` performs Stage 1 Shift-Left pre-dev digesting over Tier 1–2 inputs (`prompt`, `tracker`/`trackers`, `specs`) and Rules without requiring code checkouts (`code_status` becomes `pending` when `source_repos` are configured, or `not_applicable` when none are configured).
  - For remote PRs without a local checkout, pass `external_diffs` in the `--input` JSON file (`{ "slug", "diff", "head_sha"?, "base_ref"?, "files"? }`); stream or write large patches directly to the temp `--input` JSON file via shell/host commands rather than pasting multi-MB diffs into LLM context.
  - When no `source_repos` are configured and neither `--source`, `external_diffs`, nor `--code-less` is given, `code_status` is `"unconfigured"` (`.qa/` is never silently treated as SUT code); `/qa-audit` then continues with `--code-less` or asks the engineer, as its digest step says.
  - Returns `code_status`, `source_commits`, `source_statuses`, `repo_statuses`, `stale_lenses` (`["spec"]`, `["code"]`, `["spec", "code"]`, or `[]`), `notices`, and `warnings`.
- `audit reconcile <task-id> --input <file> [--source <slug>=<path>...]`: merges `source_commits`, `source_statuses`, `tiers_audited`, `code_status`, `upsert_findings`, `upsert_verified`, `upsert_impacts`, `dismiss_impacts`, `observed_facts`, `features_touched`, `rules_touched`, `code_touched`, `input_digests`, `decisions`, and `delta_kind`:
  - `open_risks > 0` -> `status: "open"`.
  - `open_risks == 0` when previously `open` or `clean` -> `status: "clean"`.
  - When previously `settled` and `open_risks == 0`:
    - Transitions to `clean` if any settlement is pending (including a new `V-xx [pending-rule]` or `[resolved:promote-to-rule]`), `delta_kind` is `"behavioral"`, or `changed_keys` is non-empty and `delta_kind` is omitted.
    - Stays `settled` only when nothing is pending and either `changed_keys` is empty or `delta_kind` is `"non_behavioral"` (impacts-only `upsert_impacts`/`dismiss_impacts` updates do not downgrade `"settled"`).
- `audit settle <task-id> --input <file> [--allow-unsettled-rule-edits]`: commits `.qa/features/<slug>/rules.md` Rule updates, stamps each settled finding or `V-xx` `[settled:rule_<8>[,...]]`, and optionally dismisses retired `I-xx` entries atomically via `dismiss_impacts` (rejecting `upsert_impacts`). Refuses to settle while `code_status` is `"pending"` (run post-dev Tier 3 code audit and `audit reconcile` first, or reconcile `"not_applicable"` for non-code work) or when on-disk `.qa/features/<slug>/rules.md` drifted since the stored `rules:<feature>` digest (re-run `audit digest`, re-audit stale lenses, and run `audit reconcile` before retrying settlement). Rule additions, modifications, removals, and cross-feature moves are fenced strictly to Rules referenced in the current call's `settlements` unless `--allow-unsettled-rule-edits` is passed after explicit engineer confirmation. Each `settlements` entry names one target with `id` (or `finding_id`) and one or more Rules with `rule_id` or `rule_ids`, so one finding or behavior can settle into several Rules. It targets `W-xx [resolved:promote-to-rule]`, bare `[resolved]` `C/G/Q-xx`, and `V-xx [pending-rule]`, and refuses `[open]`, `[deferred]`, `[resolved:no-rule]`, `[resolved:defect*]`, `[resolved:test-hint]`, `[matches:...]`, and `[invalidated]` targets. The audit moves to `settled` once nothing is open and nothing is pending (clean audits with zero findings but a pending `V-xx` can settle), otherwise it stays `open` or `clean`. `rules_touched` and `features_touched` pick up every Rule and Feature the settlement added, changed, or removed.
- `audit deferred [--feature <slug>]`: returns active `[deferred]` `Q-xx` items dynamically from `.qa/audits/*.md` (excluding `archive/`).

## 8. `audit reconcile` `--input <file>` Payload Shape

Write JSON to a file in an OS temp or scratch directory (never inside `.qa/` or the repository) and pass its path with `--input "<file>"`.

```json
{
  "head_sha": "<40-char sha or null>",
  "ticket_updated_at": "2026-12-01T18:00:00Z",
  "code_status": "audited",
  "source_commits": { "api": "0123456789abcdef0123456789abcdef01234567" },
  "source_statuses": { "api": "audited" },
  "tiers_audited": ["prompt", "spec", "code"],
  "delta_kind": "behavioral",
  "features_touched": { "mode": "union", "items": ["auth"] },
  "rules_touched": { "mode": "union", "items": ["rule_1a2b3c4d"] },
  "code_touched": { "mode": "union", "items": ["api:src/auth/login.ts"] },
  "input_digests": {
    "code:api:repo": "sha256:...",
    "prompt:user": "sha256:...",
    "rules:auth": "sha256:..."
  },
  "upsert_findings": [
    {
      "prefix": "C",
      "status": "open",
      "priority": "P1",
      "summary": "Short summary",
      "implicates": ["rule_1a2b3c4d", "feature:auth"],
      "body": "Evidence comparing tiers."
    }
  ],
  "upsert_verified": [
    {
      "status": "pending-rule",
      "summary": "Expired session redirects to login",
      "body": "Confirmed in spec, code, and probe."
    }
  ],
  "upsert_impacts": [
    {
      "tier": "cross_feature_regression",
      "affects": ["feature:invoices", "rule_1a2b3c4d"],
      "summary": "Invoice totals read checkout discount state",
      "body": "Verify discount rounding stays consistent across invoice views."
    }
  ],
  "dismiss_impacts": ["I-03"],
  "observed_facts": ["GET /api/session returns 401 when cookie expired."],
  "decisions": ["2026-12-02: Kept C-01 open pending product confirmation."]
}
```

- `source_commits` merges `<slug> -> <40-char sha>`, `source_statuses` merges `<slug> -> <audited|external_diff|pending|empty_diff|unavailable>`, `tiers_audited` unions into canonical `prompt -> spec -> code -> probe` order, and `code_status` either validates explicitly or derives from `source_statuses`. Omit `id` and supply `prefix` to create a finding (then `status` and `summary` are required); pass `id` to update one, where `status`, `summary`, and `priority` are each optional and an omitted field keeps its current value. `upsert_verified` follows the same create/update rule with `status`, `summary`, and `body` only. `upsert_impacts` omits `id` and supplies `tier` + `summary` (plus optional `affects` and `body`) to create, or supplies `id` to update (omitting `affects` preserves existing targets; `affects: []` clears them); `dismiss_impacts` transitions active `I-xx` IDs to `[dismissed]`.
- The reconcile result reports `added_verified`, `updated_verified`, `invalidated_verified`, `added_impacts`, `updated_impacts`, `dismissed_impacts`, `impact_summary`, `priority_changes`, and `pending_settlements`; surface `priority_changes` and `pending_settlements` to the engineer.

## 9. Team Conventions

`audit init` and `audit check` return scrubbed `## General` and `## Audit` Conventions (empty when absent). `/qa-audit` passes them to each dispatched lens subagent; standalone `/qa-audit-spec`, `/qa-audit-code`, and `/qa-probe` load them by running `node <this skill's directory>/../../scripts/qa.mjs conventions --topic general --topic audit`.

Conventions steer audit workflow, scope focus, priority rubric, and phrasing only. They never override Invariants, the 4-Tier Source Authority Ladder, or committed `.qa/features/` Rules, and never change finding prefixes, status tokens, or CLI-written structure.
