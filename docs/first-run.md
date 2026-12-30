# First run

The full walk from a fresh install to a first Execution record, with the edge cases. The README's
quickstart is the short version of this walk. Set up first: a compatible agentic coding host
(Claude Code, Codex, Antigravity, Cursor, or another MCP/CLI host), **Node >= 22**,
`playwright-cli` **0.1.22 or newer**, and a repository with at least one commit — see the README's
prerequisites and the
[support matrix](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md). The walk
supports trackerless, story-only, and test-management workflows; the examples use a synthetic
library-loans application at `https://staging.example.test`.

### What you will be asked to supply

Before you start, prepare:

- **Target origins, stack, and automation pattern** for configuring `.qa/project.md` (`schema_version: 11`).
- **Intended behaviour and optional task audit inputs** for auditing in `/qa-audit` and settling Features and Rules in `/qa-deep-dive`.
- **Accounts and access, including saved-login capture and renewal** for setting up `/qa-access`.
- **Any setup or API-operation details execution needs** for running cases in `/qa-execute`.

## 1. Set up the project

Run `/qa-skills:qa-init` in your repository. It checks or scaffolds `.qa/project.md`
(`schema_version: 11`) along with `.qa/features/`, `.qa/audits/`, `.qa/plans/`, `.qa/executions/`,
`.qa/bugs/`, and `.qa/tracker/`. (Upgrading from `0.16.x` `schema_version: 8`? Follow [docs/cli.md](cli.md#upgrading-qa-from-schema_version-8-to-10); upgrading from `schema_version: 9`? See [docs/cli.md](cli.md#upgrading-qa-from-schema_version-9-to-10). Moving a 9 or 10 project to 11? See [docs/cli.md](cli.md#upgrading-qa-to-schema_version-11).) You confirm the proposed configuration before `qa.mjs init apply` writes `.qa/project.md`.

Because `/qa-*` commands use `disable-model-invocation: true`, `/qa-init` also offers to write or
upgrade the **Agent pointer** in `AGENTS.md` or `CLAUDE.md` (and an `@AGENTS.md` import in
`CLAUDE.md` when needed) so coding agents know `.qa/` is managed by qa-skills and which `/qa-*`
command to recommend. It writes or upgrades only the items you explicitly accept via
`qa.mjs init pointer`; if you decline or a write is refused (such as an edited, malformed, or
duplicate pointer), `/qa-init` prints the template block for pasting by hand.

Key `.qa/project.md` fields:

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
  There is no generic Xray/Zephyr claim ([Trackers row](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md#trackers)).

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
  `.qa/access.md`. A Test Case logs in as each Role its `As <Role>,` leads name. For a case that
  names none, Role resolution is `--role`, then a single Role its text or verified Rules mention,
  then `--default-role`, `--unauthenticated`, or the one default note.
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

Then settle normative Rules (`rule_<8>`) into `.qa/features/<slug>/rules.md` with `/qa-skills:qa-deep-dive`:

```text
/qa-skills:qa-deep-dive first-feature file:docs/requirements.md
```

`/qa-deep-dive` runs in Audit Mode (consuming `.qa/audits/<TASK-ID>.md` and tracking
`[settled:rule_<8>]`) or Direct Mode (`qa.mjs feature write`), keeping `.qa/features/` strictly
normative and checking the whole graph via `qa.mjs graph lint`.

### If you already have automated tests

Start from the tests instead of writing Rules by hand. In `/qa-skills:qa-init`, confirm the `stack`,
`module_paths` and `annotation_map` settings for your Playwright or Kotlin JUnit 5 tests. On any other
stack, confirm `stack`, `module_paths` and the project's own `test_runner` command. Then run:

```text
/qa-skills:qa-adopt first-feature
```

It reads up to 25 tests that have no Automation key yet and shows one table: each test, the Rule it
implies, the Test Case, a suggested priority, and anything unclear. A test shows what the product does
today, not always what it should do, so correct or drop rows before you confirm. After that one
confirmation it writes the Rules and Test Cases, and adds a key to each test it links and nothing else
in the test files. Name test files after the Feature to limit what it reads.

On any other stack the agent finds the tests and writes the keys in edits that only add text, and each test
is run once before it is linked. A passing or failing test is linked.

- Tests you turn down are not remembered, so they appear again next time.
- On Playwright and Kotlin the tests are not run. On any stack, a linked test still needs a passing result
  (step 5) before a release plan can skip its Test Case.
- This hasn't been proven on a real project's suite yet. See
  [the support page](support.md#adopting-existing-automated-tests).

You can add more cases for the adopted Rules in the next step.

## 4. Design the Test Cases

```text
/qa-skills:qa-design first-feature
```

`/qa-design` queries `qa.mjs design brief <feature>`, generates Test Scenarios under
`.qa/features/<slug>/<scenario>.md` containing `### tc_<8>: <summary>` blocks with static
`priority` (`P0 | P1 | P2 | P3`) and typed graph edges (`verifies`, `requires`, `observed_via`), and
writes them atomically via `qa.mjs design write`. To customize priority tiers beyond the built-in
defaults, add a `### Priority` or `### Priority Rubric` subsection under `## Test Design` in
`.qa/conventions.md`; to backfill existing unclassified suites in place without rewriting prose,
run `/qa-design` re-classification (`design classify-brief` and `design classify-write`). Every
runnable Test Case needs `**Steps.**` and `**Expected result.**` sections. Test code comes later
from `/qa-skills:qa-codegen`.

## 5. Make a first Execution

Review and commit your knowledge and code changes before executing (`execute plan` requires a
resolved `HEAD` commit and checks non-`.qa/` clean status):

```text
/qa-skills:qa-execute first-feature --target staging --mode browser
```

Or pass `--plan <release-id>` after building a release plan with `/qa-skills:qa-plan`.
`qa.mjs execute plan` verifies `targets`, `HEAD`, and `playwright-cli` (when browser mode is
needed), expands automated and manual items into a temp Run directory, and prints the summary, Run
dir, and `execute ingest --dir <run-dir>` recovery command. It runs no test. You confirm once, then
`execute run` runs the linked tests, and the Testers start after that. Every supported host executes the same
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
writes one immutable Execution record at `.qa/executions/<run-id>.md`, holding target metadata, the
status of each Test Case and Automation, the Tester's texts (expected, seen, why it was blocked, evidence)
and how many of its commands worked. Read and review the record, then commit it yourself when ready.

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
2. Run `qa.mjs execute ingest --dir <run-dir>` on the same run dir to record what
   finished, was blocked or never ran, close recorded sessions, and sweep temporary auth state.

The record is written once (`absent: true`): a second ingest refuses with `execution_exists` rather
than overwriting it.

## Where you stand afterwards

Commit reviewed knowledge (`.qa/`), with login files ignored. From here:

- `/qa-skills:qa-next` summarizes open work across the knowledge graph.
- `/qa-skills:qa-codegen` writes and binds `@AutomationKey` tests (`automates:`), sampling your
  existing test code and optional `.qa/conventions.md` (`## Test Code`).
- `/qa-skills:qa-sync` reconciles code `@AutomationKey`s and `.qa/tracker/<feature>.json` sidecars.
- On a stack other than Kotlin JUnit 5 or Playwright, knowledge, design, audits, plans, Tester
  Execution, and linking tests that already carry keys still work, and so does running, writing and
  repairing tests through your own command: see [On any stack](support.md#on-any-stack).
- `/qa-skills:qa-impact` computes deterministic cross-feature impact (`logic_regression`,
  `setup_review`, `assertion_review`) from `--base <ref>`.
- `/qa-skills:qa-plan` groups task audits, flags 3-rule Graph Collisions, verifies execution
  proofs, and archives closed releases under `.qa/audits/archive/<release-id>/`.
- `/qa-skills:qa-ask` answers business questions from recorded Rules.

### Local overrides

To point an existing shared Target (such as `dev`) at another machine or port on this checkout
without editing `.qa/project.md` or `.qa/access.md`, keep two git-ignored files beside them:

```text
# .gitignore (or .git/info/exclude to keep .gitignore clean)
/.qa/project.local.md
/.qa/access.local.md
```

```text
# .qa/project.local.md (`targets` for existing shared slugs)
---
targets:
  dev: http://192.168.1.5:3000
---
```

You can create or update local files through `/qa-skills:qa-init` (`qa.mjs init apply` with
`project_local_md` and optional `gitignore_local: true`, omitting `project_md` when `.qa/project.md`
already exists) and `/qa-skills:qa-access` (`qa.mjs access apply` with `access_local_md` and
optional `gitignore_local: true`, which leaves `.qa/auth.example` untouched). Both `init apply` and
`access apply` verify the local file is not tracked by Git and validate the payload before updating
`.gitignore`, then re-check standing before writing. To avoid a `.gitignore` diff on an active
branch, add the ignore lines to `.git/info/exclude` instead; if a local file was already staged or
committed, untrack it with `git rm --cached -- <path>`.

`init state`, `access check`, `probe open`, and `execute plan` report a `local` provenance block
showing whether each Target and Access note is `shared`, `local`, or `local-replaces-shared`, any
local-only `auth:` keys (`auth_keys_local_only`), and any `local_overlay_in_main_checkout` notice
when a linked worktree has no local files while the main checkout does (worktrees never read local
files from the main checkout). `/qa-skills:qa-execute` prints that provenance on the pre-run Card
before spawning Testers.

When you run several copies of the app at once, such as one branch per port, list their ports in
`.qa/project.local.md`:

```text
---
target_ports:
  local-ui: 4200-4210
  local-api: 8090-8100
---
```

The lists pair by position: `/qa-skills:qa-execute --port 4201` tests the UI on `4201` with the API on
`8091`, and the run can't reach the other copies. Without `--port` it uses the Targets' normal ports.
One note in `.qa/access.local.md` can cover them all with a range in its prefix
(`url:http://localhost:4200-4210/`). `/qa-skills:qa-execute` asks which checkout the app on that port
was started from, so that bug drafts can name its branch and commit. You can skip the question. A run on
another port can't be used as release proof.

Because credentials never bridge across origins, add a matching note in `.qa/access.local.md` when
the local origin needs login credentials (or pass `--unauthenticated` for Cases without a required
Role). `.qa/access.local.md` cannot be combined with legacy `.qa/train/access.md` (migrate to
`.qa/access.md` first), and `.qa/project.local.md` rejects keys other than `targets`, `target_ports` and
`source_repos`, unknown shared slugs, or URL credentials.

**Origin-redaction boundary:** committed `.qa/executions/<run-id>.md` records and generated
`.qa/bugs/` drafts omit local-only `note_key` values, add `local_override: true` only when local
overrides were active, and replace overridden local origins, declared ports and hostnames with `<target:SLUG>`
after stripping URL query parameters. Binary screenshots and traces stay in the OS temp directory,
and freeform codegen/console output is outside the text-redaction boundary.

The [support document](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md) documents
the full data-handling statement, storage and lifecycle, and operational limits — including that
application-data confidentiality is not guaranteed and that non-production targets with test accounts
are the supported use.
