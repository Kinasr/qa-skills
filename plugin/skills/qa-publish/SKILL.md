---
name: qa-publish
description: Publish pending v2 Test Cases, Bug drafts, and approval-gated remote tracker writes (comments, field edits, links, transitions, and retirements) behind an explicit per-item in-chat approval summary and update sharded .qa/tracker/<feature>.json sidecars.
disable-model-invocation: true
---

# /qa-publish

`/qa-publish [<feature> | --audit <TASK-ID> | --plan <release-id> | --execution <run-id> | --issue <TRACKER-KEY> | --bug <bg_8>]`

Act as the sole, approval-gated tracker write gateway for `qa-skills` v2: publish new or modified v2 **Test Cases** (tracked via `automates:`- and `priority:`-invariant digests in `.qa/tracker/<feature>.json`), unpublished **Bug drafts** (`.qa/bugs/<bg_8>.md`), audit parked questions and open findings (`--audit <TASK-ID>`), release plan summaries (`--plan <release-id>`), execution verification summaries (`--execution <run-id>`), and targeted ad-hoc comments, issue field edits, issue links, workflow transitions, and Test Case retirements (`--issue <TRACKER-KEY>` or `--bug <bg_8>`) behind explicit per-item confirmation in chat.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write `.qa/tracker/` sidecars, published ledgers, and published bug status updates only through `qa.mjs publish apply`, and leave `.qa/features/` untouched.
- **Keep credentials with the engineer: never ask for a credential or secret.** Never read `.env*` or ask for tokens in chat; recommend `/qa-access` if tracker access needs configuration.
- **The tracker is read-only before confirmation:** never edit the tracker before the engineer confirms the in-chat approval summary (only `/qa-publish` writes the tracker).
- **Published bug drafts are immutable.** Once a `.qa/bugs/<bg_8>.md` record reaches `status: "published"` with its `tracker_key`, never overwrite, republish, or discard it from `.qa/bugs/`.
- **Never delete remote issues or bypass capability policy.** Never delete issues remotely, never edit workflow status fields directly outside explicit workflow transitions, and never issue any remote write without explicit per-item confirmation in chat.
- **Run in this conversation**, with no subagent and no Tier.

## The CLI

Every deterministic publishing check and local write runs from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs publish <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

