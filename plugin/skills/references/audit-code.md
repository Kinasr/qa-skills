# Code Audit Procedure (Tier 3)

Shared procedure for auditing the Source Code / Diff (Tier 3) against Tiers 1–2 (User Prompt and Feature Spec/Ticket) and committed `.qa/features/` Rules. Follow [audit-format.md](audit-format.md) for finding prefixes, `W-xx` triage tokens, `Implicates:` rules, and the 4-Tier Source Authority Ladder.

Apply the `conventions` (`## General` and `## Audit`) the `/qa-audit` orchestrator passes, or read those sections from `.qa/conventions.md` directly when running standalone. They steer audit workflow, scope focus, finding-priority rubric, and phrasing only and never override Invariants, the 4-Tier Source Authority Ladder, or committed `.qa/features/` Rules.

## 1. Diff Scope and Scope Banner

- **Default scope (working tree + untracked):** compares `git merge-base <default-branch> HEAD` through the current working tree (branch commits, staged index, unstaged tracked edits, and untracked non-ignored source files outside `.qa/`).
- **Overrides:**
  - `--committed-only`: compares `merge-base(<default-branch>, HEAD)..HEAD` and excludes uncommitted local edits and untracked files.
  - `--base <ref>` / `--head <ref>`: compares the explicit ref range.
- **Orchestrated scope via CLI:** when an active audit exists, `qa.mjs` computes the rebase-resilient code digest (`code:<scope>`) and exact scope banner:

  ```text
  node <this skill's directory>/../../scripts/qa.mjs audit digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>]
  ```

- **Mandatory scope banner:** always start your report with an explicit scope banner stating the merge-base/range inspected and whether uncommitted local edits and untracked files are included (noting `--committed-only` when local edits are included).
- **Empty diff:** if the branch is clean against the default branch with no uncommitted or untracked source changes, stop and ask the engineer for a base ref, commit range, or PR diff instead of reporting zero findings on an empty diff.

## 2. Query `.qa/` Knowledge and Verify 1-Hop Deep

Query existing Rules and active deferred questions before raising findings:

```text
node <this skill's directory>/../../scripts/qa.mjs graph search <query...>
node <this skill's directory>/../../scripts/qa.mjs graph lookup <id>
node <this skill's directory>/../../scripts/qa.mjs audit deferred [--feature <slug>]
```

**1-hop verify-before-flag discipline:**

- Never flag a missing validation, auth guard, error path, or side effect (`G-xx` or `W-xx`) from a diff hunk alone.
- Read referenced callers, helpers, middleware, schemas, validators, and configs **1-hop deep** in the repository to verify whether the behavior is handled outside the diff.
- Record every repository-relative POSIX file path read outside the diff in `inspected_files` (for `audit digest --input <file>` so `file:<path>` digests track 1-hop dependencies) and record modified/relevant code paths in `code_touched`.

## 3. Classify Tier 3 Findings

Evaluate the verified code delta against Tiers 1–2 and committed `.qa/features/` Rules:

1. **Conflicts (`C-xx`):** code behavior directly contradicts Tier 1 (User Prompt), Tier 2 (Spec/Ticket), or an existing committed Rule. Always attach `implicates` (`rule_<8>` / `feature:<slug>`).
2. **Gaps (`G-xx`):** required spec or Rule behavior is missing, unimplemented, or silently skipped in the code delta.
3. **White-Box Risks (`W-xx`):** code-discovered behaviors, implicit invariants, boundary/concurrency issues, error-handling defects, or testability leads. Triage each `W-xx` with an explicit token (bare `[resolved]` is forbidden):
   - `[open]` — needs engineer decision or classification.
   - `[resolved:promote-to-rule]` — undocumented required behavior discovered in code that should become a normative `rule_<8>` in `.qa/features/`.
   - `[resolved:defect]` — implementation bug against existing Rules/spec; tracks the bug without promoting a Rule.
   - `[resolved:defect-fixed]` — a previously confirmed `[resolved:defect]` that the code now fixes (move an existing `W-xx` here after verifying the fix in the diff; an unfixed `[resolved:defect]` blocks closing a release).
   - `[resolved:test-hint]` — non-normative test angle or coverage hint; does not become a Rule.
4. **Questions (`Q-xx`):** ambiguous code behavior where neither the spec nor existing Rules clarify intent.
5. **Verified behaviors (`V-xx`):** behavior the diff directly implements that matches Tiers 1–2, confirmed after the 1-hop verification. Report one as `[pending-rule]` when no committed Rule covers it, or `[matches:rule_<8>[,rule_<8>...]]` when committed Rule(s) already do. Apply the diff-scoped inclusion bar in [audit-format.md](audit-format.md): never record behavior the diff does not exercise.
6. **Audit Impact (`I-xx`):** record code-discovered `direct_change`, `cross_feature_regression`, and `sanity_check` couplings with `affects` (`feature:<slug>`, `rule_<8>`, `tc_<8>`) without polluting `features_touched` or `depends_on`, deduplicating against compact existing `I-xx` entries.
7. **Priority:** Assign each finding a Finding Priority (`P0`–`P3`) using the `## Audit` rubric from the `conventions` when it defines one, otherwise the built-in rubric in [audit-format.md](audit-format.md); omit `priority` on a delta re-audit for findings whose severity has not changed so the stored value stays.

## 4. Payload Formatting and Standalone Mode

- **Under `/qa-audit`:** return structured `upsert_findings` (with `priority` where assigned), `upsert_verified` (`V-xx` candidates), `upsert_impacts` (`I-xx` candidates), `inspected_files` (for `audit digest --input <file>`), `code_touched`, `features_touched`, and `rules_touched` so the orchestrator reconciles `.qa/audits/<TASK-ID>.md` via `qa.mjs audit reconcile <task-id> --input <file>`.
- **Settled findings:** omit `status` when updating a `[settled:...]` finding, since `audit reconcile` never changes it. Report a regression against a settled finding as a new `[open]` `C-xx` with `implicates` naming its settled Rule(s) (see [audit-format.md](audit-format.md)).
- **Standalone (`/qa-audit-code`):** print the scope banner followed by findings grouped by prefix (with `P0`–`P3` priority) and any Verified behaviors (`V-xx`) in chat only. Never write to `.qa/audits/` or `.qa/features/`.
