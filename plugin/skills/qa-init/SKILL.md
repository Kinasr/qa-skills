---
name: qa-init
description: Initialize or update `.qa/project.md` (`schema_version: 11`), `.qa/` scaffolding, and the Agent pointer in `AGENTS.md` or `CLAUDE.md` from repository evidence.
disable-model-invocation: true
---

# /qa-init

`/qa-init` initializes a v2 `.qa/` directory (`schema_version: 11`) or updates an existing v2 `.qa/project.md` from repository evidence, offers to move an older one to 11, and offers to write or upgrade the Agent pointer in `AGENTS.md` or `CLAUDE.md`.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write `.qa/` files only through `qa.mjs init apply` and `init migrate`, `.gitignore` entries only through its explicit ignore-lines payload, and `AGENTS.md` or `CLAUDE.md` only through `qa.mjs init pointer` for items the engineer accepted in this run. The one thing you write in the test project yourself is a results reporter, and only after a yes to that item.
- **Keep credentials with the engineer: never ask for a credential or secret.** Ask only which connector, CLI, env var, or git-ignored file holds it.
- **The tracker is read-only except `/qa-publish`.**
- **Every answer is the engineer's:** never invent target origins, source repositories, runner commands, or model Tiers, and never run `init apply`, `init migrate` or `init pointer` until the engineer explicitly confirms the proposed `.qa/project.md` (or optional `.qa/project.local.md`), `.gitignore` entries, and any proposed Agent pointer or `@AGENTS.md` import items.

## The CLI

Run every deterministic command from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs init <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

