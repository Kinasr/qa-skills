# Support

What this version of qa-skills supports, what it does with your data, and what it keeps. Each statement
comes from the code (`plugin/scripts/`), the automated test suite, the smoke run, or a trial it names.

## Support matrix

Each row names its exact tested configuration, the capability exercised, the evidence, and the
limits, with one of five statuses:

- **Supported** — exercised by the automated suite in CI or by a verified run.
- **Expected to work** — not exercised in this release; issue reports are welcome.
- **Simulated** — the code paths for this platform exist and the automated suite exercises
  them by simulating the platform on another operating system. Nothing has run on the
  platform itself. Expect failures, and report them.
- **Agent-assisted** — for a test stack no adapter reads. The agent does the test work. The tool
  checks Automation keys and runs the tests, but it can't check what an edit to a test changed.
- **Unsupported** — does not work and is not targeted.

### Hosts

- **Status:** Expected to work across agentic coding hosts with CLI and subagent support (such as
  Claude Code, Codex, Antigravity, Cursor, or another MCP/CLI host).
- **Tested configuration:** Identical hookless CLI execution on every host—no Claude Code
  version-floor gating, no `PreToolUse`/`PostToolUse` hook enforcement, no `agentId` hook binding,
  and no host-admission acknowledgement flags.
- **Capability exercised:** a background Tester subagent (`plugin/agents/tester.md`) driving
  browser and HTTP actions through the cooperative CLI `tester` wrapper (`tester do`,
  `tester request`, and `tester report`). The CLI writes the Tester's brief, logs in and works out
  the result; the model starts the Tester, which acts and reports what it saw.
