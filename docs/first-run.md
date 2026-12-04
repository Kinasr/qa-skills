# First run

The full walk from a fresh install to a first Execution record, with the edge cases. The README's
quickstart is the short version of this walk. Set up first: a compatible agentic coding host
(Claude Code, Codex, Antigravity, Cursor, or another MCP/CLI host), **Node >= 22**,
`playwright-cli` **0.1.22 or newer**, and a repository with at least one commit — see the README's
prerequisites and the
[support matrix](https://github.com/Kinasr/qa-skills/blob/v0.16.0/docs/support.md). The walk
supports trackerless, story-only, and test-management workflows; the examples use a synthetic
library-loans application at `https://staging.example.test`.

### What you will be asked to supply

Before you start, prepare:

- **Target origins, stack, and automation pattern** for configuring `.qa/project.md` (`schema_version: 8`).
- **Intended behaviour and optional task audit inputs** for auditing in `/qa-audit` and settling Features and Rules in `/qa-deep-dive`.
- **Accounts and access, including saved-login capture and renewal** for setting up `/qa-access`.
- **Any setup or API-operation details execution needs** for running cases in `/qa-execute`.

## 1. Set up the project

Run `/qa-skills:qa-init` in your repository. It checks or scaffolds `.qa/project.md`
(`schema_version: 8`) along with `.qa/features/`, `.qa/audits/`, `.qa/plans/`, `.qa/executions/`,
`.qa/bugs/`, and `.qa/tracker/`. You confirm the proposed configuration before `qa.mjs init apply`
writes `.qa/project.md`:

- `targets`: a map from target slug to the exact `http` or `https` origin of your non-production
  application (no path, trailing slash, query, fragment, or user information).
- `execute`: optional default target (`default_target`), per-target execution mode overrides
  (`target_modes`: `browser` or `api`), and per-feature target routing (`feature_targets`).

When you accept them, init writes these lines into `.qa/project.md`:

```yaml
targets: {staging: "https://staging.example.test"}
default_target: staging
target_modes: {staging: browser}
```

`staging` is the target slug you will pass as `--target staging`. In a browser run, the Tester
drives `playwright-cli`; in an API run (`--mode api` or `target_modes: {staging: api}`), HTTP steps
run through `tester request`, which stays on configured target origins and does not follow
redirects. The session's cookies from the Access note's login apply when present, and a Header
credential applies only when the note has one (see the API-only variant). The Tester never sets
`authorization`, `cookie`, `proxy-authorization`, `host`, or the note's configured header name; the
CLI injects that Header credential itself, and the Tester never sees it. A token the API makes you
acquire dynamically (OAuth, refresh tokens, a login endpoint that mints one) stays outside this
example.

When UI and API targets sit on separate origins, name both origins in `targets` and bind features
or targets cleanly:

```yaml
targets: {local-ui: "http://localhost:4200", local-api: "http://localhost:8091"}
default_target: local-ui
target_modes: {local-ui: browser, local-api: api}
feature_targets: {loans-api: local-api}
```

With missing or unknown `targets`, `/qa-execute` refuses (`target_required` or `target_unknown`)
before anything opens a login or browser. After editing `.qa/` files, validate them with
`qa.mjs check` or `qa.mjs graph lint` ([docs/cli.md](cli.md)).

**Pick a tracker path.** You can configure `.qa/project.md` with or without a tracker:

- **No tracker.** Omit `tracker` completely. Use committed files, diffs, or conversation as inputs;
  all knowledge, audits, plans, and executions work without a tracker account.
- **Story-only Jira, without Publish.** Configure `provider`, `project`, and `key_pattern`:

  ```yaml
  tracker: {provider: jira, project: DEMO, key_pattern: "^DEMO-[0-9]+$"}
  ```

  Establishing read access in your host does **not** enable `/qa-publish` unless publish fields are
  configured.
- **Test management.** Configure your tracker mapping in `.qa/project.md` so `/qa-sync` and
  `/qa-publish` can maintain per-feature `.qa/tracker/<feature>.json` sidecars (`published_digest`).
  There is no generic Xray/Zephyr claim ([Trackers row](https://github.com/Kinasr/qa-skills/blob/v0.16.0/docs/support.md#trackers)).

**YAML quoting.** `.qa/` files use a restricted YAML dialect. Use double-quoted strings where
quoting is needed, as in the Jira pattern above; a single-quoted string inside a nested flow map is
refused, as is an invalid target URL origin.

Init follows universal `noGitCommit`: it never stages or commits files automatically. At close on
a fresh setup, `/qa-init` prints one next command (`/qa-skills:qa-access` or
`/qa-skills:qa-deep-dive`).

## 2. Set up application access

If Test Cases need a login, run `/qa-skills:qa-access`. It asks what the app is and how to log in;
for a single-page user/password form it names the user and where the password lives (`auth:KEY`,
`env:NAME`, or `file:`), while for SSO, MFA, or a multi-page login you save a login state yourself.
You are never asked for a credential: name the source key, environment variable, or git-ignored path.

- One Access note (`### acc_<slug>: <title>`) represents one test account or role mapping in
  `.qa/access.md`. Role resolution follows the 3-tier order: explicit `--role` → `.qa/project.md`
  role default → unauthenticated / default note.
- **Password form:** a git-ignored file such as `.qa/.auth/staging.password` or an entry in `.qa/auth`
  / `.env`. `/qa-access` prints the steps to populate it locally without exposing secrets.
- **Saved login / SSO:** for an app with SSO, MFA, or a multi-page login, capture a saved login
  state from a temporary directory outside the repo with `playwright-cli state-save`, save it under
  `.qa/.auth/staging.json`, and keep it git-ignored (`/.qa/.auth/`). Never paste passwords, tokens,
  or login-state contents into chat or `.qa/access.md`.

Before saving credentials, `/qa-access` (`qa.mjs access check`) reports any `.qa/auth`, `.env`, or
`login_state` path that Git tracks or does not ignore, along with the `.gitignore` line:

```gitignore
/.qa/.auth/
```

Add `/.qa/.auth/` (and `/.qa/auth` when using `.qa/auth`) to `.gitignore`; if Git already tracks a
secret file, untrack it with `git rm --cached <path>` before continuing.

## 3. Audit and settle one Feature

Before or alongside writing Rules, run `/qa-skills:qa-audit <TASK-ID>` with your prompt, spec, and
code diff to surface contradictions, gaps, and white-box QA risks into `.qa/audits/<TASK-ID>.md`
under the 4-tier Source Authority Ladder (`User Prompt > Feature Spec/Tracker > Source Code/Diff > Live App Probe`).
Use `/qa-skills:qa-probe` if you need strictly read-only live observation before settling Rules.

Then settle normative Rules (`rule_<8>`) into `.qa/features/<slug>.md` with `/qa-skills:qa-deep-dive`:

```text
/qa-skills:qa-deep-dive first-feature file:docs/requirements.md
```

`/qa-deep-dive` runs in Audit Mode (consuming `.qa/audits/<TASK-ID>.md` and tracking
`[settled:rule_<8>]`) or Direct Mode (`qa.mjs feature write`), keeping `.qa/features/` strictly
normative and checking the whole graph via `qa.mjs graph lint`.

## 4. Design the Test Cases

```text
/qa-skills:qa-design first-feature
```

`/qa-design` queries `qa.mjs design brief <feature>`, generates Test Scenarios under
`.qa/features/<slug>/<scenario>.md` containing `### tc_<8>: <summary>` blocks with typed graph
edges (`verifies`, `requires`, `observed_via`), and writes them atomically via `qa.mjs design write`.
Every runnable Test Case needs `**Steps.**` and `**Expected result.**` sections. Test code comes
later from `/qa-skills:qa-codegen`.

## 5. Make a first Execution

Review and commit your knowledge and code changes before executing (`execute plan` requires a
resolved `HEAD` commit and checks non-`.qa/` clean status):

```text
/qa-skills:qa-execute first-feature --target staging --mode browser
```

Or pass `--plan <release-id>` after building a release plan with `/qa-skills:qa-plan`.
`qa.mjs execute plan` verifies `targets`, `HEAD`, and `playwright-cli` (when browser mode is
needed), expands automated and manual items into a temp Run directory, and prints the summary, Run
dir, and `execute ingest --dir <run-dir>` recovery command. Every supported host executes the same
hookless CLI flow with no host-version gating or acknowledgement flags. Cases are run by
background Testers through the CLI's cooperative `tester` wrapper (`tester do`, `tester request`,
and `tester report`).

### API-only project

A project with no browser target declares an API target and runs with `--mode api`:

```yaml
targets: {staging: "https://staging.example.test"}
default_target: staging
target_modes: {staging: api}
```

The variant's command plans execution in API mode:

```text
/qa-skills:qa-execute first-feature --target staging --mode api
```

An API that takes a key or bearer token authenticates through a header-only Access note in
`.qa/access.md`:

```yaml
match: ["url:https://staging.example.test/"]
header_via: env:STAGING_API_KEY
identifiers: {header: X-API-Key}
```

Put the secret in `STAGING_API_KEY` in the environment your host was started from, or as
`STAGING_API_KEY=<value>` on its own line in the repo-root `.env`, which stays git-ignored:

```gitignore
/.env
```

A note with `header_via` and no `via` is header-only: no browser opens, and only `tester request` is
available. That request carries the same limits: configured target origins only, no redirects, and
no `authorization`, `cookie`, `proxy-authorization`, or `host` header from the Tester (plus the
configured header name itself). Two other API shapes work without a header-only note: same-origin
cookies from a `via` note, or a shared note with both `via` and `header_via`. The
[support document](support.md#data-handling) covers both and the Credential variants
(`--auth absent|invalid|expired`).

## 6. Review the record before committing it

`/qa-execute` follows universal `noGitCommit`: it never stages or commits anything. `execute ingest`
writes one immutable Execution record at `.qa/executions/<run-id>.md`, holding target metadata,
Role names, `Expected`/`Seen`/`Why` prose, evidence lines, scrubbed command traces, and action
counts. Read and review the record, then commit it yourself when ready.

### After a failed first Execution

- **Failed (a product failure):** the application did not behave as expected. `/qa-execute` prints
  `/qa-bug --run <dir>` (and `/qa-codefix --run <dir>` if an Automation failed). Running
  `/qa-bug --run <dir>` drafts a scrubbed `.qa/bugs/<bg_8>.md` draft for you to review.
- **Blocked (an access or setup failure):** fix the Access note or environment setup and re-run.

Run `/qa-skills:qa-next` to inspect open audits, uncovered Rules, open release plans, and unpublished
bug drafts.

## 7. Clean up and recover

Everything a Tester creates in your application stays there: clean up test data executions leave
behind. If a Run is interrupted:

1. Stop or drain any running Testers.
2. Run `qa.mjs execute ingest --dir <run-dir>` on the same run dir to record completed/blocked
   items, close recorded sessions, and sweep temporary auth state.

The record is written once (`absent: true`): a second ingest refuses with `execution_exists` rather
than overwriting it.

## Where you stand afterwards

Commit reviewed knowledge (`.qa/`), with login files ignored. From here:

- `/qa-skills:qa-next` summarizes open work across the knowledge graph.
- `/qa-skills:qa-codegen` writes and binds `@AutomationKey` tests (`automates:`), sampling your
  existing test code and optional `.qa/conventions.md` (`## Test Code`).
- `/qa-skills:qa-sync` reconciles code `@AutomationKey`s and `.qa/tracker/<feature>.json` sidecars.
- On an unsupported stack, knowledge, design, audits, plans, and Tester Execution still work: see
  [On any stack](support.md#on-any-stack).
- `/qa-skills:qa-impact` computes deterministic cross-feature impact (`logic_regression`,
  `setup_review`, `assertion_review`) from `--base <ref>`.
- `/qa-skills:qa-plan` groups task audits, flags 3-rule Graph Collisions, verifies execution
  proofs, and archives closed releases under `.qa/audits/archive/<release-id>/`.
- `/qa-skills:qa-ask` answers business questions from recorded Rules.

The [support document](https://github.com/Kinasr/qa-skills/blob/v0.16.0/docs/support.md) documents
the full data-handling statement, storage and lifecycle, and operational limits — including that
application-data confidentiality is not guaranteed and that non-production targets with test accounts
are the supported use.