| Action | Purpose |
|---|---|
| `state` | Inspect `.qa/` initialization state, existing `schema_version`, loaded project configuration (including declared `source_repos` metadata and local mapping status), how many tests carry no Automation key, and the Agent pointer status in `AGENTS.md` and `CLAUDE.md` |
| `apply --input <file>` | Validate and atomically write `.qa/` files only (`.qa/project.md`, optional `.qa/project.local.md` local Target and source-repo checkout mappings, optional `.qa/conventions.md`, scaffold `.qa/` directories) and update `.gitignore` |
| `pointer --input <file>` | Validate file hashes and atomically write or upgrade the Agent pointer in `AGENTS.md` or `CLAUDE.md` (and optional `@AGENTS.md` import) outside `.qa/` |
| `migrate` | Move a `schema_version: 9` or `10` project to `11`, changing only `.qa/project.md`; it checks the project before and after, and writes nothing when either check fails |

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Check current initialization state.** Run `init state` first. If `.qa/` already holds a v1 or unsupported schema, report the refusal cleanly and stop. If `init state` reports a standing or validation issue on `.qa/project.local.md` or `.qa/access.local.md` (such as a tracked or unignored local file) or a linked-worktree notice that the main checkout holds local files not read here, explain it in plain words without blocking setup. If it reports a setting in `.qa/project.md` that `/qa-execute` can't use, offer to correct or remove that setting before you gather anything else: say what is allowed and ask for the value. `init apply` and `init migrate` refuse the file until it is fixed, so a declined correction ends the run for `.qa/project.md`; the Agent pointer items can still go ahead. On an existing `schema_version: 9` or `10` `.qa/project.md`, preserve existing settings unless the engineer asks to change them (note that `9` stays readable, while Test Case `priority` authoring and re-classification require `schema_version: 10`, and `automation: never`, "Repeat for" table checks and row results require `11`), except when `init state` reports malformed scalar `stack` or `test_runner` values—rewrite those as YAML maps rather than preserving them; if the engineer updates a shared setting currently shadowed by `.qa/project.local.md`, warn that the local override remains active on this checkout. Review declared `source_repos` and their local status (`shared-same-repo`, `local`, or `unmapped`, reported without exposing machine-local paths) as well as the Agent pointer state returned by `init state` (whether a pointer is missing, present, outdated, edited, or in conflict; whether the guidance folder is writable; target file; `@AGENTS.md` import state; package-level scope; and the template block).
2. **Gather project configuration and Agent pointer proposal.** Inspect build manifests, test directories, runner configs (`playwright`, `gradle`, `maven`), and guidance files (`AGENTS.md`, `CLAUDE.md`, `README*`) to propose:
   - `schema_version: 11` in `.qa/project.md` frontmatter (`type: project`, `key: project`); an existing `9` or `10` stays, since only `init migrate` moves it
   - **Move to `schema_version: 11`** (offer as a separate item on an existing `9` or `10` project): say first that older plugin versions refuse an `11` project, so the whole team updates the plugin before it moves.
   - `targets`: named non-production HTTP(S) origins (`{ <name>: <origin-url> }`) without credentials in URLs; ask the engineer when unknown.
   - `source_repos`: distinguish the repository layout explicitly with the engineer (when omitted altogether, `.qa/` is never silently treated as the SUT source repo and code audits report an unconfigured state):
     - **Standalone / Separate Automation Repo (default):** when `.qa/` lives in its own QA or test-automation repository separate from the SUT source code, declare each SUT repository in `.qa/project.md` as a YAML block-list item under `source_repos` with `slug` (lowercase ASCII letters/digits/hyphens, max 40 chars, colon-free, never `qa`, `default`, `repo`, `committed`, `range`, or `external`), optional `remote` (an HTTPS/SSH/git URL without `user:pass@` credentials, `git@host:org/repo`, or `owner/repo`; double-quote values containing `:`), and optional `default_branch`. Never put machine-local paths (`path`, `local_path`, `root`) in committed `.qa/project.md`. Map each developer's local checkout path in git-ignored `.qa/project.local.md` under `source_repos` as a flat `<slug>: <local-dir-path>` map.
       Also offer the two optional branch settings that `qa.mjs drift` compares pull requests with: `qa_default_branch` when `.qa/` work merges into a branch other than the repository's default, and `qa_default_branch_pattern` (a double-quoted regular expression for the whole branch name, e.g. `"release/[0-9]+[.][0-9]+"`, highest version wins) when that branch changes with each release. Suggest a value only from branches you can see, and leave both out when the repository's default branch is right.
     - **Monorepo / Same Repo (explicit opt-in):** when `.qa/` lives inside the SUT source repository itself, explicitly opt in by declaring a `source_repos` item with `same_repo: true` (at most one entry may set `same_repo: true`). Never map a `same_repo: true` slug in `.qa/project.local.md`; pass `--source <slug>=<path>` at runtime when auditing a linked worktree instead.
   - Optional `.qa/project.local.md`: offer a git-ignored `.qa/project.local.md` when the engineer wants machine-local Target origins (for existing shared `targets` slugs), several ports per Target, and/or local SUT checkout paths (for declared non-`same_repo` `source_repos` slugs). When the engineer runs several copies of the app on one host, such as one branch per port, offer `target_ports`: a flat map from a shared Target slug to its ports, as an ascending range (`4200-4210`), a list (`[4200, 4202]`) or one port. Position pairs them, so every list has the same length and holds its Target's normal port at the same place, with at most 32 ports each. Ask which ports belong together. At least one of `targets`, `target_ports` or `source_repos` must be present, and never include `schema_version` or other keys.
   - `stack` (YAML map `{ language, framework, root? }`, e.g. `{ language: typescript, framework: playwright, root: . }`), `test_runner` (YAML map `{ tool, dir?, launcher?, task?, args?, target_env?, timeout_minutes? }`, e.g. `{ tool: playwright, dir: . }`; `tool: command` takes `command` instead of `launcher`, `task` and `args`), `module_paths`, `annotation_map` (inline YAML map, e.g. `annotation_map: {automation_key: [tag]}`), and `automation_key_pattern` or `automation_key_mint` when detected or requested. When the repository already has Playwright or Kotlin JUnit 5 tests, propose `stack`, `module_paths` and `annotation_map` with `automation_key` even if no test carries a key yet, since `/qa-adopt` needs them. For Playwright (`typescript` + `playwright`), `@` prefixes on `{ tag: '@...' }` are stripped before matching `automation_key_pattern`, so define `automation_key_pattern` without a leading `@` (e.g. `aut_[0-9a-z]{8}`).

     On any other stack, still propose `stack` and `module_paths`, and say it is **Agent-assisted**: the agent does the test work, and the tool checks that linked keys are in the test files by text search (a key in a comment counts), but not what an edit to a test changed; `/qa-execute`, `/qa-codegen` and `/qa-codefix` run its tests through the project's own command and a results file, and `/qa-adopt` brings in existing tests by running each once through that command. Leave out `annotation_map`. Propose an `automation_key_pattern` only when the tests already carry keys of their own: show the pattern with a few keys it matches, keep it narrow enough to skip text like `UTF-8`, and include it once the engineer confirms.

     To run its tests, work out the project's own command and propose it as `test_runner` with `tool: command`, following [the test command reference](references/test-command.md). As a separate item, offer to add the results reporter to the test project, showing every file and dependency it needs. Without a reporter `/qa-execute` reports these tests as blocked, and `/qa-codegen`, `/qa-adopt` and `/qa-codefix` can link or repair none, so say that if the engineer declines it.

     Standalone / decoupled `.qa/project.md`:

     ```markdown
     ---
     type: project
     key: project
     schema_version: 11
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
     target_ports:
       local-ui: 4200-4210
       local-api: 8090-8100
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

   - `tiers` (`deep`, `standard`, `light`) following [the Tier reference](references/tiers.md) (unpicked Tiers default to `inherit`)
   - optional `concurrency_cap`: how many Testers `/qa-execute` runs at once, a whole number from 1 (1 when left out). Add it only when the engineer asks for more, and say that Testers at work together never share an account but can change the same data in the application
   - optional flat `tracker:` capability policy keys when external tracker publishing is configured (all flat scalars or inline lists directly under `tracker:`, never nested sub-maps): `allow_comments` (boolean, defaults to `true` when tracker publishing is configured), opt-in booleans `allow_edits`, `allow_links`, `allow_transitions`, and `allow_retire` (each defaults to `false`), `retire_action` (`"label" | "archive" | "close"`, default `"label"`), `retire_label` (required non-empty single-line string when `allow_retire: true` and `retire_action` is `"label"`), `allowed_edit_fields` (optional inline list of allowed editable field names), and `allowed_transitions` (optional inline list of allowed target workflow statuses)
   - optional `.qa/conventions.md` guidance under canonical `##` headings (`## General`, `## Test Design`, `## Test Code`, `## Test Data & Execution`, `## Bug Reports`, `## Requirements & Deep Dive`, `## Audit`). When defining a team Test Case priority rubric that overrides the built-in defaults, place it inside `## Test Design` under a `### Priority` or `### Priority Rubric` subsection (omit the built-in default priority rubric from `.qa/conventions.md` so the file stays concise and avoids unnecessary warnings). Account allocation (which engineer or pipeline uses which account) and test-data cleanup or reset steps belong under `## Test Data & Execution`. The default file `init apply` writes holds one commented example under `## General`; a `conventions.md` you propose for a new project keeps it: ``<!-- Example, not a rule: cases in the `pay` Feature get the tag `payments`. /qa-publish applies a tagging rule written here outside a comment. -->``. A tagging rule the team states goes under `## General` as plain text.
   - repo-root `.gitignore` lines for `.qa/auth` and `.qa/.cache/` (and when local overrides are used, offer appending `/.qa/project.local.md` and `/.qa/access.local.md` to root `.gitignore`, or explain that the engineer can add those lines to `.git/info/exclude` instead to keep `.gitignore` clean on an active branch; if a local file is already tracked in Git, remind them to untrack it with `git rm --cached` first)
   - **Agent pointer** (offer only when the guidance folder is writable and the pointer is missing or outdated): propose writing or upgrading the marked template block into the reported target file (`AGENTS.md` or `CLAUDE.md`; if neither exists yet, ask the engineer to choose `AGENTS.md` or `CLAUDE.md`), showing the target file and template block in chat. Do not offer a pointer write when the pointer is present, edited, in conflict, or not writable.
   - **`@AGENTS.md` import line** (offer as a separate item when the guidance folder is writable, the import is missing in `CLAUDE.md`, and the pointer is not in conflict—including when `AGENTS.md` is chosen for a new setup): propose appending `@AGENTS.md` to `CLAUDE.md`. Either item may be accepted or declined independently, and one reply can accept both.
