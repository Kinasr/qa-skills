---
name: qa-publish
description: Publish pending v2 Test Cases and unpublished Bug drafts to the configured tracker behind an in-chat approval summary and update sharded .qa/tracker/<feature>.json sidecars.
disable-model-invocation: true
---

# /qa-publish

`/qa-publish [<feature>]`

Publish new or modified v2 **Test Cases** (tracked via `automates:`- and `priority:`-invariant `published_digest` in `.qa/tracker/<feature>.json`) and unpublished **Bug drafts** (`.qa/bugs/<bg_8>.md`) to the configured external tracker behind an explicit in-chat approval summary.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write `.qa/tracker/<feature>.json` sidecars and published bug status updates only through `qa.mjs publish apply`, and leave `.qa/features/` untouched.
- **Keep credentials with the engineer: never ask for a credential or secret.** Never read `.env*` or ask for tokens in chat; recommend `/qa-access` if tracker access needs configuration.
- **The tracker is read-only before confirmation:** never edit the tracker before the engineer confirms the in-chat approval summary (only `/qa-publish` writes the tracker).
- **Published bug drafts are immutable.** Once a `.qa/bugs/<bg_8>.md` record reaches `status: "published"` with its `tracker_key`, never overwrite, republish, or discard it from `.qa/bugs/`.
- **Run in this conversation**, with no subagent and no Tier.

## The CLI

Every deterministic publishing check and local write runs from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs publish <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

- `publish brief [<feature>]`: inspect pending new or modified Test Cases (`current_digest !== published_digest`) and unpublished `.qa/bugs/<bg_8>.md` drafts without making remote HTTP calls.
- `publish apply --input <file>`: verify tracker configuration and `published_digest`, enforce published-bug immutability, and atomically write `.qa/tracker/<feature>.json` sidecars (`tracker_writes`) and `.qa/bugs/<bg_8>.md` (`bug_updates`) via `writeQaV2`.

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes (direct to `/qa-init` when external tracker publishing is not configured), and stop.

## Steps

1. **Inspect pending publish work (`publish brief`).** Read `.qa/conventions.md` (`## General` and `## Bug Reports`) directly if present, following [the shared wording rules](../references/wording-rules.md). Run `publish brief` (with optional `<feature>`). If `publish brief` reports that external tracker publishing is not configured in `.qa/project.md`, explain that and direct the engineer to `/qa-init` before stopping (always read any Target origins from CLI output rather than reading `.qa/project.md` directly).
2. **Present the in-chat approval summary and confirm.** List every pending Test Case (`tc_<8>`, feature, title, path, new vs. modified status, and rule edges) and every unpublished `.qa/bugs/<bg_8>.md` draft (`bg_<8>`, summary, provenance, linked case/features). Wait for explicit engineer confirmation (including which items to publish or skip) before making any remote tracker/MCP write calls.
3. **Publish confirmed items through tracker/MCP tools.** Create or update only the confirmed Test Cases (preserving `suite_key` / `tracker_key` mappings) and Bug drafts using the configured tracker/MCP tools, collecting each confirmed remote `tracker_key`. If any remote write fails, record only the items that succeeded and report the failures clearly.
4. **Persist sidecars and bug status (`publish apply`).** Write `{ "tracker_writes": [{ "path": "tracker/<feature>.json", "content": "..." }], "bug_updates": [{ "path": "bugs/<bg_8>.md", "tracker_key": "...", "status": "published" }] }` (omitting empty arrays; keeping sidecar `schema_version: 1`, `feature`, `suite_key`, `cases` with `tracker_key`, `former_keys`, `published_digest`, and `retired_keys` sorted canonically) to an OS temp or scratch JSON file, and run `publish apply --input "<file>"`.
5. **Report published keys and written paths.** List every published `tc_<8>` / `bg_<8>` with its remote `tracker_key`, any failed items to retry, and the written `.qa/tracker/` and `.qa/bugs/` files for the engineer to review and commit. Recommend `/qa-access` if tracker access needed repair, and stop.
