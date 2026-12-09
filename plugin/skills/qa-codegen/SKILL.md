---
name: qa-codegen
description: Write Automations for explicit-scope v2 Test Cases, guard test edits, and bind @AutomationKeys on case automates without modifying case claims.
disable-model-invocation: true
---

# /qa-codegen

`/qa-codegen <scope...> [--target <name>]`

Writes test-code **Automations** in the repository's configured test suite for explicit-scope v2 **Test Cases** (`tc_<8>`, `<feature>`, or scenario file), attaches `@AutomationKey` carriers (`aut_<8>` or the project's configured key pattern), and binds `automates:` on `### tc_<8>` through `qa.mjs codegen write` while leaving `verifies`, `requires`, `observed_via`, `priority`, and Case prose untouched.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Edit test source files under configured module paths and update `.qa/features/` `automates:` only through `qa.mjs codegen write`, leaving `verifies`, `requires`, `observed_via`, `priority`, and Case prose unchanged.
- **Keep credentials with the engineer: never ask for a credential or secret.** Never read `.env*`, auth state, `.qa/access.md`, or `.qa/access.local.md`, and never embed secrets or tokens in test code.
- **The tracker is read-only except `/qa-publish`.**
- **Run in this conversation, with no subagent and no Tier.** Never invoke `/qa-codegen` from `/qa-execute`.
- **Confirm before writing code.** Present the target, stack, runner, scoped Cases, proposed test paths, and `@AutomationKey` plan from `codegen brief`, and wait for the engineer's confirmation before editing files.
- **Prove behavior from test code alone; never drive the live application.** `/qa-execute` is the only live-app path; derive expected assertions solely from the Case prose, governed Feature Rules, and passed execution evidence, never from application source.
- **Write plain passing tests:** never add skips, focus markers, `fixme`, disabled tests, assumptions, fixed sleeps, retries, or longer timeouts.

## The CLI

Every deterministic automation-binding operation runs from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs codegen <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

- `codegen brief <scope...> [--target <name>]`: resolve the explicit scope (`tc_<8>`, `<feature>`, or scenario file) and target, returning the stack, runner, scoped Test Cases, active conventions, and existing `@AutomationKey`s.
- `codegen write --input <file>`: validate `source_edits` under the edit guard and secret scan and update `automates:` on `### tc_<8>` via `writeQaV2` without mutating `verifies`, `requires`, `observed_via`, `priority`, or Case prose.

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Load the codegen brief (`codegen brief`).** Run `codegen brief <scope...> [--target <name>]` with the engineer's explicit scope (`tc_<8>`, `<feature>`, or scenario file path) and optional `--target <name>`. Inspect the returned target (read Target origins from `codegen brief` output rather than reading `.qa/project.md` directly so local overrides apply), stack, runner, scoped Test Cases, existing `@AutomationKey`s, and active team conventions in `.qa/conventions.md` (`## General`, `## Test Code`, `## Test Data & Execution`).
2. **Confirm the automation plan.** Summarize the target, stack, runner, each scoped `tc_<8>` Case, the test file(s) to create or update under configured module paths, and the `@AutomationKey`s (`aut_<8>` or configured project pattern) to assign. Wait for explicit engineer confirmation before authoring edits.
3. **Author and verify the test code.** Write clean, deterministic tests following `.qa/conventions.md` and live repository conventions, using locators from read-only application source, support files, or passed execution evidence. Assert preconditions when an outcome could pass trivially with a false precondition, ensure error checks verify both error presence and message/state, and attach the stack's Key carrier (`@AutomationKey` or tag). Run the project's test runner directly to confirm every new or updated test passes reliably without skips, sleeps, or retries.
4. **Apply guarded edits and bind `automates:` (`codegen write`).** Prepare `{ "source_edits": [{ "path": "...", "before": "...", "after": "..." }], "feature_writes": [{ "path": "features/<feature>/<scenario>.md", "content": "..." }] }` (scenario files only, never `rules.md`) in an OS temp or scratch JSON file (never inside `.qa/` or the repository). For `source_edits`, use `before: ""` for new files and a non-empty exact full-file string or unique snippet for existing files (multiple edits to the same file apply sequentially). Keep `verifies`, `requires`, `observed_via`, `priority`, and all Case prose byte-for-byte intact while updating only `automates:` on `### tc_<8>` (without a leading `@`—newly bound keys are checked against `code-index`, and failed writes roll back source edits on disk). Run `codegen write --input "<file>"`.
5. **Report changed files for review.** List every modified test source file, updated `.qa/features/` scenario file, and bound `tc_<8>` / `@AutomationKey` pair so the engineer can review and commit the changes. If writing tests uncovered missing or conflicting behavior not backed by Feature Rules, recommend `/qa-deep-dive <feature>`, and stop.