3. **Confirm and apply.** Present the complete proposed `.qa/project.md`, any `.qa/project.local.md`, any `.qa/conventions.md`, any `.gitignore` lines, any offered results reporter, any offered move to `schema_version: 11`, and any offered Agent pointer block and `@AGENTS.md` import line as separate items in chat and wait for explicit confirmation.
   - Once `.qa/` configuration is confirmed, write `{ "project_md": "...", "project_local_md": "...", "conventions_md": "...", "gitignore_lines": ["/.qa/auth", "/.qa/.cache/"], "gitignore_local": true }` (omitting optional keys when unused; `project_md` may be omitted when only updating `project_local_md` or setting `gitignore_local: true` on an initialized repo) to an OS temp or scratch JSON file and run `init apply --input "<file>"`.
   - Run `init migrate` only when the engineer accepted the move, after any `init apply`. When it refuses, nothing moved: explain what its check found and carry on with the other items.
   - Add the results reporter only when the engineer accepted that item. It is a change to the test project, which the engineer reviews and commits. Suggest `/qa-execute` on one linked case as its first check.
   - Only when `.qa/project.md` exists (either already present or just written by `init apply`) and the engineer accepted the Agent pointer item or the `@AGENTS.md` import item, build `{ "target": "AGENTS.md" | "CLAUDE.md", "write_pointer": <boolean>, "add_import": <boolean>, "expect": { ... } }` in an OS temp or scratch JSON file—taking `target`, the import state, and `expect` (mapping each file this call writes to its exact SHA-256 hash or `null` from `init state`) from `init state`—and run `init pointer --input "<file>"`. If `init pointer` fails, report the refusal in plain words without undoing `.qa/` writes.
4. **Close.** Report the outcome of each item: the written `.qa/` paths (including any `.qa/project.local.md`), whether `.gitignore` changed, whether the project moved to `schema_version: 11`, and what happened with the Agent pointer and `@AGENTS.md` import (written, upgraded, already current, or not written). Whenever the pointer was not written, say why in one line—declined, edited (naming the file), conflict (malformed or duplicate), not writable (naming the reason), or file changed—and print the template block from `init state` as a fenced `markdown` block. When `.qa/` is package-level (not at the repository top), note that agents load the pointer only when working in that folder. Recommend `/qa-access` if a target (including any local Target origin or declared port, since shared credentials never bridge across origins) or reference requires login setup, or `/qa-deep-dive <TASK-ID>` / `/qa-audit <TASK-ID>` to begin auditing features. Then run `init state` once more: when it counts tests without an Automation key, also recommend `/qa-adopt <feature>` to bring the existing tests into `.qa/` (leave it out when there are none or the test code can't be read). On an Agent-assisted stack the count is unknown, so recommend it when you saw existing tests there. Stop there.
