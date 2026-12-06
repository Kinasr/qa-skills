---
name: qa-design
description: Propose a two-layer Test Scenario split for a Feature, mint Test Case IDs, dispatch read-only qa-filler subagents, and write validated v2 Test Cases through qa.mjs.
disable-model-invocation: true
---

# /qa-design

`/qa-design <feature> [<scenario>]`

Agrees a two-layer **Test Scenario** split (**Atomic** and **Multi-Rule Flow**) for one **Feature**
in chat, batch-mints `tc_<8>` IDs, fans out read-only `qa-filler` subagents, checks sibling
duplicates inline, and writes validated `.qa/features/<feature>/<scenario>.md` Test Cases through
`qa.mjs`.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write scenario files only through
  `qa.mjs design write`, and leave `.qa/features/<feature>.md` Rules files untouched (Rules enter
  only through `/qa-deep-dive`).
- **The tracker is read-only except `/qa-publish`.**
- **Confirm the scenario split before minting or dispatching.** Wait for single-turn engineer
  confirmation in chat before minting `tc_<8>` IDs or spawning `qa-filler` subagents.
- **Inputs are `.qa/` Rules and `.qa/conventions.md` only.** Never invent behavioral claims or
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
| `design brief <feature>` | Inspect a Feature's Rules, uncovered Rules, Conventions, and sibling Case summaries |
| `mint case [--count <n>]` | Mint unique `tc_<8>` IDs (`1`–`100`) before fanning out filler subagents |
| `design write --input <file>` | Validate staged `.qa/features/<feature>/<scenario>.md` writes and commit them atomically |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what
failed and how to proceed without citing internal refusal codes, and stop.

## Test Case Format

- Each scenario file lives at `.qa/features/<feature>/<scenario>.md` (kebab-case `<scenario>` slug).
- Each Test Case block starts with `### tc_<8> <Short Title>`, followed immediately by a fenced
  `yaml` block using frozen v2 keys (`verifies`, optional `requires`, optional `observed_via`,
  optional `automates`)—each as a YAML block list (`- item`), never inline `[...]` arrays and never
  v1 keys (`roles`, `level`, `tags`, `automatable`, `manual`, `review_by`, `tracker`, `suite_key`,
  `mirror`, `retired`, `covers`, `relies_on`).
- Begin every Test Case's prose with `As <Role>, ` (`As <Role>, <action>`, or
  `As an unauthenticated user, ` / `As an unauthenticated visitor, ` when signed out), written from
  the actor's side (naming a UI control, HTTP method, endpoint, status, or payload field only when a
  governed Rule claims that detail), with explicit `**Preconditions.**`, `**Steps.**`, and
  `**Expected result.**` paragraphs sized as one manual pass.

## Steps

1. **Load the design brief and verify the Rules gate.** Run `design brief <feature>`. If the Feature
   does not exist or has zero Rules, explain the refusal in plain words, direct the engineer to
   `/qa-deep-dive <feature>` to settle Rules first, and stop. Otherwise review the returned Rules,
   uncovered Rules, active `.qa/conventions.md` guidance (`## General` and `## Test Design`), and
   existing sibling Case summaries.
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
   `inherit`; never read Target origins directly from `.qa/project.md`—use CLI output when needed), passing its assigned `tc_<8>` IDs, the relevant Rule texts, relevant Conventions
   (`## General` and `## Test Design`), sibling Case summaries, and any confirmed remarks. Never
   assign two concurrent `qa-filler` subagents to the same scenario file.
4. **Check sibling duplicates inline and stage writes.** Collect each `qa-filler` subagent's
   drafted Markdown blocks and check inline against existing sibling Case summaries and across newly
   drafted units, dropping or merging redundant passes before writing. Verify every case uses frozen
   keys (`verifies`, optional `requires`, optional `observed_via`, optional `automates`),
   `As <Role>, ` prose, and `**Preconditions.**`, `**Steps.**`, and `**Expected result.**`
   paragraphs. Write `{ "writes": [{ "path": "features/<feature>/<scenario>.md", "content": "..." }] }`
   to an OS temp or scratch JSON file.
5. **Validate and commit atomically through `design write`.** Run `design write --input "<file>"`.
   If touched-scope graph or Automation-key validation fails, repair the staged scenario content and
   re-run `design write`. Summarize the written `.qa/features/<feature>/<scenario>.md` files, minted
   `tc_<8>` IDs, any remaining uncovered Rules, and any proposed Rules needing `/qa-deep-dive <feature>`
   (or `/qa-codegen <feature>` / `/qa-execute` when ready), and stop.
