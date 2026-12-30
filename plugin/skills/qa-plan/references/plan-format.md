# Release Plan Format, Proof Gate, and Archive Contract

Reference specification for `.qa/plans/<release-id>.md`, `.qa/audits/archive/<release-id>/`,
`--proof <file>` JSON verification, collision stratification, and release close gates.

## 1. Identifier Grammar and Layout

- Both `<release-id>` and `<TASK-ID>` share one cross-platform identifier grammar: 1–64 ASCII
  characters from `[A-Za-z0-9._-]`, starting with an alphanumeric character and never ending with `.`.
- Identifiers containing `..`, Windows reserved device stems (`CON`, `PRN`, `AUX`, `NUL`,
  `COM0`–`COM9`, `LPT0`–`LPT9`, bare or before the first dot), or the reserved names `archive`,
  `index`, `log`, and `plan` (case-insensitively) are rejected.
- Uniqueness checks across `.qa/plans/`, `.qa/audits/`, and `.qa/audits/archive/` compare names
  case-insensitively across all operating systems.

```text
.qa/
├── plans/
│   └── <release-id>.md                # Active open release manifest (status: "open")
└── audits/
    ├── <TASK-ID>.md                   # Active task audit (open | clean | settled)
    └── archive/
        └── <release-id>/
            ├── plan.md                # Materialized archived release record (status: "archived")
            └── <TASK-ID>.md           # Archived shipped task audit (status: "archived")
```

## 2. Open Manifest Schema (`.qa/plans/<release-id>.md`)

Open plans hold authoritative inputs only (zero derived case tables) using flat, double-quoted
YAML frontmatter and an optional `## Notes` section of single-line `- <text>` bullets:

```markdown
---
release_id: "release-2.4"
status: "open"
base_ref: "origin/main"
baseline: "all"
tasks:
  - "DEMO-101"
  - "DEMO-102"
include_cases:
  - "tc_11223344"
include_features: []
---

## Notes

- 2026-12-02: Target cut Thursday 18:00 UTC.
```

- Required frontmatter keys: `release_id`, `status` (`"open"`), `base_ref` (`string | null`),
  `tasks`, `include_cases`, `include_features`.
- Optional frontmatter keys: `baseline` (`"all" | "automated" | "impacted" | "none"`). `plan create`
  defaults `baseline` to `"all"` (unless `--baseline <mode>` is supplied); explicit `baseline: null`
  is rejected on open plans. Pre-existing legacy open manifests that omit `baseline` read as
  `"none"` with a non-blocking warning so classifying Test Cases as `P0` never expands an
  in-flight release silently; running `plan update` without `--baseline` persists `baseline: "none"`.
- Body constraints: only `## Notes` with single-line `- <text>` bullets is permitted; fenced code
  blocks, ordered lists, extra headings, or prose outside `## Notes` are rejected.
- `plan create` and `plan update` accept `--input <file>` solely for
  `{ "notes": "..." | ["..."], "notes_mode": "append" | "replace" }` (`notes_mode` defaults to
  `"append"` on `update`). Structured membership and base changes use CLI flags only.
- Secret scrubbing runs on notes before persisting.

## 3. Collision Stratification, Orthogonal Taxonomy, and Contract v2

`plan cases` and `plan view` compute live risk from the v2 Rule graph (`depends_on`, `verifies`,
`requires`, `observed_via`) and active audits, separating dynamic release `risk_tier` and
`disposition` from each Test Case's static `priority`:

- **Graph/Behavioral Collisions (`high` risk tier escalation):** A case escalates to
  `risk_tier: "high"` (`collision: true`) and is disqualified from `automated_conditional` if and
  only if:
  1. Two or more included tasks reach the same `rule_<8>` directly or via `depends_on` forward
     closure (cases reached through that shared Rule collide).
  2. Two or more included tasks impact the same `tc_<8>` across its Rule edges (that shared case
     collides).
  3. Two or more included tasks touch the same Feature (`features_touched` or a Rule belonging to
     that Feature) while at least one of those tasks has zero Rules for that Feature in
     `rules_touched` (all cases on that Feature collide until Rules are settled).
- **Advisory File Overlaps:** Shared normalized `code_touched` paths across two or more tasks are
  reported separately under file overlaps without escalating unrelated cases to `high` risk tier.
