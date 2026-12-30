---
name: qa-deep-dive
description: Settle resolved audit findings or direct notes into normative Rule definitions in .qa/features/, previewing blast radius via qa.mjs.
disable-model-invocation: true
---

# /qa-deep-dive

`/qa-deep-dive <TASK-ID>` (Audit Mode) or `/qa-deep-dive <feature> <notes>` (Direct Mode).

Turns resolved task audit findings or direct feature notes into normative `rule_<8>` definitions in
`.qa/features/<slug>/rules.md`, keeping `.qa/features/` strictly normative and previewing downstream blast
radius. It is the only skill that changes or retires a Rule; `/qa-adopt` also adds new ones, from
existing automated tests or manual cases.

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
  test hints into `.qa/features/<slug>/rules.md`; deferred questions live solely in `.qa/audits/<TASK-ID>.md`.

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
| `audit check <task-id> [--summary]` | Validate `.qa/audits/<TASK-ID>.md`, returning findings, verified behaviors, impact entries, open risk counts, pending settlements, and settled Rule checks (`--summary` omits settled/inactive bodies and input digests and caps recent facts/decisions) |
| `audit deferred [--feature <slug>]` | List active `[deferred]` `Q-xx` questions across `.qa/audits/` |
| `audit settle <task-id> --input <file> [--allow-unsettled-rule-edits]` | Atomically validate and write `.qa/features/<slug>/rules.md` updates (fenced to `settlements` Rules unless `--allow-unsettled-rule-edits` is passed), stamp `[settled:rule_<8>[,rule_<8>...]]` on each settled finding or `V-xx`, and optionally dismiss retired `I-xx` entries via `dismiss_impacts` |
| `feature write --input <file>` | Atomically validate and write `.qa/features/<slug>/rules.md` updates in Direct Mode |
| `mint rule [--count <n>]` | Mint unique `rule_<8>` IDs for new Rules |
| `graph search <query...>` | Search existing `.qa/features/` Rules with one 1–2 keyword synonym per call (AND-matched) |
| `graph lookup <rule-or-case-id>` | Inspect a `rule_<8>` or `tc_<8>` node and its `depends_on` / Test Case edges |
| `show <feature>` | Inspect a Feature summary, its Rules, Test Cases, and uncovered Rules |
| `graph lint [--full-diagnostics]` | Run informational graph diagnostics across `.qa/features/` |
| `impact run --base <ref> [--target <ref>] [--proposed <file>]` | Preview downstream `tc_<8>` blast radius against a base ref (such as `HEAD`), optionally overlaying staged Rule edits in memory before writing |
| `conventions --topic general --topic requirements` | Load scrubbed team `## General` and `## Requirements & Deep Dive` Conventions |

**`ok: false`**: read each entry in `refusals`, explain in plain words what failed and how to proceed
without citing internal refusal codes, and stop—except when `impact run --base HEAD` reports that
`HEAD` has no v2 `.qa/` tree yet or still holds a pre-v9 `.qa/` layout, which is surfaced as an
informational note without failing settlement.

## Rule File Format

- Each Feature's Rules live at `.qa/features/<slug>/rules.md` (kebab-case slug `^[a-z0-9]+(-[a-z0-9]+)*$`), beside its Test Scenario files; `rules.md` is reserved for Feature Rules.
- Each Rule starts with `### rule_<8> <Short Title>`, followed immediately by a fenced `yaml` block
  (empty or containing a `depends_on:` block list of `- rule_<8>` items—never inline `[...]` arrays
  or extra keys), followed by a single-paragraph normative **statement** carrying the whole claim,
  and optional `#### Elaboration` prose below.
- Never append trailing `##` non-normative sections (open questions, defects, or test hints) inside
  `.qa/features/<slug>/rules.md`.
- Run `conventions --topic general --topic requirements` and apply the returned Conventions (`## General` and `## Requirements & Deep Dive`) for phrasing guidance that does not contradict these Invariants.

## Audit Mode (`/qa-deep-dive <TASK-ID>`)

Follow [the audit format contract](../references/audit-format.md) when `<TASK-ID>` is given or an
active `.qa/audits/<TASK-ID>.md` exists:

