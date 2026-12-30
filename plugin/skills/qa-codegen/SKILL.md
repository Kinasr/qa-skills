---
name: qa-codegen
description: Write Automations for explicit-scope v2 Test Cases, guard test edits, and bind @AutomationKeys on case automates without modifying case claims.
disable-model-invocation: true
---

# /qa-codegen

`/qa-codegen <scope...> [--target <name>] [--port <n>]`

Writes test-code **Automations** in the repository's configured test suite for explicit-scope v2 **Test Cases** (`tc_<8>`, `<feature>`, or scenario file), attaches `@AutomationKey` carriers (`aut_<6>` or the project's configured key pattern/recipe), and binds `automates:` on `### tc_<8>` through `qa.mjs codegen write` while leaving `verifies`, `requires`, `observed_via`, `priority`, and Case prose untouched.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Edit test source files under configured module paths and update `.qa/features/` `automates:` only through `qa.mjs codegen write`, leaving `verifies`, `requires`, `observed_via`, `priority`, and Case prose unchanged.
- **Keep credentials with the engineer: never ask for a credential or secret.** Never read `.env*`, auth state, `.qa/access.md`, or `.qa/access.local.md`, and never embed secrets or tokens in test code.
- **The tracker is read-only except `/qa-publish`.**
- **Run in this conversation, with no subagent and no Tier.** Never invoke `/qa-codegen` from `/qa-execute`.
- **Confirm before writing code.** Present the target, stack, runner, scoped Cases, proposed test paths, and `@AutomationKey` plan (including any Key prefix for new files) from `codegen brief`, and wait for the engineer's confirmation before authoring edits.
- **Prove behavior from test code alone; never drive the live application.** `/qa-execute` is the only live-app path; derive expected assertions solely from the Case prose, governed Feature Rules, and passed execution evidence, never from application source.
- **Write plain passing tests:** never add skips, focus markers, `fixme`, disabled tests, assumptions, fixed sleeps, retries, or longer timeouts.

## The CLI

Every deterministic automation-binding operation runs from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs <command> [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Command | Purpose |
|---|---|
| `codegen brief <scope...> [--target <name>] [--port <n>]` | Resolve explicit scope and target, returning stack, runner, scoped Cases, Conventions, existing `@AutomationKey`s, and recipe/prefix metadata when configured |
| `mint automation [--count <n>] [--prefix <prefix>]` | Mint collision-free `@AutomationKey` IDs (`aut_<6>`, fixed-prefix pattern, or recipe with `--prefix`) checked against the graph and `module_paths` code |
| `codegen write --input <file>` | Guard `source_edits` (untracked verified-create files via `before: ""`, or exact snippets on existing files) and update only `automates:` on `### tc_<8>` via `bind_automates` (or `feature_writes`) through `writeQaV2`, after a passing run of each newly linked test on an agent-assisted stack |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Load the codegen brief (`codegen brief`).** Run `codegen brief <scope...> [--target <name>] [--port <n>]` with the engineer's explicit scope (`tc_<8>`, `<feature>`, or scenario file path) and optional `--target <name>`. Pass `--port <n>` when the engineer names one of several running copies of the app. Inspect the returned target (read Target origins from `codegen brief` output rather than reading `.qa/project.md` directly so local overrides apply), stack, runner, scoped Test Cases, existing `@AutomationKey`s, recipe prefix rules and existing Key prefixes (when configured), and the active team Conventions (`## General`, `## Test Code`, and `## Test Data & Execution`) returned by `codegen brief`. A scoped case marked `automation: never` gets no test: tell the engineer which were skipped, and stop when none is left. When it says the stack is agent-assisted, follow [Writing and repairing tests on an Agent-assisted stack](../references/agent-assisted.md) in every step below. When a scoped Case has `repeat`, write its test as [One test for a Repeat for table](../references/repeat-tables.md) says.
2. **Mint keys (when needed) and confirm the automation plan.** When an external project tool or the engineer already supplies `@AutomationKey`s, use those; otherwise run `mint automation [--count <n>] [--prefix <prefix>]` to draw collision-free keys (reusing an existing class/file Key prefix from `codegen brief` or confirming a matching prefix with the engineer when a Key-prefix recipe is active—never inventing an arbitrary semantic prefix). Summarize the target, stack, runner, each scoped `tc_<8>` Case, the test file(s) to create or update under configured module paths, and the `@AutomationKey`s (plus any Key prefix) to assign. Wait for explicit engineer confirmation before authoring edits.
3. **Author and verify the test code.** Write clean, deterministic tests following the active team Conventions returned by `codegen brief` and live repository conventions, using locators from read-only application source, support files, or passed execution evidence. Assert preconditions when an outcome could pass trivially with a false precondition, ensure error checks verify both error presence and message/state, attach the stack's Key carrier (`@AutomationKey` or tag), and include the matching Key-prefix carrier on new classes/files when a mint recipe is configured. Split authoring by git tracking status: for untracked test files inside a git repository (whether newly created or already present from an earlier uncommitted run), author and edit directly on disk under configured `module_paths` before Step 4; for git-tracked test files (or any file outside git), apply test additions first through `codegen write --input "<file>"` (`bind_automates: []`, non-empty `before` for existing files or `before: ""` for new files outside git before writing them to disk) while keeping existing test names, keys, prefixes, and parameterisation intact. Run the project's test runner directly to confirm every new or updated test passes reliably without skips, sleeps, or retries.
4. **Verify source edits and bind `automates:` (`codegen write`).** Prepare `{ "source_edits": [{ "path": "...", "before": "...", "after": "..." }], "bind_automates": [{ "id": "tc_<8>", "add": ["<aut_key>"] }] }` in an OS temp or scratch JSON file (never inside `.qa/` or the repository). Each `bind_automates` entry targets a `tc_<8>` ID using either incremental `add` / `remove` arrays or full-replacement `automates` (passing `automates: []` removes the key), updating only `automates:` on `### tc_<8>` (without a leading `@`—newly bound keys are checked against the code index) while keeping `verifies`, `requires`, `observed_via`, `priority`, and all Case prose byte-for-byte intact (`feature_writes` on scenario files, never `rules.md`, remains accepted for backwards compatibility when not targeting the same file). For untracked test files authored or updated on disk in Step 3 inside a git repository, pass `before: ""` with `after` matching the verified full disk contents (modulo LF/CRLF normalization) so the edit guard and secret scan verify the whole file; for git-tracked test files (or files outside git) already written in Step 3, pass `source_edits: []` (or guarded follow-up edits with non-empty `before`). (`codegen write` rolls back only edits it applied from pre-call disk state, so Step 3 changes on untracked files stay on disk unbound if binding fails.) Run `codegen write --input "<file>"`. On an agent-assisted stack it also runs the test behind each new link and links nothing unless every one passes.
5. **Report changed files for review.** List every modified test source file, updated `.qa/features/` scenario file, and bound `tc_<8>` / `@AutomationKey` pair—and explicitly list any newly written test source files left unbound on disk if binding failed or stopped—so the engineer can review and commit the changes. On an agent-assisted stack, also say what the tool did not check and ask for a review of the diff. If writing tests uncovered missing or conflicting behavior not backed by Feature Rules, recommend `/qa-deep-dive <feature>`, and stop.