- **Risk Tiers, Unscoped Feature Risk, and Explicit Inclusions:**
  - `high`: directly touched `verifies` edges (`hop-0`) or any 3-rule Graph/Behavioral Collision.
  - `medium`: transitive `verifies` (`hop >= 1`), `requires`, or `observed_via` edges; Unscoped
    Feature Risk (when a single task touches a Feature without any Rule of that Feature in
    `rules_touched`, that Feature's cases enter at `risk_tier: "medium"` without `depends_on`
    forward closure); or explicit inclusions added with repeatable `--include-case <tc_8>` and
    `--include-feature <slug>` (`inclusion_sources: ["explicit_include"]`, whereas impacted or
    collided cases carry `"impact"`).
  - **Audit Impact (`audit_impact`):** Active `## Impact` entries in included task audits feed
    release plans under `inclusion_sources: ["audit_impact"]` without triggering Collision Rules
    1–3: `direct_change` enters at `high` (`tc_<8>` and `rule_<8>` hop-0 `verifies`) or `medium`
    (`rule_<8>` hop-0 `requires`/`observed_via`, transitive hops, and direct `feature:<slug>`
    cases without running `forwardClosure`), `cross_feature_regression` enters at `medium`,
    `sanity_check` and `[dismissed]` entries are ignored, and unmodeled or uncovered pointers emit
    non-blocking `unresolved_audit_impact` warnings without blocking `plan close`.
  - `baseline`: automatic `P0` baseline cases included solely by the active `--baseline` mode
    (`inclusion_sources: ["baseline_p0"]`), never by task impact, collision, or explicit inclusion.
    Open regressions or failed proofs still escalate `disposition` to `manual_required` while
    `risk_tier` stays `baseline`. Cases matched by impact/collision or explicit inclusion that are
    also selected by the `P0` baseline keep their higher `risk_tier` (`high` or `medium`) and
    combine tags in `inclusion_sources` (`impact`, `explicit_include`, `baseline_p0`).
- **Automatic `P0` Baseline Modes (`--baseline`):**
  - `all` (default on `plan create`): includes every `priority: P0` Test Case in the repository;
    `unautomated_baseline_p0` counts unautomated `P0` cases.
  - `automated`: includes `priority: P0` Test Cases with non-empty `automates` only;
    `unautomated_baseline_p0` counts excluded unautomated `P0` cases and emits a gap warning, which
    names the ones marked `automation: never` and leaves automating them out of its advice.
  - `impacted`: includes `priority: P0` Test Cases whose Feature is touched directly by included
    tasks (`features_touched` or owning Feature of resolved `rules_touched`), excluding transitive
    `depends_on` hops, explicit includes, and unaudited Rule changes; `unautomated_baseline_p0`
    counts unautomated `P0` cases within those touched Features.
  - `none` (and legacy open plans omitting `baseline`): disables automatic `P0` baseline selection
    (`unautomated_baseline_p0: 0`), while explicit `--include-case` and `--include-feature` remain
    active at `risk_tier: "medium"` with `"explicit_include"`.
  - Under any active baseline (`all`, `automated`, `impacted`), unclassified Test Cases and
    excessive `P0` ratios above suite thresholds emit non-blocking warnings in `warnings[]`. Under
    `--proof <file>`, both synthesis passes evaluate with the same resolved `baseline` mode.
- **Unconditional Open Regression Check:** Even when `--proof` is omitted, `[open]` `C-xx`
  (matched via `Implicates:`, or failing closed when empty), `[open]` `G-xx`/`W-xx`/`Q-xx`, and
  unfixed `[resolved:defect]` `W-xx` (matched via the owning audit's `features_touched` /
  `rules_touched`, failing closed when both are empty) prevent `automated_conditional` and
  `verified_skip`, recording an escalation warning with the escalating task ID (and noting when an
  unscoped global audit triggered it). `[deferred]` `Q-xx`, `[resolved:defect-fixed]`, and
  `[resolved:test-hint]` never block. Finding Priority (`P0`–`P3` on an audit finding) never affects
  this check, any disposition, or any close gate.
- **Test Case Priority vs. Finding Priority:** Test Case Priority is the static `priority` on a
  `tc_<8>` block and drives baseline selection and `--priority` filtering. Finding Priority is the
  optional `[P0]`–`[P3]` tag on an audit finding; it only sorts triage output. `plan cases`
  `test_hints[]` entries (from `[resolved:test-hint]` findings) carry `finding_priority`
  (`P0`–`P3` or `null`), and `plan view` renders hints ordered by it (then task and finding ID);
  the archived `plan.md` hint table keeps its `(task_id, finding_id)` order.
