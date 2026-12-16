---
name: qa-ask
description: Answer a Business question by quoting the v2 knowledge graph's governing Rules.
disable-model-invocation: true
---

# /qa-ask

`/qa-ask "<question>" [--feature <slug>]`

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself, and never write `.qa/`, a run dir, or the tracker.** Answer strictly as a read-only retrieval aid.
- **The tracker is read-only except `/qa-publish`.**
- **Never runs another command.** Run only `qa.mjs ask` below, and run it yourself in this conversation without a subagent.
- **Sources are `.qa/features/` Rules and Test Cases only.** Never read source code, the tracker, `.qa/observations/`, or `.qa/conventions.md` as behavioral claims.

## The CLI

Run from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs ask <query...> [--feature <slug>] [--limit <n>] [--root <qa-dir>]
```

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop—an error is never a knowledge gap.

## Steps

1. **Search the v2 knowledge graph.** Extract 1–2 focused domain keywords per query (rather than passing a full prose sentence or stuffing alternative synonyms into one call, because `ask` uses exact-token AND matching where every query token must appear in the same Rule or Test Case) and run `qa.mjs ask <query...> [--feature <slug>] [--limit <n>]` (default limit is 25). When `--feature <slug>` is omitted, search across all Features; when matches are partial or empty, note any graph diagnostics returned and run separate calls for alternative domain synonyms.
2. **Verify quotes in `.qa/features/`.** Read only the cited `.qa/features/<feature>/rules.md` Feature files and `.qa/features/<feature>/<scenario>.md` scenario files to inspect full Rule statements and linked Test Cases.
3. **Answer from quoted Rules only.**
   - Quote each governing Rule verbatim with its Feature, Rule ID, and `file:line` citation; never restate a Rule or infer unstated claims.
   - Use Test Cases only as examples illustrating a quoted Rule (`verifies`, `requires`, `observed_via`), never as standalone proof of required behavior.
   - If nothing in the knowledge graph answers the question—or only part of it—lead with the remaining gap and recommend `/qa-deep-dive` or `/qa-audit` to settle the missing Rules.
