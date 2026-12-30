---
name: qa-sync
description: Reconcile test code @AutomationKeys with v2 Case automates bindings and check sharded .qa/tracker/<feature>.json sidecars for retired or moved cases.
disable-model-invocation: true
---

# /qa-sync

`/qa-sync [<feature>]`

Reconcile `@AutomationKey` annotations in test code against v2 Test Case `automates:` bindings (working with zero tracker configured), and reconcile `.qa/tracker/<feature>.json` sidecars for deleted, moved, or re-keyed cases.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write scenario `automates:` updates and `.qa/tracker/<feature>.json` sidecars only through `qa.mjs sync apply`.
- **Keep credentials with the engineer: never ask for a credential or secret.** Never read `.env*`, auth state, or credentials from chat; recommend `/qa-access` if tracker access needs configuration.
- **The tracker is read-only except `/qa-publish`.** Never create, edit, or retire remote tracker items from `/qa-sync`.
- **Run in this conversation**, with no subagent and no Tier.
- **Confirm before writing `.qa/`.** Present all proposed `automates:` updates and tracker sidecar transitions from `sync brief` and wait for explicit engineer confirmation before calling `sync apply`.
- **Leave Case claims untouched:** `sync apply` may update only `automates:` on `### tc_<8>`, keeping `verifies`, `requires`, `observed_via`, `priority`, and all Case prose byte-for-byte intact.

## The CLI

Every deterministic reconciliation operation runs from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs sync <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

- `sync brief [<feature>]`: reconcile code `@AutomationKey` annotations against working-graph `automates:` bindings (all features or one `<feature>`), and inspect `.qa/tracker/<feature>.json` sidecars when a tracker is configured.
- `sync apply --input <file>`: atomically persist confirmed `automates:` updates via `bind_automates` (or `automates:`-only `feature_writes`, preserving `verifies`, `requires`, `observed_via`, `priority`, and Case prose unchanged) and `.qa/tracker/<feature>.json` `tracker_writes` via `writeQaV2`.

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Inspect code and sidecar state (`sync brief`).** Run `sync brief` (with optional `<feature>`), and apply the returned Conventions (`## General`, `## Test Code`, and `## Bug Reports`) following [the shared wording rules](../references/wording-rules.md).
2. **Present reconciliation findings and confirm writes.** Summarize:
   - Code bindings: matched `@AutomationKey`s, dead `automates:` references missing from code, unclaimed code `@AutomationKey`s (highlighting any `suggested_case_id` match parsed from a leading `tc_<8>:` test title, plus whether that Case already has `automates:` entries or multiple tests suggest the same ID), duplicate or malformed keys, unkeyed tests (recommend `/qa-adopt <feature>` to bring them into `.qa/`), and unautomated cases (informational; recommend `/qa-codegen` when new automation is wanted). When `sync brief` says the stack is agent-assisted, pass on its note: a key it found may be only a mention in a comment, so read the test at the reported file and line before proposing a link, and don't recommend `/qa-adopt` from this result: how many tests lack a key is unknown there, never 0.
   - Tracker sidecars (when configured): active sidecar counts, digest drift awaiting `/qa-publish`, and any deleted or cross-feature-moved `tc_<8>` cases whose `tracker_key` should move into `retired_keys` (plus any re-keyed `former_keys` reported via read-only tracker/MCP inspection if used).
   Wait for explicit engineer confirmation on which `automates:` bindings and sidecar transitions to apply; ask about any ambiguity before preparing the write payload.
3. **Apply confirmed updates (`sync apply`).** Write `{ "bind_automates": [{ "id": "tc_<8>", "add": ["<aut_key>"], "remove": ["<dead_key>"] }], "tracker_writes": [{ "path": "tracker/<feature>.json", "content": "..." }] }` (adding only keys the test code already carries, since any other new link is refused; using `add`/`remove` or full-replacement `automates` on each `tc_<8>`, omitting empty arrays, and sorting sidecar keys canonically with `schema_version: 1`, `feature`, `suite_key`, `cases`, `retired_keys`; whole-file `feature_writes` on scenario files—never `rules.md`—remains accepted for backwards compatibility when not targeting the same file) to an OS temp or scratch JSON file and run `sync apply --input "<file>"`. Keep `verifies`, `requires`, `observed_via`, `priority`, and Case prose untouched.
4. **Report written paths.** List every updated `.qa/features/` and `.qa/tracker/` path for the engineer to review and commit. Recommend `/qa-access` if tracker access failed or needs setup, and stop.