- **Disposition vs. Static Priority:**
  - `verified_skip`: valid passing `--proof`, zero collisions, and zero open regressions.
  - `automated_conditional`: non-empty `automates`, zero collisions, zero open regressions, and no
    valid `--proof`.
  - `manual_required`: missing `automates` (every `automation: never` case), collision, or open
    regression (always preserves
    `risk_tier`).
  - Static `priority` (`P0 | P1 | P2 | P3 | null`): durable Test Case criticality authored on each
    `### tc_<8>` YAML block (`null` / `"unclassified"` when unclassified). Release planning never
    overwrites static `priority`.
- **`plan cases` Contract v2 (`contract_version: 2`), Sorting, and Filtering:**
  - Returns `contract_version: 2` with orthogonal `counts` (`total`, `by_disposition`,
    `by_risk_tier`, `by_priority` covering `P0`–`P3` and `unclassified`, plus
    `unautomated_baseline_p0`).
  - Deterministic row sort order: `disposition` (`manual_required` -> `automated_conditional` ->
    `verified_skip`) -> `risk_tier` (`high` -> `medium` -> `baseline`) -> static `priority`
    (`P0` -> `P1` -> `P2` -> `P3` -> `null`) -> `min_hop` (ascending, unimpacted last) -> `id`
    (code-unit order).
  - **Persisted Impact Dismissals (`.qa/impact/verdicts.json`):** Working-tree dismissals persisted
    via `qa.mjs impact check-annotations --persist` store both `base_digest` and `target_digest` per
    trigger Rule alongside `case_edges_digest`. During `plan cases` / `plan view`, a dismissal
    suppresses `impact` closure hits ONLY when the case has no Graph/Behavioral Collision (Rules 1–3),
    `case_edges_digest` matches the target graph, `base_digest !== target_digest`, and both digests
    match against `--base <ref>` (or matching same-commit `HEAD`). Collisions, `explicit_include`,
    `audit_impact`, and `baseline_p0` are never suppressed; non-dual-listed suppressed cases appear in
    `dismissed_impact_cases` and `dismissed_impact_count`.
  - Repeatable `--risk <high|medium|baseline>`, `--disposition`, and `--feature <slug>` filters run
    first, followed by repeatable static `--priority <P0|P1|P2|P3|unclassified>` (case-insensitive).
    When `--priority` drops unclassified cases without selecting `unclassified`, a scope warning is
    recorded in `warnings[]`.

## 4. Fail-Closed `--proof <file>` Contract

Pass `--proof <file>` (stored outside `.qa/`) to evaluate `verified_skip` eligibility:

```json
{
  "commit_sha": "7e33c6b1e03a2ef405698ce637fcca8d7e390e19",
  "automations": [
    { "key": "auth.login.ok", "status": "passed" }
  ],
  "cases": [
    {
      "id": "tc_1a2b3c4d",
      "status": "passed",
      "case_digest": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae"
    }
  ]
}
```

- `commit_sha` must be a full 40- or 64-character hex SHA (never a symbolic ref).
- `automations` entries accept `passed | failed | skipped | flaky | blocked`; `cases` entries
  accept `passed | failed | blocked`. At least one array must be non-empty, with no duplicate keys
  or case IDs.
- All five verification steps must pass for a case to receive `verified_skip`:
  1. **Commit & clean non-`.qa/` tree pin:** `commit_sha` resolves in git with a complete v2 graph,
     zero tracked non-`.qa/` diffs against `commit_sha`, and zero untracked non-`.qa/` files
     (excluding only the exact resolved `--proof` file path when it is untracked and repo-local).
  2. **Raw case block stability:** The raw `### tc_<8>` block and owning Feature at `commit_sha`
     match the working tree byte-for-byte after line-ending normalization (ignoring `priority:`- and
     `automation:`-only edits).
  3. **Transitive `depends_on` Rule neighborhood stability:** Every `verifies`/`requires`/
     `observed_via` Rule and its transitive `depends_on` prerequisites are unchanged since
     `commit_sha`.
  4. **Pass qualification:** If `automates` is non-empty, every bound key must appear in
     `automations` as `passed` (and any `cases` entry must not be non-`passed`); if `automates` is
     empty, `cases` must contain `{ "id": "<tc_8>", "status": "passed" }` with a `case_digest` equal to
     the digest of the case block at `commit_sha`. `execute proof` writes it, on each of the `rows` for a
     "Repeat for" case, and each row of the table must match. A pass without it is rejected with
     `case_digest_missing`, one of another text with `case_digest_differs`. `unnamed_mocks`, beside
     `case_digest`, lists the endpoints its Tester mocked that neither the case nor the Conventions named:
     any entry in it rejects the pass with `mock_not_named`. A rejected pass also leaves
     standing the failed or blocked result it replaced (`replaced_status`).
  5. **Regression & sibling checks:** Zero self-failures, zero blocking audit regressions (including
     requiring `[resolved:defect]` findings to advance to `[resolved:defect-fixed]`), and zero
     `failed`/`blocked` sibling cases or sibling automations verifying any shared Rule.

