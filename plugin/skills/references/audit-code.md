# Code Audit Procedure (Tier 3)

Shared procedure for auditing the Source Code / Diff (Tier 3) against Tiers 1–2 (User Prompt and Feature Spec/Ticket) and committed `.qa/features/` Rules. Follow [audit-format.md](audit-format.md) for finding prefixes, `W-xx` triage tokens, `Implicates:` rules, and the 4-Tier Source Authority Ladder.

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
   - `[resolved:test-hint]` — non-normative test angle or coverage hint; does not become a Rule.
4. **Questions (`Q-xx`):** ambiguous code behavior where neither the spec nor existing Rules clarify intent.

## 4. Payload Formatting and Standalone Mode

- **Under `/qa-audit`:** return structured `upsert_findings`, `inspected_files` (for `audit digest --input <file>`), `code_touched`, `features_touched`, and `rules_touched` so the orchestrator reconciles `.qa/audits/<TASK-ID>.md` via `qa.mjs audit reconcile <task-id> --input <file>`.
- **Standalone (`/qa-audit-code`):** print the scope banner followed by findings grouped by prefix in chat only. Never write to `.qa/audits/` or `.qa/features/`.
