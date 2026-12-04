---
name: qa-deep-dive
description: Settle resolved audit findings or direct notes into normative Rule definitions in .qa/features/, previewing blast radius via qa.mjs.
disable-model-invocation: true
---

# /qa-deep-dive

`/qa-deep-dive <TASK-ID>` (Audit Mode) or `/qa-deep-dive <feature> <notes>` (Direct Mode).

Turns resolved task audit findings or direct feature notes into normative `rule_<8>` definitions in
`.qa/features/<f>.md`, keeping `.qa/features/` strictly normative and previewing downstream blast
radius. Only `/qa-deep-dive` settles Rules into `.qa/features/`.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Only write `.qa/features/` and `.qa/audits/`
  through `qa.mjs`.
- **Keep credentials with the engineer: never ask for a credential or secret.**
- **The tracker is read-only except `/qa-publish`.**
- **Answers are the engineer's: never answer open findings or invent requirements yourself.**
- **Never retire or make breaking edits to an existing Rule without explicit engineer
  confirmation.**
- **Keep `.qa/features/` normative only.** Never write deferred `Q-xx` questions, defect notes, or
  test hints into `.qa/features/<f>.md`; deferred questions live solely in `.qa/audits/<TASK-ID>.md`.

## The CLI

Every deterministic operation runs from the repository root (`--root` defaults to `./.qa`) through
`qa.mjs` as one plain `node` command per call—never pipe, heredoc, chain with `&&`/`;`, prefix
variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs <command> [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch
directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Command | Purpose |
|---|---|
| `audit check <task-id>` | Validate `.qa/audits/<TASK-ID>.md`, returning findings, open risk counts, and settled Rule checks |
| `audit deferred [--feature <slug>]` | List active `[deferred]` `Q-xx` questions across `.qa/audits/` |
| `audit settle <task-id> --input <file>` | Atomically validate and write `.qa/features/*.md` updates and stamp `[settled:rule_<8>]` in the audit |
| `feature write --input <file>` | Atomically validate and write `.qa/features/*.md` updates in Direct Mode |
| `mint rule [--count <n>]` | Mint unique `rule_<8>` IDs for new Rules |
| `graph search <query...>` | Search existing `.qa/features/` Rules across domain synonyms |
| `graph lookup <rule-or-case-id>` | Inspect a `rule_<8>` or `tc_<8>` node and its `depends_on` / Test Case edges |
| `show <feature>` | Inspect a Feature summary, its Rules, Test Cases, and uncovered Rules |
| `graph lint` | Run informational graph diagnostics across `.qa/features/` |
| `impact run --base <ref> [--target <ref>]` | Preview downstream `tc_<8>` blast radius against a base ref (such as `HEAD`) |

**`ok: false`**: read each entry in `refusals`, explain in plain words what failed and how to proceed
without citing internal refusal codes, and stop—except when `impact run --base HEAD` reports that
`HEAD` has no v2 `.qa/` tree yet, which is surfaced as an informational note without failing
settlement.

## Rule File Format

- Each Feature lives at `.qa/features/<slug>.md` (kebab-case slug `^[a-z0-9]+(-[a-z0-9]+)*$`).
- Each Rule starts with `### rule_<8> <Short Title>`, followed immediately by a fenced `yaml` block
  (empty or containing a `depends_on:` block list of `- rule_<8>` items—never inline `[...]` arrays
  or extra keys), followed by a single-paragraph normative **statement** carrying the whole claim,
  and optional `#### Elaboration` prose below.
- Never append trailing `##` non-normative sections (open questions, defects, or test hints) inside
  `.qa/features/<slug>.md`.
- If `.qa/conventions.md` exists, read `## General` and `## Requirements & Deep Dive` for phrasing
  guidance that does not contradict these Invariants.

## Audit Mode (`/qa-deep-dive <TASK-ID>`)

Follow [the audit format contract](../references/audit-format.md) when `<TASK-ID>` is given or an
active `.qa/audits/<TASK-ID>.md` exists:

1. **Inspect audit state and active questions.** Run `audit check <TASK-ID>` and `audit deferred`,
   plus `show <feature>` (or `graph search` + `graph lookup <rule-or-case-id>`) for existing Rules in touched Features.
   - Skip findings already stamped `[settled:rule_<8>]` idempotently.
   - Never promote `W-xx [resolved:defect]` or `W-xx [resolved:test-hint]` into Rules.
   - Leave `[deferred]` `Q-xx` items solely inside `.qa/audits/<TASK-ID>.md`.
   - Respect conflict blocking: any `[open]` `C-xx` blocks editing or settling its implicated Rules
     and Features (and an `[open]` `C-xx` without `Implicates:` targets blocks all Feature writes
     and settlements). Proceed with partial settlement for unblocked `[resolved]` findings (`C-xx`,
     `G-xx`, `Q-xx`) and `W-xx [resolved:promote-to-rule]` items; if nothing can settle yet, stop
     and direct the engineer to resolve blocking conflicts or run `/qa-audit <TASK-ID>`.
2. **Draft Rules and confirm breaking changes.**
   - Mint new IDs with `mint rule [--count <n>]` and verify every `depends_on` target with
     `graph lookup <rule-or-case-id>`.
   - Before retiring or making a breaking edit to an existing Rule, preview affected downstream Test
     Cases with `impact run --base HEAD` (when `HEAD` already holds a v2 `.qa/` tree) and obtain
     explicit engineer confirmation. Settlement never blocks on downstream `tc_<8>` updates.
3. **Settle atomically.** Write the complete proposed `.qa/features/<slug>.md` file contents
   (`writes` with `.qa/`-relative paths), `settlements` (`finding_id` and `rule_id` pairs), and
   `decisions` notes to an OS temp JSON file, then run `audit settle <TASK-ID> --input "<file>"`.
4. **Check graph and preview blast radius.** Run `graph lint` informationally and
   `impact run --base HEAD`. If `HEAD` has no v2 `.qa/` tree yet, note that blast-radius diffing
   starts after the first `.qa/` commit instead of failing settlement. Report settled Rules,
   remaining open or deferred findings, informational graph diagnostics, downstream Test Cases to
   update, and suggest `/qa-design` or `/qa-impact`.

## Direct Mode (`/qa-deep-dive <feature> <notes>`)

Use Direct Mode when no `<TASK-ID>` audit exists and the engineer supplies direct Feature notes:

1. **Mandatory graph pre-check.** Before proposing edits, run `graph search` across domain
   synonyms, `show <feature>` on the target Feature, `graph lookup <rule-or-case-id>` on its
   Rule and `depends_on` neighbors, and `audit deferred --feature <slug>`.
2. **Soft escalation gate.** If the pre-check finds a conflict with an existing Rule, an active
   deferred question, or multiple independent spec, code, or URL sources, pause before writing and
   recommend running `/qa-audit <TASK-ID>` first. Proceed only if the engineer explicitly confirms
   overriding the warning.
3. **Draft, confirm breaking edits, and write atomically.** Mint new IDs with
   `mint rule [--count <n>]` and verify `depends_on` targets with `graph lookup <rule-or-case-id>`. Require
   explicit engineer confirmation before retiring or making a breaking edit to an existing Rule
   (previewing with `impact run --base HEAD` when `HEAD` has a v2 `.qa/` tree). Write the proposed
   `.qa/`-relative `writes` (and optional `deletes`) to an OS temp JSON file and run
   `feature write --input "<file>"`.
4. **Check graph and preview blast radius.** Run `graph lint` informationally and
   `impact run --base HEAD` (noting gracefully if `HEAD` has no v2 `.qa/` tree yet), then report
   the updated Feature, informational graph diagnostics, downstream Test Cases needing update, and
   next steps (`/qa-design` or `/qa-impact`).
