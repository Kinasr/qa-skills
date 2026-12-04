---
name: qa-init
description: Initialize or update `.qa/project.md` (`schema_version: 8`) and `.qa/` scaffolding from repository evidence.
disable-model-invocation: true
---

# /qa-init

`/qa-init` initializes a v2 `.qa/` directory (`schema_version: 8`) or updates an existing v2 `.qa/project.md` from repository evidence.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write `.qa/` files only through `qa.mjs init apply` and `.gitignore` entries only through its explicit ignore-lines payload.
- **Keep credentials with the engineer: never ask for a credential or secret.** Ask only which connector, CLI, env var, or git-ignored file holds it.
- **The tracker is read-only except `/qa-publish`.**
- **Every answer is the engineer's:** never invent target origins, runner commands, or model Tiers, and never run `init apply` until the engineer explicitly confirms the proposed `.qa/project.md` and `.gitignore` entries.

## The CLI

Run every deterministic command from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs init <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Action | Purpose |
|---|---|
| `state` | Inspect `.qa/` initialization state, existing `schema_version`, and loaded project configuration |
| `apply --input <file>` | Validate and atomically write `.qa/project.md` (`schema_version: 8`), optional `.qa/conventions.md`, scaffold `.qa/` directories, and update `.gitignore` |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Check current initialization state.** Run `init state` first. If `.qa/` already holds a v1 or unsupported schema, report the refusal cleanly and stop. On an existing `schema_version: 8` `.qa/project.md`, preserve existing settings unless the engineer asks to change them.
2. **Gather project configuration from repository evidence.** Inspect build manifests, test directories, runner configs (`playwright`, `gradle`, `maven`), and guidance files (`AGENTS.md`, `CLAUDE.md`, `README*`) to propose:
   - `schema_version: 8` in `.qa/project.md` frontmatter (`type: project`, `key: project`)
   - `targets`: named non-production HTTP(S) origins (`{ <name>: <origin-url> }`) without credentials in URLs; ask the engineer when unknown
   - `stack`, `test_runner`, `module_paths`, `annotation_map` (inline YAML map, e.g. `annotation_map: {automation_key: [tag]}`), and `automation_key_pattern` or `automation_key_mint` when detected or requested. For Playwright (`ts-playwright`), `@` prefixes on `{ tag: '@...' }` are stripped before matching `automation_key_pattern`, so define `automation_key_pattern` without a leading `@` (e.g. `aut_[0-9a-z]{8}`).

     Minimal valid `.qa/project.md` structure:

     ```markdown
     ---
     type: project
     key: project
     schema_version: 8
     targets:
       local: http://localhost:3000
     stack: ts-playwright
     test_runner: playwright
     module_paths:
       - tests/e2e
     annotation_map: {automation_key: [tag]}
     automation_key_pattern: aut_[0-9a-z]{8}
     ---
     ```

   - `tiers` (`deep`, `standard`, `light`) and optional `concurrency_cap`, following [the Tier reference](references/tiers.md) (unpicked Tiers default to `inherit`)
   - optional `.qa/conventions.md` guidance under canonical `##` headings (`## General`, `## Test Design`, `## Test Code`, `## Test Data & Execution`, `## Bug Reports`, `## Requirements & Deep Dive`)
   - repo-root `.gitignore` lines for `.qa/auth` and `.qa/.cache/`
3. **Confirm and apply atomically.** Present the complete proposed `.qa/project.md`, any `.qa/conventions.md`, and any `.gitignore` lines in chat and wait for explicit confirmation. Once confirmed, write `{ "project_md": "...", "conventions_md": "...", "gitignore_lines": ["/.qa/auth", "/.qa/.cache/"] }` (omitting optional keys when unused) to an OS temp or scratch JSON file and run `init apply --input "<file>"`.
4. **Close.** Report the written paths and whether `.gitignore` changed. Recommend `/qa-access` if a target or reference requires login setup, or `/qa-deep-dive <TASK-ID>` / `/qa-audit <TASK-ID>` to begin auditing features, and stop.