- **Evidence:** the automated suite exercises the CLI wrapper, `tester report` validation,
  origin pinning, and `<redacted>` scrubbing with a fake `playwright-cli`, in CI (see
  [Automated suite](#automated-suite)). No live host run is recorded in this release.
- **Limits:** cooperative CLI wrapper guardrails target non-production and staging environments
  with dedicated test accounts; adversarial subagent bypass of the CLI wrapper is out of scope
  (see [SECURITY.md](../SECURITY.md)). Header credentials and mocking are qualified in their own
  rows below.

### Node

- **Status:** Supported.
- **Tested configuration:** Node >= 22, as `package.json` states in `engines.node`. CI
  pins Node 22.
- **Capability exercised:** the whole CLI — every command the automated suite touches, through the
  real `plugin/scripts/qa.mjs` entry point.
- **Evidence:** the automated suite runs in CI on a self-hosted Linux runner (`[self-hosted, linux]`)
  with Node 22.
- **Limits:** the suite drives a fake `playwright-cli` and no real browser or host. The
  [smoke run](#smoke-run) also passed on Node 24 and 26. Other newer releases are expected to work.

### playwright-cli

- **Status:** Expected to work.
- **Tested configuration:** `playwright-cli` 0.1.22 or newer, the floor the code enforces
  (`MIN_PLAYWRIGHT_CLI`). `execute plan` and `probe open` check `playwright-cli --version`
  with a five-second bound when they drive a browser, and refuse missing, older or unreadable
  versions, naming the upgrade command. A Run keeps the version it found in `run.json`.
  Only browser mode needs `playwright-cli`: `probe open --mode api` opens an HTTP-only session
  without running it.
- **Capability exercised:** the cooperative browser and HTTP surface `/qa-execute` drives through the
  CLI `tester` wrapper: sessions, page commands, snapshots, `page.request`, state save and load.
- **Evidence:** the automated suite exercises the wrapper against a fake `playwright-cli` (argv,
  caps, stops, scrubbing) and the version check against fake versions. The [smoke run](#smoke-run)
  drives the real CLI. `resize`, `mousewheel`, `drag`, `wait` and the list of requests a probe blocks
  were tried by hand on macOS with the real 0.1.22 and 0.1.27. So were two sessions of different
  accounts at work at the same time.
- **Uploads:** a Tester may upload the files in `.qa/fixtures/` and `.qa/fixtures/<feature>/` (where
  both hold a name, the Feature's file is used), by name. A name with a space or another character
  than a letter, digit, `.`, `_` or `-`, a hidden file, and a link that leads out of the folder are
  left out, and so are deeper folders.
- **Limits:** the CLI is pre-1.0 and changes fast. The checks with a real browser used a small local
  app, never a real project. A real application writes browser artifacts this document's scrubbing does
  not cover (see [Raw artifacts outside the promise](#raw-artifacts-outside-the-promise)). Install with
  `npm install -g @playwright/cli@latest`.

### Header credentials

- **Status:** Expected to work (exercised in the automated suite with stand-in servers and a fake
  `playwright-cli`).
- **Tested configuration:** an Access note naming a Header credential with `identifiers.header`
  `Authorization`, `identifiers.scheme` `Bearer` and `header_via: auth:KEY`, the secret held in the
  git-ignored Auth file `.qa/auth`, in both shapes: header-only (`header_via`, no `via`) and shared
  (`via` plus `header_via`), plus sibling target origins configured in `.qa/project.md`.
- **Capability exercised:** `/qa-execute` Execution per shape. Header-only: `tester request`
  authenticates via Node `fetch` (`redirect: "manual"`) with no browser, an echoed key comes back
  `<redacted>`, `--auth invalid` gets a 401 with no `auth_rejected`, and a default call's 401
  carries `auth_rejected: true`. Shared: CLI login works and `tester request` carries the session
  and injected header, the credential-bearing call runs via transient `<run>/executions/<id>/auth/request-<uuid>.js`
  deleted in `finally`, and no process argv holds the secret. Sibling configured target origins use
  Node `fetch` without forwarding primary-target cookies or `header_via`.
- **Evidence:** the automated suite covers injection, variant expansion (`expandSecretVariants`),
  `<redacted>` scrubbing, unconditional auth-header redaction, and temporary file cleanup with
  stand-in servers and a fake `playwright-cli`, in CI.
- **Limits:** static header credentials only; no live application run is recorded in this release.
  Unconfigured opaque non-JWT tokens in JSON response bodies, screenshots, and raw binary browser
  artifacts stay outside the scrubbing promise (see
  [Raw artifacts outside the promise](#raw-artifacts-outside-the-promise)).

### Mocking

- **Status:** Expected to work (exercised in the automated suite with a fake `playwright-cli`).
- **Tested configuration:** a UI case whose precondition or `.qa/conventions.md` (`## Test Data &
  Execution`) states a server or network condition, mocking the Run's target origin (`guard.origin`)
  or a configured sibling target origin (`guard.allowed_origins`).
- **Capability exercised:** a `/qa-execute` Execution in which the Tester mocks an endpoint on
  `guard.origin` or `guard.allowed_origins` with `route` / `unroute`, the Execution record lists
  the route under `routes`, `route` with `--header` or `--remove-header` or cross-origin wildcards
  is refused, and routes end once the session closes.
- **Evidence:** the automated suite covers the route grammar, refusals, `allowed_origins`, the
  record's `routes`, which mocks count as named, mocks before the first page load, and the brief with
  a fake `playwright-cli`, in CI. The [smoke run](#smoke-run) sets a mock before the first page load in
  a real browser.
- **Limits:** no run on a real project is recorded in this release.

### Operating systems

- **macOS** — Expected to work. Live Executions during development and the [smoke run](#smoke-run)
  ran on macOS.
- **Linux** — Supported for the automated suite, which runs in CI on a self-hosted Linux runner
  (`[self-hosted, linux]`), Node 22, with a fake `playwright-cli` and no browser. The
  [smoke run](#smoke-run) passed in a Linux container with a real browser. An Execution by a live host
  on Linux is expected to work, with no recorded evidence yet.
- **WSL2** — Unsupported. The ladder: **Expected to work** once the drvfs refusal and the PATH
  fixes land and the suite has passed inside WSL2; **Supported** on its own PASS rows, with the
  repo on ext4. A Linux end-to-end row does not move it, and it does not move Linux: the two tracks
  finish separately.
- **Windows** — Expected to work. Untested in this release: the full automated suite last passed on a
  Windows machine on 2026-12-06. Later changes haven't run there: CI has no Windows runner now, and the suite only
  simulates win32 on other systems. If you run qa-skills on Windows, open an issue with the command,
  the JSON refusal or output, and your Windows version. The row becomes **Supported** on its own
  verified PASS rows. No row recorded on another OS is read as a Windows claim. Simulation cannot
  prove:
  - OS-default file permissions on Windows (where POSIX `0o700`/`0o600` modes do not apply);
  - NTFS case folding beyond Node's, 8.3 short names, junctions and Developer-Mode symlinks;
  - how `cmd.exe` parses `/d /s /c`;
  - the JVM's decoding of arguments (non-ASCII test names and paths cannot be used on Windows at
    all, because qa-skills refuses them by design);
  - the snapshot owner check, which is POSIX only, where a process running as root can still
    chmod a foreign file;
  - the publisher on Windows, where CRLF checkouts can change digests.

### Trackers

The CLI makes no tracker call on any path. Tracker reads happen through
read-only host reads and `.qa/tracker/<feature>.json` sidecars, and `/qa-publish` writes the
tracker through host calls after user confirmation (`qa.mjs publish brief|apply`). What is
supported are the deterministic halves plus the flows around them:

- **No tracker (trackerless)** — **Supported.** Audit, design, access setup, next, ask, impact,
  plan, and execute work with no tracker configured at all. Exercised by the automated suite with
  synthetic trees.
- **Story-only, without Publish** — **Expected to work.** Features and audits reference existing
  tracker stories without a Publish configuration; Publish is refused without the configuration it
  needs. Nothing exercises a real story tracker in this release.
- **Test management** — **Expected to work.** Configured through `.qa/project.md` tracker mapping
  with `.qa/tracker/<feature>.json` sidecar digests (`published_digest`); there is no built-in
  default mapping and **no generic Xray/Zephyr claim**. Expected to work unless a gate run exercises
  it.

Limits for all three: the reads and writes an outsider can hardly verify from here happen in the
engineer's host with the engineer's own credentials; only the deterministic halves are tested.

### Test stacks

- **Status:** Expected to work for both, until a gate run with a real project passes.
- **Tested configuration:** Kotlin with JUnit 5 (`stack.language: kotlin`), and TypeScript (or
  JavaScript) with Playwright Test. The stack comes from `project.md`; each stack is one adapter
  the framework does not extend automatically.
- **Row names:** one linked test covers a case's "Repeat for" table, and each of its runs is matched
  to a row by exact name. Playwright reports the test's title, without its tags. Gradle and Maven report
  the JUnit display name (`@ParameterizedTest(name = "{0}")`). Maven also needs Surefire's report to hold
  display names (`usePhrasedTestCaseMethodName`), and no `@DisplayName` on the test. A test that names no
  row gives the case one result, marked "rows not reported"; one that names only some leaves the other
  rows blocked. The automated suite checks the matching against synthetic reports. It was also tried once on
  macOS against real builds of a small Java test, with JUnit 5.11.4: Maven 3.10.2 with Surefire 3.5.2, and
  Gradle 9.9.3. No real Playwright report with rows was tried.
- **Capability exercised:** the source scan that finds a stack's Key carriers by name and
  annotation and binds Automation keys to code (`function`/`class` locations in scan results), and
  the parse checks a keyed test file must satisfy.
- **Evidence:** the automated suite exercises both adapters with synthetic fixtures, including the
  TypeScript adapter parsing with a pinned real `typescript`, in CI.
- **Limits:** no real Kotlin or TypeScript repository run is recorded in this release's evidence;
  any other framework or language is [agent-assisted](#agent-assisted-stacks).

#### Agent-assisted stacks

- **Status:** Agent-assisted: any stack that `project.md` names under `stack`, with its `module_paths`,
  and that no adapter reads. Nothing else turns it on. Kotlin or Playwright with a missing parser is not
  agent-assisted and keeps reporting the parser.
- **What the tool checks:** `/qa-sync` and `qa.mjs drift` search the text files under `module_paths` for
  whole tokens that match the project's Automation key pattern. `drift` fails when a case is linked to a
  key that is in no test file, and warns when a key is in more than one place or no case claims it.
  `sync apply` refuses a new link to a key that isn't there. Files git ignores, binary files and `.qa/`
  are not searched.
- **Running tests:** `/qa-execute` runs each bound test with the project's own command, one key at a time,
  and reads the result from a file that a reporter in the test project writes. In `project.md`:

  ```yaml
  test_runner:
    tool: command
    command: ["mvn", "-q", "test", "-Dgroups={key}"]
    target_env: [BASE_URL]
  ```

  For a case with a "Repeat for" table, each entry of the results file names its row in `row`, exactly as
  the table writes it, and the entries of a `--proof` file may too.

  The command starts without a shell, `{key}` becomes the Automation key, and the variable
  `QA_RESULTS_FILE` names a new file for every attempt. The file decides, not the exit code: no file or no
  entry for the key means blocked, a skipped test is never a pass, the worst of several entries counts, and
  a pass from a command that failed is blocked. A clean run is release proof like on any other stack. An
  agent saying that a test passed is not. `/qa-init` proposes the command and offers to add the reporter.
  The settings, the file format, a JUnit 5 reporter and its use in CI are in
  [the test command reference](../plugin/skills/qa-init/references/test-command.md).
- **Writing and repairing tests:** `/qa-codegen` and `/qa-codefix` need the `test_runner` above and the
  reporter, and point to `/qa-init` without them. The agent decides how a test is written and carries its
  key, and the tool checks what it can without reading the language:

  | Checked by the tool | Not checked: review the diff |
  |---|---|
  | Every edit is inside `module_paths`, outside protected files, and in a UTF-8 file | Whether an assertion became weaker |
  | No edit adds a credential | Whether a test was skipped or disabled |
  | Every key an edited file held is still in it, and no key is in one more place | Whether a test's name or structure changed |
  | `/qa-codegen` links a key only when it is in the test files and its test passes one run | Whether the test really checks its case |
  | `/qa-codefix` keeps a repair only when every test it was given passes, and otherwise restores the edited files | Whether other tests in the edited files still pass |

  Both skills say in their report what was not checked.
- **Adopting existing tests:** `/qa-adopt` needs the same `test_runner` and reporter. The tool lists every
  text file in the test folders, the agent finds the tests in them and supplies exact edits, and each new
  key's test runs once, against the Target, before anything is linked. A test that passes or fails is linked;
  one that is skipped, blocked or gives no result is not. The tests may change data on that Target.

  | Checked by the tool | Not checked: review the diff |
  |---|---|
  | Every edit only adds text: whole lines, or a key within a line | That an added line doesn't disable or weaken a test |
  | Each test gets one new key, in one place, in its file | That every test was found: the count of tests is the agent's |
  | The test with that key ran, and passed or failed | That the test really checks its case |
  | A refusal or a failed write leaves the files the tool edited as they were | What a test run itself writes |
- **Evidence:** the automated suite runs these checks on synthetic pytest repositories
  (`tests/v2/drift.test.mjs`, `tests/v2/sync-links.test.mjs`), and runs, writes and repairs tests through a
  stand-in command (`tests/runner-command.test.mjs`, `tests/v2/execute-command.test.mjs`,
  `tests/v2/agent-assisted-edits.test.mjs`), and adopts them through the same stand-in
  (`tests/v2/adopt-assisted.test.mjs`).
- **Java with JUnit 5:** Expected to work. The documented reporter was tried once by hand on macOS, on a small
  sample project with JUnit 5.11.4, Maven 3.10.2 and Surefire 3.7.0. `/qa-execute` recorded passed, failed,
  disabled, aborted and parameterized tests and a failed class setup correctly, and a key with no test was
  blocked. The run's proof, and a proof the reporter wrote from the full suite, both made a release plan
  skip the passed cases. Gradle, TestNG, several modules, a real project and a live CI job were not tried.
  `adopt brief` and `adopt write` were also tried once on macOS, on another small sample project with Java 27,
  JUnit 5.11.4, Maven 3.10.2 and Surefire 3.5.2, run directly rather than through the `/qa-adopt` skill. A
  disabled test and a test whose key was only in a comment were refused in one refusal and no file changed.
  Then a passing and a failing test were linked, and `drift` passed. Each test run took 2 to 3 seconds. The status
  stays Expected to work: no real project, other build tool or other language was tried.
- **Limits:** no language is parsed, so a key in a comment counts as present, even after its test is
  deleted. Tests without a key can't be found or counted. A loose key pattern such as `[A-Z]+-\d+` also
  matches text like `UTF-8`, so expect warnings from one, and refused edits where such text is removed or
  repeated. The tool can't check that the command and the reporter are right, and an edit to the reporter is
  not told apart from any other.

#### On any stack

Knowledge, design and Tester Execution do not depend on the test stack: `/qa-init`,
`/qa-deep-dive`, `/qa-design`, and `/qa-execute` running cases through the Tester against the
application work on any stack. They still need what they always need: a `project.md`, cases, a
reachable target and, behind a login, Access notes. So does `/qa-adopt` with
[existing manual cases](#adopting-existing-manual-cases). What needs one of the two stacks above is
reading test code: listing tests without a key, and checking that an edit left a test's name, structure
and keys as they were.

Today's route on an agent-assisted stack: `/qa-init` records the stack it finds; design and run cases
as on any stack; link cases to tests that already carry keys with `/qa-sync`, and check the links with
`qa.mjs drift`; set up `test_runner` to run them in `/qa-execute`, or let your own pipeline write the proof
file; with `test_runner` set up, write new tests with `/qa-codegen` and repair failing ones with
`/qa-codefix`; and with it, bring in existing tests with `/qa-adopt`.

### Adopting existing automated tests

- **Status:** Expected to work, until a run on a real project's suite passes.
- **Capability exercised:** `/qa-adopt` and the `qa.mjs adopt` commands it uses, on the two test
  stacks above and on [agent-assisted stacks](#agent-assisted-stacks).
- **Evidence:** the automated suite runs `adopt brief` and `adopt write` on synthetic Playwright, Kotlin
  JUnit 5 and pytest repositories (`tests/v2/adopt*.test.mjs`). The one Java trial is described under
  [agent-assisted stacks](#agent-assisted-stacks).
- **Limits:** this hasn't been proven on a real project's suite, and no live run of the skill is
  recorded. Tests that were not adopted are not remembered, so they appear again next time. An adoption
  run is not release proof, and on Playwright and Kotlin the tests are not run at all: a linked test still
  needs a passing result from `/qa-execute` or CI before a release plan can skip its case.
  Existing manual cases are covered below.

### Adopting existing manual cases

- **Status:** Expected to work, until a run with a real export or a live tracker passes.
- **Capability exercised:** `/qa-adopt <feature> <source>`, where the source is an export file or a tracker
  query, with `qa.mjs adopt brief --manual` and `adopt write`. It works on any test stack or none. The agent
  reads the source, whatever its format: there is no importer per tool. A Jira setup is covered only when the
  agent's own tracker access shows a case's steps and expected results; otherwise export a file. There is no
  Xray or Zephyr promise.
- **Evidence:** the automated suite runs the two commands on synthetic projects
  (`tests/v2/adopt-manual.test.mjs`). One trial was run on macOS on a CSV file of five made-up cases, set as
  an export of the Jira project the sample was configured to publish to. The agent followed the skill's
  steps and also stood in for the engineer's confirmation, so no person reviewed the table. No live tracker,
  network or real export was used. A password in a step was replaced with the Role. A vague expected result,
  a case that contradicted a Rule and an obsolete case were left out. One source case became two Test Cases,
  and one of them kept the ID. `adopt write` saved two Rules, three Test Cases and two tracker keys, `drift`
  passed, `publish brief` listed only the case without a key as new, and after an edit it listed a linked
  case as modified under its ID. The next brief listed the recorded IDs.
- **Limits:** how the columns or fields are read, which cases are skipped as already recorded, and the counts
  of cases found, adopted, skipped and left out are the agent's, and the tool doesn't check them. It refuses
  a tracker key that is already recorded, not a source line that names a recorded ID. The tool
  refuses an added credential it recognizes, and the agent may miss one it doesn't, such as a password in a
  step. Attachments, images and old test results are not
  copied. The tool doesn't ask the tracker whether an ID exists or belongs to it. Linking an ID doesn't
  change the original, whose wording may differ from the case. A manual case proves nothing until it is run.

### Drift check in GitHub Actions

- **Status:** Expected to work, until a live workflow run passes.
- **Capability exercised:** `qa.mjs drift` and the two workflow files in
  [Drift check on pull requests](drift-check.md).
- **Evidence:** the automated suite runs the check on synthetic separate repositories, a monorepo
  and a `.qa/` with no application code, and runs the shell steps of both files locally
  (`tests/v2/drift*.test.mjs`).
- **Limits:** neither file has been proven in a live workflow. Its checkouts, tokens, fork handling
  and job summary have not run on GitHub. No other CI system is documented.

## Operational limits

- **Model usage and cost.** Each Execution in a Run is served by one Tester subagent. Testers use
  the session's own model, so that model sets a Run's cost and quota use. Skills are interactive
  only: never run `/qa-execute` unattended.
- **Quota and refusal.** Nothing is tried again on its own, and a Run never changes to another
  model on its own. When a Tester can't start or stops early, its Execution stays open and keeps
  its Access notes until it is ended. `execute status --dir <run-dir>` shows which
  Executions are open. `/qa-execute` ends one itself only when it knows that its Tester has ended.
  Otherwise you decide: see [Release a stuck Execution](#release-a-stuck-execution).
- **Settings.** `/qa-execute` refuses a setting in `.qa/project.md` it can't use, such as
  `concurrency_cap: 0`, and `init apply` (used by `/qa-init`) and `init migrate` refuse to save
  one. `init state` reports the first one it finds, so `/qa-init` offers to correct it before anything else.
  The refusal names what is allowed. A setting left out has its default.
- **When tests run.** Planning runs no test. You confirm once, then `execute run` runs the linked tests one at a
  time and saves each result. After 5 minutes it starts no more tests and returns, so that a host with a limit
  on long commands doesn't cut it off; `/qa-execute` calls it again until none is left. A single test may
  take longer than that. When a test failed, `/qa-execute` asks you before it starts any Tester. You can go on
  to the Testers while some tests have not run: those are recorded as `incomplete`, and proof ignores them.
- **The code under test must not move.** `execute run` refuses when the repository is on another commit than
  the plan: plan again. When files outside `.qa/` changed, it goes on and the record is marked dirty, so it
  can't be used as release proof. Only the repository that holds `.qa/` and the tests is checked.
- **One command at a time on a Run.** While `execute run` or `execute ingest` works on a run directory, another
  `execute run`, `execute next` or `execute ingest` on it is refused at once with `run_in_progress`. `execute
  status` still answers, and its `working` says whether one is at work. `execute record` and the `tester`
  commands go on, so a Tester that was already working can finish. `codefix brief --run` and `bug draft --run`
  go on too: they read only finished results.
- **Gradle and Maven: one test run in each checkout.** Two builds in one checkout share compiled classes and
  test results, so one can break the other or give it a false result. While one is working, a second `execute
  run` there is refused with `build_in_progress`. `/qa-codegen` and `/qa-codefix` run no Gradle or Maven test
  then either: they say so, and keep no edit. Wait for the first one, or use another worktree.
  Playwright Test and `tool: command` are not held back, not even when the command starts Gradle or Maven
  itself. A build you start by hand, or in an IDE, is not seen.
- **Other worktrees go on.** Runs in different worktrees work at the same time, on their own commit and Target.
- **Noisy tests.** A test is judged by its report however much it prints, up to 256 MiB. Past that the
  test runner is stopped and the test is blocked.
- **Time limit for tests.** One test process may run for 10 minutes. Then it is stopped with every process
  in its group, the test is blocked with the time in its message, and it is not tried again. This holds for
  every runner, `tool: command` included, and in `/qa-execute`, `/qa-codegen`, `/qa-codefix` and `/qa-adopt`.
  The runner's own retries and repeats share one process, so they share the limit. Change it with
  `timeout_minutes` under `test_runner`: a whole number from 1 to 1440. The process is asked to stop first, as
  by Ctrl-C, and killed 5 seconds later. Known gaps:
  - If the host kills the CLI, the test is normally stopped a few seconds later. The next `execute run`
    waits for that. When the host also kills the process that watches the test, the test can
    finish on its own, or go on without a limit, and the next `execute run` can start the test again beside
    it. With Gradle and Maven the old test could then still write its report into the checkout.
  - On Windows only the test process itself is stopped, so its child processes may outlive the timeout. No
    timeout has been tried on Windows.
  - A process that left the group is not killed. Playwright starts its `webServer` that way and closes it when
    asked to stop. If the test blocks Playwright from doing so, as an endless loop does, the server stays and
    keeps its port.
  - Gradle's daemon is not in the group, but it stops the test when its client is gone. This was tried on macOS
    with Gradle 9.9.3, also with a test that ignores interrupts; other versions were not tried.
- **Concurrency.** `concurrency_cap` in `.qa/project.md` says how many Testers work at once, 1 when unset.
  With a higher number, `/qa-execute` starts that many, records each one as it finishes and starts the
  next. One that gets stuck doesn't stop the others, but its place and its accounts stay taken until its
  Execution ends: see [Release a stuck Execution](#release-a-stuck-execution). A host that can't run
  subagents side by side runs them one after the other. When no Test Case can start, `execute next` says
  why in `waiting`. Every Tester has its own folder, browser sessions, report and temporary files.
- **Data is not locked.** Testers that work at once use one application. A Test Case that changes a
  record, a setting or a count that another one checks can make that one fail. Keep the default for such
  cases, or give each its own data.
- **Access-note locks.** While an Execution is open, it holds the note of every login its case uses, so
  two Executions of a Run never use one login at once. A note that needs no login is never held. `execute
  status` lists the notes in use. No account is held between separate Runs. When several engineers or
  pipelines share a Target, give each its own account (`/qa-access`, personal accounts in
  `.qa/access.local.md`), and record cleanup or reset steps under `## Test Data & Execution` in
  `.qa/conventions.md`; `/qa-execute` reminds you of them after ingest, and running them is up to you.
- **Action cap.** One Execution may make 10 + 5 × (list items) counted calls. Every numbered or bulleted
  line of the Test Case is a list item, also in its fields, and a case without one counts as one. Each login
  after the first adds 5. With "Repeat for" rows, the list items count again for each row that runs, and
  each row after the first adds 5. A call beyond the cap ends the Execution as Blocked, never Failed.

## Evidence

The automated suite checks every change with stand-ins for the browser and the host. The smoke run
checks a few whole paths with a real browser. Neither uses a live host or an AI model.

### Automated suite

CI runs the `node --test` suite on a self-hosted Linux runner (`[self-hosted, linux]`), Node 22, with
a fake `playwright-cli` (`npm run test:shard` for each half, `npm run lint:skills`, `npm ci`, `npm run typecheck`). It proves
script behaviour through public CLI commands and module interfaces:

- the unified credential scrubber, variant expander, unconditional auth-header redaction, 7-pattern
  floor, and static `secretsIn()` YAML check (`tests/v2/credentials-scrubber.test.mjs`);
- the plan-agnostic session kernel (`tests/v2/execution-kernel.test.mjs`) and surfaces that show
  scrubbed output (`tester do`, `tester request`, saved responses, guard trace, `page_url`,
  `Location`, `.playwright-cli/` text snapshots);
- in-turn `tester report` scrubbing, format validation, and atomic writes (`tests/v2/tester-report.test.mjs`);
- document contracts that pin this document's floors to the code constants
  (`tests/support-doc.test.mjs`), and the wrapper's version check (`tests/playwright-version.test.mjs`).

It never runs a live host, never drives a real browser, and never calls a real tracker.

### Smoke run

A second, smaller check drives a real browser through the real `playwright-cli`. A script runs the
`qa.mjs` commands that `/qa-init`, `/qa-access`, `/qa-execute` and a Tester run, against a small local
app with a made-up account. No AI model takes part. It runs weekly, on demand and before a release,
each time with the oldest `playwright-cli` the plugin accepts and the newest one published.

It covers these scenarios:

- **Saved login:** an engineer saves a login once, and a Tester's browser opens already signed in with
  it, acts, and reports the Test Case as passed.
- **File upload:** a Tester uploads a file from `.qa/fixtures/`, and the app gets exactly those bytes.
- **First-load mock:** a Tester sets a mock before anything loads. The first page gets it, and the
  request never reaches the app.
- **Noisy tests:** `/qa-execute` runs tests that print 2 MiB each, with Playwright Test and with Maven.
  The Execution record says which passed and which failed. The Maven project is Kotlin with JUnit 5.
- **Killed Run:** `execute run` is killed in the middle of a test, with Playwright Test and with Maven, and
  called again. The interrupted test runs once more, a finished one doesn't, and the Execution record has
  one result for each. No test, browser or web server process of the killed command is left.

| Date | System | Browser | `playwright-cli` | Scenarios | Result |
|---|---|---|---|---|---|
| 2026-12-25 | macOS 27.2.1, Node 24.23.0 | Chrome 159 | 0.1.22 | All five | Passed |
| 2026-12-25 | macOS 27.2.1, Node 24.23.0 | Chrome 159 | 0.1.27 | All five | Passed |
| 2026-12-25 | Linux x64 (Ubuntu 24.04 container), Node 26.15.1 | Chromium 161 | 0.1.22 | All five | Passed |
| 2026-12-25 | Linux x64 (Ubuntu 24.04 container), Node 26.15.1 | Chromium 161 | 0.1.27 | All five | Passed |

The noisy tests and the killed Run used Playwright Test 1.66.1, Surefire 3.5.4, JUnit 5.13.4 and Kotlin
2.4.21. Maven was 3.10.2 with Java 27 on macOS, and 3.9.16 with Java 21 on Linux.

**A pass shows** that these commands work together with those tool versions on that system.
**It doesn't show** that a live host or an AI Tester behaves well, that a real project or a real
sign-in service (SSO, MFA) works, or that another browser, system or version does. A pass alone moves
no row of the support matrix to **Supported**.

## Data handling

What is protected, and what isn't, worded narrowly:

**Credential protection.** Configured credential **sources** are kept out of model context: an Access
note's login-state file and password files (commonly under `.qa/.auth/`), `.env`, `.qa/auth`
(which `/qa-access` helps keep git-ignored — `access check` is read-only and names every file that
isn't, with the exact `.gitignore` line), and each Execution's `auth/` folder are never
returned by CLI tools, and Tester instructions forbid reading them. The engineer types the
credential into a CLI login; the browser logs in, the CLI saves the state, the model never sees it
and never asks for it. Loaded credentials, configured auth headers, and the shared 7-pattern floor
are scrubbed as `<redacted>` from the enumerated surfaces below. Values in screenshots, raw binary
artifacts, unconfigured opaque non-JWT tokens in JSON response bodies, or files read by a subagent
bypassing the CLI wrapper are **not** covered.

For an `env:NAME` login password, the CLI uses its own environment first, then the repo root's
`.env` when the variable is unset. An explicitly empty environment variable stays missing. The CLI
reads plain `NAME=value` lines literally (including spaces, quotes, `#` and `$` in the value),
without interpolation, shell evaluation or exporting anything; `export NAME=value` is not read.
The first assignment for a name wins; an empty value is missing. The file must be git-ignored
and untracked: add `/.env` to the repo root's `.gitignore`, and if already tracked run
`git rm --cached -- .env`. `access check` refuses an unsafe existing `.env`
for an Access note naming an `env:` source. Login also checks immediately before reading it;
an environment value needs no `.env`. The password is never printed by the CLI. Password `file:`
sources keep their existing behaviour.

**Passwords a Tester types.** `tester do … fill-password` types the login password of a Role. How it is
hidden from then on, in that Execution, depends on its length:

| Characters | What happens |
|---|---|
| fewer than 4 | it is not typed (`password_too_short`): give the account a longer password |
| 4 to 7 | it is masked where it stands as a whole word. `test` is masked in `pw=test` and `pw%3Dtest`, and `testing` stays |
| 8 or more | it is masked anywhere |

A short password that is an ordinary word makes pages harder to read, and one joined to other text
(`test1`) can show, so use 8 or more characters for test accounts. `guard.json` notes the Role whose
password was typed, never the password or its length. If the password can't be read again later, the
`tester` commands and `execute record` refuse (`password_unavailable`) until it can. So do
`execute release` and `execute ingest` when an open Execution has a report that nobody recorded. If you
change it during an Execution, only the new one is masked from then on.

A **Header credential** uses `header_via`, `identifiers.header` (an HTTP header name), and
optionally `identifiers.scheme` (one HTTP token, such as `Bearer`). The keys name metadata and a
source, never a credential value. `header_via: auth:KEY` reads the key from the Auth file
`.qa/auth`, which must be git-ignored and untracked as `.env` must; `header_via: env:NAME` uses the
same environment-first, literal `.env` resolver and Git protection described above. A note must cover
its origin: execution selects accounts at `url:<origin>/`, so a note matching only `/api/` is never
selected. `cookie`, `host` and `proxy-authorization` cannot be the configured header.

A note with `header_via` and no `via` opens a **header-only session**: no browser, navigation or
landing check. Only `tester request` is available; `tester do` refuses `header_only_session`.
The CLI sends requests with Node's `fetch` (`redirect: "manual"`), after the ordinary grammar and
allowed-origin checks, with a 30-second timeout. It reads the session's own note and the Run's
pinned knowledge root, so a Tester's `--root` cannot select a different source. The configured header
name is also forbidden in Tester-supplied headers, case-insensitively. When `tester request` targets
a configured sibling target origin (`guard.allowed_origins`), it sends plain Node `fetch` without
forwarding primary-origin `header_via` credentials or browser cookies, attaching only an explicitly
matching sibling Access note's `header_via` when present. A matching note without `header_via` adds
nothing, so the request goes out with no credential.

**Without a browser, only `header_via` signs a Role in.** With `--mode api`, or a Target whose
`target_modes` is `api`, a password or a saved login state can't be used. `execute plan` goes on, warns
`api_login_missing` and lists those Access notes. A request that needs the login is refused with cause
`api_login_missing`, and nothing is sent; `--auth absent` works. Add `header_via` to the note with
`/qa-access`, or run the Cases with `--mode browser`.

What the login does not cover:

- With a browser login, `tester request` sends the browser's cookies, and only on the Target's own origin.
  A token that the application keeps in `localStorage` or `sessionStorage` is not picked up, so an API that
  needs it answers `401`. Give the note a `header_via` for it.
- The CLI never renews a `header_via` token. Once it expires, requests answer `401` with
  `auth_rejected: true`, until you put a new one in its source.
- **A token that a login endpoint returns is visible.** When a Test Case has the Tester call one, a token
  in the response body that is not a JWT is shown to the Tester and saved under `responses/`. Use a
  disposable test account, above all when its tokens never expire.

A shared note with both `via` and `header_via` keeps its browser login and adds the header only
to `tester request`. Browser and shared sessions still require `playwright-cli`.

On every `tester` call and during `execute ingest`, loaded credentials from `.qa/auth` and Access
notes (`via`, `header_via`, `expired_via`, with typed passwords and `>= 8`-character secrets expanded across raw,
JSON-escaped, URL-encoded, bare Base64, `secret:` Base64, `Base64(user:secret)` when combined
length `>= 8`, and `${scheme} ${secret}` when `secret.length >= 4` and trimmed length `>= 8`),
unconditional HTTP auth headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`,
and configured `header_via` header names), and the shared 7-pattern floor (PEM private keys, JWTs,
URLs carrying `user:pass@`, AWS access keys, GitHub classic and fine-grained tokens, and Slack
tokens) are scrubbed in Node as `<redacted>` across CLI output, saved responses, `.playwright-cli/`
text snapshots, `guard.json` traces, `tester.report.md`, and the Execution record. Unconfigured
opaque non-JWT tokens returned inside JSON response bodies are out of scope. A default
credential-bearing request's 401 sets `auth_rejected: true` on the output and trace for
information; it neither stops the Execution nor pauses its note or decides a result.

**Credential variants.** A step may request `--auth absent`, `--auth invalid` or `--auth expired`.
Each suppresses session cookies; `absent` omits the Header credential, `invalid` sends a fresh
ephemeral random token scrubbed in-memory for that request, and `expired` uses the note's
`expired_via: env:NAME` (or `auth:KEY`) source. Expired values are loaded into the same in-memory
`<redacted>` scrubber as real credentials. Invalid and expired variants need a Header credential;
an expired variant also needs a resolving expired source. Refusals are Blocked `step`; wrong-role
cases use Role notes. A variant response's **`Set-Cookie` can still
change the shared browser session**, even though the outgoing call suppressed its cookies.

**Application data confidentiality is not guaranteed.** Tool results, artifact Reads and briefs
expose project and application data to the session, under the engineer's own host configuration
and provider terms. Choose targets and data accordingly.

### Scrubbed surfaces

What the CLI `tester` wrapper and ingest scrub with `<redacted>` and `stripUrlQueries`:

- **Command output** (`tester do`): the kept `### Result`, `Page`, `Snapshot`, `Modal state` and
  `Error` blocks (plus `stderr`), with typed text masked as `<typed>` (echoed code is dropped),
  unconditional auth-header values, expanded loaded credentials, and the shared 7-pattern floor
  redacted as `<redacted>`, and URL queries and fragments stripped.
- **HTTP request responses** (`tester request` and `probe request`): JSON/text bodies, response
  headers, and error lines scrubbed in Node as `<redacted>`. Every response header is shown, up to a
  size cap that says how many were left out. These keep their name and show only `<redacted>`: auth
  and cookie headers, configured `header_via` headers, and names with a word such as `token`,
  `secret`, `session`, `api-key` or `csrf`. `WWW-Authenticate` stays visible. A token in a header with
  an ordinary name can show, as it can in a body. `Authorization`, `Proxy-Authorization`, `Cookie`,
  `Set-Cookie`, and configured `header_via` headers are unconditionally redacted in payloads and
  refused alongside `Host` on `--header`. A `location` header on an allowed origin keeps its URL with
  query and fragment stripped; an off-allowed-origin `location` is reduced to `to.origin`.
- **Playwright snapshots** (`executions/<id>/.playwright-cli/`): non-symlink regular text files are
  scrubbed unconditionally (`scrubSnapshots`) after every browser open, action, and close.
- **Saved responses** (`executions/<id>/responses/<n>.json`): the whole response is scrubbed before
  the file is written.
- **The guard trace** (`executions/<id>/guard.json`, `log`): typed text masked as `<typed>`, page
  URLs and `goto` arguments stripped of query strings and fragments, and off-origin URLs reduced to
  their origin.
- **Tester reports and Execution records** (`tester report` and `execute ingest`): `tester report`
  checks the format, masks each credential as `<redacted>`, strips URL queries/fragments, and writes
  `tester.report.md` atomically. The result is kept, and the answer says how many credentials were
  masked (`redacted: true`, `redacted_count`). `execute record` and `execute ingest` mask the texts
  again before they save them.

In all of these, header masking also covers header lists inside JSON text: an object, `[name, value]`
pairs and `{name, value}` entries, on one line or several, and JSON inside a JSON string. Outside a
header list, only auth and cookie headers, configured `header_via` headers and names spelled like a
header (`X-Auth-Token`) are masked, so a JSON field named `token` still shows.

### Text that is refused, not scrubbed

Two kinds of text are refused when they hold a credential, because an engineer approves them as they
are: a line added to a Rule or Test Case, and text for the tracker (`publish validate`). The refusal
names the place and never repeats the credential. Write a placeholder such as `<token>` instead.
`publish validate` also refuses when a credential the project configured can't be loaded, since it
can't look for a value it doesn't know. A password written in a sentence, which no Access note names,
can't be recognised.

### Raw artifacts outside the promise

Playwright text snapshots under `executions/<id>/.playwright-cli/` are scrubbed unconditionally by
`scrubSnapshots`, whereas screenshots, binary files, raw browser profiles under `profiles/`, and
unconfigured opaque non-JWT tokens in JSON response bodies remain outside the scrubbing promise.
Adversarial subagent reads bypassing the CLI wrapper are also out of scope
([SECURITY.md](../SECURITY.md)).

### Storage and lifecycle

A Run's directory lives in the OS temp dir: `execute plan` makes one and prints its absolute path as
`run_dir`. A probe makes a smaller one, printed as `dir`. Nothing deletes a run dir automatically, and
ordinary artifacts survive ingest; deleting it is the engineer's job. One row per store:

| Store | What it holds | Normal retention | Retry or reset | Left by a crash |
|---|---|---|---|---|
| `<run>/run.json` | the Run's whole state: what was planned (cases and their text, the team conventions Testers get, both with secrets masked, priorities, risk tiers, inclusion sources, Roles, target, caps), how each Automation will be run and its result, and each Execution's state, times and result, also of one whose Test Case went back in the queue | kept | replaced whole on each change, never deleted | remains, as it was before or after the change that was cut off |
| `<run>/run.lock`, `<run>/executions/<id>/guard.lock` | the process that is changing the Run or the Execution | deleted when the change is saved | never taken from a process that is still running, whatever its age | remains, and the next command goes past it. If a command says another one is still working and none is, delete the file it names |
| `<run>/work.lock`, `<run>/work.lock.test` | the `execute run` or `execute ingest` that works on the Run, and the process that watches its test | deleted when it ends | as `run.lock` | remains, and the next command goes past it |
| `<run>/automation/<n>/<start>/` | the files of one start of an Automation's test: its report, output files, and the report that was in the checkout before | kept | a new start gets a new folder | remains, and is never read again |
| `qa-skills-build.lock` and `qa-skills-build.lock.test` in the folder git keeps for the worktree (`.git`, or `.git/worktrees/<name>` in the main checkout) | the Gradle or Maven test run that works in the checkout. When that folder can't be written, as in some sandboxes, the file is `<tmpdir>/qa-skills-build-<id>.lock`, which commands with another temp folder don't see | deleted when it ends | as `run.lock` | remains, never shown by `git status`, and the next command goes past it. Such files can be deleted while no test runs |
| `<run>/task-plan.md` | Task Execution Plan markdown snapshot written when `execute plan --task <task-id>` runs | kept | never deleted | remains |
| `<run>/executions/<id>/auth/request-<uuid>.js` | the script that sends one `header_via` request from the browser, with the credential in it (POSIX `0o700`/`0o600`; OS defaults on Windows) | deleted when its request ends | a new request gets a new file | removed by the Tester's next `tester request`, or when the Execution ends; otherwise remains |
| `<run>/executions/<id>/brief.md` | the brief of this Execution's Tester, made from what `execute plan` stored, scrubbed | kept | removed with the directory | remains |
| `<run>/executions/<id>/report-draft.md` | the Tester's report before `tester report` checks and scrubs it | kept | removed with the directory | remains |
| `<run>/executions/<id>/guard.json` | what the Tester did: each command and how it ended, the actions used, a stop, the sessions, and whether the Execution is closed to its Tester. `execute record`, `execute release` and `execute ingest` read it to check the report | kept | removed with the directory | remains |
| `<run>/executions/<id>/tester.report.md` | the Tester's scrubbed and validated report (written atomically by `tester report`) | kept | removed with the directory | remains |
| `<run>/executions/<id>/responses/<n>.json` | saved HTTP responses, scrubbed before saving | kept | removed with the directory | remains |
| `<run>/executions/<id>/.playwright-cli/` | the files `playwright-cli` writes: non-binary text snapshots are scrubbed unconditionally (`scrubSnapshots`); screenshots, binary files, and traces stay unscrubbed | kept | removed with the directory | remains |
| `<run>/executions/<id>/profiles/<session>/` | a browser session's Chromium profile, with its cookies and Local Storage, a Role's signed-in session among them | removed once its session is closed or on ingest | removed with the directory | remains |
| `<run>/executions/<id>/` (whole) | an Execution's working directory | kept | never deleted by a command | remains |
| `<repo>/.qa/executions/<run-id>.md` | the Execution record (below) | written once by `execute ingest` (`absent: true`), never rewritten | never deleted | absent, or already written: a re-run refuses rather than rewriting |
| `<repo>/.qa/bugs/<bg_8>.md` | one Bug draft per failed case or `W-xx [resolved:defect]` audit finding, scrubbed; a published draft keeps `status: "published"` and `tracker_key` | committed by the engineer, beside the knowledge; published drafts are history | `bug discard` deletes a draft, never a published one | absent until `bug draft` writes it; an interrupted turn leaves no placeholder |
| `<repo>/.qa/tracker/<feature>.json` | sharded tracker sidecar mapping `tc_<8>` to `tracker_key`, `former_keys`, and `published_digest` | updated by `sync apply` and `publish apply` | kept | unchanged until `apply` |
| engineer's `login_state` files | the saved states Access notes name | owned by the engineer; never copied or deleted by a Run | never | never |
| `<tmpdir>/qa-skills/` | zero-JS strict-CSP HTML snapshots written by `show --html`, `next summary --html`, `audit view`, and `plan view`; read-only Task Execution Plans under `task-plans/` (`execute task-plan`); and Run working directories under `runs/` (`execute plan`) | replaced on demand or kept until cleaned up | not touched unless re-run | remains until the OS clears it |

### What the record holds

`execute ingest` writes one Execution record at `.qa/executions/<run-id>.md`,
outside the knowledge layer. It is **uncommitted**: v2 commands follow universal `noGitCommit`
and never stage or commit files automatically.
Review the record before committing it. It carries prose only: it does not copy the Run's files, so
the browser's raw artifacts and the log of the Tester's commands stay in the temp run dir.

Fields without a value can be missing. This is all a record can hold:

| Part | Fields |
|---|---|
| Run | `run_id`, `commit_sha`, `finished_at`, `target`, `mode`, `dirty`, `plan_id`, `task_id`, `local_override`, `target_port`, `source_commits`, `source_branches`, `source_uncommitted`, `run_name` |
| Automation | `status`, `finished_at`, `diagnostics`, `rows`, `rows_not_reported` |
| Row of an Automation | `name`, `status`, `diagnostics` |
| Test Case | `status`, `finished_at`, `case_digest`, `actions`, `note_key`, `expected`, `seen`, `actual`, `evidence`, `routes`, `rows` |
| Mock of a Test Case | `pattern`, `status`, `named` |
| Row of a Test Case | `name`, `status`, `note_key`, `expected`, `seen`, `actual` |

| Result of | Statuses |
|---|---|
| Automation | `passed`, `failed`, `skipped`, `flaky`, `blocked`, `incomplete` |
| Test Case | `passed`, `failed`, `blocked`, `incomplete`, `skipped` |

A Test Case's result comes from its Tester's report and from the log of its commands. No one types it in:

- `expected` is the paragraph of the Expected result that did not hold, `seen` what the Tester saw,
  `evidence` its facts, and `actual` why the case is blocked. A case with rows has these texts in its rows.
- `actions` counts the Tester's commands that worked. Setting up or clearing a mock is not counted, nor is a
  command that was refused or failed. A request counts whatever status the application answered with.
- `routes` lists the responses the Tester mocked: see
  [Mocking in manual Execution](#mocking-in-manual-execution). An empty list means that there were none.
- `passed` and `failed` need at least one such command. When the CLI stopped the Execution (its actions were
  used up, the browser left the target, access was lost, or the connection was), the case and all its rows are
  `blocked` with that reason, whatever the report says.
- Each text of a report has at most 2,000 characters.
- `case_digest` identifies the text of the Test Case when the Run was planned. It covers the whole case in its
  file except `priority` and `automation`, and no other text, such as its Rules or the Conventions.

A manual pass is release proof only for the text that was run. `/qa-plan` compares its `case_digest` with the
case at the released commit, and rejects the pass with `case_digest_differs` when the case was edited or never
committed, and with `case_digest_missing` when the record has no digest. For a case with rows, every record
that gives a row must match. To fix it, commit the text you want to release and run the whole case again, by
its ID: `--rerun` keeps a pass. A rejected pass also clears no earlier failure. Failed and blocked results and
the results of linked tests need no digest.

Records made by version 0.18.0 or older have no `case_digest`, `actions`, `expected`, `evidence` or `routes`. They read as
before, without saying whether anything was mocked, but their manual passes are no release proof. An older version of
qa-skills can't read a record that has them: `execute proof` refuses it and `/qa-next` leaves it out. So
everyone who works on one repository needs the same version.

### Interrupted runs

Recovery from a stopped or interrupted Run is an explicit engineer action, and returns the Run to
a recordable end state:

1. Run `execute status --dir <run-dir>`. It changes nothing. For each Execution it shows the state,
   when it started, the Tester's last command, whether a valid report exists, and the Access notes
   it holds.
2. Let the running Testers finish, or stop them.
3. Run `execute ingest --dir <run-dir>` once on the same run dir. If it refuses with `execution_busy`, a
   Tester's command is still running: let it finish or stop it, then run it again.

If `execute plan` itself was cut off, plan again. If `execute run` was cut off, run it again. Finished tests
keep their results and never run again. The one that was running starts again, once the old one has ended,
which can take a few seconds. If it is cut off a second time, the next call records it as Blocked with
"Interrupted twice" and goes on with the next one. `execute plan --rerun <execution-path>` takes it again. A
test that needs longer than your host lets a command run is cut off each time: run `execute run` in the
background, or in your own terminal. A run dir made by an older version can't be
continued either: every command that reads it says to plan again.

At ingest, each Execution that was still open gets its result:

- With a valid report, the one its report and commands give, as `execute record` would.
- Without one, `blocked` if any of its commands may have reached the application. `execute ingest` counts
  these and names their Test Cases in `acted_without_report`.
- Without one, `incomplete` if none did. An Execution that never started is `incomplete` too.

Test Cases blocked at planning are recorded with their reason, and Automations without a result as
`incomplete`. A result that is `incomplete` proves nothing and hides no earlier one. Before that, ingest
removes the request scripts a crash left and closes every session the Run knows of. Close any other
browser yourself. Nothing is rolled back: the application keeps whatever was done. The record is written
once; a second ingest refuses rather than rewriting it. `qa.mjs codefix brief --run <dir>` and
`qa.mjs bug draft --run <dir> --case <tc_8>` can then read the run dir, or the record with
`--execution <path>`.

### Release a stuck Execution

`execute release <execution-id> --dir <run-dir>` ends one Execution and leaves the rest of the Run as it is.
The accounts it held are free for the next one, and its Tester can't act any more: each of its commands, a
report included, is refused with `execution_closed`. The result is the one `execute ingest` would give:

- With a valid report, the one its report and commands give.
- Without one, `blocked` if the Tester may have acted. Nobody listed what it created, so
  [look for it in the application](#entities-left-in-the-application).
- Without one, `incomplete` if it never acted. An earlier result stands.

If a command of the Tester is running, the release waits for it, up to 70 seconds. Then it refuses with
`execution_busy`, names the process and changes nothing. If that process hangs, stop it and release again. A
command whose process is dead holds nothing up. A release that was cut off can simply be repeated.

`--requeue` puts the Test Case back in the queue instead, in its old place and as an Execution with a new
id. It works until the Run is ingested, also for an Execution that has its result already. It is refused when
the Tester acted, or may have, because a second one could repeat a change in the application. Then ingest the
Run and use `execute plan --rerun`. The first Execution keeps its folder and shows as `requeued` in
`execute status`. The record holds one result for each Test Case, that of the last Execution. Nothing goes
back in the queue on its own: `/qa-execute` does it only when you ask.

### Interrupted `.qa/` writes

If a command is killed while it writes `.qa/` files, the next `qa.mjs` command repairs it before it does
anything else, even a command that only reads. A write that had not finished is put back as it was, so run
the command that was killed again. A write that had finished only has its temporary files removed. The
output says what was repaired in `recovery`. Files written by `/qa-init` next to `.qa/`, `AGENTS.md` and
`CLAUDE.md`, are covered too. Changes to `.gitignore` and to test code are not.

- **You edited one of the files since:** every command refuses with `qa_write_interrupted_edited`, names
  the file and changes nothing. Move your version somewhere else, run the command again, then put your
  changes back.
- **Another command is still writing:** the command waits up to 5 seconds, then refuses with
  `qa_write_in_progress`. This is about one `.qa/` folder: other worktrees are not affected. A write
  started in another container or sandbox can't be checked, so its repair waits until it is 30 seconds
  old. On Windows, if the process named in the refusal isn't a `qa.mjs` command, restart the computer: its
  number was reused.
- **The repair can't be made:** the command refuses with `qa_write_repair_failed` and the reason, for
  example a read-only `.qa/` folder.
- **Files from an older version:** earlier versions left `.qa-init-aside` and `.tmp` files with nothing to
  explain them. They are listed in `leftover_files` and left alone. A `.qa-init-aside` file is the earlier
  version of the file it is named after. When that file is missing (`missing: true`), rename it back. A
  leftover beside a file also blocks the next write to that file until you remove it.

After a crash, run any `qa.mjs` command before you commit: until then `.qa/` holds the temporary files
and `.qa-write-journal`, and `git add .qa` would add them.

### Entities left in the application

Everything the Tester creates in the application stays in it. Nothing is torn down: `execute ingest` and
`probe close` close sessions but delete no application data, and cleaning up what a Tester leaves behind is
the engineer's job.

The Tester is told to list what it created in its report's Evidence, which the record keeps as `evidence`. It
also puts a tag that starts with `qa-<run-id>` and ends with the Execution's id, such as
`qa-<run-id>-ex_2`, in a name, title or description that the Test Case leaves open, so you can search the
application for what the list misses.

A Test Case named in `acted_without_report` has no such list: search the application for the tag.

### Mocking in manual Execution

When a Test Case's plain precondition or step prose, or `.qa/conventions.md` (`## Test Data & Execution`),
states a server, network or data-return condition, the Tester mocks it with declarative `route` and
`unroute` commands. Mocking is strictly scoped: only a condition the case or team conventions state
may be mocked, and never to get past an unexpected failure (an unexpected server error is what the
Tester reports). If a case asks for a condition but neither the case nor `.qa/conventions.md` names
an endpoint pattern, the Execution ends Blocked `precondition`.

The wrapper enforces hard limits on what may be routed:
- **Reach:** a path resolves onto the Run's target origin (`guard.origin`). A full URL may also name
  the origin of another target configured in `.qa/project.md` (`guard.allowed_origins`), such as a
  UI target's API served from its own origin; `execute plan` freezes those origins into the Run.
  `goto` stays on `guard.origin`; `tester request` is allowed on `guard.origin` and
  `guard.allowed_origins` (sending session `header_via` and browser cookies only on `guard.origin`,
  and plain `fetch` or a matching sibling Access note's `header_via` on sibling origins).
- **Refused outright:** header flags (`--header` and `--remove-header` are refused because they rewrite
  outgoing request headers), patterns on other origins or schemes than those above, host globs or
  cross-origin wildcards (`**/*`), URL credentials, dot path segments, and bodies over 64 KB
  (65,536 UTF-8 bytes). A route with neither a status nor a body is also refused.
- **Before the first page:** while a session's first commands are `route` or `unroute`, its browser
  stays blank and nothing asks the target for a page. The first other command loads the page, with
  the mocks in place, and checks the saved login.
- **Cap accounting:** every `route` and `unroute` call, whether admitted or refused, counts toward
  the per-Execution action cap.
- **The record:** every mock that was set is in the Execution record's `routes` list, in the order it was
  first set: its `pattern` as a whole address, its `status` (200 when the Tester gave only a body), and
  `named`. One that `unroute` cleared again, or that no request met, is listed too. A refused or failed
  `route` is not. Address queries are cut, secrets are masked, and a body is never recorded. With "Repeat
  for" rows the list is for the whole case. `/qa-next` and Bug drafts also say what was mocked.
- **Named or not:** `named` is `true` when the pattern's path, up to its first wildcard, stands as a whole
  path in the Test Case or in the Conventions the Tester got, as they were when the Run was planned.

  | The text has | Named | Not named |
  |---|---|---|
  | `/api/loans` | `/api/loans`, `/api/loans/*`, `/api/loans?page=2` | `/api/loan`, `/api/lo*`, `/api/**`, `/**` |
  | `/api/loans/{id}` or `/api/loans/*` | `/api/loans/*` | `/api/loans`, `/api/loans/42` |

  Capital letters and percent-encoding must match. A slash at the end makes no difference, and a bare `/`
  names nothing. A whole address in the text names the endpoint on that origin only. An endpoint that is
  hidden because it holds a secret is not named.
- **Release proof:** a mocked pass counts for `verified_skip` only when every mock was named. One that wasn't
  rejects the whole case with `mock_not_named`, and the rejected pass clears no earlier failure. To fix it,
  write the endpoint's path in the Test Case or the Conventions, commit it, and run the whole case again by
  its ID: `--rerun` keeps a pass. A linked case is proved by its test, whatever a Tester mocked beside it.
- **Lifetime:** routes end with the sessions, which close when the Tester's report is accepted or, without
  one, when the Execution ends. One Role's routes never affect another Role's session.
- **Evidence:** a mocked Passed is evidence about the stated condition: because the case or team
  conventions stated the condition, the mock is the precondition rather than a substitute for the
  target, proving how the UI handles that condition.

## Non-production use

The supported use of `/qa-execute` is **non-production targets with test accounts**. That is
stated as the supported use, not enforced on any target. Say plainly what the cooperative CLI
wrapper guardrails do not do: permitted actions mutate application data; nothing enforces that a
target is non-production, and there is no network-egress control. Origin checks run before explicit
navigation and requests; navigation triggered by an action is checked only after it happens, so it
cannot be prevented. Destructive-action limits are brief instructions in case prose and team
conventions, never enforcement. Adversarial subagent bypass of the CLI wrapper is out of scope
([SECURITY.md](../SECURITY.md)).
