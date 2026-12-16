---
name: qa-init
description: Initialize or update `.qa/project.md` (`schema_version: 10`), `.qa/` scaffolding, and the Agent pointer in `AGENTS.md` or `CLAUDE.md` from repository evidence.
disable-model-invocation: true
---

# /qa-init

`/qa-init` initializes a v2 `.qa/` directory (`schema_version: 10`) or updates an existing v2 `.qa/project.md` from repository evidence, and offers to write or upgrade the Agent pointer in `AGENTS.md` or `CLAUDE.md`.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write `.qa/` files only through `qa.mjs init apply`, `.gitignore` entries only through its explicit ignore-lines payload, and `AGENTS.md` or `CLAUDE.md` only through `qa.mjs init pointer` for items the engineer accepted in this run.
- **Keep credentials with the engineer: never ask for a credential or secret.** Ask only which connector, CLI, env var, or git-ignored file holds it.
- **The tracker is read-only except `/qa-publish`.**
- **Every answer is the engineer's:** never invent target origins, source repositories, runner commands, or model Tiers, and never run `init apply` or `init pointer` until the engineer explicitly confirms the proposed `.qa/project.md` (or optional `.qa/project.local.md`), `.gitignore` entries, and any proposed Agent pointer or `@AGENTS.md` import items.

## The CLI

Run every deterministic command from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs init <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Action | Purpose |
|---|---|
| `state` | Inspect `.qa/` initialization state, existing `schema_version`, loaded project configuration (including declared `source_repos` metadata and local mapping status), and the Agent pointer status in `AGENTS.md` and `CLAUDE.md` |
| `apply --input <file>` | Validate and atomically write `.qa/` files only (`.qa/project.md` with `schema_version: 10`, optional `.qa/project.local.md` local Target and source-repo checkout mappings, optional `.qa/conventions.md`, scaffold `.qa/` directories) and update `.gitignore` |
| `pointer --input <file>` | Validate file hashes and atomically write or upgrade the Agent pointer in `AGENTS.md` or `CLAUDE.md` (and optional `@AGENTS.md` import) outside `.qa/` |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Check current initialization state.** Run `init state` first. If `.qa/` already holds a v1 or unsupported schema, report the refusal cleanly and stop. If `init state` reports a standing or validation issue on `.qa/project.local.md` or `.qa/access.local.md` (such as a tracked or unignored local file) or a linked-worktree notice that the main checkout holds local files not read here, explain it in plain words without blocking setup. On an existing `schema_version: 9` or `10` `.qa/project.md`, preserve existing settings unless the engineer asks to change them (note that `9` stays readable, while Test Case `priority` authoring and re-classification require `schema_version: 10`), except when `init state` reports malformed scalar `stack` or `test_runner` values—rewrite those as YAML maps rather than preserving them; if the engineer updates a shared setting currently shadowed by `.qa/project.local.md`, warn that the local override remains active on this checkout. Review declared `source_repos` and their local status (`shared-same-repo`, `local`, or `unmapped`, reported without exposing machine-local paths) as well as the Agent pointer state returned by `init state` (whether a pointer is missing, present, outdated, edited, or in conflict; whether the guidance folder is writable; target file; `@AGENTS.md` import state; package-level scope; and the template block).
2. **Gather project configuration and Agent pointer proposal.** Inspect build manifests, test directories, runner configs (`playwright`, `gradle`, `maven`), and guidance files (`AGENTS.md`, `CLAUDE.md`, `README*`) to propose:
   - `schema_version: 10` in `.qa/project.md` frontmatter (`type: project`, `key: project`)
   - `targets`: named non-production HTTP(S) origins (`{ <name>: <origin-url> }`) without credentials in URLs; ask the engineer when unknown.
   - `source_repos`: distinguish the repository layout explicitly with the engineer (when omitted altogether, `.qa/` is never silently treated as the SUT source repo and code audits report an unconfigured state):
     - **Standalone / Separate Automation Repo (default):** when `.qa/` lives in its own QA or test-automation repository separate from the SUT source code, declare each SUT repository in `.qa/project.md` as a YAML block-list item under `source_repos` with `slug` (lowercase ASCII letters/digits/hyphens, max 40 chars, colon-free, never `qa`, `default`, `repo`, `committed`, `range`, or `external`), optional `remote` (an HTTPS/SSH/git URL without `user:pass@` credentials, `git@host:org/repo`, or `owner/repo`; double-quote values containing `:`), and optional `default_branch`. Never put machine-local paths (`path`, `local_path`, `root`) in committed `.qa/project.md`. Map each developer's local checkout path in git-ignored `.qa/project.local.md` under `source_repos` as a flat `<slug>: <local-dir-path>` map.
     - **Monorepo / Same Repo (explicit opt-in):** when `.qa/` lives inside the SUT source repository itself, explicitly opt in by declaring a `source_repos` item with `same_repo: true` (at most one entry may set `same_repo: true`). Never map a `same_repo: true` slug in `.qa/project.local.md`; pass `--source <slug>=<path>` at runtime when auditing a linked worktree instead.
   - Optional `.qa/project.local.md`: offer a git-ignored `.qa/project.local.md` when the engineer wants machine-local Target origins (for existing shared `targets` slugs) and/or local SUT checkout paths (for declared non-`same_repo` `source_repos` slugs). At least one of `targets` or `source_repos` must be present, and never include `schema_version` or other keys.
   - `stack` (YAML map `{ language, framework, root? }`, e.g. `{ language: typescript, framework: playwright, root: . }`), `test_runner` (YAML map `{ tool, dir?, launcher?, task?, args?, target_env? }`, e.g. `{ tool: playwright, dir: . }`), `module_paths`, `annotation_map` (inline YAML map, e.g. `annotation_map: {automation_key: [tag]}`), and `automation_key_pattern` or `automation_key_mint` when detected or requested. For Playwright (`typescript` + `playwright`), `@` prefixes on `{ tag: '@...' }` are stripped before matching `automation_key_pattern`, so define `automation_key_pattern` without a leading `@` (e.g. `aut_[0-9a-z]{8}`).

     Standalone / decoupled `.qa/project.md`:

     ```markdown
     ---
     type: project
     key: project
     schema_version: 10
     targets:
       local: http://localhost:3000
     source_repos:
       - slug: api
         remote: "https://github.com/example-org/demo-api"
         default_branch: main
     stack:
       language: typescript
       framework: playwright
       root: .
     test_runner:
       tool: playwright
       dir: .
     module_paths:
       - tests/e2e
     annotation_map: {automation_key: [tag]}
     automation_key_pattern: aut_[0-9a-z]{8}
     ---
     ```

     Optional `.qa/project.local.md` (git-ignored):

     ```markdown
     ---
     source_repos:
       api: "../demo-api"
     ---
     ```

     Monorepo / same-repo opt-in snippet in `.qa/project.md`:

     ```yaml
     source_repos:
       - slug: app
         same_repo: true
     ```

   - `tiers` (`deep`, `standard`, `light`) and optional `concurrency_cap`, following [the Tier reference](references/tiers.md) (unpicked Tiers default to `inherit`)
   - optional flat `tracker:` capability policy keys when external tracker publishing is configured (all flat scalars or inline lists directly under `tracker:`, never nested sub-maps): `allow_comments` (boolean, defaults to `true` when tracker publishing is configured), opt-in booleans `allow_edits`, `allow_links`, `allow_transitions`, and `allow_retire` (each defaults to `false`), `retire_action` (`"label" | "archive" | "close"`, default `"label"`), `retire_label` (required non-empty single-line string when `allow_retire: true` and `retire_action` is `"label"`), `allowed_edit_fields` (optional inline list of allowed editable field names), and `allowed_transitions` (optional inline list of allowed target workflow statuses)
   - optional `.qa/conventions.md` guidance under canonical `##` headings (`## General`, `## Test Design`, `## Test Code`, `## Test Data & Execution`, `## Bug Reports`, `## Requirements & Deep Dive`, `## Audit`). When defining a team Test Case priority rubric that overrides the built-in defaults, place it inside `## Test Design` under a `### Priority` or `### Priority Rubric` subsection (omit the built-in default priority rubric from `.qa/conventions.md` so the file stays concise and avoids unnecessary warnings).
   - repo-root `.gitignore` lines for `.qa/auth` and `.qa/.cache/` (and when local overrides are used, offer appending `/.qa/project.local.md` and `/.qa/access.local.md` to root `.gitignore`, or explain that the engineer can add those lines to `.git/info/exclude` instead to keep `.gitignore` clean on an active branch; if a local file is already tracked in Git, remind them to untrack it with `git rm --cached` first)
   - **Agent pointer** (offer only when the guidance folder is writable and the pointer is missing or outdated): propose writing or upgrading the marked template block into the reported target file (`AGENTS.md` or `CLAUDE.md`; if neither exists yet, ask the engineer to choose `AGENTS.md` or `CLAUDE.md`), showing the target file and template block in chat. Do not offer a pointer write when the pointer is present, edited, in conflict, or not writable.
   - **`@AGENTS.md` import line** (offer as a separate item when the guidance folder is writable, the import is missing in `CLAUDE.md`, and the pointer is not in conflict—including when `AGENTS.md` is chosen for a new setup): propose appending `@AGENTS.md` to `CLAUDE.md`. Either item may be accepted or declined independently, and one reply can accept both.
