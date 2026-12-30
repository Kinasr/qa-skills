---
name: qa-show
description: Browse a Feature's recorded Rules and Test Cases from the v2 knowledge graph or a read-only HTML snapshot.
disable-model-invocation: true
---

# /qa-show

`/qa-show [<feature-slug>] [--html] [--summary-only] [--offset <n>]`

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself, and never write `.qa/` or the repository.** With `--html`, `qa.mjs show` writes only a read-only HTML snapshot under the OS temp directory.
- **The tracker is read-only except `/qa-publish`.**
- **Report the open command for the engineer to run;** never open a browser yourself.
- **Skip `.qa/conventions.md`:** `show` reads the v2 knowledge graph only.

## Run

Run from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs show [<feature>] [--html] [--summary-only] [--root <qa-dir>]
node <this skill's directory>/../../scripts/qa.mjs show <feature> --limit 40 [--offset <n>] [--root <qa-dir>]
```

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Run `qa.mjs show`.** When `/qa-show` is invoked bare (no `<feature>` and no `--html`), run `qa.mjs show --summary-only` first to present a compact overview. Pass `<feature>` when browsing one Feature, and read it one page at a time with `--limit 40`, starting at the engineer's `--offset` when they give one. Pages list the Rules first, then the Test Cases. Add `--html` when the engineer asks for a browser-viewable read-only HTML snapshot; `--html` and `--summary-only` replace the paging flags.
2. **Present the result without emojis.** Summarize the Feature overview, per-Feature breakdown (when `--summary-only` is used), Rules, Test Cases, uncovered Rules, and any graph lint diagnostics returned. After a bare `--summary-only` overview, tell the engineer they can run `/qa-show <feature>` for full feature details or `--html` for a browser-viewable snapshot. When a page has `has_more: true`, say which items out of `total` it shows and end with the command for the next page: `/qa-show <feature> --offset <next_offset>`.
3. **Surface `snapshot_path` when `--html` is used.** Report the returned `snapshot_path` and the shell-quoted OS open command for the engineer to run:
   - macOS: `open '<path>'`
   - Linux: `xdg-open '<path>'`
   - Windows PowerShell: `Invoke-Item -LiteralPath '<path>'`

   For POSIX single quotes inside the path, use `'\''`; for PowerShell, double them.