1. **Inspect audit state and active questions.** Run `audit check <TASK-ID> --summary` (full `audit check <TASK-ID>` remains available when full history or settled/inactive details are needed) and `audit deferred`,
   plus `show <feature>` (or `graph search` + `graph lookup <rule-or-case-id>`) for existing Rules in touched Features.
   - Read `pending_settlements` from `audit check`: every `V-xx [pending-rule]`, `W-xx [resolved:promote-to-rule]`,
     and bare `[resolved]` `C-xx`/`G-xx`/`Q-xx` is a candidate to settle. Include `V-xx [pending-rule]`
     behaviors even when the audit has zero findings or is already `clean`; a clean audit can still
     hold pending settlements.
   - Skip findings and `V-xx` already stamped `[settled:rule_<8>]` idempotently, and leave
     `[matches:...]` and `[invalidated]` `V-xx` untouched (neither settles into a new Rule).
   - Never settle a finding marked `[resolved:no-rule]`; the engineer decided no Rule applies.
   - When a bare `[resolved]` finding or `V-xx [pending-rule]` should not become a Rule, ask the
     engineer, then record `[resolved:no-rule]` (findings) or `[invalidated]` (`V-xx`) through
     `/qa-audit <TASK-ID>` instead of settling it.
   - Never promote `W-xx [resolved:defect]` or `W-xx [resolved:test-hint]` into Rules.
   - Review active `I-xx` entries returned by `audit check` (which never block settlement): when an
     `I-xx [cross_feature_regression]` entry captures a durable business-rule coupling, prompt the
     engineer to confirm promoting it into a `depends_on` edge on the settled Rule and retiring that
     `I-xx` entry in the same settlement.
   - Leave `[deferred]` `Q-xx` items solely inside `.qa/audits/<TASK-ID>.md`.
   - Respect conflict blocking: any `[open]` `C-xx` blocks editing or settling its implicated Rules
     and Features (and an `[open]` `C-xx` without `Implicates:` targets blocks all Feature writes
     and settlements). Proceed with partial settlement for unblocked `[resolved]` findings (`C-xx`,
     `G-xx`, `Q-xx`) and `W-xx [resolved:promote-to-rule]` items; if nothing can settle yet, stop
     and direct the engineer to resolve blocking conflicts or run `/qa-audit <TASK-ID>`.
2. **Draft Rules and confirm breaking changes.**
   - Mint new IDs with `mint rule [--count <n>]` and verify every `depends_on` target with
     `graph lookup <rule-or-case-id>`.
   - Before retiring or making a breaking edit to an existing Rule, stage the proposed `upsert_rules`
     / `retire` patch (or whole-file `writes` when creating a brand-new multi-block `rules.md`) into
     the OS temp JSON file first, preview affected downstream Test Cases in memory with
     `impact run --base HEAD --proposed "<file>"` (alongside `graph lookup <rule-id>` for quick
     neighbor checks) when `HEAD` already holds a v9+ `.qa/` tree, and obtain explicit engineer
     confirmation. Settlement never blocks on downstream `tc_<8>` updates.