3. **Confirm and apply.** Present the complete proposed `.qa/project.md`, any `.qa/project.local.md`, any `.qa/conventions.md`, any `.gitignore` lines, and any offered Agent pointer block and `@AGENTS.md` import line as separate items in chat and wait for explicit confirmation.
   - Once `.qa/` configuration is confirmed, write `{ "project_md": "...", "project_local_md": "...", "conventions_md": "...", "gitignore_lines": ["/.qa/auth", "/.qa/.cache/"], "gitignore_local": true }` (omitting optional keys when unused; `project_md` may be omitted when only updating `project_local_md` or setting `gitignore_local: true` on an initialized repo) to an OS temp or scratch JSON file and run `init apply --input "<file>"`.
   - Only when `.qa/project.md` exists (either already present or just written by `init apply`) and the engineer accepted the Agent pointer item or the `@AGENTS.md` import item, build `{ "target": "AGENTS.md" | "CLAUDE.md", "write_pointer": <boolean>, "add_import": <boolean>, "expect": { ... } }` in an OS temp or scratch JSON file—taking `target`, the import state, and `expect` (mapping each file this call writes to its exact SHA-256 hash or `null` from `init state`) from `init state`—and run `init pointer --input "<file>"`. If `init pointer` fails, report the refusal in plain words without undoing `.qa/` writes.
4. **Close.** Report the outcome of each item: the written `.qa/` paths (including any `.qa/project.local.md`), whether `.gitignore` changed, and what happened with the Agent pointer and `@AGENTS.md` import (written, upgraded, already current, or not written). Whenever the pointer was not written, say why in one line—declined, edited (naming the file), conflict (malformed or duplicate), not writable (naming the reason), or file changed—and print the template block from `init state` as a fenced `markdown` block. When `.qa/` is package-level (not at the repository top), note that agents load the pointer only when working in that folder. Recommend `/qa-access` if a target (including any local Target origin, since shared credentials never bridge across origins) or reference requires login setup, or `/qa-deep-dive <TASK-ID>` / `/qa-audit <TASK-ID>` to begin auditing features, and stop.
