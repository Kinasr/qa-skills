# Spec Audit Procedure (Tiers 1 and 2)

Shared procedure for auditing the User Prompt (Tier 1) and Feature Spec / Ticket (Tier 2) against existing `.qa/features/` Rules and active deferred questions. Follow [audit-format.md](audit-format.md) for finding prefixes, tokens, `Implicates:` rules, and the 4-Tier Source Authority Ladder.

## 1. Gather Spec Inputs (Offline CLI Boundary)

`qa.mjs` never calls external issue trackers or remote code hosts.

- When the task references external tickets (Jira, Linear, GitHub) or remote docs, fetch them through host tools first, including **every comment** on each issue.
- Inspect every issue comment starting with `` `[qa-skills] Parked questions:` ``:
  - Extract open unanswered parked questions into `Q-xx` candidate findings.
  - If a subsequent human comment answers a parked question, record that answer and propose resolving the matching `Q-xx`.
  - Never write back to the tracker (only `/qa-publish` writes to the tracker).
- Read local spec files in full before analyzing.

## 2. Query the Existing `.qa/` Knowledge Graph

Search existing Rules using **multiple domain synonyms** (verbs, domain nouns, error concepts, role names) rather than a single keyword:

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
5. **Ambiguities and open questions (`Q-xx`):** undefined behavior, open choices, or unresolved `[qa-skills] Parked questions:` items from tracker comments.

## 4. Payload Formatting for Orchestrated Audits

When running as a subagent under `/qa-audit`, return structured data so the orchestrator can pass `--input <file>` to `qa.mjs` (never read standard input and never write inside `.qa/` directly):

- **For `audit digest <task-id> --input <file>`:** write normalized Tier 1–2 inputs to an OS temp JSON file:

  ```json
  {
    "prompt": "Normalized user prompt text",
    "tracker": {
      "id": "DEMO-101",
      "payload": { "key": "DEMO-101", "summary": "...", "comments": [] }
    }
  }
  ```

- **For `audit reconcile <task-id> --input <file>`:** format findings as `upsert_findings` entries (`prefix` + `status` + `summary` + optional `body`, with `implicates` on `C-xx` only; include `id` only when updating an existing finding), along with `features_touched` and `rules_touched` (`{ mode: "union", items: [...] }`).

## 5. Standalone Output Mode

When invoked standalone via `/qa-audit-spec`, print a clear summary in chat grouped by Conflicts (`C-xx`), Gaps (`G-xx`), and Questions (`Q-xx`), naming any matched `.qa/` Features, Rules, or active deferred questions. Do not create or edit `.qa/audits/` or `.qa/features/`.
