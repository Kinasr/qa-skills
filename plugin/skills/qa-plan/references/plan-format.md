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
- Body constraints: only `## Notes` with single-line `- <text>` bullets is permitted; fenced code
  blocks, ordered lists, extra headings, or prose outside `## Notes` are rejected.
- `plan create` and `plan update` accept `--input <file>` solely for
  `{ "notes": "..." | ["..."], "notes_mode": "append" | "replace" }` (`notes_mode` defaults to
  `"append"` on `update`). Structured membership and base changes use CLI flags only.
- Secret scrubbing runs on notes before persisting.

## 3. Collision Stratification and Classification

`plan cases` and `plan view` compute live risk from the v2 Rule graph (`depends_on`, `verifies`,
`requires`, `observed_via`) and active audits:

- **Graph/Behavioral Collisions (`P0` escalation):** A case escalates to `P0` (`collision: true`)
  and is disqualified from `automated_conditional` if and only if:
  1. Two or more included tasks reach the same `rule_<8>` directly or via `depends_on` forward
     closure (cases reached through that shared Rule collide).
  2. Two or more included tasks impact the same `tc_<8>` across its Rule edges (that shared case
     collides).
  3. Two or more included tasks touch the same Feature (`features_touched` or a Rule belonging to
     that Feature) while at least one of those tasks has zero Rules for that Feature in
     `rules_touched` (all cases on that Feature collide until Rules are settled).
- **Advisory File Overlaps:** Shared normalized `code_touched` paths across two or more tasks are
  reported separately under file overlaps without escalating unrelated cases to `P0`.
- **Unscoped Feature Risk & Baselines:** When a single task touches a Feature without any Rule of
  that Feature in `rules_touched`, that Feature's cases enter at `P1` without `depends_on` forward
  closure. Repeatable `--include-case <tc_8>` and `--include-feature <slug>` add `P1` baseline cases.
- **Unconditional Open Regression Check:** Even when `--proof` is omitted, `[open]` `C-xx`
  (matched via `Implicates:`, or failing closed when empty), `[open]` `G-xx`/`W-xx`/`Q-xx`, and
  unfixed `[resolved:defect]` `W-xx` (matched via the owning audit's `features_touched` /
  `rules_touched`, failing closed when both are empty) prevent `automated_conditional` and
  `verified_skip`. `[deferred]` `Q-xx`, `[resolved:defect-fixed]`, and `[resolved:test-hint]` never
  block.
- **Prioritization & Disposition:**
  - `verified_skip` (valid passing `--proof` and zero open regressions) -> `P2`
  - `automated_conditional` (non-empty `automates`, no collision, zero open regressions, no valid
    `--proof`) -> `P2`
  - `manual_required` (missing `automates`, collision, or open regression) -> preserves `risk_tier`
    (`P0` or `P1`).

## 4. Fail-Closed `--proof <file>` Contract

Pass `--proof <file>` (stored outside `.qa/`) to evaluate `verified_skip` eligibility:

```json
{
  "commit_sha": "7e33c6b1e03a2ef405698ce637fcca8d7e390e19",
  "automations": [
    { "key": "auth.login.ok", "status": "passed" }
  ],
  "cases": [
    { "id": "tc_1a2b3c4d", "status": "passed" }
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
     match the working tree byte-for-byte after line-ending normalization.
  3. **Transitive `depends_on` Rule neighborhood stability:** Every `verifies`/`requires`/
     `observed_via` Rule and its transitive `depends_on` prerequisites are unchanged since
     `commit_sha`.
  4. **Pass qualification:** If `automates` is non-empty, every bound key must appear in
     `automations` as `passed` (and any `cases` entry must not be non-`passed`); if `automates` is
     empty, `cases` must contain `{ "id": "<tc_8>", "status": "passed" }`.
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
  open risks, zero unfixed `[resolved:defect]` findings, and zero unsettled
  `[resolved:promote-to-rule]` findings—unless `--accept-risk "<non-empty reason>"` is explicitly
  confirmed and recorded.
- **Proof pinning:** When `--proof <file>` is passed to `plan close`, global proof pinning must
  pass cleanly (`proof_commit_sha` is recorded in archived frontmatter; otherwise `null`).
- **Base diff warnings:** Supplying `--base <ref>` inspects unaudited files and unaudited Rule
  changes since `merge-base(<base>, HEAD)`. Closing without `--base`, with unaudited changes, or
  with `[deferred]` `Q-xx` items records warnings in the archived summary.
- **Archive immutability:** Once closed, `.qa/audits/archive/<release-id>/plan.md` (with 10 fixed
  materialized sections) and `.qa/audits/archive/<release-id>/<TASK-ID>.md` (`status: "archived"`)
  cannot be modified or deleted. Reopened tickets must use a fresh revision ID such as
  `<TASK-ID>-r2` in `/qa-audit`.
- **HTML views:** `plan view` and `audit view` render zero-JavaScript, strict-CSP, secret-scrubbed
  read-only HTML snapshots solely under `$TMPDIR/qa-skills/`.
