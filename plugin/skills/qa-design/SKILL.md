---
name: qa-design
description: Propose a two-layer Test Scenario split for a Feature, mint Test Case IDs, dispatch read-only qa-filler subagents, and write validated v2 Test Cases through qa.mjs.
disable-model-invocation: true
---

# /qa-design

`/qa-design <feature> [<scenario>]` · `/qa-design classify [<feature>]`

Agrees a two-layer **Test Scenario** split (**Atomic** and **Multi-Rule Flow**) for one **Feature**
in chat, batch-mints `tc_<8>` IDs, fans out read-only `qa-filler` subagents, checks sibling
duplicates inline, and writes validated `.qa/features/<feature>/<scenario>.md` Test Cases (with
static `P0`–`P3` priorities) through `qa.mjs`—or backfills/re-calibrates existing Test Case
priorities in place via bounded chat diff cards.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write scenario files only through
  `qa.mjs design write` (or update `priority:` lines in place through `qa.mjs design classify-write`),
  and leave `.qa/features/<feature>/rules.md` Rules files untouched (Rules enter only through
  `/qa-deep-dive`).
- **The tracker is read-only except `/qa-publish`.**
- **Confirm the scenario split or priority diff before writing.** Wait for single-turn engineer
  confirmation in chat before minting `tc_<8>` IDs, spawning `qa-filler` subagents, or applying
  re-classification batches (including explicit confirmation before overwriting any
  already-classified Test Case).
- **Inputs are `.qa/` Rules and the returned Conventions (`## General` and `## Test Design`) only.** Never invent behavioral claims or
  resolve Rule ambiguities yourself; flag missing, conflicting, or Convention-implied behaviors as
  proposed Rules for `/qa-deep-dive`.
- **Subagents are read-only; the orchestrator writes.** `qa-filler` returns drafted Markdown blocks
  only; pass all staged scenario files through `qa.mjs design write`.

## The CLI

Every deterministic operation runs from the repository root (`--root` defaults to `./.qa`) through
`qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`,
prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs <command> [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch
directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Command | Purpose |
|---|---|
| `design brief <feature>` | Inspect a Feature's Rules, uncovered Rules, Conventions, default priority rubric, and sibling Case summaries |
| `mint case [--count <n>]` | Mint unique `tc_<8>` IDs (`1`–`100`) before fanning out filler subagents |
| `design write --input <file>` | Validate staged `.qa/features/<feature>/<scenario>.md` writes (`schema_version: 10`) and commit them atomically |
| `design classify-brief [<feature>] [--all] [--summary-only] [--limit <n>] [--offset <m>]` | Inspect priority counts and paginated Case summaries for in-place priority classification |
| `design classify-write --input <file>` | Apply approved `priority:` updates in place (`schema_version: 10`) without altering prose, edges, or `automates:` |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what
failed and how to proceed without citing internal refusal codes, and stop.

## Test Case Format

- Each scenario file lives at `.qa/features/<feature>/<scenario>.md` (kebab-case `<scenario>` slug); `rules.md` in any casing is reserved for Feature Rules and is never a scenario filename.
- Do not add file-level YAML frontmatter to new v2 scenario files. Migrated scenario files may already carry an optional top-of-file header above `# <Scenario Title>` (such as `type`, `key`, and `feature`); the v2 parser ignores file-level frontmatter, `design classify-write` preserves it automatically when patching priorities in place, and full-file updates through `design write` should keep any existing header untouched.
- Each Test Case block starts with `### tc_<8> <Short Title>`, and all per-Test-Case metadata MUST live in the fenced `yaml` block immediately under that heading (never in file-level frontmatter):
  - `priority:` (required on newly authored cases; uppercase scalar `P0 | P1 | P2 | P3`, never a list,
    lowercase, empty, or `null`)
  - `verifies`, optional `requires`, optional `observed_via`, optional `automates`—each as a YAML
    block list (`- item`), never inline `[...]` arrays and never v1 keys (`roles`, `level`, `tags`,
    `automatable`, `manual`, `review_by`, `tracker`, `suite_key`, `mirror`, `retired`, `covers`,
    `relies_on`).
- Assign `priority` using the effective priority rubric returned by `design brief` / `design classify-brief`
  (`P0` strictly for release-blocking critical-path journeys; `P1` for major functionality,
  permissions/security, data integrity, or major failure modes; `P2` for normal edge cases and
  validations; `P3` for minor, cosmetic, or corner cases, with any `## Test Design` `### Priority`
  or `### Priority Rubric` team overrides already merged).
- Begin every Test Case's prose with `As <Role>, ` (`As <Role>, <action>`, or
  `As an unauthenticated user, ` / `As an unauthenticated visitor, ` when signed out), written from
  the actor's side (naming a UI control, HTTP method, endpoint, status, or payload field only when a
  governed Rule claims that detail), with explicit `**Preconditions.**`, `**Steps.**`, and
  `**Expected result.**` paragraphs sized as one manual pass.