## 5. Release Close Gates and Immutable Archive

`qa.mjs plan close <release-id>` enforces all gates before writing atomically:

- **Shipped vs. rollover:** Every `--rollover <task-id>` stays active at `.qa/audits/<TASK-ID>.md`
  and is excluded from archived tables; at least one shipped task must remain.
- **Cross-plan exclusivity:** No shipped task may remain referenced by another open plan (detach
  with `plan update --remove-task` or cancel the sibling plan first).
- **Task readiness:** Every shipped task must have `status: settled`, or `status: clean` with zero
  open risks, zero unfixed `[resolved:defect]` findings, and zero pending settlements—unless
  `--accept-risk "<non-empty reason>"` is explicitly confirmed and recorded. A pending settlement is
  a `V-xx [pending-rule]`, a `W-xx [resolved:promote-to-rule]`, or a bare `[resolved]`
  `C-xx`/`G-xx`/`Q-xx`; the gate applies even to a `clean` audit with zero findings. A refusal lists
  `pending_settlements` (every pending finding and `V-xx`) alongside `findings` (the pending
  findings only). Clear each item by settling it (`audit settle`), marking a finding
  `[resolved:no-rule]` or a `V-xx` `[invalidated]` (`audit reconcile`), rolling the task over, or
  passing `--accept-risk`.
- **Proof pinning:** When `--proof <file>` is passed to `plan close`, global proof pinning must
  pass cleanly (`proof_commit_sha` is recorded in archived frontmatter; otherwise `null`).
- **Base diff warnings:** Supplying `--base <ref>` inspects unaudited files and unaudited Rule
  changes since `merge-base(<base>, HEAD)`. Closing without `--base`, with unaudited changes, or
  with `[deferred]` `Q-xx` items records warnings in the archived summary.
- **Archive immutability:** Once closed, `.qa/audits/archive/<release-id>/plan.md` (with 10 fixed
  materialized sections) and `.qa/audits/archive/<release-id>/<TASK-ID>.md` (`status: "archived"`)
  cannot be modified or deleted. Reopened tickets must use a fresh revision ID such as
  `<TASK-ID>-r2` in `/qa-audit`.
  - Archived frontmatter includes `baseline` (`"all" | "automated" | "impacted" | "none"` on newly
    archived plans; omitted or `null` on immutable legacy archived plans, which parse as `null`,
    render `none (legacy)` in HTML views, and keep their original Markdown body sections intact).
  - Canonical `## Release Summary` bullets report `- Total Cases:`, `- Risk Tiers:`,
    `- Dispositions:`, `- Case Priorities:`, `- Baseline Mode:`, `- Unautomated Baseline P0:`,
    `- Shipped Tasks:`, `- Rolled-Over Tasks:`, `- Base Check Status:`, `- Archive Warnings:`, and
    optional `- Risk Acceptance:`.
  - Canonical archived case sections are `## Manual Required`, `## Automated Conditional`, and
    `## Verified Skip` (replacing legacy dynamic `P0`/`P1`/`P2` headings). Each non-empty table uses
    the 12-column header `| Case | Feature | Risk Tier | Priority | Disposition | Inclusion Sources | Actions | Min Hop | Collision Reasons | Source Tasks | Automates | Proof Rejection Reasons |` (rendering `priority: null` as `unclassified` and joining `inclusion_sources` with commas).
- **`plan view` audit findings:** For included active audits, `plan view` also lists open findings
  and pending settlements (`V-xx` included) in an **Audit Findings & Pending Settlements** table
  (`Task`, `ID`, `Finding Priority`, `Status`, `Summary`), ordered by Finding Priority then status,
  and omits the table when none exist. Case tables label the case column `Test Case Priority`.
- **HTML views:** `plan view` and `audit view` render zero-JavaScript, strict-CSP, secret-scrubbed
  read-only HTML snapshots solely under `$TMPDIR/qa-skills/`.
