# Spec Audit Procedure (Tiers 1 and 2)

Shared procedure for auditing the User Prompt (Tier 1) and Feature Spec / Ticket (Tier 2) against existing `.qa/features/` Rules and active deferred questions. Follow [audit-format.md](audit-format.md) for finding prefixes, tokens, `Implicates:` rules, and the 4-Tier Source Authority Ladder.

Apply the Conventions (`## General` and `## Audit`) the `/qa-audit` orchestrator passes, or run `node <this skill's directory>/../../scripts/qa.mjs conventions --topic general --topic audit` when running standalone. They steer audit workflow, scope focus, finding-priority rubric, and phrasing only and never override Invariants, the 4-Tier Source Authority Ladder, or committed `.qa/features/` Rules.

## 1. Gather Spec Inputs (Offline CLI Boundary)

`qa.mjs` never calls external issue trackers or remote code hosts.

- When the task references external tickets (Jira, Linear, GitHub) or remote docs, fetch them through host tools first, including **every comment** on each issue.
- Inspect every issue comment starting with `` `[qa-skills] Parked questions:` `` (bare or with `(<TASK-ID>)`) or `` `[qa-skills] Audit findings:` `` (bare or with `(<TASK-ID>)`):
  - Strip any trailing provenance footer line (`[qa-skills:<kind>:<id>:<subkind>:<digest8>]`, tolerating backslash-escaped brackets `\[qa-skills:...\]`) before extracting requirements or matching summaries.
  - Deduplicate unanswered items by finding ID (`Q-xx`, `C-xx`, `G-xx`, `W-xx`) and normalized summary against existing `.qa/audits/<TASK-ID>.md` findings (from `audit check <TASK-ID> --summary`), so outbound `[qa-skills]` comments never re-create duplicate open findings.
  - Extract genuinely new unanswered parked questions into `Q-xx` candidate findings only when not already present in `.qa/audits/<TASK-ID>.md`.
  - If a subsequent human comment answers a parked question or resolves an open finding, record that answer and propose updating or resolving the matching `Q-xx`, `C-xx`, `G-xx`, or `W-xx` finding.
  - Never write back to the tracker (only `/qa-publish` writes to the tracker).
- Read local spec files in full before analyzing.

## 2. Query the Existing `.qa/` Knowledge Graph

Search existing Rules using **separate per-synonym queries** (1–2 focused domain keywords per call—verbs, domain nouns, error concepts, role names): `graph search` uses exact-token AND matching where every query token must appear in the same Rule or Test Case, so combining multiple synonyms in one query returns empty:

```text
node <this skill's directory>/../../scripts/qa.mjs graph search <query...>
```

For each matching Feature slug, run `show <feature>`, and for each matched Rule or Test Case node (`rule_<8>` or `tc_<8>`), inspect its full statement, elaboration, and inbound/outbound dependencies:

```text
node <this skill's directory>/../../scripts/qa.mjs show <feature>
node <this skill's directory>/../../scripts/qa.mjs graph lookup <rule-or-case-id>
```

Check active `[deferred]` questions for candidate Features dynamically:

```text
node <this skill's directory>/../../scripts/qa.mjs audit deferred [--feature <slug>]
```

## 3. Run Tiers 1–2 Checks

Check every requirement in Tier 1 (User Prompt) and Tier 2 (Feature Spec / Ticket) for:

