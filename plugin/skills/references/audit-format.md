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
features_touched:
  - "auth"
rules_touched:
  - "rule_1a2b3c4d"
code_touched:
  - "src/auth/login.ts"
input_digests:
  - "code:repo=sha256:..."
  - "file:src/auth/session.ts=sha256:..."
  - "prompt:user=sha256:..."
  - "tracker:DEMO-101=sha256:..."
---
```

- **Required keys:** `task_id`, `status` (`"open" | "clean" | "settled"`), `head_sha` (commit SHA or `null`), `input_digests` (`"<kind>:<id>=sha256:<hex>"` entries).
- **Optional keys:** `ticket_updated_at` (`string | null`), `features_touched`, `rules_touched`, `code_touched`.
- `open_risks` is never stored in frontmatter; `qa.mjs` derives open counts directly from `## Findings` headings outside fenced code blocks.

## 3. Body Sections

An audit file has three top-level sections in fixed order:

1. `## Findings` — structured finding headings (`### <ID> (<Label>) [<token>] <summary>`) with optional `Implicates:` metadata on `C-xx` and evidence prose below.
2. `## Observed Facts` — chronological, secret-scrubbed observations recorded from live probing via `audit reconcile`.
3. `## Decisions` — one flat chronological bullet list (`- <note>`) recording status transitions, engineer answers, overrides, and no-op delta refreshes.

Do not add `## Unverified Hints` or duplicate deferred questions into `.qa/features/*.md`. Unverified leads remain in `## Findings` as `W-xx [resolved:test-hint]` or `Q-xx`.

## 4. 4-Tier Source Authority Ladder

Evaluate truth in strict descending order when sources disagree:

1. **Tier 1 — User Prompt:** explicit instructions or overrides stated by the engineer for the active task.
2. **Tier 2 — Feature Spec / Ticket:** requirements in product docs, linked issues, or local Markdown specs.
3. **Tier 3 — Source Code / Diff:** actual implementation, types, validation logic, and error paths on the branch.
4. **Tier 4 — Live App Probe:** read-only observed DOM and HTTP behavior from a running target.

Cross-check all four tiers against existing committed `.qa/features/<f>.md` Rules. Surface contradictions as `C-xx` findings instead of silently overwriting committed Rules.

## 5. Finding Prefixes, Tokens, and Deferral Rules

Every finding uses a machine-checked heading outside fenced code blocks:

- `### C-01 (Conflict) [open] <Short summary>`
- `### G-01 (Gap) [open] <Short summary>`
- `### W-01 (White-Box Risk) [open] <Short summary>`
- `### Q-01 (Question) [open] <Short summary>`

Per-prefix suffix numbers (`01`, `02`, ...) increment monotonically (`max(existing) + 1`) and are never recycled. Omit `id` and supply `prefix` when creating a new finding in `audit reconcile`; pass `id` to update an existing finding.

| Prefix | Label | Allowed Status Tokens | Deferral Permitted? | Settlement Rule |
|---|---|---|---|---|
| `C-xx` | `Conflict` | `[open]`, `[resolved]`, `[settled:rule_<8>]` | No | Blocks implicated Rules/Features (or all Feature writes/settlements when `Implicates:` is missing/empty) while `[open]`. |
| `G-xx` | `Gap` | `[open]`, `[resolved]`, `[settled:rule_<8>]` | No | Blocks `settled` while `[open]`; requires `[resolved]` before settling into `rule_<8>`. |
| `W-xx` | `White-Box Risk` | `[open]`, `[resolved:promote-to-rule]`, `[resolved:defect]`, `[resolved:test-hint]`, `[settled:rule_<8>]` | No (bare `[resolved]` forbidden) | Only `[resolved:promote-to-rule]` becomes a Rule; `[resolved:defect]` and `[resolved:test-hint]` never block `settled` and never become Rules. |
| `Q-xx` | `Question` | `[open]`, `[resolved]`, `[deferred]`, `[settled:rule_<8>]` | Yes | Only `Q-xx` may carry `[deferred]` without blocking `settled`. Deferred questions stay in `.qa/audits/<TASK-ID>.md` only. |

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
- `audit check <task-id>`: validates frontmatter, findings, and `[settled:rule_<8>]` existence, returning derived `open_risks`.
- `audit digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>]`: computes rebase-resilient SHA-256 digests (`code:<scope>`, `file:<path>`, `prompt:user`, `tracker:<id>`), excluding `.qa/`.
- `audit reconcile <task-id> --input <file>`: merges `upsert_findings`, `observed_facts`, `features_touched`, `rules_touched`, `code_touched`, `input_digests`, `decisions`, and `delta_kind`:
  - `open_risks > 0` -> `status: "open"`.
  - `open_risks == 0` when previously `open` or `clean` -> `status: "clean"`.
  - When previously `settled` and `open_risks == 0`:
    - Transitions to `clean` if new `[resolved:promote-to-rule]` items were added, `delta_kind` is `"behavioral"`, or `changed_keys` is non-empty and `delta_kind` is omitted.
    - Stays `settled` only when there are no new `[resolved:promote-to-rule]` items and either `changed_keys` is empty or `delta_kind` is `"non_behavioral"`.
- `audit settle <task-id> --input <file>`: commits `.qa/features/*.md` Rule updates and stamps settled findings `[settled:rule_<8>]`, moving to `settled` once `open_risks == 0` or staying `open` on partial settlement.
- `audit deferred [--feature <slug>]`: returns active `[deferred]` `Q-xx` items dynamically from `.qa/audits/*.md` (excluding `archive/`).

## 8. `audit reconcile` `--input <file>` Payload Shape

Write JSON to a file in an OS temp or scratch directory (never inside `.qa/` or the repository) and pass its path with `--input "<file>"`.

```json
{
  "head_sha": "<40-char sha or null>",
  "ticket_updated_at": "2026-12-01T18:00:00Z",
  "delta_kind": "behavioral",
  "features_touched": { "mode": "union", "items": ["auth"] },
  "rules_touched": { "mode": "union", "items": ["rule_1a2b3c4d"] },
  "code_touched": { "mode": "union", "items": ["src/auth/login.ts"] },
  "input_digests": { "code:repo": "sha256:..." },
  "upsert_findings": [
    {
      "prefix": "C",
      "status": "open",
      "summary": "Short summary",
      "implicates": ["rule_1a2b3c4d", "feature:auth"],
      "body": "Evidence comparing tiers."
    }
  ],
  "observed_facts": ["GET /api/session returns 401 when cookie expired."],
  "decisions": ["2026-12-02: Kept C-01 open pending product confirmation."]
}
```
