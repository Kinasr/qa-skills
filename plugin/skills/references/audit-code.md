# Code Audit Procedure (Tier 3)

Shared procedure for auditing the Source Code / Diff (Tier 3) against Tiers 1–2 (User Prompt and Feature Spec/Ticket) and committed `.qa/features/` Rules. Follow [audit-format.md](audit-format.md) for finding prefixes, `W-xx` triage tokens, `Implicates:` rules, and the 4-Tier Source Authority Ladder.

Apply the Conventions (`## General` and `## Audit`) the `/qa-audit` orchestrator passes, or run `node <this skill's directory>/../../scripts/qa.mjs conventions --topic general --topic audit` when running standalone. They steer audit workflow, scope focus, finding-priority rubric, and phrasing only and never override Invariants, the 4-Tier Source Authority Ladder, or committed `.qa/features/` Rules.

## 1. Source Resolution, Diff Scope, and Scope Banner

- **Source repository resolution:** inspect the resolved SUT source repository checkout(s) or worktree(s) mapped by `<slug>`—never diff `.qa/`'s automation repository as SUT source code unless `.qa/project.md` explicitly declares `same_repo: true` under `source_repos` (and even then exclude `.qa/` itself). Resolution precedence:
  1. `--source <slug>=<path>` runtime override (for worktrees or ad-hoc checkouts)
  2. Git-ignored `.qa/project.local.md` `source_repos` mapping
  3. `.qa/` repository top when `same_repo: true` is declared in `.qa/project.md`
  4. External PR diff (`external_diffs`) fetched via host tools when no local checkout exists
- **Default scope (working tree + untracked):** compares `git merge-base <default-branch> HEAD` through the current working tree (branch commits, staged index, unstaged tracked edits, and untracked non-ignored source files, excluding `.qa/` when `same_repo: true` or sharing `--git-common-dir` with `.qa/`).
- **Overrides and multi-repo scoping:**
  - `--repos <slug>`: scope inspection to specific source repository slugs.
  - `--committed-only`: compares `merge-base(<default-branch>, HEAD)..HEAD` and excludes uncommitted local edits and untracked files.
  - `--base <ref-or-slug=ref>` / `--head <ref-or-slug=ref>`: compares the explicit ref range (qualify with `<slug>=<ref>` whenever more than one local repo is active).
  - **Remote PR diffs (`external_diffs`):** when inspecting a remote PR without a local checkout, fetch the patch via host tools and stream or write large diffs directly into a temp JSON `--input` file (`external_diffs`) rather than pasting multi-MB patches into LLM context.
- **Orchestrated scope via CLI:** when an active audit exists, `qa.mjs` computes rebase-resilient per-repo digests (`code:<slug>:<scope>` or `code:<slug>:external`) and scope banners:

  ```text
  node <this skill's directory>/../../scripts/qa.mjs audit digest <task-id> [--source <slug>=<path>...] [--repos <slug>...] [--base <ref-or-slug=ref>...] [--head <ref-or-slug=ref>...] [--committed-only] [--input <file>]
  ```

- **Mandatory scope banner:** always start your report with an explicit per-repo scope banner stating each repo `<slug>`, the merge-base/range or external PR diff inspected, and whether uncommitted local edits and untracked files are included (noting `--committed-only` when local edits are excluded).
- **Unconfigured or empty diff:** if no `source_repos` are configured and no `--source` or PR diff was supplied, stop and ask the engineer to run `/qa-init`, pass `--source <slug>=<path>`, or provide a PR diff rather than diffing `.qa/`. If all scoped diffs are clean/empty, stop and ask for a base ref, commit range, or PR diff instead of reporting zero findings.

## 2. Query `.qa/` Knowledge and Verify 1-Hop Deep

Query existing Rules and active deferred questions before raising findings (`graph search` uses exact-token AND matching—every token must appear in the same Rule or Test Case—so run separate 1–2 keyword queries per domain synonym):

```text
node <this skill's directory>/../../scripts/qa.mjs graph search <query...>
node <this skill's directory>/../../scripts/qa.mjs graph lookup <id>
node <this skill's directory>/../../scripts/qa.mjs audit deferred [--feature <slug>]
```

**1-hop verify-before-flag discipline:**

- Never flag a missing validation, auth guard, error path, or side effect (`G-xx` or `W-xx`) from a diff hunk alone.
- Read referenced callers, helpers, middleware, schemas, validators, and configs **1-hop deep** inside the corresponding resolved SUT checkout/worktree to verify whether the behavior is handled outside the diff (or explicitly note when inspecting an external PR diff without a local checkout).
- Tag every repo-relative POSIX path in `inspected_files` (1-hop files read outside the diff, hashed per repo as `file:<slug>:<posix-path>` when a local checkout exists) and `code_touched` (modified/relevant code paths) as `<slug>:<posix-path>`—never embed machine-local checkout or worktree paths.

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
7. **Priority:** Assign each finding a Finding Priority (`P0`–`P3`) using the `## Audit` rubric from the returned Conventions when it defines one, otherwise the built-in rubric in [audit-format.md](audit-format.md); omit `priority` on a delta re-audit for findings whose severity has not changed so the stored value stays.

## 4. Payload Formatting and Standalone Mode

- **Under `/qa-audit`:** return structured `upsert_findings` (with `priority` where assigned), `upsert_verified` (`V-xx` candidates), `upsert_impacts` (`I-xx` candidates), `inspected_files` (`<slug>:<posix-path>` for `audit digest --input <file>`), `code_touched` (`<slug>:<posix-path>`), `features_touched`, and `rules_touched` so the orchestrator reconciles `.qa/audits/<TASK-ID>.md` via `qa.mjs audit reconcile <task-id> --input <file> [--source <slug>=<path>...]`.
- **Settled findings:** omit `status` when updating a `[settled:...]` finding, since `audit reconcile` never changes it. Report a regression against a settled finding as a new `[open]` `C-xx` with `implicates` naming its settled Rule(s) (see [audit-format.md](audit-format.md)).
- **Standalone (`/qa-audit-code`):** print the per-repo scope banner(s) followed by findings grouped by prefix (with `P0`–`P3` priority and `<slug>:<posix-path>` code citations) and any Verified behaviors (`V-xx`) in chat only. Never write to `.qa/audits/` or `.qa/features/`.