1. **Tier 1 vs Tier 2 contradictions:** where the prompt overrides or disagrees with the written spec/ticket.
2. **Spec vs existing `.qa/` Rules contradictions (`C-xx`):** where new or updated requirements conflict with a committed `rule_<8>` or Feature scope. Always populate `implicates` with every implicated `rule_<8>` and `feature:<slug>` so `/qa-deep-dive` blocks conflicting settlements accurately.
3. **Internal spec contradictions (`C-xx` or `Q-xx`):** conflicting acceptance criteria, mismatched field types, or contradictory role permissions within the same ticket/doc.
4. **Missing specification / gaps (`G-xx`):** missing error/failure paths, unspecified authorization checks, unstated boundaries/limits, or missing side effects.
5. **Ambiguities and open questions (`Q-xx`):** undefined behavior, open choices, or genuinely new unresolved `[qa-skills] Parked questions:` / `[qa-skills] Audit findings:` items from tracker comments (after deduplicating by ID and summary against existing `.qa/audits/<TASK-ID>.md` findings).
6. **Verified behaviors (`V-xx`):** requirements the Prompt and Spec state consistently and that the task directly changes. Report one as `[pending-rule]` when no committed Rule covers it, or `[matches:rule_<8>[,rule_<8>...]]` when committed Rule(s) already do. Apply the diff-scoped inclusion bar in [audit-format.md](audit-format.md): skip baseline behavior the task does not touch.
7. **Audit Impact (`I-xx`):** classify task-scoped scope and regression hypotheses (`direct_change`, `cross_feature_regression`, `sanity_check`) with syntax-valid `affects` targets (`feature:<slug>`, `rule_<8>`, or `tc_<8>`, including unmodeled Features before `/qa-deep-dive`), deduplicating against compact existing `I-xx` entries so delta runs omit `[dismissed]` bodies.
8. **Priority:** Assign each finding a Finding Priority (`P0`–`P3`) using the `## Audit` rubric from the returned Conventions when it defines one, otherwise the built-in rubric in [audit-format.md](audit-format.md); omit `priority` on a delta re-audit for findings whose severity has not changed so the stored value stays (never attach Finding Priority to `V-xx` or `I-xx`).

## 4. Payload Formatting for Orchestrated Audits

When running as a subagent under `/qa-audit`, return structured data so the orchestrator can pass `--input <file>` to `qa.mjs` (never read standard input and never write inside `.qa/` directly):

- **For `audit digest <task-id> --input <file>`:** write normalized Tier 1–2 inputs to an OS temp JSON file (normalizing host-native comment shapes—such as Jira `fields.comment.comments[].body` or ADF plain text, Linear comment bodies, or GitHub issue comments—into `comments: [{ "body": "..." }]` so `audit digest` reliably filters outbound `[qa-skills]` bot comments across all trackers):

  ```json
  {
    "prompt": "Normalized user prompt text",
    "tracker": {
      "id": "DEMO-101",
      "payload": {
        "key": "DEMO-101",
        "summary": "...",
        "comments": [{ "body": "..." }]
      }
    }
  }
  ```

- **For `audit reconcile <task-id> --input <file>`:** format findings as `upsert_findings` entries (`prefix` + `status` + `summary` + optional `priority` and `body`, with `implicates` on `C-xx` only; include `id` only when updating an existing finding, and omit `priority` when it is unchanged), `upsert_verified` entries (`status` + `summary` + optional `body`, with no `priority` or `implicates`) for each `V-xx` candidate, and `upsert_impacts` entries (`tier` + `summary` + optional `affects` and `body`, with no `priority` or `implicates`) for each `I-xx` candidate, along with `features_touched` and `rules_touched` (`{ mode: "union", items: [...] }`).
- **Settled findings:** omit `status` when updating a `[settled:...]` finding, since `audit reconcile` never changes it. Report a regression against a settled finding as a new `[open]` `C-xx` with `implicates` naming its settled Rule(s) (see [audit-format.md](audit-format.md)).

## 5. Standalone Output Mode

When invoked standalone via `/qa-audit-spec`, print a clear summary in chat grouped by Conflicts (`C-xx`), Gaps (`G-xx`), and Questions (`Q-xx`) with each finding's `P0`–`P3` priority, followed by any Verified behaviors (`V-xx`), naming any matched `.qa/` Features, Rules, or active deferred questions. Do not create or edit `.qa/audits/` or `.qa/features/`.