## Steps (Authoring)

1. **Load the design brief and verify the Rules gate.** Run `design brief <feature>`. If the Feature
   does not exist, has no `rules.md`, or has zero Rules, explain the refusal in plain words, direct the engineer to
   `/qa-deep-dive <feature>` to settle Rules first, and stop. Otherwise review the returned Rules,
   uncovered Rules, effective priority rubric, active Conventions (`## General` and `## Test Design`)
   returned by `design brief`, and existing sibling Case summaries (with their current priorities).
2. **Propose the two-layer scenario split in chat and wait for confirmation.** Follow
   [the two-layer design guide](references/interactions.md) to group coverage into:
   - **Atomic** scenario file(s) exercising each Rule's partitions, limits, and negative conditions.
   - **Multi-Rule Flow** scenario file(s) exercising end-to-end journeys and Rule interactions
     without duplicating atomic assertions.
   - Flag any Convention-implied behavior not backed by a stated Rule (or any conflict or ambiguity
     across Rules) as a proposed Rule for `/qa-deep-dive <feature>` rather than writing unsupported
     claims.
   Present the scenario split, Rule assignments, uncovered Rules, and any proposed Rules in chat and
   wait for single-turn engineer confirmation before minting or dispatching.
3. **Batch-mint `tc_<8>` IDs and fan out `qa-filler` subagents.** Once the engineer confirms the
   split (or limits `<scenario>` scope), estimate the needed Test Cases and call
   `mint case --count <n>` (`1`–`100`). Spawn one read-only `qa-filler` subagent per target scenario
   file (using the `tiers.standard` model label from `.qa/project.md` when configured, otherwise
   `inherit`; never read Target origins directly from `.qa/project.md`—use CLI output when needed), passing its assigned `tc_<8>` IDs, the relevant Rule texts, the priority rubric and relevant Conventions
   (`## General` and `## Test Design`), sibling Case summaries, and any confirmed remarks. Never
   assign two concurrent `qa-filler` subagents to the same scenario file.
4. **Check sibling duplicates inline and stage writes.** Collect each `qa-filler` subagent's
   drafted Markdown blocks and check inline against existing sibling Case summaries and across newly
   drafted units, dropping or merging redundant passes before writing. Verify every newly drafted
   case carries an uppercase scalar `priority` (`P0 | P1 | P2 | P3`), frozen list keys (`verifies`,
   optional `requires`, optional `observed_via`, optional `automates`), `As <Role>, ` prose, and
   `**Preconditions.**`, `**Steps.**`, and `**Expected result.**` paragraphs. Do not clear
   `priority` on already-classified cases (untouched unclassified legacy siblings in the same file
   stay valid). Write `{ "writes": [{ "path": "features/<feature>/<scenario>.md", "content": "..." }] }`
   to an OS temp or scratch JSON file.
5. **Validate and commit atomically through `design write`.** Run `design write --input "<file>"`.
   (`design write` requires `schema_version: 10`; if the repo is still on `schema_version: 9`,
   explain in plain words how to bump `.qa/project.md` to `10` first.) If touched-scope graph or
   Automation-key validation fails, repair the staged scenario content and re-run `design write`.
   Summarize the written `.qa/features/<feature>/<scenario>.md` files, minted `tc_<8>` IDs and
   assigned priorities, any remaining uncovered Rules, and any proposed Rules needing
   `/qa-deep-dive <feature>` (or `/qa-codegen <feature>` / `/qa-execute` when ready), and stop.

## Steps (Re-Classification)

When backfilling unclassified legacy cases or re-calibrating existing priorities:

1. **Inspect scope summary.** Run `design classify-brief --summary-only` (optionally scoped to
   `<feature>`, adding `--all` to include already-classified cases) to check total counts per
   priority and per feature without flooding context.
2. **Fetch paginated case pages.** Run `design classify-brief [<feature>] [--all] --limit 50 --offset <m>`
   (`--limit` defaults to `50`, max `200`) to inspect the effective priority rubric, returned Conventions
   (`## General` and `## Test Design`), referenced `rules_by_id`, and `cases` (`current_priority`, `lead_summary`, `verifies`,
   `automates`).
3. **Present bounded HITL diff cards.** Review 25–50 cases per chat batch, **leading with proposed
   `P0` cases** so release-blocking candidates are scrutinized first. Show each case's ID, title,
   current vs. proposed priority, and concise rubric rationale, and wait for explicit engineer
   confirmation before writing.
4. **Apply in place via `design classify-write`.** Write
   `{ "updates": [{ "id": "tc_<8>", "priority": "P0" | "P1" | "P2" | "P3" }] }` (adding
   `"overwrite": true` in the JSON payload only when the engineer explicitly confirms overwriting
   already-classified cases) to an OS temp or scratch JSON file and run
   `design classify-write --input "<file>"` (requires `schema_version: 10`). Repeat for remaining
   pages as needed, summarize the updated priority counts, and stop.