- `publish brief [<feature>] [--summary-only] [--audit <TASK-ID>] [--plan <release-id>] [--plan-cases <file>] [--execution <run-id>] [--issue <TRACKER-KEY>] [--bug <bg_8>] [--items <id,...>]`: inspect pending new or modified Test Cases, pending remote Test Case retirements (even when a deleted feature's folder no longer exists under `.qa/features/` as long as its `.qa/tracker/<feature>.json` sidecar remains), unpublished `.qa/bugs/<bg_8>.md` drafts, eligible open or deferred questions and open findings for an active audit (`--audit`, optionally filtered with `--items`), an open or archived release plan summary (`--plan`, optionally enriched with synthesized case counts from `--plan-cases`), an execution verification summary (`--execution`), or read-only linked context for a single tracker issue (`--issue`) or bug record (`--bug`), along with resolved tracker capability policy, already-recorded published targets, and conventions, without making remote HTTP calls (pass `--summary-only` to omit full Test Case Markdown blocks).
- `publish validate --input <file>`: validate proposed remote write actions (`comment`, `edit`, `link`, `transition`, `retire`) offline against `.qa/project.md` capability policy, allowlists, sidecar retirement eligibility, explicit before/after diffs, and outbound secret scans before presenting the approval summary.
- `publish apply --input <file>`: verify tracker configuration, comment and retirement capabilities, Test Case or summary batch digests, and sidecar retirement preservation, enforce published-bug immutability, and atomically write `.qa/tracker/<feature>.json` sidecars (`tracker_writes` and `remote_retirements`), `.qa/bugs/<bg_8>.md` (`bug_updates`), and `.qa/tracker/published/` published ledgers (`published_ledger_deltas`) via `writeQaV2`.

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes (direct to `/qa-init` when external tracker publishing is not configured or capability policy in `.qa/project.md` needs adjustment), and stop.

## Tags

A **Tag** is a label on a Test Case's tracker item, chosen by the team's tagging rules in the returned `## General` Conventions, such as "cases in the `pay` Feature get the tag `payments`". Text inside `<!-- -->`, or presented as an example, is not a rule. With no tagging rule, publishing has nothing to do with Tags.

- Work out the Tags of each pending Test Case from the rules as written, running `publish brief <feature>` without `--summary-only` when a rule turns on something the summary leaves out; a case no rule matches gets none.
- For a case already in the tracker, read the item's current Tags before the approval summary. Publishing only adds: every Tag already there stays, so where an update replaces the whole list, send the current Tags plus the new ones.
- Show each case's Tags in the approval summary, those already there apart from those to add, and send only Tags shown there and approved.
- Tags go on Test Cases only. A changed tagging rule makes no published case pending; the case gets the new Tag the next time it is published.

## Steps

1. **Inspect scope and capability policy (`publish brief`).** Run `publish brief --summary-only` (with optional `<feature>`), `publish brief --audit <TASK-ID>`, `publish brief --plan <release-id>`, `publish brief --execution <run-id>`, `publish brief --issue <TRACKER-KEY>`, or `publish brief --bug <bg_8>` depending on the invocation, and apply the returned Conventions (`## General` and `## Bug Reports`) following [the shared wording rules](../references/wording-rules.md).
   - If external tracker publishing is not configured or tracker capability policy in `.qa/project.md` is invalid, explain what needs configuration or repair in plain words from the returned hint and direct the engineer to `/qa-init` before stopping (always read any Target origins from CLI output rather than reading `.qa/project.md` directly).
   - For `--plan <release-id>` against an open plan when synthesized case counts are desired, optionally run `plan cases <release-id>` saving its JSON output to an OS temp or scratch file and pass `--plan-cases "<file>"` to `publish brief --plan <release-id> --plan-cases "<file>"`; otherwise `publish brief --plan <release-id>` renders a manifest-only summary for open plans or extracts summary counts from archived plans when available.
   - For `--audit <TASK-ID>`, `--plan <release-id>`, and `--execution <run-id>`, check which items or summary batches are already recorded as published for the chosen target tracker issue and omit already-published items or batches unless the engineer asks conversationally to re-post them. Whenever the engineer selects a subset of audit items, re-run `publish brief --audit <TASK-ID> --items <id,...>` so the comment body and batch digest are deterministically re-rendered for the confirmed subset.
   - When `--bug <bg_8>` points to a published bug record, treat that bug file strictly read-only as context for remote follow-up actions against its recorded tracker key; when it points to an unpublished draft, include that single draft for normal bug creation.
   - When pending Test Case retirements are reported (when retirement capability is enabled; otherwise only a pending retirement count is shown, and `/qa-init` is needed if remote retirements should be enabled), inspect each unretired key alongside the configured retirement mode and optional retirement label before validating.
2. **Read live remote issue state before mutations (`--issue`, `--bug`, and ad-hoc or retirement actions).** Whenever the engineer requests actions against an existing remote issue (via `--issue`, a published `--bug`, or an edit, link, transition, or Test Case retirement action), inspect the live remote issue first via the host tracker/MCP tools to capture current field values (`before`, using explicit `null` when unset), current labels and workflow status, and the current remote revision token when exposed.
3. **Validate outbound actions offline (`publish validate --input <file>`).** In a comment you write yourself, show a finding's priority as `Finding Priority P0` (`P0`–`P3`), so it is not read as the ticket's or a Test Case's. For any proposed remote `comment` (including `--audit`, `--plan`, and `--execution` summary batches), `edit`, `link`, `transition`, or `retire` action, write `{ "actions": [...] }` to an OS temp or scratch JSON file and run `publish validate --input "<file>"` before showing the approval summary. If validation refuses an action (disabled capability, disallowed field or transition, forbidden deletion, missing `before` diff, no-op change, or detected secret), report the reason in plain words and stop without calling any remote write tool. If it refuses because a project credential can't be loaded, direct the engineer to `/qa-access`.
4. **Present the per-item in-chat approval summary and confirm.** Show every proposed item clearly and wait for explicit per-item confirmation before making any remote tracker/MCP write calls:
   - For pending Test Cases (`tc_<8>`, feature, title, path, new vs. modified status, rule edges, and any [Tags](#tags)) and unpublished Bug drafts (`bg_<8>`, summary, provenance, linked case/features), list each item and confirm which items to publish or skip.
   - For `--audit <TASK-ID>`, display the target tracker key, batch kind (parked questions or audit findings), included item IDs (omitting items already recorded for that target unless re-posting was requested), and the full rendered comment text.
   - For `--plan <release-id>` and `--execution <run-id>`, select or ask the engineer to confirm the target tracker key from candidate task targets, display the summary kind and target tracker key, and show the full rendered summary comment text.
   - For each validated remote action (`comment`, `edit`, `link`, `transition`, `retire`), display the target tracker key, action type (plus feature for Test Case retirements), and full comment text or exact before/after field diff, link type and direction, target workflow status, or retirement mode and label (when configured) and confirm per item.
5. **Execute only confirmed writes through host tracker/MCP tools.**
   - For confirmed Test Cases needing full Markdown blocks, run `publish brief <feature>` (without `--summary-only`) first, then create or update only the confirmed Test Cases (with their approved [Tags](#tags), preserving `suite_key` and `tracker_key` mappings) and Bug drafts, collecting each confirmed remote `tracker_key`.
   - For confirmed `--audit`, `--plan`, and `--execution` comment batches, Test Case retirements (applying only the configured `label`, `archive`, or `close` action—never deleting remote issues), and other confirmed remote actions, verify that remote status or revision has not drifted since preview (when exposed) and execute only the confirmed items. If any remote write fails, record only the items that succeeded and report the failures clearly.
6. **Persist local sidecars, ledgers, and bug status when applicable (`publish apply`).**
   - When Test Cases or Bug drafts were created or updated, remote Test Case retirements were executed, or `--audit`, `--plan`, or `--execution` comment batches were posted remotely, write `{ "tracker_writes": [{ "path": "tracker/<feature>.json", "content": "..." }], "bug_updates": [{ "path": "bugs/<bg_8>.md", "tracker_key": "...", "status": "published" }], "published_ledger_deltas": [{ "kind": "audit" | "plan" | "execution", "id": "<id>", "target_key": "...", "batch_kind": "audit_questions" | "audit_findings" | "plan_summary" | "execution_summary", "item_ids": ["..."], "plan_cases_path": "...", "expected_digest": "<64-hex>" }], "remote_retirements": [{ "feature": "<feature>", "tracker_key": "<TRACKER-KEY>" }] }` (omitting empty arrays and optional fields that do not apply; keeping sidecar `schema_version: 1`, `feature`, `suite_key`, `cases` with `tracker_key`, `former_keys`, `published_digest`, `retired_keys`, and any preserved `remote_retired_keys` sorted canonically, and recording newly retired keys exclusively through `remote_retirements`) to an OS temp or scratch JSON file, and run `publish apply --input "<file>"`.
   - Stateless ad-hoc actions (`--issue`, or follow-up actions on an already-published `--bug`) write zero `.qa/` files and never modify `.qa/bugs/<bg_8>.md`.
7. **Report outcomes and stop.** List every published `tc_<8>`, created `bg_<8>` with its remote `tracker_key`, remotely retired Test Case keys, posted audit, plan, and execution comment batches, executed remote actions, any failed items to retry, and any written `.qa/tracker/` (including `.qa/tracker/published/`) or `.qa/bugs/` files for the engineer to review and commit. Recommend `/qa-access` if tracker access needed repair, and stop.