3. **Settle atomically.** Keep or finalize `settlements`, optional `dismiss_impacts` (array of `I-xx` IDs to retire promoted impacts in the same transaction once the engineer confirms), and optional `decisions` notes in that OS temp JSON file alongside `upsert_rules` and optional `retire` (each `upsert_rules` entry specifies `feature` or `.qa/`-relative `path` `features/<slug>/rules.md`, `id`, and any changed fields among `title`, `depends_on`, `statement`, `elaboration`—omitting unchanged fields so existing blocks stay verbatim, passing `depends_on: []` to clear dependencies or `elaboration: null` to remove elaboration; `retire` lists `rule_<8>` IDs to remove while keeping the `# <Feature>` header). Whole-file `writes` (`features/<slug>/rules.md`, no `.qa/` prefix) remains accepted as an optional fallback for creating brand-new multi-block files, provided it never targets the same path as `upsert_rules` or `retire`; `audit settle` does not take `deletes`. Rule additions, modifications, or removals across `upsert_rules`, `retire`, and `writes` are fenced strictly to Rules referenced in `settlements` unless the engineer explicitly confirms broader edits in chat and `--allow-unsettled-rule-edits` is passed. Run `audit settle <TASK-ID> --input "<file>"` (adding `--allow-unsettled-rule-edits` only after explicit engineer confirmation). Each settlement names its target with
   `id` (a `C/G/W/Q-xx` finding or a `V-xx`) and its Rule(s) with `rule_id` or, to settle one finding
   or behavior into several Rules, a non-empty `rule_ids` list; each entry uses exactly one of each:

   ```json
   {
     "upsert_rules": [
       {
         "feature": "checkout",
         "id": "rule_abcd1234",
         "title": "Order total calculation",
         "statement": "Orders sum item subtotals before tax."
       },
       {
         "feature": "checkout",
         "id": "rule_ef567890",
         "title": "Tax exemption eligibility",
         "depends_on": ["rule_abcd1234"],
         "statement": "Tax-exempt accounts omit sales tax on checkout."
       }
     ],
     "settlements": [
       { "id": "G-01", "rule_id": "rule_abcd1234" },
       { "id": "V-01", "rule_ids": ["rule_abcd1234", "rule_ef567890"] }
     ],
     "dismiss_impacts": ["I-01"],
     "decisions": ["Settled checkout total behavior into rule_abcd1234."]
   }
   ```
4. **Check graph and preview blast radius.** Run `graph lint` informationally and
   `impact run --base HEAD`. If `HEAD` has no v2 `.qa/` tree yet or still holds a pre-v9 `.qa/` layout, note that
   blast-radius diffing starts after the first v9+ `.qa/` commit instead of failing settlement (and
   note after a Rule retirement that post-settle `impact run` flags unresolved downstream references
   until `/qa-design` updates those Test Cases). Report settled Rules,
   remaining open or deferred findings and any `pending_settlements`, informational graph diagnostics, downstream Test Cases to
   update, and suggest `/qa-design` or `/qa-impact`.

## Direct Mode (`/qa-deep-dive <feature> <notes>`)

Use Direct Mode when no `<TASK-ID>` audit exists and the engineer supplies direct Feature notes:

1. **Mandatory graph pre-check.** Before proposing edits, run separate 1–2 keyword `graph search` calls per domain
   synonym (since `graph search` AND-matches all tokens in one query), `show <feature>` on the target Feature, `graph lookup <rule-or-case-id>` on its
   Rule and `depends_on` neighbors, and `audit deferred --feature <slug>`.
2. **Soft escalation gate.** If the pre-check finds a conflict with an existing Rule, an active
   deferred question, or multiple independent spec, code, or URL sources, pause before writing and
   recommend running `/qa-audit <TASK-ID>` first. Proceed only if the engineer explicitly confirms
   overriding the warning.
3. **Draft, confirm breaking edits, and write atomically.** Mint new IDs with
   `mint rule [--count <n>]` and verify `depends_on` targets with `graph lookup <rule-or-case-id>`. Stage
   proposed `upsert_rules` / `retire` patches (or whole-file `writes` for brand-new multi-block `features/<slug>/rules.md` files, never prefixed with `.qa/`, plus optional `deletes` for full-file removal) to an OS temp JSON file first; before
   retiring or making a breaking edit to an existing Rule, preview downstream blast radius in memory with
   `impact run --base HEAD --proposed "<file>"` (when `HEAD` has a v9+ `.qa/` tree) and require explicit
   engineer confirmation. Then run `feature write --input "<file>"`:

   ```json
   {
     "upsert_rules": [
       {
         "feature": "checkout",
         "id": "rule_abcd1234",
         "title": "Order total calculation",
         "statement": "Orders sum item subtotals before tax."
       }
     ],
     "retire": ["rule_01234567"]
   }
   ```

   Whole-file `writes` and `deletes` remain accepted as an optional fallback for brand-new multi-block files or full-file deletion, provided they never target the same path as `upsert_rules` or `retire`.
4. **Check graph and preview blast radius.** Run `graph lint` informationally and
   `impact run --base HEAD` (noting gracefully if `HEAD` has no v2 or only a pre-v9 `.qa/` tree), then report
   the updated Feature, informational graph diagnostics, downstream Test Cases needing update, and
   next steps (`/qa-design` or `/qa-impact`).
