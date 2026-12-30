---
name: qa-impact
description: List the Test Cases a Rule change may have made wrong, by comparing .qa/ at a base ref with the working tree, and judge each one.
disable-model-invocation: true
---

# /qa-impact

`/qa-impact [<base-ref>]` compares the Rules in `.qa/` at a base ref with the working tree and
lists every **candidate**: a Test Case that a changed Rule reaches, directly or through the Rules
that depend on it. You judge each candidate as `confirmed` (the change may have made it wrong) or
`dismissed` (it still holds, with a reason), the CLI checks that every candidate has a verdict,
and you report the result.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **The tracker is read-only except `/qa-publish`.**
- **You write one temp file (`annotations.json`) and persist verdicts only through `qa.mjs`.** Never
  hand-edit inside `.qa/`, and never run git to stage or commit. The run folder is the `dir` that `impact run`
  prints, an empty folder in the OS temp folder; `--persist` writes `.qa/impact/verdicts.json` atomically through `qa.mjs`.
- **A result is reported only after `impact check-annotations` passes.** Until then, every
  verdict is a draft.
- **The base ref is stated, never guessed.** Say the ref you compare against and the commit it
  resolved to.

## The CLI

Run from the repository root (`--root` defaults to `./.qa`); each call prints one JSON object:

```
node <this skill's directory>/../../scripts/qa.mjs <command> ...
```

Run each command as one plain `node` line, with no pipe, heredoc, `&&` or `;` chain, variable
prefix or `cd`. Pass every command the same `--base`, and the same `--target` when you use one.

- `impact run --base <ref> [--target <ref>] [--proposed <file>] [--summary-only] [--limit <n>] [--offset <m>]`: the changed Rules, the candidates and the run folder.
  Without `--target`, the working tree is compared; unpaginated `impact run` gives full warnings and lists, while `--summary-only` returns counts only and `--limit <n>` / `--offset <m>` pages candidates.
- `impact explain <case-id> --base <ref>`: every path by which one case became a candidate.
- `impact check-annotations --base <ref> [--target <ref>] --input "<dir>/annotations.json" [--persist]`:
  checks your verdicts against the candidates, recomputed, and optionally persists working-tree verdicts
  to `.qa/impact/verdicts.json` for `/qa-plan`. Quote the path: the OS temp folder can contain spaces.

**`ok: false`**: each refusal in `refusals` carries facts and a `hint`. Tell the engineer in plain
words what is wrong and what to do, built from those facts and the hint, leaving the code out.
Then stop, except for a refused annotation check, which step 5 fixes.

## Steps

1. **Choose the base.** Take the first that applies:
   1. a ref the engineer named;
   2. the pull request's base branch;
   3. `HEAD`, when `.qa/features/` has uncommitted changes and the current branch has no commits
      ahead of the default branch (its remote-tracking ref when there is one).

   When none applies, ask the engineer which ref to compare against, since comparing with `HEAD`
   would miss committed changes.
2. **Run.** Run `impact run --base <ref>`. State `base.ref` and `base.commit`, and the target: the
   working tree, or `target.ref` at `target.commit`. Say why you chose that base, and that
   `/qa-impact <base-ref>` compares against another.
3. **Read.** Read `changed_rules` first: each Rule's `class`, `changed_fields`, and its `before`
   and `after`. Then read `candidates` in order of `primary_action` (`logic_regression`, then
   `setup_review`, then `assertion_review`) and, within each, of `min_hop`. A candidate's `reasons`
   name the `trigger_rule` that changed, the `path` of Rules from it, and the `edge` that reaches the
   case. Run `impact explain` when a case's reasons need a closer look. With no candidates, go to
   step 6.
4. **Judge.** Rule first: give each trigger Rule one verdict for all the cases it reaches, as
   [the dismissal guide](references/dismissal.md) says. Then read each candidate and give it a
   verdict of its own wherever it differs from its trigger Rule's. A candidate without its own
   verdict takes its trigger Rules': `confirmed` when any of them is confirmed, `dismissed` when all
   of them are dismissed. Every `dismissed` verdict carries a reason.
5. **Check.** Write the verdicts to `annotations.json` in the run folder:

   ```json
   {"rules": [{"rule": "<rule id>", "verdict": "confirmed", "reason": "..."}],
    "cases": [{"case": "<case id>", "verdict": "dismissed", "reason": "..."}]}
   ```

   Run `impact check-annotations --persist` on it when comparing the working tree (omit `--persist`
   when checking an immutable `--target <ref>`). When it refuses, fix each entry its facts name: a
   candidate with no verdict, an ID that is neither a trigger Rule nor a candidate, a verdict other
   than `confirmed` or `dismissed`, a dismissal without a reason, or an ID given twice. Run it
   again until it passes.
6. **Report.** Give the base ref and commit, the target, and each changed Rule's before and after.
   List the confirmed cases by action, each with its path and why it may be wrong. Count the
   dismissed cases by reason, and summarize hop 2 and beyond as the dismissal guide says. Name each
   Rule in `uncovered_affected_rules` (a reached Rule no case verifies) and each `warnings` entry (a
   cycle among `depends_on` links). This skill changes no case: the confirmed cases are the
   engineer's to update.
