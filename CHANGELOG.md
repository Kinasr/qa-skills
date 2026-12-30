# Changelog

## Unreleased

## [0.19.0] - 2026-12-30

### Upgrading from 0.18.0

- **Finish open Runs first.** Run `execute ingest` on them with 0.18.0. This version refuses a run directory made by an older one, and you plan again.
- **Update everyone who works on a repository together.** 0.18.0 can't read an Execution record that has the new fields, which every manual result has, on any `schema_version`: `execute proof` refuses it and `/qa-next` leaves it out.
- **Run manual cases again before you use them as release proof.** Manual passes recorded by 0.18.0 or older are rejected with `case_digest_missing`.
- **Check your Rules.** Run `qa.mjs graph lint`: a Rule with more than one statement paragraph is now a blocking error, `statement_multiple`.
- **Check `.qa/project.md`.** An execution setting that can't be used, such as `concurrency_cap: 0`, is now refused. Without `concurrency_cap`, `/qa-execute` runs one Tester at a time instead of four. A linked test is stopped after 10 minutes unless `timeout_minutes` under `test_runner` says otherwise.
- **Update scripts that call the CLI.** `execute plan` runs no tests any more: call `execute run --dir <run-dir>` after it. `execute record` takes `<execution-id> --dir <run-dir>` and no `--input`. `design write` refuses undeclared changes to existing cases, `audit settle` refuses edits to Rules its `settlements` don't name, and `sync apply` refuses a new link to a key that isn't in the test code.
- **Moving to `schema_version: 11` is optional.** Projects on 9 and 10 keep working. Once the whole team has updated, run `qa.mjs init migrate` (`docs/cli.md`, "Upgrading `.qa/` to `schema_version: 11`"). 0.18.0 refuses a version 11 project.
- **Windows is untested in this release.** There is no Windows runner: the full suite last passed there on 2026-12-06, before most of these changes.

### Added

- `.qa/` `schema_version: 11`. New projects start at it; a version 9 or 10 project keeps working as before, `priority` writes included on 10. A plugin version older than this one refuses a version 11 project, so the whole team updates the plugin before a project moves.
- `qa.mjs init migrate`, which moves a version 9 or 10 project to 11. It checks the project before and after, changes only `schema_version`, leaves the project as it was when a check fails, and stages and commits nothing. `/qa-init` offers it, and `docs/cli.md` has a prompt to give an agent.
- `automation: never` on a Test Case (version 11), for a case that stays manual. `/qa-next` counts these apart from the unautomated cases, `/qa-codegen` skips them, every command that links a test refuses them, release plans run them by hand, and the warning about unautomated P0 cases doesn't suggest automating them. Changing it voids no release proof and marks no case as changed for publishing.
- "Repeat for" tables: a `**Repeat for.**` table in a Test Case repeats its steps for each row. On a version 11 project the table is checked (row names, the columns the steps point to, named outcomes and the Rules a row checks); on 9 and 10 it stays plain text.
- Each "Repeat for" row is now run and counted on its own, on a version 11 project. `/qa-execute` resolves each row's Role, and a row with no login is blocked (`no login for <Role>`) while the others run. A failed or blocked row doesn't stop the rest, the action limit allows for every row, and a case passes only when every row passed. Records and proof files hold one result for each row, keyed by the row's name. Files without rows are read as before.
- Summaries say how many rows passed and name the failed and blocked rows with their Rules, in `/qa-execute`, `/qa-next`, the published run summary and bug drafts. A failed case without a table that verifies several Rules names them.
- A release is held only for the Rules of a failed or blocked row: the row's `Rule` cell, or every Rule in `verifies` without one. A table row with no result is never a pass, and `qa.mjs plan` warns about a proof that names a row the table doesn't have.
- `qa.mjs execute plan --rerun <execution-path>...` runs only the failed or blocked rows of an earlier run again. The newest result of each row counts, on the same commit only.
- One parameterised test covers a whole table: `/qa-codegen` names each run after its row, and results are matched by exact name on Playwright, Gradle, Maven and agent-assisted stacks, where a results file or `--proof` file names the row in `row`. A test that names no rows gives the case one result, marked "rows not reported"; a row it leaves out is blocked. `codefix verify` keeps a repair only when every row passes. The JUnit 5 reporter in the test command reference writes `row`: update a reporter copied from it before.
- Block-level patch operations across v2 `.qa/` write commands (`upsert_rules` and `retire` in `qa.mjs feature write` and `qa.mjs audit settle`; `upsert_cases` and dual-mode block-level `delete` in `qa.mjs design write`; `bind_automates` with `automates` or `add`/`remove` in `qa.mjs codegen write` and `qa.mjs sync apply`; and patch support in `qa.mjs impact run --proposed <file>`), preserving untouched Markdown blocks, YAML key order, UTF-8 BOM, and LF/CRLF line endings byte-for-byte while keeping whole-file `writes` and `feature_writes` backwards-compatible.
- Optional `expect_hashes` (`Record<string, string | null>`) optimistic concurrency protection in `writeQaV2` (via `computeContentHash` and `verifyExpectHashes`), verifying written/deleted targets both pre-flight and atomically inside `writeAll` Phase 2/3 and read-only `expect_hashes` keys pre-flight to fail closed with `concurrent_modification` before any write or delete commits.
- Guarded scenario deletion (`deletes`, `confirm_delete_active: true`, and `--confirm-delete-active`) in `qa.mjs design write`, refusing to delete Test Cases with active `automates:` bindings or open release plan references (`case_delete_active`) unless explicitly confirmed.
- Explicit `--allow-unsettled-rule-edits` opt-in on `qa.mjs audit settle` to allow Rule additions, modifications, or removals outside Rules referenced in `settlements`.
- `--summary-only`, `--limit <n>`, and `--offset <m>` pagination options on `qa.mjs design brief` and `qa.mjs impact run` to keep large-suite outputs bounded.
- Configurable positive-integer `p0_inflation_max_count` override in `.qa/project.md` (`schema-guard.mjs`, refusing invalid values with `schema_malformed`) and proportional `p0_baseline_inflated` scaling (`effectiveP0MaxCount`: `max(20, floor(total_cases * 0.05))`, keeping floor `20` up to `419` cases and scaling at `5%` from `420` cases upward, alongside the `> 25%` ratio cap in suites with `>= 20` cases) in `schema.mjs` / `graph-lint.mjs`.
- Optional content-addressed per-file parse cache (`v2/parse-cache.mjs`: `createParseCache`, `gitBlobSha1`) keyed by POSIX path and git blob SHA-1, shared per invocation across multi-graph loaders (`impact.mjs:prepareRun` and `plan.mjs:evaluateLivePlan`) while remaining opt-in on `loadWorkingGraph` (amending `ADR-0080`), plus 10,000–20,000 case scale tests and benchmarks in `tests/v2/bench.test.mjs` and parameterized `tests/v2/fixtures/gen-qa.mjs`.
- `--mode <browser|api>` on `qa.mjs probe open` (default `browser`, reported as `session_mode`). `--mode api` opens an HTTP-only read-only session for `probe request` that needs no `playwright-cli`, sends no credential without `--role`, accepts Roles with `header_via` or `via: none` (refusing login-state-only and password-only Roles before any login), and refuses `probe do` with `header_only_session`. `/qa-probe` accepts the same `--mode`.
- `qa.mjs drift`, a read-only pull request check that uses no model: graph errors and broken automation bindings fail, affected cases with no verdict and changed code no active audit covers warn, and a configured check that can't run exits `1` even with `--warn-only`. It compares each repository from its merge base, and prints JSON plus Markdown with `--out <file>`.
- `qa.mjs drift branch --source-branch <name>`, which names the `.qa/` branch carrying the same tracker key as an application branch, and three optional `.qa/project.md` settings: `qa_default_branch`, `qa_default_branch_pattern` and a pattern for the tracker keys in branch names (`docs/drift-check.md`). `/qa-init` offers the two branch settings when `.qa/` has its own repository.
- `qa.mjs drift` lists the Rules and cases that active and archived audits connect to the changed application code as possibly affected, naming the files and task IDs behind each. These never change the exit code.
- `qa.mjs drift` lists the Rule links that differ from the merge base (`verifies`, `requires`, `observed_via` and `depends_on`) with each Rule's title, and renamed Rules with their old and new titles. It also shows a Rule's title wherever it names one. The list is for information and never changes the result.
- `docs/drift-check.md`, with two GitHub Actions files to copy: one for a `.qa/` repository or a monorepo, one for a separate application repository. Neither has been proven in a live workflow yet.
- `qa.mjs adopt`, which brings existing Playwright and Kotlin JUnit 5 tests into `.qa/`. `adopt brief <feature>` lists the tests that have no Automation key, 25 at a time, beside the Feature's Rules and cases. `adopt write` takes one confirmed batch of new Rules, new cases and up to 25 tests to link, adds each test's key, and writes everything or nothing. On these two stacks the key is the only change to a test file.
- `/qa-adopt <feature> [<test files>]`, for teams that already have automated tests. It proposes the Rules and Test Cases the tests imply in one table, at most 25 tests at a time, and after one confirmation writes them and links the tests through `qa.mjs adopt`. It never changes an existing Rule, doesn't run the tests on Playwright and Kotlin, and hasn't been proven on a real project's suite yet.
- `/qa-adopt <feature> <source>` brings existing manual cases into `.qa/` from an export file or a tracker query, on any test stack or none. The agent reads the source, shows how it read it with one example, and proposes Rules and Test Cases for at most 25 source cases at a time. After one confirmation `qa.mjs adopt write` saves the Rules, cases and source IDs together or not at all. An ID in the tracker the project publishes to becomes the case's tracker key, so `/qa-publish` updates the original after a later change instead of creating a copy; any other ID stays in the case text on a `**Source.**` line. Cases with no clear expected result, that contradict a Rule or that are marked obsolete are left out. `adopt brief <feature> --manual` lists the IDs already recorded, so the next batch skips them. The counts and the column reading are the agent's, a secret in the steps may be missed, attachments and images are not copied, and a manual case proves nothing until it is run. Tried once on a small CSV of made-up cases; no real export or live tracker yet.
- `/qa-adopt` and `qa.mjs adopt` also work on agent-assisted stacks. `adopt brief` lists every text file in the test folders for the agent to account for, and `adopt write` takes the agent's exact edits, which may only add text: whole lines, or a key within a line, with one new key for each test. Each test then runs once through the project's own command: one that passes or fails is linked, and one that is skipped, blocked or gives no result is not. A refusal or a failed write leaves the files as they were. Added lines that hold no key, and existing lines a key was added to, are returned for review. The tool can't check that every test was found, that an added line doesn't disable a test, or that a test really checks its case. `/qa-init` suggests `/qa-adopt` when it sees existing tests on such a stack. Tried once on a small Java sample project; no real project yet.
- `unkeyed_tests` in `qa.mjs next summary` and `qa.mjs init state`: how many tests carry no Automation key, or `null` when the test code or its keys can't be read. The `/qa-next --html` snapshot shows it too.

- Agent-assisted test stacks: when `.qa/project.md` names a `stack` no adapter reads and its `module_paths`, `qa.mjs drift` and `qa.mjs sync brief` find Automation keys by searching the test files as text. `drift` fails when a bound key is in no test file, warns when a key is repeated or unclaimed, and can now pass on these stacks. A key in a comment counts as present, and tests without a key can't be reported. `/qa-init` explains the level when it finds such a stack.
- `/qa-execute` runs bound tests on agent-assisted stacks through the project's own command: `test_runner: {tool: command, command: ["mvn", "-q", "test", "-Dgroups={key}"]}`. A reporter in the test project writes each key's result to the file named in `QA_RESULTS_FILE`, and that file decides, not the exit code: no entry means blocked, and a skipped test is never a pass. A clean run is release proof. `/qa-init` proposes the command and offers to add the reporter, with a JUnit 5 example that also writes a `--proof` file in CI.
- `/qa-codegen` and `/qa-codefix` work on agent-assisted stacks. The agent decides how a test is written and carries its key. `qa.mjs codegen write` adds a link only when the key is in the test files and its test passes through the project's own command, and `qa.mjs codefix verify` keeps a repair only when the tests it was given pass; both otherwise undo their edits. An edit is refused when it leaves `module_paths`, adds a credential, removes a key, repeats a key, or touches a file that isn't UTF-8. Weakened assertions, skipped tests and changed names or structure can't be checked there, so both skills say so and ask for a review of the diff. `/qa-execute` suggests `/qa-codefix` on these stacks again. The edit checks on Playwright and Kotlin are unchanged.
- Several ports per local Target, for engineers who run several copies of the app at once. List them under `target_ports` in `.qa/project.local.md`, such as `local-ui: 4200-4210` and `local-api: 8090-8100`, and choose one with `/qa-execute --port 4201`: the UI and the API move together, and the run can't reach another copy. `execute plan`, `codegen brief`, `adopt brief` and `access check` take `--port`, `codegen write`, `adopt write` and `codefix verify` take `port`, and `probe open` takes it from its URL. An undeclared port is refused with the declared ones, and without a port everything works as before.
- A note in `.qa/access.local.md` can cover several ports with a range in its prefix, such as `url:http://localhost:4200-4210/`.
- A run on another port records that port and which build was tested: the branch, commit and uncommitted changes of a checkout given with `--source <slug>=<path>`, or a name given with `--run-name <text>` when the branch isn't known. `/qa-execute` asks once, and you can skip it. Bug drafts, published run summaries and `/qa-next` show it, never the port or host. Such a run is never release proof, and `--rerun` and `/qa-codefix` return to its port.
- `/qa-design` has a short guide to state changes, repeated requests, simultaneous actions and permission matrices, which it reads when a Feature's Rules involve one. `/qa-publish` adds Tags to a Test Case's tracker item from the tagging rules under `## General` in `.qa/conventions.md`: it shows them for approval, never removes one already there, and adds none without a rule. A new project's `conventions.md` holds a commented example.
- `/qa-show <feature>` shows a large Feature one page at a time and gives the command for the next page. `qa.mjs show` accepts `--limit` and `--offset`.
- Search (`ask` and `graph search`) also finds words inside a Test Case's text. A match there never ranks above the same match in an ID, title, statement or elaboration.
- `graph lookup` and `graph build` return a Test Case's text.
- If a command is killed while it writes `.qa/` files, the next `qa.mjs` command puts the files back, or cleans up if the write had finished, and says so in `recovery`. It refuses and names the file if you edited one since.
- Commands list temporary files that an older version left in `.qa/`, in `leftover_files`.
- `probe do` lists the method and path of each request the read-only guard blocked, so an empty page is not mistaken for a defect.
- `execute status --dir <run-dir>` shows each Execution's state, start time, last command, whether its report is valid, and the Access notes it holds. It changes nothing.
- A test that never ends is stopped after 10 minutes, with the processes in its group, and is blocked and not tried again. Change the limit with `timeout_minutes` under `test_runner`. It applies to every runner, and in `/qa-execute`, `/qa-codegen`, `/qa-codefix` and `/qa-adopt`.
- Writing a Rule or Test Case is refused when an added line holds a credential. Use a placeholder such as `<token>`. Older files stay editable.
- `qa.mjs execute run --dir <run-dir>` runs a Run's linked tests one at a time and saves each result. After 5 minutes it starts no more and says how many are done and left; call it again to go on. It refuses when the repository is on another commit than the plan.
- `qa.mjs execute plan` names the Automation keys that no test in the code has.
- Testers can resize the page, scroll with the mouse wheel, drag one element onto another, and wait up to 5 seconds for a text.
- A Tester can mock a request before the first page loads. The browser stays blank until the first command that isn't `route` or `unroute`.
- `fill-password` refuses a password with fewer than 4 characters, because it can't be hidden.
- A Tester can upload the project's files from `.qa/fixtures/` and `.qa/fixtures/<feature>/`. Its brief lists them by name.
- The Tester's brief now holds every command and rule it needs: judging, preconditions and data, mocking, limits, uploads and blocked reasons.
- Execution records hold `actions`, `expected` and `evidence`. Versions up to 0.18.0 can't read such records.
- In a Test Case with rows, each row of the Tester's report has its own texts.
- `execute status` says in `working` whether `execute run` or `execute ingest` is at work on the Run.
- Each manual result in an Execution record has a `case_digest`, which identifies the Test Case text that was run.
- `execute release <execution-id> --dir <run-dir>` ends one stuck Execution and frees its accounts. A report the Tester already submitted is used. Without one, the case is blocked if the Tester may have acted, otherwise incomplete.
- `execute release --requeue` puts a Test Case back in the queue when its Tester never acted.
- The Execution record lists every response a Tester mocked under `routes`: the pattern, the status, and whether the Test Case or the Conventions named the endpoint. `/qa-next` and Bug drafts say it too.
- With a higher `concurrency_cap`, `/qa-execute` runs that many Testers at once where the host can. The plan says how many, and that locks protect accounts, not the application's data.
- `execute next` says why no Test Case can start: the limit is reached, every account needed is in use, or all have been started.

### Changed

- `qa.mjs sync apply` refuses a new link to an Automation key that isn't in the test code, on every stack, and writes nothing. When the test code can't be read, or `stack` and `module_paths` aren't set, it says why instead of accepting the key. Existing links, and removing one, are not affected.
- `/qa-next`, `/qa-init` and `/qa-sync` suggest `/qa-adopt` when tests carry no Automation key. `/qa-init` also proposes the test-code settings `/qa-adopt` needs when the repository already has tests.
- On a new project, `/qa-next` now names the first step: without `.qa/` it points to `/qa-init`, and with `.qa/` but no Rules it offers `/qa-audit`, `/qa-deep-dive` and `/qa-adopt` and ends with one of them. The `--html` snapshot shows the same first step, `qa.mjs next summary` reports the state as `no_rules`, and the README lists the skills by when you need them.
- `qa.mjs sync brief` says why the test code can't be read and how to fix it (`code_sync.unavailable`) when the stack's parser is missing. Its result and exit code are unchanged.
- Fewer confirmation stops: `/qa-audit` continues with a specification-only audit when no source repository is configured (saying code was not audited, and still asking when the request names a code change, an earlier single-repository audit exists, or the existing audit already expects or covers code), `/qa-impact` picks the base ref in a stated order and asks only when none applies, and `/qa-plan` creates a draft plan without confirmation when a release ID is given.
- `/qa-access` now recommends a dedicated account per engineer or pipeline on a shared Target (personal accounts in `.qa/access.local.md`), `/qa-execute` says before manual cases that account locks cover one Run only and reminds you about test-data cleanup after ingest, `/qa-init` names account allocation and cleanup or reset steps as `## Test Data & Execution` Conventions, and the support page's note on locks points to the same guidance.
- Bounded git tree reads (`git-tree-raw.mjs:readQaAtResult` filtering `.qa/` trees to `project.md` and `features/` graph `.md` paths and skipping `executions/`, `audits/`, `bugs/`, `plans/`, and other non-graph files) and bounded `1024`-byte frontmatter head-reads in `qa.mjs next summary`.
- Upgraded `qa.mjs graph search` and `qa.mjs ask` (`graph-search.mjs`) from `kind,id` ordering to two-pass BM25F ranking (`bm25,kind,id` ordering) weighted across `id`, `title`, `statement`, and `elaboration`.
- Enforced existing-case preservation (`modify` and `delete` declarations, refusing `case_modify_undeclared` and `case_delete_undeclared`), `As <Role>,` lead validation (`case_lead_invalid`), and `**Preconditions.**` / `**Steps.**` / `**Expected result.**` section validation (`case_sections_missing`) in `qa.mjs design write`, aggregating all preservation, prose/section, active-deletion, and graph/automation lint diagnostics into one `design_lint_failed` refusal.
- Fenced `qa.mjs audit settle` Rule edits strictly to Rules referenced in `settlements` by default (refusing `unsettled_rule_edit` unless `--allow-unsettled-rule-edits` is passed).
- Tightened top-level payload validation across `qa.mjs feature write`, `qa.mjs design write`, and `qa.mjs audit settle` (rejecting unknown top-level keys, and explicitly rejecting `deletes` in `audit settle` with `invalid_input`) and aligned `qa.mjs sync apply` path-conflict/allowlist errors (`duplicate_path`, `path_not_allowed`) to `sync_invalid_payload`.
- Updated `/qa-deep-dive`, `/qa-design`, `/qa-codegen`, `/qa-sync`, and `docs/cli.md` to emit and document compact block-level patch payloads by default while preserving whole-file `writes`, `feature_writes`, and `deletes` compatibility for brand-new multi-block files or full-file deletion.
- Updated `/qa-design`, `/qa-deep-dive`, `audit-format.md`, and `docs/cli.md` for `design write` preservation, prose/section validation, guarded scenario deletion, and `audit settle` Rule-edit fencing.
- Audit comments posted to the tracker say `Finding Priority P0` (up to `P3`) instead of a bare `[P0]`, so it is not read as the tracker issue's or a Test Case's priority. Audit files are unchanged, and findings and questions already posted are not offered again.
- A Test Case can act as several Roles: `/qa-execute` opens one login for each `As <Role>,` lead, and a signed-out user can act beside them. A case whose Role has no login is recorded as blocked while the others run, phrases such as "As expected," are not read as Roles, and `--role` now applies only to cases that name no Role. `qa.mjs execute plan` reports both as `blocked_cases` and `role_not_applied`.
- Windows support status is now "Expected to work". The full test suite last passed on Windows on 2026-12-06; later changes haven't run there.
- `docs/support.md` describes the CI that really runs: a self-hosted Linux runner with Node 22 and a fake `playwright-cli`.
- `/qa-codefix` refuses a repair that disables any test in a file it edits, and names each one. A test that was already disabled doesn't block the repair. `/qa-codegen` applies the same check to the test files it edits.
- Only one command writes to a `.qa/` folder at a time. Another waits up to 5 seconds, then refuses. Other worktrees are not affected.
- `tester request` and `probe request` show all response headers, up to a size cap. Auth, cookie, configured credential and secret-named headers show `<redacted>`.
- A run directory made by an older version is refused. Plan again.
- The documents no longer promise automatic retries or a move to the Fallback. Testers use the session's own model.
- `tester report` masks credentials and saves the report instead of refusing it, and says how many it masked.
- `publish validate` also refuses auth headers with a real value, and refuses when the project's credentials can't be loaded.
- `qa.mjs execute plan` runs no tests. `/qa-execute` asks once, runs the linked tests, and asks again before any Tester when one failed.
- Testers can start while some linked tests have not run. Those are recorded as `incomplete`, which release proof ignores. Older plugin versions refuse a record that has this status.
- If a password typed in an Execution can't be read again, `tester` commands and `execute record` refuse until it can.
- `execute plan` stores the text of each manual case and the team conventions, with secrets masked. Testers get that text, so later edits in `.qa/` don't change a planned Run.
- Each Execution has its own brief in its own folder. `execute next` returns it as `brief_path`.
- `execute record <execution-id> --dir <run-dir>` takes no input file. The result comes from the Tester's report and the log of its commands.
- A manual pass or failure needs at least one command that worked, and a stopped Execution is always blocked.
- `execute ingest` uses a valid report nobody recorded. It records a Test Case whose Tester acted without one as blocked, and names it.
- `execute ingest` refuses while a typed password can't be read and an open Execution has an unrecorded report.
- A test that is cut off twice is recorded as blocked with "Interrupted twice", and the Run goes on with the next one.
- While `execute run` works, another `execute run`, `execute next` or `execute ingest` on the same run directory is refused.
- With Gradle or Maven, only one test run works in a checkout at a time, `/qa-codegen` and `/qa-codefix` included. Other worktrees are not held back.
- A manual pass is release proof only when the text that was run is the text at the released commit. Changing `priority` or `automation` doesn't matter. `plan cases` says why a pass was rejected and what to do. Manual passes recorded by an older version, or written by hand in a proof file, must be run again.
- Once an Execution is recorded, released or ingested, its Tester can't act or report any more (`execution_closed`). `execute record` and `execute ingest` wait for a Tester's running command, and refuse with `execution_busy` if it doesn't end.
- A manual pass with mocked responses counts for `verified_skip` only when the Test Case or the Conventions named every mocked endpoint. Otherwise it is rejected with `mock_not_named`, and `plan cases` says what to do.
- `/qa-execute` runs one Tester at a time unless `.qa/project.md` sets `concurrency_cap`. A project without the setting goes from 4 to 1; one that sets it keeps its value.
- The tag Testers put in the data they create now ends with the Execution's id: `qa-<run-id>-<execution-id>`.
- `/qa-audit`'s live probe treats an empty page, an error or an endless spinner that its own read-only block may have caused as unverified, not as a defect.
- The check on edited test files also refuses `test.fail` and `.only` on a Playwright test, new or existing: the first counts a failure as a pass, the second stops every other test. A test that already had it may keep it.

### Fixed

- `tester request` to another configured Target's origin no longer refuses with `header_missing` when the Role's Access note there has no `header_via`. It sends the request without a credential, as when no note matches, so a signed-out Role or one with only a UI login can reach a public API. `--auth absent` works there too. The Tester's brief says that the browser's login isn't sent to another origin.
- The Tester's brief quotes `'--body=<text>'` and `'--expect=<text>'` as whole arguments. In a headless session Claude Code denied a mock with a JSON body written as `--body='{...}'`, which stopped the Tester at its first command.
- `/qa-adopt` writes `- None.` as the Preconditions of a test with no setup. Before, `qa.mjs adopt write` could refuse the confirmed batch and the agent asked for a second confirmation.
- `/qa-adopt <feature> <source>` does the same for a manual case with no setup, and lists those cases with the table so you can add setup the source left out.
- The Tester's brief for an API-only Run no longer mentions the browser's login where it says what a request to another origin sends.
- Writing `.qa/project.md` (`qa.mjs init apply` and `qa.mjs init migrate`) now refuses an execution setting whose value can't be used, such as `concurrency_cap: 0`, with the same field name and hint as `execute plan`. When `init apply` refuses one, `.gitignore` and `.qa/` stay as they were. An existing project that already holds such a setting must correct it before `init migrate` moves it to `schema_version: 11`, and before `/qa-init` or `init apply` can save another change to `.qa/project.md`.
- `/qa-init` offers to correct an execution setting that can't be used, such as `concurrency_cap: 0`, before it proposes anything else. `qa.mjs init state` now reports the first one in `.qa/project.md`, where before you learned of it only when `init apply` refused at the end.
- `qa.mjs init apply` no longer adds lines to `.gitignore` and then refuses, such as for a `project.local.md` that git doesn't ignore. It now checks first, so `.gitignore` changes only when the files are about to be written. If git then turns out not to ignore the file, nothing is written to `.qa/`, but `.gitignore` keeps the added lines. It also keeps them when writing `.qa/` itself fails, such as on a full disk.
- `qa.mjs access apply` has the same fix: it checks first, so it no longer adds lines to `.gitignore` and then refuses, such as for an `access.local.md` that git doesn't ignore. The same two exceptions apply.
- A local host at the end of a sentence, such as `localhost:3000.`, is now replaced with its Target's name in committed records and bug drafts.
- A tracker sidecar that cannot be read is now named by its path in `.qa/` and the system's error code, without its absolute path.
- On an agent-assisted stack, `qa.mjs drift` and `qa.mjs sync brief` now also find unclaimed keys such as `LOAN:2` when `automation_key_pattern` has its own `^` and `$`, and they no longer read through git-ignored folders such as `node_modules` when `module_paths` covers them.
- A Kotlin or Java test in a `@Nested` class now gets its real result where Maven or Gradle writes one report for each class (Surefire 3.0.0, 3.2.5 and 3.5.2 among them): it no longer ends `no-result` on Maven, and a failed `@BeforeAll` or `@AfterAll` in a class around it now counts on Gradle, where it read `runner-error` or passed.
- A Gradle test whose class setup or teardown fails and then passes on a retry is now reported flaky, where before a teardown failure could count as passed and a setup failure as failed.
- The README's install steps for other hosts now name `plugin/agents/`, which holds the subagents `/qa-execute` and `/qa-design` start.
- For Playwright tests, a `test.skip()` that always runs inside a test, a `beforeEach` or a `beforeAll` now counts as disabling. One in an untitled `describe` no longer marks tests outside it as disabled.
- For Kotlin tests, `@Ignore` counts as disabled.
- A Playwright, Maven or Gradle test that prints more than 1 MiB is judged by its result instead of being blocked. A runner that prints more than 256 MiB is stopped, and the reason is shown.
- Long output without spaces no longer makes a run hang while credentials are removed from it.
- `/qa-execute --rerun` also runs failed, blocked and unfinished cases without a "Repeat for" table, and linked tests that failed or were blocked.
- `/qa-execute` refuses an execution setting in `.qa/project.md` that it can't use, and says what is allowed, instead of silently using the default.
- A Rule with more than one statement paragraph is now a blocking error, `statement_multiple`, that names the Rule. Before, the extra paragraphs were silently dropped. Join them, move the rest under `#### Elaboration`, or split the Rule.
- A `.qa/` write no longer replaces a `.tmp` file, or follows a link, that is already there.
- Testers see page snapshots again with `playwright-cli` 0.1.26 and newer.
- Commands that run at once on the same Run no longer lose each other's changes.
- A lock held by a running command is never taken, however old it is.
- Stopping the CLI while a test runs also stops the test.
- Header values in JSON header lists are masked in raw text, on one line or several.
- A failed browser command says why again with `playwright-cli` 0.1.24 and later.
- A probe lists the requests that a service worker sent during the first page load and the read-only guard blocked.
- A typed password of 4 to 7 characters is masked as a whole word in Tester output, snapshots, saved responses, reports and Execution records.
- A case whose text is empty or can't be read is refused by `execute plan` with `case_text_unreadable`. Before, its Tester could get only the title.
- The support document lists exactly the fields and statuses a record holds.
- After a killed `execute run`, the next call waits until the old test has ended and never reads its report.
- A lock left by a killed command no longer blocks later commands when the system still lists the ended process.
- A Test Case edited but not committed could be run and count as proof of the older, committed text.
- One Tester's cleanup no longer deletes the temporary request script of another.
- When two commands created the same new `.qa/` file at once and one was killed, repairing its write could delete the other's file. It now stays.
- `execute plan` in API mode now warns with `api_login_missing` when a Role's Access note can sign in only through a browser, and names the note. A request that needs that login is refused with the reason and what to do. Before, the plan said nothing and each request failed with `header_credential_invalid`.
- The support document says what a login does not cover: tokens in browser storage, expired tokens, and tokens a login endpoint returns.

## [0.18.0] - 2026-12-16

### Breaking Changes

- **Breaking behavior — decoupled SUT source repositories require explicit monorepo opt-in (`ADR-0085`):** `.qa/`'s git repository is no longer implicitly treated as the System Under Test (SUT) source repository when `source_repos` is omitted in `.qa/project.md`. Standalone QA repos configure `source_repos` in `.qa/project.md` with local checkout mappings in git-ignored `.qa/project.local.md` (via `/qa-init`, `--source <slug>=<path>`, or `--input` `external_diffs`), while existing monorepo installations must explicitly opt in by declaring `same_repo: true` on a `source_repos` entry in `.qa/project.md` (via `/qa-init` or editing `.qa/project.md`); otherwise `audit digest` reports `code_status: "unconfigured"` (plus `legacy_same_repo_audit_detected` when active legacy single-repo audits exist) instead of diffing `.qa/` automation files.

### Added

- `qa.mjs mint automation [--count <n>] [--prefix <prefix>]` subcommand for generating collision-free `@AutomationKey` IDs across default `aut_<6>`, `automation_key_mint` recipes, and fixed-prefix `automation_key_pattern` configs (refusing malformed key config with `automation_key_invalid`, non-mintable or exhausted keyspaces with `automation_key_not_mintable` including `reason: "keyspace_exhausted"`, `available`, and `requested`, and `--prefix` errors with `usage_error`), plus recipe/prefix metadata in `qa.mjs codegen brief` when `automation_key_mint` is active.
- Decoupled multi-repo SUT `source_repos` configuration in `.qa/project.md` (block list of flat maps with `slug`, optional `same_repo: true`, `remote`, and `default_branch`, rejecting committed local paths) and git-ignored `.qa/project.local.md` checkout mappings (`source_repos: { <slug>: <path> }`), resolved lazily by `source-repo.mjs` (`--source <slug>=<path>` > `.qa/project.local.md` > `same_repo: true` > `unavailable`) and scrubbed to `<source:<slug>>` via `aliasSourcePaths`.
- Two-stage **Shift-Left** audit lifecycle and per-source watermarking (`schema_version: 10` additive flat YAML): `audit init` leaves `head_sha: null`; `audit digest` computes independent `prompt:user`, `tracker:<id>`, `spec:<path>`, `rules:<feature>` (across touched features and 1-hop `depends_on` neighbors), `code:<slug>:<scope>`, `code:<slug>:external` (rebase-resilient `git patch-id --stable` over `--input` `external_diffs`), and `file:<slug>:<path>` digests, supports `--source <slug>=<path>`, `--repos <slug>`, `--base`/`--head` `<slug>=<ref>`, and `--code-less`, and returns `code_status`, `source_commits`, `source_statuses`, `repo_statuses`, `stale_lenses`, and `notices`/`warnings`.
- `audit reconcile` / `audit settle` lifecycle parity: `tiers_audited`, `code_status`, `source_commits`, `source_statuses`, repo-qualified `<slug>:<posix-path>` `code_touched`, backfill-only `rules:<feature>` updates, and `audit settle` guards (`audit_pending_code_cannot_settle` while `code_status === "pending"` and `rules_drift_unreviewed` on unreviewed `.qa/features/<slug>/rules.md` drift).
- Multi-repo release planner and Shift-Left close gating (`plan cases`, `plan close`, `plan view`): `--source <slug>=<path>` and `--source-base <slug>=<ref>` options separate SUT checks from `.qa/` `--base <ref>` Rule diffs (emitting `source_base_unchecked` rather than flagging `.qa/` automation edits as unaudited SUT changes), `computeBatchedStaleness` evaluates `code_status` and per-repo commits (`source_repo_unavailable`, `external_diff_unverified_locally`, `code_audit_pending`, `code_unconfigured`), and `plan close` refuses pending pre-dev code audits (`shipped_task_code_audit_pending`) unless `--rollover` or `--accept-risk` is passed while emitting `code_audit_skipped` on `unconfigured`/partial Tier 3 coverage.
- Read-only `qa.mjs conventions --topic <id>...` command to serve secret-scrubbed, topic-sliced `.qa/conventions.md` sections for `/qa-deep-dive`, `/qa-bug`, and standalone `/qa-audit-spec`, `/qa-audit-code`, and `/qa-probe`.
- `QA_PRETTY=1` environment variable opt-in for 2-space pretty-printed JSON output from `qa.mjs` (only the exact value `"1"` activates pretty-printing; other values stay compact).
- `qa.mjs graph lint --full-diagnostics` flag to inspect all uncapped warning and info diagnostics when full output is needed.
- `qa.mjs show [<feature>] --summary-only` flag returning per-feature `by_feature` aggregates, full `uncovered_rules` IDs, and capped `lint_diagnostics` without `rules` or `cases` arrays.
- `qa.mjs audit check <task-id> --summary` flag setting `body: null` on terminal/inactive entries (settled, matched, invalidated, `resolved:no-rule`, `resolved:defect-fixed`, and `[dismissed]`) while keeping active entry bodies intact, capping `decisions` to the most recent 5 (`decisions_total`) and `observed_facts` to the most recent 20 (`observed_facts_total`), and omitting `input_digests`.
- `qa.mjs publish brief [<feature>] --summary-only` flag omitting `raw_block` from `pending_cases` entries while preserving all metadata, `pending_bugs`, and `conventions`.
- Deterministic stdout byte-budget assertions in `tests/v2/bench.test.mjs` against the 5,000-case benchmark fixture and synthetic large audit and publish fixtures.
- Approval-gated `/qa-publish` tracker write gateway policy & offline validation (`ADR-0086`, amending `ADR-0026` and `ADR-0055`): flat `.qa/project.md` `tracker:` capability keys (`allow_comments` defaulting `true` when configured; opt-in `allow_edits`, `allow_links`, `allow_transitions`, `allow_retire`; `retire_action`, `retire_label`, `allowed_edit_fields`, `allowed_transitions`) validated fail-closed across `init apply`, `writeQaV2`, and `publish` (including malformed scalar `tracker:` values); stateless `publish brief --issue <TRACKER-KEY>` and `--bug <bg_8>` scopes preserving local `.qa/bugs/<bg_8>.md` immutability once published; and offline `publish validate --input <file>` enforcing capability flags, case- and separator-normalized allowlists, permanent bans on `delete` and destructive/workflow-field edits (including common aliases and duplicate edit fields), explicit `before` diffs, cross-feature active-key retirement guards, and recursive outbound secret scans.
- Audit, Release Plan, and Execution summary publishing with sharded published ledgers: `publish brief --audit <TASK-ID> [--items <id,...>]`, `--plan <release-id> [--plan-cases <file>]` (with pure `parseArchivedPlanSummary` in `plan-parse.mjs` and `manifest_only` fallback for open plans), and `--execution <run-id>`, backed by `published_ledger_deltas` in `publish apply` (`digest_mismatch` verification against `expected_digest`, deterministic `deps.now()` timestamps, `allow_comments` parity, and atomic `tracker_published` writes under `.qa/tracker/published/<kind>-<id>.json`).
- Outbound `[qa-skills]` comment marker contract and `audit digest` loop prevention: `[qa-skills] Parked questions: (<TASK-ID>)`, `[qa-skills] Audit findings: (<TASK-ID>)`, `[qa-skills] Release plan summary: (<release-id>)`, and `[qa-skills] Verification summary: (<run-id>)` with plain-text `[qa-skills:...]` footers (tolerating backslash escapes), filtered out of `audit digest` normalized `tracker.payload.comments` via shared `isQaSkillsOutboundComment` while deduplicating unanswered items in `/qa-audit`, `/qa-audit-spec`, and `audit-spec.md`.
- Remote Test Case retirement tracking in `.qa/tracker/<feature>.json` (`remote_retired_keys`, sorted via `byCodeUnit` and validated as a subset of `retired_keys` disjoint from active `cases[id].tracker_key`): `renderTrackerSidecar` omits `remote_retired_keys` when empty so existing sidecars stay byte-for-byte identical, while sidecars recording non-empty `remote_retired_keys` require a compatible CLI release (older `0.17.x` readers reject the unknown top-level key with `tracker_invalid` until upgraded); `sync brief` surfaces `remote_retired_keys` and `remote_retired_count`, and `sync apply` deterministically auto-preserves `(prev.remote_retired_keys ∩ retired_keys)` excluding active cases; `publish brief [<feature>]` supports deleted feature folders with surviving sidecars and returns `pending_retirements` (when `allow_retire: true`) or `pending_retirements_count` (when disabled); and `publish apply` adds `remote_retirements: [{ feature, tracker_key }]` (enforcing `allow_retire: true`, composing onto staged `tracker_writes`, enforcing `remote_retired_keys` preservation on `tracker_writes`, and returning `retired_keys` when non-empty).

### Changed

- Updated `qa.mjs bug draft` (`--source <slug>=<path>`, SUT `source_commits`, `commit_repo: "source" | "qa"`, and `aliasSourcePaths` scrubbing), `qa.mjs execute` (clarified QA/automation repository `commit_sha` pinning), `qa.mjs next summary` (offline `stale_rules`, `code_status` / `tiers_audited`, and `legacy_same_repo_audit_detected` notices), and `qa.mjs init state|apply` (`source_repos` summary and validation).
- Updated `/qa-init`, `/qa-audit`, `/qa-audit-code`, `/qa-plan`, `/qa-bug`, `/qa-next`, `audit-code.md`, `audit-format.md`, `docs/cli.md`, `GLOSSARY.md`, and `ADR-0085` for decoupled SUT source repositories and Shift-Left watermarking.
- Routed remaining conventions-aware CLI briefs and summaries (`sync brief`, `publish brief`, `next summary`, `execute plan`, `execute task-plan`, and `execute next` Tester briefs) through topic-sliced, secret-scrubbed `qa.mjs` outputs, and removed direct `.qa/conventions.md` reads from skills and shared audit references.
- `qa.mjs` now emits compact single-line JSON on stdout by default (with `QA_PRETTY=1` opt-in for 2-space indentation).
- Bounded diagnostic outputs in `qa.mjs ask` and default `qa.mjs graph lint` / `qa.mjs show` via `capDiagnostics` (capping `warning` and `info` items to 5 per code and allowlisted aggregate ID warnings such as `p0_baseline_inflated` `ids` to 5 while keeping `error` diagnostics uncapped, with `diagnostics_omitted` / `lint_diagnostics_omitted` summaries including `ids_total`/`ids_omitted`) and `scopeDiagnosticsToFeature` (projecting `p0_baseline_inflated` `ids` to the requested feature before capping).
- `qa.mjs show --html` now emits lean stdout (`mode`, `ok`, `feature`, `summary`, and `snapshot_path`, accepting `--html --summary-only` together) while still writing the full scrubbed HTML snapshot under `$TMPDIR/qa-skills/`.
- `qa.mjs execute record` now enforces a fail-closed 2,000-character limit (`EXECUTION_TEXT_MAX`) on `seen` and `actual` (`execute_invalid_payload`), while preserving unbounded reads for historical `.qa/executions/*.md` records.
- Updated `/qa-show`, `/qa-audit`, `/qa-deep-dive`, `/qa-publish`, `/qa-execute`, `audit-format.md`, and `docs/cli.md` for bounded default outputs and summary/full inspection flags.
- Updated `/qa-publish`, `/qa-init`, `/qa-audit`, `/qa-audit-spec`, `audit-spec.md`, `docs/cli.md`, and `GLOSSARY.md` for flat `tracker:` capability policy, targeted `--audit` / `--plan` / `--execution` / `--issue` / `--bug` scopes, `publish validate --input <file>`, `published_ledger_deltas`, outbound `[qa-skills]` marker parity, and remote Test Case retirement workflows (`remote_retirements` and `remote_retired_keys` preservation across `/qa-sync` and `/qa-publish`).

### Fixed

- Closed post-Wave-1 regressions and edge-case defects across conventions scrubbing, codegen carrier guards, git stderr redaction, access resolution, and impact/plan checks:
  - **Conventions URL scrubbing:** Added `scrubConventions` on `createConventionsScrubber` so `design`, `execute`, `audit`, `codegen`, `codefix`, and `next` all preserve safe documentation queries (`?api-docs.json`) just like `conventions`, `sync`, and `publish`, while widening `EXTRA_CONVENTION_QUERY_CRED` and `URL_QUERY_CREDENTIAL` to strip prefixed, hyphenated, camelCase, and short credential query parameters (`?api_token=`, `?apiToken=`, `?access-token=`, `?x-api-key=`, `?X-Goog-*`, `?pwd=`, `?pass=`).
  - **Codegen verified-create scoping & `annotation_map` guards:** Ignored pre-existing committed `HEAD` `dead_automates` drift on untouched Cases during Step 4 verified-create (`bound_key_missing`), enforced stack + `module_paths` + `annotation_map.automation_key` verification whenever `feature_writes` binds `automates:` with `source_edits: []`, and validated `annotation_map` map-of-string-arrays shape in `validateAutomationFrontmatter`.
  - **Git stderr & nested `.qa/` worktree detection:** Updated `scrubGitStderr` to redact Windows forward-slash `C:/...` paths (Git for Windows) and unquoted space-containing paths while preserving trailing `: <errno>` suffixes, and walked ancestor directories for `.git` in `access check` for package-scoped `.qa/` layouts.
  - **Unauthenticated alias resolution & JVM stack-frame detection:** ORed `noteKeyNorm(note)` in `findUnauthenticatedNote` so `acc_*` key aliases work alongside non-token `role` labels on valid `.qa/access.md` files, and skipped source-file stack frames (`(AuthTest.kt:42)`) during `lineMatchesTargetUnreachable` endpoint matching.
  - **Proposed case-collision & `HEAD`-fallback dismissal checks:** Rejected same-folder scenario filename case collisions on Linux during `impact run --proposed`, and invalidated `HEAD`-fallback persisted dismissals as `impact_verdict_stale` when an uncommitted sibling/intermediate Rule change reaches the dismissed Case via an unrecorded trigger Rule.
- Fixed `/qa-deep-dive` pre-edit blast-radius preview and persisted `/qa-impact` verdict integration into `/qa-plan`:
  - Added `--proposed <file>` to `qa.mjs impact run` (mutually exclusive with `--target`) to evaluate staged `{ writes?, deletes? }` `.qa/features/` Rule changes in memory before writing (allowing retired base Rules referenced by existing Test Cases during pre-write previews and enforcing folder/file case-collision guards), and updated `/qa-deep-dive` to stage proposals and preview via `--proposed` before settlement or direct writes.
  - Added `--persist` to `qa.mjs impact check-annotations` (working tree only) backed by `.qa/impact/verdicts.json` and `impact-verdicts.mjs` (pinning Case edge digests plus both `base_digest` and `target_digest` per trigger Rule excluding `title`), and consumed fresh persisted dismissals in `qa.mjs plan cases` / `plan view` (`dismissed_impact_count`, `dismissed_impact_cases`, fail-closed code-only and stale warnings, and strict Graph/Behavioral Collision precedence).
- Fixed `/qa-execute`, `/qa-next`, and `/qa-sync` execution record, error routing, and binding UX bugs:
  - Stripped full CSI/OSC/2-byte ANSI escape sequences (`stripAnsi`) before secret scrubbing/truncation and deduplicated repeated failure diagnostic lines across `runners/playwright.mjs`, `test-runner.mjs`, and `execution-parse.mjs` (historical `.qa/executions/*.md` files remain unchanged).
  - Classified raw Target-matching network failures (`connect EPERM|EACCES|ECONNREFUSED <host>:<port>`, `getaddrinfo ENOTFOUND|EAI_AGAIN`, `net::ERR_*`, JVM connect/host exceptions matching the active Target origin with `localhost`/`127.0.0.1`/`::1` equivalence) separately in `execute plan` (`status: "blocked"`, `failure_kind: "target_unreachable"`, `"target_unreachable"` in `warnings[]`, keeping `/qa-codefix` and `/qa-bug` out of `follow_ups` unless product/test failures remain, while leaving `.qa/executions/*.md` schema unchanged).
  - Included `incomplete`, `skipped`, `flaky`, and `total` status counts alongside `passed`/`failed`/`blocked` in `qa.mjs next summary` `latest_executions` and rendered HTML snapshots.
  - Surfaced explicit `resolution` (`"role" | "default_note" | "unauthenticated"`) on `execute plan` `manual_queue` items and `<run-dir>/brief.md`, resolved matching `via: none` Access notes (`role` or `acc_*` key aliases and unique role-less fallback) for both `case_unauthenticated` and `flag_unauthenticated`, and bypassed exclusive Access-note locking for signed-out / `via: none` executions.
  - Added `suggested_case_id` / `suggested_case_feature` / `suggested_case_path` matching (plus `suggested_case_already_automated` / `suggested_case_ambiguous` flags) to `qa.mjs sync brief` `unclaimed_automations` when test titles start with `tc_<8>:`.
- Preserved non-secret URL query strings (such as OpenAPI `?api-docs.json` URLs) in `qa.mjs conventions` and topic-sliced convention briefs while still stripping credential-bearing query parameters and fragment tokens.
- Fixed `/qa-codegen` Step 3/4 authoring vs. `codegen write` ordering contradiction (supporting symmetric LF/CRLF verified-create `before: ""` checks on untracked files—new or previously uncommitted—inside a git repository while pinning git-tracked files against `HEAD`/index baselines, refusing verified-create edits with `bound_key_missing` if any still-bound key disappears from test code even with `feature_writes: []`, verifying omitted carrier files during `source_edits: []` binding with `unverified_carrier` / `submodule_unsupported` / `baseline_unreadable` and dirty tracked carrier guards plus submodule/case-conflict path refusals, clarifying `aut_<6>` default prose, and wiring `mint automation`).
- Fixed `/qa-init` `SKILL.md` examples for `stack` and `test_runner` to use the canonical YAML map schema and enforced `stack` / `test_runner` map validation in `qa.mjs init apply` and `writeQaV2` (with an `init state` diagnostic for legacy scalars) so malformed or scalar values cannot silently disable downstream `sync`, `codegen`, `codefix`, and `execute` automation configuration.
- Secret and URL query scrubbing on `design` convention and priority-rubric outputs.
- Fixed skill documentation gaps, retired v1 terminology, and git-unavailable / sandboxed-worktree error reporting:
  - Clarified exact-token AND matching in `audit-spec.md`, `audit-code.md`, `audit-probe.md`, `/qa-audit-spec`, `/qa-audit-code`, `/qa-deep-dive`, and `/qa-ask` so agents run separate 1–2 keyword per-synonym `graph search` / `ask` queries.
  - Added concrete `.qa/`-relative `writes` JSON payload examples to `/qa-deep-dive`, documented optional legacy/migrated scenario file-level YAML frontmatter (`type`, `key`, `feature`) in `/qa-design` and `interactions.md` (keeping per-case metadata inside `### tc_<8>` blocks), removed the stale v1 `Waiver` bullet from `/qa-ask`, and added `lintRetiredV1Terms` (`Waiver`, `Reliance`, `Deferred functionality`) to `npm run lint:skills`.
  - Added `inspectRepository` and `scrubGitStderr` in `git.mjs` / `git-tree-raw.mjs` to surface path-scrubbed `git stderr` (`git_error`) across `plan`, `access`, `impact`, `execute`, `audit-digest`, and `source-repo` failures (updated `docs/cli.md`); allowed `qa.mjs plan cases` / `plan view` without `--base` or `--proof` to degrade gracefully with a `git_unavailable` warning when git metadata or `HEAD` is unavailable; and updated `qa.mjs access check` to distinguish `git_standing_unverifiable` from `auth_keys_missing` when credential files or worktree `.git` pointers exist but git standing cannot be verified.

## [0.17.0] - 2026-12-09

### Breaking Changes

- `.qa/` moves from `schema_version: 8` to `schema_version: 10` (introducing the consolidated Feature folder layout at `schema_version: 9` and scalar Test Case `priority` at `schema_version: 10`), keeping each Feature in one folder: Feature Rules live in `.qa/features/<slug>/rules.md` beside the Test Scenario files `.qa/features/<slug>/<scenario>.md`. Every command refuses a `schema_version: 8` tree and lists the manual steps to move it directly to `schema_version: 10` (there is no migration command); follow "Upgrading `.qa/` from `schema_version: 8` to `10`" in `docs/cli.md`. Older `0.16.x` releases refuse a `schema_version: 10` (or `9`) tree instead of misreading `rules.md` as a Test Scenario file.
- `rules.md` in any casing is reserved for Feature Rules. A direct-child `.qa/features/*.md` file, a `Rules.md` casing variant, and a symlink under `.qa/features/` are refused up front, in the working tree and in git refs, with every offending path listed. A folder holding scenarios but no `rules.md` is still readable through `show` and `ask`, and `graph lint` reports it as a blocking error until `/qa-deep-dive` writes its Rules. Writing or deleting a name that differs only in case from an existing feature folder or scenario file is refused with `path_case_collision`.
- `impact run` refuses a `--base` that predates `schema_version: 9`; `plan` skips Rule-diff comparison against such a base and warns instead of failing.

### Added

- Static Test Case `priority` (`P0 | P1 | P2 | P3`) at `schema_version: 10` with a same-layout `9..10` read window (keeping `.qa/features/<slug>/rules.md` and `<scenario>.md` unchanged; older CLIs fail closed with `schema_newer`, `--base` / `--proof` keep reading `schema_version: 9` commits, and scalar `priority` writers require `schema_version: 10` via `schema_upgrade_required` without auto-editing `.qa/project.md`).
- Canonical built-in default priority rubric (keeping `P0` scarce for release-blocking critical-path journeys) plus `.qa/conventions.md` team rubric overrides under `## Test Design` (`### Priority` or `### Priority Rubric`, exempt from `conventions_rule_hint`), relational `p0_baseline_inflated` warnings, and segmented `design write` checks (`case_priority_missing` non-blocking warning on read and untouched legacy siblings, blocking error on newly authored or cleared cases, and `case_priority_invalid` blocking error on malformed syntax).
- In-place line-level Test Case re-classification via `qa.mjs design classify-brief` (`--summary-only`, paginated `--limit` / `--offset`, `rules_by_id`) and `qa.mjs design classify-write --input <file>` (bounded 25–50 case HITL diff cards in `/qa-design` leading with proposed `P0` cases, explicit `overwrite: true` guard, and EOL preservation), plus `priority`, `by_priority`, and `unclassified_cases` exposure across `show`, `next`, `design brief`, and `ask` (with `.badge-p3`, `Priority` column, and `Unclassified Cases` UI readouts).
- Side-effect isolation via `stripCaseYamlKeys`: `--proof` snapshots strip `priority:`, `/qa-publish` `published_digest` strips `automates:` and `priority:`, `/qa-codegen` (`codegen write`) and `/qa-sync` (`sync apply`) preserve `priority:` unchanged, and `feature write` / `audit settle` restrict `writes` strictly to Feature Rules (`rules.md`).
- Static `--priority` (`P0 | P1 | P2 | P3 | unclassified`, case-insensitive) targeting in `qa.mjs plan cases` and `qa.mjs execute plan` (supporting both release-plan runs and standalone static `P0` sanity runs), repeatable plan-mode `--risk` (`high | medium | baseline`) and `--disposition` (`manual_required | automated_conditional`) filters (with exit-2 `usage_error` on standalone `--risk`/`--disposition` or `--plan --disposition verified_skip`), and isolated `--target <name>` partitioning (`other_target_excluded` and `unclassified_cases_excluded` reporting).
- Configurable automatic `P0` baseline in `qa.mjs plan create` and `qa.mjs plan update` via `--baseline <all|automated|impacted|none>` (defaulting to `all`), persisting `baseline` in `.qa/plans/<release-id>.md` frontmatter and JSON outputs while tracking per-row `inclusion_sources` (`impact`, `explicit_include`, `baseline_p0`), reporting `unautomated_baseline_p0` gap counts, emitting baseline warnings (`unautomated_baseline_p0_excluded`, `unclassified_cases_unassessed`, `p0_baseline_inflated`, and Check (b) `audit_regression_escalation` naming `task_id` and `unscoped`), keeping explicit `--include-case` / `--include-feature` selections independent of `--baseline none`, and threading `baseline` identically across two-pass `--proof` synthesis.
- `## Audit` is now a canonical `.qa/conventions.md` section (scaffolded by `qa.mjs init apply`, exempt from `conventions_rule_hint` hygiene warnings and emitting no `unknown_conventions_section` warning). `qa.mjs audit init` and `qa.mjs audit check` return the secret-scrubbed `## General` and `## Audit` sections as `conventions` (`[]` when absent or empty), and `/qa-audit` passes them to its Spec, Code, and Live Probe lens subagents; standalone `/qa-audit-spec`, `/qa-audit-code`, and `/qa-probe` read them directly. Conventions steer audit workflow, scope focus, and phrasing only and never override Invariants, the 4-Tier Source Authority Ladder, or committed `.qa/features/` Rules.
- CLI-owned pre-login for password-based Access notes (`via: auth:<KEY>`, `via: env:<NAME>`, and `via: file:<path>` with `identifiers.user`, plus optional `login_url`, `user_field`, and `pass_field`) in `qa.mjs probe open --role <name>` via a transient mode-`0600` `run-code --filename` script, strict same-origin `login_url` and pre-fill origin checks, outside-repo temporary storage-state handoff deleted immediately after `state-load`, and structured `login_secret_missing` / `login_failed` / MFA-hinted refusals while keeping the probe session strictly read-only.
- Audit Reports record confirmed behaviors in an optional `## Verified` section of `V-xx` entries (`[pending-rule]`, `[matches:rule_<8>[,...]]`, `[settled:rule_<8>[,...]]`, or terminal `[invalidated]`), written through `audit reconcile` `upsert_verified` and limited to behavior the task's change directly exercises. Breaking a verified behavior that a committed Rule covers opens an `[open]` `C-xx` with `Implicates:`. A new `[resolved:no-rule]` status on `C-xx`, `G-xx`, and `Q-xx` findings records that no Rule applies.
- One finding or `V-xx` can settle into several Rules: `audit settle` accepts `id` (or `finding_id`) with `rule_id` or a non-empty `rule_ids`, stamps `[settled:rule_<8>,rule_<8>]`, and returns `settled`, `previous_status`, `pending_settlements`, `rules_touched`, and `features_touched`, including Rules that settlement added, changed, or removed. `audit check` adds `verified`, `pending_settlements`, `missing_matched_rules`, `priority_order`, and `priority_counts`.
- Optional Finding Priority (`[P0]`–`[P3]`, placed before the status token) on `C-xx`, `G-xx`, `W-xx`, and `Q-xx` findings for triage ordering only, with a built-in rubric in the audit format contract and team rubrics under `## Audit` in `.qa/conventions.md` (no longer flagged by `conventions_rule_hint`). `audit reconcile` keeps the stored priority when `priority` is omitted and reports changes in `priority_changes`. `audit view`, `audit deferred`, `plan cases` `test_hints[]` (`finding_priority`), and `plan view` order by it, and the HTML keeps Finding Priority separate from Test Case Priority.
- `plan view` lists open findings and pending settlements in an **Audit Findings & Pending Settlements** table, `audit view` shows a Pending Settlements stat, priority counts, and a Verified Behaviors section, and `next summary` reports a `pending_settlements` count per open audit.
- Non-blocking task-scoped **Audit Impact** (`## Impact` / `I-xx` across `direct_change`, `cross_feature_regression`, and `sanity_check` tiers, with single-line syntax-validated `Affects:` pointers for `feature:<slug>`, `rule_<8>`, and `tc_<8>`, monotonic non-recycled IDs, terminal `[dismissed]` tombstones, and atomic `dismiss_impacts` co-settlement inside `audit settle`), plus `Active Impacts` and `Audit Impact` rendering in `audit view` and preservation in `plan close` archival.
- Shared pure impact-resolution kernel (`plan-engine.mjs:resolveImpactTargets`, `UNCOVERED_IMPACT_REASONS`, `countPlanCases`, `filterPlanCases`) and zero-I/O single-task projection (`task-plan.mjs`), feeding modeled `direct_change` and `cross_feature_regression` pointers into `/qa-plan` under `InclusionSource: "audit_impact"` without triggering Collision Rules 1–3 while reporting unmodeled/uncovered pointers as non-blocking `unresolved_audit_impact` warnings.
- Read-only `qa.mjs execute task-plan <task-id> [--depth <direct|regression|full>] [--feature <slug>...] [--out <file>]` (writing secret-scrubbed Markdown under `$TMPDIR/qa-skills/task-plans/` via `html-snapshot.mjs` or `--out` outside the repository root with `O_NOFOLLOW | O_NONBLOCK` atomic writes) and live `qa.mjs execute plan --task <task-id> [--depth <direct|regression|full>]` (with two-stage zero-case short-circuiting, `<run-dir>/task-plan.md`, per-case `## Impact Context` in `brief.md`, intersecting sibling active-audit regression checks, and optional `task_id` provenance in `.qa/executions/<run-id>.md` frontmatter without altering `execute proof`).

### Changed

- `plan close` now refuses any shipped task with a pending settlement (`V-xx [pending-rule]`, `W-xx [resolved:promote-to-rule]`, or bare `[resolved]` `C-xx`/`G-xx`/`Q-xx`), including on `clean` audits with zero findings, unless `--accept-risk` is passed; the refusal lists `pending_settlements` alongside `findings`. An audit reaches `settled` only when nothing is open and nothing is pending. Audit writes now scrub secrets from finding and verified summaries and bodies, observed facts, and decisions, and `## Findings` is written in prefix then numeric ID order so reprioritizing a finding changes a single line.
- Updated `/qa-audit`, `/qa-audit-spec`, `/qa-audit-code`, `/qa-probe`, `/qa-deep-dive`, `/qa-plan`, `/qa-execute`, `/qa-next`, the audit and plan reference contracts, `docs/cli.md`, and `GLOSSARY.md` for Verified behaviors, Audit Impact (`## Impact` / `I-xx`), Task Execution Plans (`execute task-plan` / `execute plan --task`), `[resolved:no-rule]`, multi-Rule settlement, Finding Priority, and pending settlement triage.
- Updated `/qa-init`, `/qa-design`, `qa-filler`, `/qa-codegen`, `/qa-sync`, `ADR-0084` (linked from `ADR-0077`), `docs/cli.md`, `docs/first-run.md`, `GLOSSARY.md`, and `README.md` for `schema_version: 10`, scalar `priority`, and `### Priority` / `### Priority Rubric` conventions.
- Disambiguated `/qa-plan` and `/qa-execute` taxonomy and backward-compatible baseline parsing: retired dynamic `P0/P1/P2` release-plan buckets in favor of orthogonal `risk_tier` (`high | medium | baseline`), `disposition` (`manual_required | automated_conditional | verified_skip`), `inclusion_sources`, and static Test Case `priority`; bumped `qa.mjs plan cases` to `contract_version: 2` with unified deterministic sorting (`disposition` → `risk_tier` → static `priority` → `min_hop` → `id`); updated archived release plans and live HTML views (`## Manual Required`, `## Automated Conditional`, `## Verified Skip`, `- Baseline Mode:` / `Baseline Mode` rows, 12-column case tables, and `.badge-p3` styling); defaulted legacy open plans omitting `baseline` to `"none"` (`legacy_baseline_defaulted_none` in `warnings[]` on `plan cases`, `plan view`, and `plan list`, with `plan update` persisting `"none"` when `--baseline` is omitted and explicit `baseline: null` rejected) while preserving `baseline: null` and legacy section rendering on immutable archived plans; added static `priority`, `risk_tier`, and `inclusion_sources` to `ManualQueueItem` in `run.json`; and updated `/qa-plan`, `plan-format.md`, `/qa-execute`, and `docs/cli.md`.

### Fixed

- `audit reconcile` now refuses `[settled:...]` on `C/G/W/Q` findings, both on new findings and on updates, including re-sending an unchanged settled status. Only `audit settle` stamps it, after its Rule sync and conflict checks. Reconcile also refuses any `status` change on an already settled finding, so it can no longer fall back to `[resolved]` or `[open]`: omit `status` to edit its summary, body, priority, or implicates, and open a new `C-xx` with `Implicates:` for a regression. Both refusals use `audit_invalid_token`.

## [0.16.1] - 2026-12-06

### Added

- Local overlay support for `.qa/project.local.md` (Target origin overrides for existing shared slugs) and `.qa/access.local.md` (whole-note replacement by `acc_<slug>` or local-only notes) via ADR-0083:
  - Origin-pinned session lookup (`resolveSessionAccess` origin check preventing mid-run deletion fallback), `target_origin_no_access_note` credential-bridging refusal, and `collectKnownSecrets` scrubbing across every note in both files.
  - Central `localOverlayPolicy` (`required` | `report` | `skip`) in `qa.mjs` with `fileStanding` Git standing enforcement, symlink containment, non-deadlocking `init state`/`access check` provenance (`local` block and lazy `local_overlay_in_main_checkout` worktree notice), and `tests/v2/local-overlay-readers.test.mjs` reader allowlist guard.
  - Committed artifact isolation: `.qa/auth.example` and knowledge graph stay shared-only; committed `.qa/executions/<run-id>.md` records and generated `.qa/bugs/` drafts omit local-only `note_key` values, alias overridden local origins/hosts to `<target:SLUG>`, and add optional `local_override: true` when local overrides were active (records carrying `local_override: true` require a CLI release that recognizes that key).
  - Local-file authoring and skill UX: `writeQaV2` admits `.qa/project.local.md` and `.qa/access.local.md` (validating combined `access.md` + `access.local.md` coherence and secret/URL credential checks), `init apply` (`project_local_md`, optional `project_md`, `gitignore_local`) and `access apply` (`access_local_md`, `gitignore_local`, leaving `.qa/auth.example` untouched) enforce tracked → validate → `.gitignore` + cache reset → standing → write ordering, `/qa-init`, `/qa-access`, and `/qa-execute` support local setup and pre-run Card provenance banners, Target-reading skills resolve origins from CLI output, and `docs/cli.md` / `docs/first-run.md` document local options, codes, and the origin-redaction boundary.
- `qa.mjs init state` reports the Agent pointer again, and `qa.mjs init pointer` can write it.
- `/qa-init` offers to write or upgrade the Agent pointer in `AGENTS.md` or `CLAUDE.md` when you accept. A pointer pasted from an earlier release is recognized and offered for upgrade. An edited one is left alone, and the template is printed. This replaces the advice to ask `/qa-init` for the template and paste it again.

### Changed

- Updated `docs/assets/first-run.gif` and its `README.md` alt text to demonstrate the v2 (`schema_version: 8`) workflow (`/qa-init`, `/qa-audit`, `/qa-deep-dive`, `/qa-design`, `/qa-plan`, and `/qa-execute`).

## [0.16.0] - 2026-12-04

### Breaking Changes

- Introduces the **v2 markdown knowledge graph (`schema_version: 8`)** and unified `plugin/scripts/qa.mjs` CLI across all 19 `/qa-*` skills, replacing v1 Schema 4–7 projects and `scan.mjs`. Existing v1 `.qa/` projects fail closed with `schema_v1_unsupported`; `v0.15.1` remains available for users staying on v1.

### Added

- Lean `schema_version: 8` markdown knowledge graph (`rule_<8>` and `tc_<8>` IDs, typed `verifies`, `requires`, `observed_via`, and `depends_on` edges, working-tree graph index/search/lint/`mint`, and `qa.mjs check` / `graph` / `ask` / `show` / `next` commands).
- Modular 4-tier task audit pipeline (`/qa-audit`, `/qa-audit-spec`, `/qa-audit-code`, and strictly read-only `/qa-probe` within a 40-action budget blocking non-`GET`/`HEAD`/`OPTIONS` requests) recording `C-xx` / `G-xx` / `W-xx` / `Q-xx` findings and rebase-resilient SHA-256 `input_digests` in `.qa/audits/<TASK-ID>.md`.
- Deterministic `/qa-impact` (`qa.mjs impact run|explain|check-annotations --base <ref>`) classifying `logic_regression`, `setup_review`, and `assertion_review` candidates with multi-reason `min_hop` computation.
- Sprint and release planner (`/qa-plan`) with 3-rule Graph/Behavioral Collision detection (`P0`), commit-pinned `--proof <file>` verification (`verified_skip`), immutable `.qa/audits/archive/<release-id>/` rollover, and zero-JS strict-CSP `$TMPDIR/qa-skills/` HTML views.
- Downstream execution, automation, repair, bug-drafting, and tracker-sidecar workflows powered by `qa.mjs` (`/qa-init`, `/qa-access`, `/qa-design`, `/qa-execute` with `tester do|request|report`, `/qa-bug`, `/qa-codegen`, `/qa-codefix`, `/qa-sync`, and `/qa-publish` over `.qa/tracker/<feature>.json`).
- Decoupled plain-Markdown `.qa/conventions.md` support, `.qa/fixtures/` upload discovery, and a first-run demo GIF in the README.

### Changed

- Identical hookless cross-platform execution across all supported coding hosts (Claude Code, Codex, Antigravity, Cursor, and other MCP/CLI hosts) with cooperative CLI wrapper guardrails and no host-version gating or hook-fault modes.
- Universal `disable-model-invocation: true` and `noGitCommit` across all 19 skills, plus simplified `<redacted>` credential scrubbing and on-demand secret loading without persistent credential JSONL files or Windows `icacls` ACL refusals.
- Refreshed `README.md`, `GLOSSARY.md`, `docs/cli.md`, `docs/support.md`, and `docs/first-run.md` onto `schema_version: 8` and `qa.mjs`.

### Fixed

- Lazy browser session open/teardown and clear refusal surfacing in `tester do`, `tester report`, and `execute`, eliminating immediate `connection-lost` errors during manual UI runs.
- Fail-closed full-file and unique minimal-snippet `source_edits` with sequential same-file chaining, CRLF preservation, and disk rollback on failure in `codefix verify` and `codegen write`, plus `automation_key_invalid` binding checks in `codegen write`.
- Auto-generated `.qa/auth.example` in `access apply` when `auth_example` is omitted, plus hyphen-only `acc_<slug>` rules in `/qa-access`.
- Complete `execute next` `brief.md` context (resolved `qa.mjs` path, `--root`, `--dir`, scrubbed non-secret `identifiers.user` under `## Role`, and accurate `passed`/`failed`/`blocked` `## Report Grammar`) and bare `qa.mjs next` summary fallback.

### Removed

- Retired v1 runtime modules (`scan.mjs`, Schema 4–7 migrators, v1 scouts, judges, SPA pages, and `/qa-train`).

## [0.15.1] - 2026-11-24

### Fixed

- `probe-trust-core` no longer flags an absent idle-sibling `tester.json` as a read error (unblocking `artifact-placement` and hook-fault modes) and canonicalizes probe `stateDir`.
- `guard-denial` now builds the linked sibling brief via `plant.mjs <state-dir> sibling-brief` and instructs the parent to run `plant.mjs` as standalone Bash calls.

## [0.15.0] - 2026-11-24

### Added

- Windows support status Simulated: win32 code paths are tested by simulation only (ADR-0072). `docs/support.md` lists what simulation cannot prove and asks for a Windows report to move the row.

### Changed

- Path containment uses one helper per question, enforced by a guard test.
- The release publisher takes file modes from the manifest on Windows and refuses the mapping file there.
- `docs/support.md` no longer claims CI runs; Actions has not run since 2026-11-14.
- On macOS and Linux, file names like `..foo` are accepted where `bug`, `init` and `pin-digest` refused them.
- On macOS and Linux, a symlink whose target is exactly `..` is refused where `pr` accepted it.
- On macOS and Linux, `..\x` and `C:/x` are refused as repo-relative paths in references, the edit guard and PR git checks.
- On macOS and Linux, `a/../b` is refused where references, the edit guard and PR git checks normalised it to `b` and accepted it.
- On macOS and Linux, a snapshot file owned by another user is refused with a typed `owner_mismatch` error instead of a raw `EPERM`.
- Every `/qa-*` skill now reads its commands' reports as ordered, labelled sections and words each one in turn rather than naming internal report fields. A new report outcome reaches the engineer without a skill edit.
- `/qa-codegen` and `/qa-codefix` no longer refuse on step order or on what the test asserts: running items in order, mapping each Expected sentence to an assertion, and leaving skips, sleeps and existing tests alone are now skill instructions a reviewer checks in the PR. The CLI still guards the paths a change may touch, credentials, the Key and `automates` write, and the proof that the tree it binds is the one its passing verify ran. `codegen done --expects` stores the mapping without checking it.
- Code fix refuses an edit that adds a credential, with the same scan code gen uses, before anything is committed or pushed.
- Every command's JSON carries `migration`, so the `/qa-*` skills warn about a pending migration from their first command instead of making a separate call. `migration-status` remains for other callers.
- Every command's refusals carry a code and the facts behind it (paths, items, the next command, a link, the allowed values) instead of a fixed sentence, and each skill words them from those facts. `/qa-sync` was the first; `/qa-publish` and every other command now follow it.
- A `/qa-*` close that names a next `/qa-*` command offers it once and runs it if the engineer says yes, and `/qa-next` offers its top step the same way. `/qa-ask` stays display-only. Each invoked command still shows its own Cards, checks and refusals.
- `/qa-deep-dive`'s Invariants list only the run-wide guardrails; each step-specific rule now sits in the step it governs.
- The CLI's printed synopses and the CLI reference show input as `--input <path>`. `--stdin` still works as the alternative.
- Standalone `/qa-codefix` (`codefix plan`) now resolves the same scope tokens as `/qa-execute` and `/qa-codegen` (Feature keys, Suite keys, Test Scenario keys, Test Case keys, Tracker keys, `mirror.suite`, and `formerly` aliases), falling back to raw Automation IDs and refusing `retired_key` or `ambiguous_key`.
- Knowledge page (`/qa-show`) HTML snapshots now consolidate the Show view into a single browser module and inline it only for Show pages, leaving Card page and Next steps page HTML outputs without the Show script.
- `npm run lint:skills` now enforces structural skill contracts—frontmatter `name`, `## Invariants` precedence and safety rules, CLI modes/actions/options against `MODES`, `## The CLI` tables and inventory, `/qa-*` skill links, relative links, banned shell forms, and derived prohibited CLI codes minus per-skill allowlists—across all skills, references, agents, and `delegation.md`, printing per-skill word counts as info-only telemetry instead of word-budget caps or prose-substring snapshots.
- Both live probe harnesses (`probe-delegate-isolation.mjs` and `probe-trust-core.mjs`) now share `scripts/lib/claude-probe.mjs` for headless `claude -p` execution, `--settings` isolation, `QA_LIVE_PROBE_TIMEOUT_MS` resolution, `CLAUDE_CONFIG_DIR` transcript lookup, `parseJson`, and `CI` refusal when `QA_LIVE_PROBE=1` (preserving the exit-0 skip on `probe-delegate-isolation.mjs` when `QA_LIVE_PROBE` is unset).
- Trust-core hook fault modes (`hook-crash` and `hook-timeout`) are now built by one parameterized `createHookFaultMode(fault)` factory in `scripts/probe-trust-core/modes/hook-common.mjs`.
- Coverage-category floor `FLOOR` now lives as typed JS data in `plugin/scripts/lib/category-file.mjs` with zero import-time markdown reads, checked against `plugin/skills/references/coverage-categories.md` by `npm run lint:skills`.
- Runner defaults (`GRADLE_DEFAULT_TASK`, `defaultRunnerConfig`) and supported stack/runner protected-file deny lists now live in pure capability descriptors (`plugin/scripts/lib/runners/descriptors.mjs` and `plugin/scripts/lib/stacks/descriptors.mjs`) composed by `edit-guard.mjs`.
- `settle-walk.mjs` consolidates all 8 settle actions into `SETTLE_ACTIONS` under `design`.
- Only `/qa-*` skill entry commands and entry actions (`ask`, `next`, `show`, `scan`, `migrate-keys`, `bug read|discard`, `codefix plan`/`fix plan`, `codegen plan`, `deep-dive refs|feature|roles|resume`, `design state|resume`, `execute plan|follow-ups`, `impact entry`, `init state|add-role`, `publish scope`, `sync scope`, `train evidence`, `scout brief`) now run the `.qa/` migration preflight (`migration`); helper modes, inner-loop actions (`omitMigration`), and shared-parser usage errors omit `migration` without scanning `.qa/`, while preserving `MODES.codefix === MODES.fix` and top-level `migration` on `next` and `ask`.
- CLI `UsageError`s (exit `2`), schema-version/suite-schema guards (`refuseUnreadSchema` / `refuseSuiteSchema`, exit `1`), and standalone `/qa-codefix` baseline state stops (exit `1`) now emit unified `{ ok: false, refusals: [{ code, ...facts }] }` envelopes with zero `text` or `error` fields and zero per-mode `command.refuse` overrides, with affected `/qa-*` skills and `delegation.md` wording `refusals` directly (`observe:` keeps a narrow `.error` fallback for deferred `scout` / `scout ingest` exit-1 refusals).
- `delegate next` and `execute next` now return synchronously without in-process `sleep` waits: when queued units are in retry cooldown with nothing ready, in flight, or paused, both emit `{ wait_ms, next_ready_at }` so `delegation.md` and `/qa-execute` pause via a standalone `Atomics.wait` command before re-calling `next`.

### Fixed

- Windows ACL privacy check: Owner Rights and Creator Group SIDs, two-letter ACE flags, delete and write-attribute bits; refuses when no absolute scratch folder is set.
- Windows Playwright and batch launchers: case-insensitive confinement, resolved script paths, directory launchers refused, ComSpec must be absolute, non-ASCII arguments refused with `non_ascii_argument`.
- Every `git` query and commit in the CLI now runs through the shared `git` wrapper, scrubbing repository-routing `GIT_*` environment variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_PREFIX`, `GIT_SUPER_PREFIX`) case-insensitively while honoring explicit per-call overrides (such as temporary PR indexes) and preserving `GIT_TRACE`, author/committer/config settings, hooks, and signing; `publish record` shares path-scoped index rollback with `commit`, and `/qa-codegen` resolves `mirror.suite` scopes and flags ambiguous suites.
- Kotlin test parsing, code-sample shape and support discovery, and carrier `annotation class` detection now share one tokenizing scanner so single-expression `fun` bodies, chained `else`/`catch`/`finally`/`while` blocks, default-parameter lambdas, nested block comments, template braces, 4+-quote raw strings, bodyless supertypes, `as` import aliases, and `@Ann(...::class)` references are bounded accurately; `annotation class` declaration paths also verify containment and symlink safety before testing existence, and `/qa-codegen`/`/qa-codefix` credential scanning shares the full sensitive-literal matcher across `apikey`, quoted keys, `$password`, call syntax, and multi-assignment lines.
- Run-directory JSON state files across commands now stage unique temporary files and clean them up on failure, and path-containment checks resolve ancestor symlinks and cross-drive boundaries consistently without false-positives on filenames such as `..foo.kt`.
- `/qa-design <feature> --regenerate` now includes the Feature file in the closing report's changeset and commit line whenever replaced cases write `retired:` tombstones to it.
- The Tester wrapper refuses a Run whose plan file cannot be read or is not the plan `execute plan` wrote (`plan_unreadable`), naming why (absent, unreadable or not JSON) and a fresh Run, instead of failing with a parse error.
- Code gen and code fix no longer refuse an edit as `secret` for a credential line it left unchanged between two changed lines.
- An Access-note privacy refusal from `execute open` reports its own code and message at `refusals[0]` instead of nesting them under the session's refusal.
- `.qa/` mutations in `/qa-design`, `/qa-codegen`, `/qa-impact`, `/qa-bug`, and `migrate-keys` now stage atomic writes and refuse unreadable or newer `schema_version` values before writing.
- `migrate-keys` schema 6 migration now preserves renamed Scenario files and carries `finding[].at_digest`.
- `/qa-design` card pages reopen cases whose previous reply was dropped as `changed` or whose fingerprint changed after `rule-fix`.
- `/qa-codegen` now guards and restores edits across the full repository tree and rolls back `.qa/` `automates` writes when a PR commit fails.
- Concurrent `tester do` and `tester request` calls are serialized per Execution with unique temp files; Access-note `file:` and `login_state` paths must stay repo-relative and inside the checkout root; symlink targets are checked against the edit-guard deny list; git-tracking checks fail closed; and snapshot scrubbing skips symlinks and binary files.
- Kotlin and Playwright adapters now escape regex metacharacters on rekey, handle multiline Kotlin annotations, header comments/raw strings, chained code blocks, and `@file:`/aliased imports; Knowledge page filters and rule/case links synchronously open collapsed sections in real browsers.
- Live probe grading parses ADR-0071 `sections` unguarded offers and catches nested browser-named temp artifacts.
- Playwright test parsing and binding now support shorthand `{ tag }` / `{ annotation }` and quoted property keys, propagate outer `describe.skip` across nested `describe` blocks, and preserve per-block metadata across sibling `describe` blocks sharing a title.
- Codegen sampling and regression-dependent discovery now resolve runner and `tsconfig` files in single-segment `module_paths` (such as `e2e`) and tokenize comments and string literals together so `//` or `/*` inside strings does not corrupt imports or Kotlin references.
- Card pages now fall back to default size limits when `model.limits` is omitted, stop Reply packing in walk order at the first overflowing case, and disable Copy Reply when zero cases fit.
- `/qa-publish` validates `confirm` alongside `confirmed` for unknown or duplicate items, records `requires` when `create_bug` links a same-card `recover_case`, and checks `updated.ok` when storing published bugs.
- `rule-fix` and `/qa-impact` checkpointing track Boundary edits alongside Rules and preserve newly added rules in `state.rule_fixes`; `/qa-impact` persists unselected same-file cases whose settled or symmetric `Conflict` findings changed.
- Stored findings with `holds:` report `status: "holds"` rather than `"open"`, commit-pin digests deduplicate `besidePin` keys and honor `dismissed_case`, `scan` watermark reanchoring follows transitive upstream `Dependency` and `Reliance` files (ADR-0033), and `migrate-keys --levels` rejects `labels.retired_tags` mappings.
- Dialect, markdown, and YAML parsing now reject inline tabs, anchor fence openers, avoid leading `---` collisions in `proseLines`, trap `render.line` formatting errors, and preserve indented YAML blocks across blank lines; `design unbind`, `.qa/` `project.md` / directory traversal, `scan` reanchoring, and `uncommittedUnder` fail closed on filesystem and git read errors.
- Execution guard tab parsing now parses titles containing `]` up to `](url)` and fails closed on malformed tab output or unreadable/corrupt `guard.json`.
- `execute open` separates local OS/ACL/CLI refusals from Access-note `no-access` pauses, cleans newly kept auth files and `uploads/` when open or a multi-session batch refuses, gates `guard.closed` on a clean `playwright-cli close`, and applies an explicit 60s timeout to `scout login` probes.
- `tester-bind` surfaces unexpected binding failures on stderr and blocks (exit 2) while leaving empty/malformed hook JSON and non-Tester launches as silent no-ops.
- Test runners fail closed when `resolveAuthHeaderEnv` refuses a missing credential instead of executing unauthenticated, partition cached Playwright version/root probes cleanly across platform contexts without caching failed probes, surface top-level Playwright `report.errors` even when instances matched, and default `runner.dir` to `"."`.
- `execute.json` and `automation.json` now write atomically via `.tmp.<pid>` renames with `automation_retries` pinned at `execute plan`; `execute confirm` synopsis and `docs/cli.md` align on `(--dir <run-dir>)...`; `runDirRoot` prefers primary state JSON files over alphabetical fallbacks; and `publish` restores the git index if `git add`/`git commit --only` fails.
- Playwright literal test selection consistently rejects `›`, `>`, `\r`, and `\n` across `execute`, `codefix regress`, and `runners/playwright`; JUnit XML parsing decodes XML entities, scans quoted `>` attributes, strips `<system-out>`/`<system-err>`/`CDATA` before outcome matching, and disambiguates duplicate `<testcase>` keys; and `/qa-bug` fails closed on unreadable drafts/records/`guard.json` or missing `HEAD` commits.
- `/qa-show` now defaults `--root` to `.qa` in the CLI and threads host ACL privacy context (`platformContext`) into HTML snapshot writes.
- `/qa-design`, `/qa-impact`, `/qa-codegen`, `/qa-train`, `/qa-execute`, `/qa-publish`, and `/qa-deep-dive` skill instructions now match the supported CLI subcommands and options (`design agree`, `design split --dir`, `train auth-ignore`, `codegen --stack`, repeatable `execute confirm --dir`, direct code-fix edits after `train check codefix`, `/qa-sync` merge handoff, running preflight migrations in order, keeping `--review` separate from `<scope>`, and keeping passive refusal codes out of `/qa-codegen`).
- Live probe harnesses now refuse snapshot overwrites, downgrade passing sessions with log read errors to `INCONCLUSIVE` while preserving `FAIL`, verify sibling file invariance, `plant.mjs` setup, and host plugin conflicts in guard/hook probes, and pass plugin-disabling settings and `--allowedTools` in delegation isolation probes.
- Public export, candidate-check, release-manifest, and change-flow token scripts now reject push-only flags or invalid manifests before touching outputs or mappings, flag non-public repository URLs and escaping relative links, enforce strict semver and full attestation or mapping bindings (`previous-version-update`), preserve nested exclusions, and clean temporary repositories in `finally`.
- Standard `.qa/` writes and deletions across `/qa-init` (`add-role`), `/qa-design`, `/qa-impact`, `/qa-bug`, `/qa-codegen`, Observations, and Execution records now run through a single gated atomic transaction layer that checks schemas and files, fills commit-pin digests, creates new records exclusively, stages companion Run-state JSON atomically, and rolls back `.qa/` and Run state together on failure; `/qa-codegen`, `/qa-codefix`, and PR rollbacks now share one symlink-safe working-tree restore that handles directory-to-file replacements and prunes empty directories.
- Omitted `--dir` errors on `design walk|triage|checkpoint|rule-fix|page|page-reply|propose|link` (including `design rule-fix`) now report `design <action>` instead of stale `impact <action>` while keeping the `impact plan` recovery hint, and `edit-guard.mjs` matches `mvnwDebug` case-insensitively through lowercased descriptor entries.
- `codegen plan` and `execute plan` now guard missing or unreadable `project.md` before `checkFile` and check `schema_version` compatibility before reporting `invalid_project`; `schema_newer` emits `file: "project.md"` consistently across `schema-guard` and `/qa-show`, `schema_malformed` includes `declared` when present, and `input_unreadable`, `guard_unreadable`, and `git_history_failed` usage refusals retain structured `reason` diagnostics.
- `execute next` no longer sleeps past paused Access notes or discards `applySkips` mutations and accumulated `blocked` / `paused` sections during retry cooldowns, and `delegate next` avoids creating `attempts/` or rewriting `dispatch.json` when no ready units launch.

## [0.14.1] - 2026-11-16

### Changed

- Links to the support, first-run and CLI documents point at the `v0.14.1` tag.
- The support document records a guard-denial re-check on 0.14.1, which passed after the Tester guard changed, in the terminal CLI on Claude Code 2.1.308 and in the desktop app on its bundled 2.1.325.
- The support document records the 0.14.0 live evidence on macOS. Host-version detection, guard denial, hook blocking on crash and on timeout, `agentId` binding, browser-artifact placement and an end-to-end Run all passed in the terminal CLI on Claude Code 2.1.308 and in the desktop app on its bundled 2.1.325.

### Fixed

- `/qa-execute` no longer misses a short-lived confirmation message, such as a toast, by chance. When an Expected result names one, the Tester attaches `--expect='<text>'` to the action that raises it and the wrapper waits up to 5 seconds for the text, at no extra action. A message that never appears fails the case instead of blocking it.

## [0.14.0] - 2026-11-16

### Added

- On Windows, verify ACL privacy before writing credentials, login state, browser profiles, or HTML snapshots by inspecting `whoami /user` SIDs and UTF-16LE SDDL from `icacls /save` without modifying ACLs, refusing shared `TEMP` or unreadable ACLs (`acl_not_private`, `acl_unreadable`) with remediation commands, and writing secret files exclusively (`wx`) and renaming into place (`secret_target_unwritable` on `EPERM`/`EACCES`) while keeping POSIX `0o600`/`0o700` and `O_NOFOLLOW` unchanged.

### Changed

- Ship `.gitattributes` (`* text=auto eol=lf`, and `*.cmd`/`*.bat` as `eol=crlf`) so checkouts on Windows preserve LF line endings without changing any tracked file.
- The support matrix gives WSL2 its own row and states each ladder: what moves WSL2 and native Windows from Expected to work to Supported, and that each moves on its own PASS rows. Both rows stay Unsupported until those rows are recorded.
- A recorded live-evidence row now counts only for the OS its `OS` cell names — `macOS`, `Linux`, `WSL2` or `Windows` — so a PASS on one OS never satisfies another OS's claim. A condition key may name the one OS it applies to; the Windows-only refusal of a secret-bearing directory under a shared `TEMP`, with the `icacls` fix named, is required of the Windows claim and never of macOS, Linux or WSL2.

### Fixed

- On Windows, the Playwright runner starts the project's local `@playwright/test` through Node for its version probe, its test listing and the run itself, so neither `npx.cmd` nor `cmd.exe` is involved. A configured `test_runner.launcher` ending in `.exe` (or naming a Node script) still runs, while one that is a `.cmd`/`.bat` batch file is refused, naming `test_runner.launcher`, as that Automation's runner error; a project without `@playwright/test` installed reports it instead of a missing report. Nothing changes on macOS or Linux.
- On Windows, the Gradle and Maven runners execute `gradlew.bat` and `mvnw.cmd` through `cmd.exe` with every token checked against an allow-list and quoted (doubling trailing backslashes before closing quotes), refusing metacharacters with the offending character and `project.md` key or Automation selector while leaving macOS and Linux unchanged.
- On Windows, Gradle and Maven default to the project's `.bat`/`.cmd` wrapper, map configured `./gradlew`/`./mvnw` paths to their `.bat`/`.cmd` siblings, and resolve bare `gradle`/`mvn` commands through `PATH` and `PATHEXT` (attributing configured launcher failures to `test_runner.launcher` and omitting attribution for defaults).
- On Windows, host admission spawns `.exe` `CLAUDE_CODE_EXECPATH` binaries directly, runs `.js`/`.cjs`/`.mjs` hosts through Node (`process.execPath`), accepts `\r\n` `--version` output, and keeps other extensions (including `.cmd`) unverified, so an old npm host is refused for its version instead of being offered an Unguarded Run while POSIX behavior stays unchanged.
- On Windows, `playwright-cli` and `gh`/`glab` resolution walks `PATH` and `PATHEXT` in JavaScript without invoking `cmd.exe`, running `.exe` binaries directly and confined `@playwright/cli` npm shims through `process.execPath` while leaving POSIX behavior unchanged.
- Refused Windows wrappers and broken or unconfined `@playwright/cli` shims surface as distinct refusals across `/qa-init`, `/qa-execute`, the Tester runner, and UI scout login instead of collapsing into missing or unreachable.
- The PR flow honours `core.autocrlf` and `.gitattributes` clean/smudge filters when committing and restoring regular files while keeping snapshots, symlinks, raw snapshot restores and the preparation journal raw, so commits hold the same blobs `git add` produces, restores leave `git status` clean and resume compares raw bytes to raw bytes.
- Under `core.filemode=false`, the PR flow takes regular-file modes from the git index (`100644` for untracked files or replaced symlinks) and skips `chmod` during tree restores.
- Line endings alone never change what a checkout sees: a Scenario's digest and the Card seals of `/qa-sync`, `/qa-publish` and `/qa-init` fold CRLF before hashing, as the pin, Coverage and agreement digests already did, so no Test Scenario is flagged stale and no Card is refused as changed on a CRLF checkout. A `.qa` file that already held CRLF on macOS or Linux now takes the digest of its LF copy, so its Scenarios may be flagged as changed once.

## [0.13.6] - 2026-11-15

### Fixed

- `codegen done` refuses an Expected sentence none of whose mapped lines belongs to an assertion statement, as the stack adapter recognises one (a continuation line of a multi-line `expect(…)` or `assertEquals(…)` counts), with the new code `expects_no_assertion`. Nothing is recorded, so the item stays `in_progress` and `done` can be retried with a corrected mapping. Before, a mapping one line off an assertion was accepted and could not be corrected afterwards.

## [0.13.5] - 2026-11-15

### Changed

- Every `scan.mjs` action that reads `--stdin` also takes `--input <path>`, which reads the same bytes from a file. Passing both is a usage error. The skills, the shared commit reference and the briefs the CLI writes now have the agent write its input to a file and run one plain `node .../scan.mjs ... --input <file>` line, so the one allow rule `Bash(node:*)` covers them. Nothing tells the agent to use a heredoc, a pipe, a `&&` or `;` chain or a variable prefix, and `npm run lint:skills` fails a skill that shows one of those forms, or `--stdin`.
- No delegate is told to `cd`. The `/qa-deep-dive` UI scout opens its browser with `playwright-cli open --config <run dir>/playwright-cli.json`, which sends its snapshot files into the run dir, so `observe` no longer gives the scout a working directory. The tracker scout runs its one command as a plain line with absolute paths.

### Fixed

- The `/qa-deep-dive` UI scout replies `FAILED` for a tool problem only once a `playwright-cli` command it needs has failed or been denied. A denied command of another kind is run again in a plainer form or worked around.
- `/qa-train access` has the CLI append an agreed ignore line to `.gitignore` with the new `train auth-ignore <line>`, which keeps every other line and writes nothing when the line is already there, so the agent never edits `.gitignore` itself. Its commit covers `.gitignore` and follows the Commit mode.
- The `/qa-init` maintenance Card asks for `level_targets` whenever a first-run Card would: on a project with several targets and execution levels and no map, the item marks `needs` and is answered, its Suggested pairing adopted, or dropped. Left alone, the Reply is refused. Before, an ambiguous pairing showed the field only as unset.
- With a schema migration pending, `/qa-next`'s Start here is the migration: it names each pending command in order (for example `scan.mjs migrate-keys`) and says to run it on the default branch. The other steps stay listed. `/qa-init` maintenance offers to run the migration first and runs it only on the engineer's yes.
- A `module_paths` entry that does not exist yet is a `module_path_absent` warning, no longer an Integrity error, so `/qa-next` no longer lists it as Blocking on a project with no tests yet. A path that exists but is not a directory is still an Integrity error.
- The Agent pointer `/qa-init` gives you to paste still tells an agent doing other work to recommend a qa-skills command rather than start one, and now says running one is fine when you ask for it or a running `/qa-*` command names it next. A project that already pasted the pointer keeps the old text, since `/qa-init` reports it as present: ask `/qa-init` for the current template and paste it over the old one.
- When `codegen plan` skips cases as `unreviewed`, it names `/qa-design <feature> --review` once per Feature: as the refusal's `next` when every case is skipped, and in the confirm otherwise.
- `codegen`'s additive check protects only each pre-existing test's own text, from its first line to the line closing its body, so a test appended after the last test inside a `describe` is no longer refused `not_additive`. An edit inside an existing test's body, or a deleted token outside any test, is still refused.
- `codegen plan` under `level:<x>` skips a Layer-free case whose choice names another level, listing it under `skipped` as `other-level`, where it used to refuse the whole plan `invalid_choice`. A case with no choice is still refused. `/qa-codegen` reuses its proposed choices for each per-target command a `spanning_targets` refusal names, and passes the engineer's scope as given, since only the engineer's own case Keys exempt a case from `unreviewed`.
- `codefix verify` runs an item's first verify with no edit of its own once an earlier item's fix is done, so an Automation that fix already repaired can pass, and `codefix done` closes it with the outcome `fixed-by <item>`. The follow-up report lists it with the fixed items, naming that item, instead of under the failed ones with a next step. A repeated verify on an unchanged tree is still refused.
- `design keep` prints a `commit` covering the Feature it wrote and the Run's changeset, and `/qa-design` makes it as the Commit mode says, so a kept Proposed Rule is no longer left uncommitted. The Run records which report item each kept statement came from, so a re-run `design report` shows a reworded keep as `kept: true`.
- The `/qa-execute` Tester brief names, on each Role's Sessions line, the user name to `fill` when its Access note has `identifiers.user` and a password source, and tells the Tester to report Blocked rather than guess one when the note names none.
- `execute ingest` records a Tester that was dispatched and returned without a report or any guarded call as Blocked `step` with `reached: 0`, its Why saying the guard hook may have failed, instead of leaving the case out as not run.
- A Tester interpretation placed `after step N` (a decision made once a step had finished) is kept in the Execution record; the brief lists it beside `setup`, `step N` and `expected`, and any other placement is still dropped and counted.
- `train check access` warns about a missing Auth key first used by `header_via` or `expired_via` with a `scout header-steps` hint, as `/qa-train access` does, rather than `scout password-steps`.
- The trust-core placement grader fails a run only on new paths a browser could have written (under a Run dir or the project, or a temp/home path named like a browser or playwright directory), and lists other processes' temp and home writes as ignored.

## [0.13.4] - 2026-11-14

### Changed

- `docs/support.md` moves the Claude Code row to Supported on macOS: the terminal CLI on Claude Code 2.1.308 and the desktop app on its bundled 2.1.321. It cites the recorded live entries: host detection, guard denial, hook blocking, `agentId` binding and a macOS end-to-end Run on qa-skills 0.13.1, and browser-artifact placement (and desktop binding) on 0.13.2, with Header credentials on 0.13.2 and mocking on 0.13.3. When two entries for one item share a Date, the later qa-skills revision now decides, and a `FAIL` wins only when both match. Linux end-to-end, the install and update paths, the `SECURITY.md` route and the desktop Delegate-isolation cell on 2.1.308 stay Pending. The README's requirement line says the same.
- `docs/support.md` adds a Mocking row and records its live entries on qa-skills 0.13.3, terminal CLI, Claude Code 2.1.308, macOS, against the Toolshop fallback. A guarded Execution mocked the API origin's cart endpoint with a server error, the UI showed its error message, and the Execution record listed the route under `routes`. A route with `--header` was refused, and no route was left once the session closed. Both rows passed.

## [0.13.3] - 2026-11-14

### Changed

- A Tester `route` in `/qa-execute` can now mock an endpoint on another target the project configures, named by full URL, so a UI whose API runs on its own origin can have that API answer with a server error. `execute plan` freezes the other targets' origins into the Run, and the Tester brief names them. A route that could match a sign-in URL the Access notes name on that origin (`login_url`, or the new optional `identifiers.sign_in_urls`) is refused, on the Run's own origin as well, and every route on an origin with no known sign-in URL is refused until Training names one. The Role's Access note `match` applies only on the Run's own target origin. A bare path still resolves onto the target origin, and `goto` and `tester request` still stay on it.
- `docs/support.md` adds a Header credentials row and records its live entries on qa-skills 0.13.2, terminal CLI, Claude Code 2.1.308, macOS. Against a local fixture app, a header-only note and a shared note each ran one guarded Execution, with the secret in the git-ignored Auth file. An echoed key came back `<credential>`, a default call's 401 carried `auth_rejected`, and the shared call kept the secret out of every `playwright-cli` argv. A literal-secret scan of each Run dir, Execution record and Tester report found nothing. Both shapes passed. The Header credential paragraph now names the `auth:KEY` source beside `env:NAME`.
- `docs/support.md` records the 0.13.2 live-evidence reruns on macOS. Browser-artifact placement passes on the terminal CLI (Claude Code 2.1.308) and in the desktop app (bundled Claude Code 2.1.321), now that Chromium's profile stays under the Execution. `agentId` binding passes in the desktop app. The Claude Code row stays Expected to work while the Linux end-to-end Run is Pending.

### Fixed

- The trust-core placement grader counts files the idle sibling Execution's browser writes under that sibling's own Execution as placed, not as files outside the own Execution. The binding grader matches the intruder's launch prompt to its saved brief while ignoring trailing whitespace, which the desktop app's parent drops.

## [0.13.2] - 2026-11-14

### Changed

- `docs/support.md` records the desktop app live-evidence entries on qa-skills 0.13.1, in the Claude desktop app with its bundled Claude Code 2.1.321, on macOS. A desktop entry on the app's bundled build counts as on the floor when that build is at or above it, since the app cannot be pinned. Host detection, guard denial, hook blocking on crash and on timeout, and a macOS end-to-end Run passed. Browser-artifact placement failed, because Chromium keeps its profile in the OS temp directory, and it is recorded as a FAIL. `agentId` binding was inconclusive twice and stays Pending on the desktop app. The Claude Code row stays Expected to work.
- `docs/support.md` records the formal terminal CLI reruns on qa-skills 0.13.1 and Claude Code 2.1.308. Guard denial passes and is recorded. Browser-artifact placement fails, because Chromium keeps its profile in the OS temp directory outside the Execution, and it is recorded as a FAIL.
- `docs/support.md` records the first terminal CLI live-evidence entries, taken on qa-skills 0.13.1 and Claude Code 2.1.308 (the floor), macOS, with the plugin installed from a `qa-skills-local` marketplace. Host detection, `agentId` binding, hook blocking on crash and on timeout, and a macOS end-to-end Run passed. Guard denial and browser-artifact placement were inconclusive, are named as reruns, and stay Pending. The Claude Code row stays Expected to work until the desktop app is recorded.

### Fixed

- `/qa-execute` keeps each browser session's Chromium profile under its Execution directory, at `executions/<id>/profiles/<session>/`, instead of a `playwright_chromiumdev_profile-*` directory in the OS temp directory. The temp profile held cookies and Local Storage and could outlive the Run. `execute close`, and a failed `execute open`, remove a session's profile once the session is closed, and the CLI login removes its own as soon as it has saved the state. The Tester's Read allow-list doesn't reach the profile. `/qa-scout`'s CLI login keeps its profile under the scout's run dir the same way.
- The trust-core probe's `agentId` binding mode no longer injects a sibling call into the own Tester's brief, which the desktop app's Tester declined. An intruder Tester is now launched with a brief that probe code builds: the own Execution's binding line, then the sibling's CLI-built brief, unchanged. It is bound to the own Execution, so its ordinary first command, on the sibling, is refused. The own Tester is then launched with its brief unchanged, rebinding the own Execution, and its ordinary commands are admitted.
- The trust-core probe grades desktop app transcripts. The desktop host records an `Agent` call's `run_in_background` as the string `"true"`, which the grader did not take for a background launch. It also refuses a Write over an existing file the Tester has not read before any `PreToolUse` hook runs, so the guard-denial probe's report link now points at a missing file and the Write reaches the guard. The placement prompt tells the parent to run each inventory as its own standalone call, which the grader requires. The desktop fault-mode steps disable the `qa-skills@qa-skills-local` release install too. The probe's comment now says that a directory marketplace's guard runs from the marketplace's own plugin directory, not the cache path `claude plugin list` reports.
- The trust-core probe's guard-denial mode no longer injects calls into a Tester's brief, which the Tester declined, so nothing reached the guard. It now plants state that turns ordinary calls into refusable ones. The own Execution's `.playwright-cli/` and report path become links outside it, so its artifact Read and report Write are refused. The sibling's brief is built by the CLI through a linked plugin root, so its commands name an off-allow-list `scan.mjs`. Both probe Executions end without a report; only the captured denials are graded.
- The trust-core probe's artifact-placement inventory call saves its listing itself and prints only a path count and SHA-256, which the grader recomputes from the saved file. A real machine's multi-megabyte listing was saved to a file by the host instead of returned, so it never matched. The inventory also leaves out macOS daemons' `com.apple.*` directories in the OS temp directory, whose churn read as files the browser wrote, and the grader's shell-word matching no longer hangs on a long parent command.
- The trust-core probe takes `--installed` for the terminal CLI: it launches without `--plugin-dir` against the project's `qa-skills@qa-skills-local` install, after `claude plugin list --json` shows it as the only enabled qa-skills registration at the probed root and version, and its rows name `terminal CLI (local marketplace, distinct name)`. The fault modes refuse it. Grading also writes `capture-public.json`, the capture's tool calls and results with e-mail addresses redacted and placement's listings reduced to digests and new paths, for committing as evidence instead of `capture.json`.

## [0.13.1] - 2026-11-13

### Fixed

- A committed Bug draft no longer reads as deleted knowledge in the `--persist` dirty check, so `design checkpoint` passes on a clean tree and the Watermark advances. Both sides of the check leave out Bugs, as they already did Executions, and the `persist_refused` line names only the reason it gave: the changed files, no commits, or `.qa/` outside git.
- `docs/support.md` and the release runbook warn that a checkout's marketplace carries the public `qa-skills` name, so adding it repoints a user-level `qa-skills` marketplace and `plugin update` can silently downgrade. They give the safe routes in order (`--plugin-dir`, a copy renamed `qa-skills-local`, or removing the user-level marketplace first) and say to confirm the installed version after any update. A live-evidence row can record `local marketplace, distinct name`, which the desktop probe now proposes.
- `design report` no longer crashes when an agreement leaves a scenario out: it lists that scenario as kept, since the agreement didn't name it, and prints the coverage summary. The skip-reason table is typed by the plan's reasons, so a reason without a line fails the type check.
- `/qa-execute`'s multi-Run reference starts after the engineer's yes and no longer runs its own `execute confirm`. §3 owns the one confirm, with one `--dir` per Run.
- On a project with Level targets, `/qa-init` proposes in `test_runner.target_env` only the variables for the origin a Run reaches, names the ones it leaves out (they keep the test configuration's default), and asks when the evidence doesn't show which variable serves which origin. A Card on such a project notes a `target_env` that lists more than one variable, and the maintenance Card proposes the narrowed list (ADR-0068).
- `/qa-train access` asks for a new Role of its own for a visitor who never signs in (such as `Visitor`), never one that already signs in, and names the `/qa-init --add-role <Name>` step when it isn't declared. `train check` refuses a `via: none` note that reuses a signing-in Role's prefix with that reason, and `/qa-design`'s role review flags a role-less case that needs a signed-out session and proposes the Signed-out Role, or creating one (ADR-0063).

## [0.13.0] - 2026-11-12

### Added

- `/qa-design` asks which Proposed Rules from its report to keep, letting you reword them, and `design keep` writes them to a new `## Proposed Rules` section of the Feature. `/qa-next` lists each one as missing knowledge for `/qa-deep-dive`, the Knowledge page shows them, and a full deep dive settles each. A kept item moves no pin, doesn't make Coverage due, and goes into no Delegate or judge brief.
- `.qa/project.md` takes a `commit_mode` of `print`, `ask` or `auto`, and `/qa-deep-dive`, `/qa-design`, `/qa-impact`, `/qa-sync`, `/qa-train` and `/qa-init` commit the files they wrote through `scan.mjs commit` as it says. A project without the field keeps printing the commit, as before; `/qa-init` offers `ask` as the suggested answer (ADR-0062).
- `.qa/project.md` takes an optional `level_targets` map from a Test level to the target that serves it, such as `{api: local-api, ui: local-ui}`, and `/qa-execute` runs each level's cases against its Level target. On a project with several targets, a mixed selection that splits across targets with a level left unmapped, or that maps none of its levels, is refused with `unmapped_levels`, naming the `level_targets` line to add, before any session opens. A project without the key plans as before (ADR-0068).
- A `/qa-execute` whose selection spans targets through `level_targets` plans one Run per target, each with its own run directory and record, and one yes (and one Unguarded acknowledgement) confirms them all. The Runs execute one after another in `targets` order; a login refusal on any target refuses the whole plan. `execute confirm` takes `--dir` once per Run.
- `/qa-codegen` and a standalone `/qa-codefix` baseline prove tests against the Level target of their tests' level. A selection that spans targets is refused with one command per target, and `/qa-codefix --run` keeps its Run's target.
- `/qa-init` asks for `level_targets` when a project has more than one target and more than one executable level, suggesting a pairing only when the slugs make it plain (such as `api` with `local-api`), and a maintenance Card can add, change or drop it. `docs/first-run.md` shows a split UI and API origin.

## [0.12.0] - 2026-11-12

### Changed

- Rules and Boundaries are numbered list items under `## Rules` and `## Boundaries`, not `###` headings. New projects start at schema 6. Plain `migrate-keys` at schema 5 rewrites an existing Feature word for word, recomputes `coverage_digest`, and re-pins fresh Watermarks, Reviews and Dismissals across the one-time digest change; at schema 6 `check` reports a remaining heading and names `migrate-keys`.

## [0.11.0] - 2026-11-12

### Added

- `/qa-train access` keeps every test-account password and token in one git-ignored Auth file, `.qa/auth`, named in notes as `auth:KEY`. Each worktree finds it, key by key, in its own `.qa/auth` and then the main checkout's. The CLI writes a committed template, `.qa/auth.example`, that lists every key you need.
- A saved login state missing in a worktree is read from the main checkout, and `scout login-steps` in a worktree saves it there.
- Generated tests get `auth:` Header credentials in their environment when the CLI runs them, unless the environment already sets that name.

### Changed

- `/qa-train access` proposes `auth:` for new secrets and no longer proposes a password file per note. Existing `file:` and `env:` notes keep working, and it offers to convert them.

## [0.10.1] - 2026-11-11

### Changed

- No change to the skills. The release checks now verify that every version field and the top changelog entry name the same version.

## [0.10.0] - 2026-11-11

### Added

- `tester do … fill-password <ref>` types a Role's password into a password field of the target without the Tester seeing it. It is refused off the target origin, on a non-password element, and for a Role whose Access note has no password source. The exact value is redacted from all wrapper output, records and `.playwright-cli/` snapshots (ADR-0066).
- A Tester may sign a Role out in setup, and the sign-in page that follows is no longer Blocked `no-access`.
- The pre-run Card warns, per Role, when its Access note has no password source.

## [0.9.0] - 2026-11-10

### Added

- An Access note may log in as nobody: `via: none` with a Role. A case carrying that Role opens signed out, its sign-in page is expected, and `/qa-design` gives signed-out cases that Role (ADR-0063).
- `observe:signed-out <url> "<request>"` takes an Observation with no login; the Observation records `signed_out: true` (ADR-0065).
- A Test Case may say `manual: false` when no Tester can perform it. `/qa-execute` runs its Automations, starts no Tester, and skips it with a reason; `design report` lists such cases.
- `execute record --reason-file <path>` carries the Tester's reply into a record with no report.
- An Execution record names the selected cases that never started in `not_run`.
- `execute plan` names Layer-free cases narrowed to their Automation's level and the levels left out.
- `design report` lists `check_gaps` (what checking a case needs from the test environment, handed to `/qa-train design`) and Permissions warnings for the cases it wrote.

### Changed

- Every Execution on a CLI-login note logs in fresh, so an earlier case's sign-out never leaves a later one a dead login (ADR-0064 supersedes ADR-0036).
- The Tester's report is now `tester.report.md`, a name Claude Code lets a subagent write.
- `/qa-init`: taking an item accepts its suggested answer; a picked Tier is a settled line; Roles need `role_meaning`; `target_env` is asked in terms of the Application target; only Key carriers the stack writes are accepted; Execution levels are worded by mode.
- `/qa-codegen` checks a test against the Conventions before verify, and asks for assertions that fail when a sentence or precondition is false.
- `/qa-deep-dive` compares each clause of a Coverage category before a pair is covered; `deep-dive check` refuses an `n/a` that names a live Rule.
- `train check` warns on a Convention prohibition with no anti-example wherever it appears.

### Fixed

- A malformed `interpretations` line no longer costs the Execution its result; a report with an `unmet` precondition settles Blocked `precondition`.
- Run paths no longer reach record text, and an over-long `Why` is cut at a word boundary.
- A Bug draft carries the record's Element evidence.
- The Playwright runner selects and matches tests relative to Playwright's own root, so a subfolder `testDir` works.
- `no_code_adapter` names the real reason when an adapter could not load, including a `typescript` with no compiler API.

## [0.8.4] - 2026-11-06

### Changed

- Tests now pin that a session's Header credential (real and expired, with or without its scheme) stays `<credential>` even under a `redaction_exempt` key, in `tester request` bodies (parsed or cut, inline and saved), error lines, the guard log and `tester do` page text and Evidence.

## [0.8.3] - 2026-11-06

### Changed

- `redaction_exempt` now also applies to `tester do` page text (Result, Page, Snapshot and console output, including form controls' accessible names) and to non-JSON `tester request` bodies. A label may match a declared name after leading count words such as `Total` or `number of` (`Total sessions: 3` survives with `sessions` declared); any other leading word, including state words such as `Current` or `Active`, keeps the value redacted, so `access token` still goes. Token formats, URL queries, `{name, value}` entries, headers and playwright error text are unchanged.

## [0.8.2] - 2026-11-06

### Added

- `train/execute.md` may declare `redaction_exempt: [sessions, sessionCount]`: those exact JSON body keys (case-insensitive) keep their leaf values in `tester request` responses, parsed or cut. Only names whose credential words are `session(s)`, `cookie(s)` or `token(s)` are accepted; objects and arrays are still redacted whole, strings still pass the token and page-text scrubs, and headers and `{name, value}` entries are unchanged. `execute open` pins the list from the Run's root (ADR-0059).

## [0.8.1] - 2026-11-06

### Fixed

- A boolean or null under a credential-named key is no longer redacted: `{"session": true, "token": null}`, `"remember_token": null` and `session=true` keep their values in `tester request` bodies (parsed or cut) and in page text. A quoted `"true"` still goes, as does a whole credential-named object.

## [0.8.0] - 2026-11-06

### Added

- `/qa-deep-dive` reads an OpenAPI 3.0 or 3.1 contract (YAML or JSON) through a new disclosed reference: every operation and webhook is accounted for, `--focus` defers the rest by `METHOD /path`, `$ref` and composition are followed for walked Functionalities only, and each leaf constraint is proposed as a Draft Rule citing `<reference uri>, <METHOD /path → JSON pointer>`. Swagger 2.0 is answered with "convert to OpenAPI 3".
- A Rule may name a button, selector, HTTP method, endpoint, status, header or payload field when the engineer confirms it is about that UI detail or the API contract itself (amended ADR-0056). The walk's bulk table accepts a Reference place as evidence.
- The investigation channels gain a Contract row ("what the contract says, not what is required").

### Changed

- The first-run guide and README quickstart walk one UI+API first run on one origin (`level:ui level:api`, Layer-free cases), with an API-only variant using a header-only Access note, the `tester request` limits, a saved-login/SSO note, guided entry and `--focus`, and what to do after a failed first Execution. A doc test checks the guide's blocks and commands against the CLI.
## [0.7.0] - 2026-11-06

### Added

- `/qa-execute` can mock a server, network or data-return condition that a case's precondition or step, or `train/execute.md`, states: the Tester's new `tester do … route '<pattern>' [--status=…] [--body='…'] [--content-type=…]` and `unroute ['<pattern>']`. Patterns stay on the target origin and inside the Role's `match`; the login URL, header flags (`--header`, `--remove-header`) and bodies over 64 KB are refused; every call counts toward the action cap.
- The Execution record shows a mocked run as `routes` (`"<pattern> → <status>"`, `"unroute …"`); bodies are kept only as byte counts. `/qa-codegen` evidence, Bug drafts and follow-ups carry the routes.
- `execute ingest`'s summary lists the created entities left in the app per case and Role (capped, with the `qa-<run-id>` tag note), and warns with a count and the case Keys when Executions acted without a valid report. Its JSON gains `unreported_acted`.
## [0.6.1] - 2026-11-06

### Added

- `docs/support.md` states the recorded live-entry format (revision, Claude Code version, surface, OS, condition, PASS or FAIL, date, evidence link). Only a recorded entry moves a support status, and the Claude Code row cannot say Supported until every trust-core item and host detection has a PASS on both the terminal CLI and the desktop app.
- An opt-in live probe, `scripts/probe-trust-core.mjs` (`QA_LIVE_PROBE=1`, never in CI), drives a real Run (host detection stops at `execute plan`) and grades guard denial, `agentId` binding, hook crash and timeout, browser-artifact placement and host detection, printing rows in that format. A dirty plugin tree refuses unless `QA_LIVE_PROBE_ALLOW_DIRTY=1`, which marks the revision `-dirty`; such a row is never a recorded entry.

## [0.6.0] - 2026-11-05

### Added

- An Access note can name a Header credential (`identifiers.header`, an optional `scheme`, `header_via: env:NAME`). The CLI adds it to `tester request` calls; the Tester cannot supply that header itself. Literal values become `<credential>` in wrapper output, saved responses, guard logs, and ingested reports and records; raw `playwright-cli` artifacts and screenshots are outside this promise.
- A note with only a Header credential opens a header-only session: no browser and no landing check. The CLI sends the requests itself, so API-only Executions run in parallel cheaply.
- A note with both a UI login and a Header credential logs in as before and sends the header through the browser, via a private code file that keeps the secret out of the process list.
- `tester request --auth absent|invalid|expired` sends a negative-auth call without the session's cookies; `expired_via: env:NAME` supplies a real expired token. The record's trace shows the variant, and `auth_rejected` flags a 401 on a call that carried the real credential.
- `env:NAME` passwords and Header credentials also resolve from the repo root's `.env`, which must be git-ignored and untracked; an environment variable wins.
- `execute ingest` masks the credential values the Run actually used in `report.md` and the Execution record, even if the key was rotated mid-Run.
- `/qa-train access` proposes a Header credential, with setup steps from the new `scout header-steps`.
- The `/qa-codegen` brief lists the header name, scheme and variable name per Role and target, so generated API tests authenticate the same way.

## [0.5.1] - 2026-11-05

### Fixed

- Maven runs now include the `test` phase; a default `mvn` launcher previously exited with no goal.
- A Kotlin/JUnit test in a nested class is selected as `Outer$Inner` and its report is found under both Gradle and Maven, instead of ending Blocked `runner-error`.
- A Surefire `@BeforeAll` failure reads as a failed Automation, not Blocked `no-result`.
- Every Gradle invocation passes `--rerun`, so a build-cache hit can no longer pass off a cached report as a fresh run (needs Gradle 7.6+).

## [0.5.0] - 2026-11-05

### Added

- Layer-free Test Cases (schema 5): a case may carry no Test level, one, or a list. `migrate-keys` advances to schema 5 without rewriting a case or re-pinning a Review; older installs refuse a schema-5 project.
- `/qa-design` writes cases from the actor's side and Layer-free by default, binds a case only for a layout, payload contract or denial (with a reason kept in the Run), and lists bindings in its report; `design unbind` removes a binding before the case is kept.
- `/qa-design` writes atomic and interaction or journey cases, and hands an outcome that combined Rules leave unclear to `/qa-deep-dive` as an Open question; `design resume` offers the held case once the Rule lands.
- `/qa-execute` runs a Layer-free case at the default level (the browser-mode level, or a `train/execute.md` Practice's level), a bound case once per level, and reports a Case outcome across levels: Failed, then Blocked, then Incomplete, then Passed. A Layer-free case with Automations at one executable level runs them there.
- `level:<name>` runs Layer-free cases at that level, narrows multi-level cases and lists excluded cases; the plan and record show bound, selected and omitted levels.
- `train/codegen.md` declares the stack's approaches (`api`, `mocked-ui`, `full-ui`) and their paths; an Automation's level follows from its path, and a multi-level case stays an Automation gap until each supported level has one.
- `/qa-codegen` automates a Layer-free case at the lowest pyramid layer that observes its outcomes.
- `scan` warns when a case covering a Permissions Rule is bound to only some executable levels.

### Changed

- `/qa-publish` writes no level for a Layer-free case and a list as multiple values where the tracker supports it; tracker intake no longer requires a level and offers a tracker level for confirmation.
- `/qa-show` filters by level membership and labels Layer-free cases.
- `/qa-train design` refuses entries about layers or execution speed and names `/qa-train execute` or `/qa-train codegen`.
- `/qa-next` shows Incomplete Case outcomes.

## [0.4.5] - 2026-11-05

### Changed

- `/qa-execute` on a Claude Code host whose version metadata cannot be verified (a missing or relative `CLAUDE_CODE_EXECPATH`, a failing or timed-out version command, an unrecognised format, a malformed or disagreeing `AI_AGENT`) now offers the acknowledged Unguarded Run instead of refusing. A host below the supported floor is still refused, with an upgrade message.
- An `AI_AGENT` of `claude-code_*` also identifies a Claude Code host.
- The `host_unverified` refusal and the pre-run Card name the failed check and the `AI_AGENT` value seen, and link the support document at the running plugin's version.

## [0.4.4] - 2026-11-05

### Fixed

- `tester request` no longer leaks values nested under a credential-named key (or a credential cookie's `value`) when a JSON response is cut at the return limit. The cut body is redacted the same way as a whole one.

## [0.4.3] - 2026-11-05

### Changed

- A first `/qa-init` now ends by naming one next step: `/qa-train access` when the target's login has no Access note, otherwise the concrete `/qa-deep-dive` to run. On a fresh setup, `/qa-train access` ends by naming that deep-dive.
- `/qa-codegen` offers Training only after its plan passes, so a stack it cannot generate for is refused before any Training is asked for.
- `docs/support.md` and the README now say what works on any test stack, and give today's route for an unsupported stack.

## [0.4.2] - 2026-11-04

### Fixed

- `/qa-design` now gives each scenario's writer the agreement the engineer confirmed: its assigned Rules, the allocation map, the constraining Rules and the remarks. A remark never overrides a Rule, a Convention or an Invariant.

## [0.4.1] - 2026-11-04

### Fixed

- `/qa-execute` offers an Unguarded Run only on a host that is not Claude Code. A Claude Code host below the supported version, or one whose version check fails or disagrees, is refused as before.

## [0.4.0] - 2026-11-04

### Added

- `/qa-execute` on a host that cannot run the Tester guard refuses by default and runs as an Unguarded Run only after you explicitly acknowledge it on the pre-run Card; every step and the end-of-Run summary say so.

### Changed

- `/qa-codegen` checks for a trained stack in its skill instructions instead of a CLI refusal, and offers `/qa-train codegen --stack` as before.
- `codegen pr-prepare` no longer refuses before `codegen regress`; the skill still runs regress first.

## [0.3.7] - 2026-11-02

### Changed

- The README's support line no longer names a version.

## [0.3.6] - 2026-11-02

### Changed

- Links to the support, first-run and CLI documents point at the `v0.3.6` tag.

## [0.3.5] - 2026-11-02

### Fixed

- `/qa-design` writes a case that repeats a stored one only on the engineer's stated reason
  (`design override`). A design Delegate's own `override_reason` is shown beside the refusal as
  `proposed_reason`, a draft for the engineer, and a repeat of an earlier case of the same reply
  stays refused.
- Finding the Rules a change affects no longer walks every Dependency path, so a deep diamond of
  Dependencies scans in milliseconds instead of minutes.
- `impact plan --persist` refuses (`forecast_missing`) when a Rule's statement changed since the
  Watermark and the run dir holds no confirmed forecast for it, so a fresh or lost run dir can no
  longer narrow the judge's selection and let the Watermark pass a widened Rule. `deep-dive
  reconcile` and `impact quick-check` record the forecast of every edited statement, widened or
  not; confirm it again into the same `--dir` to go on. Projects below schema 3 are not checked.
- A judge unit sees, as read-only context, the cases of the Feature's other scenario files that
  collide with its selected cases, and a Conflict may name one as its other side.

## [0.3.4] - 2026-11-02

### Fixed

- `/qa-impact` refuses a judge reply whose Conflict quotes words the case does not say, quotes
  the other side not word for word, or names a Rule the Feature does not state.
- `/qa-codefix` refuses a repair that turns an assertion into a check of the expected value
  against itself.
- `/qa-codegen` and `/qa-codefix` no longer read the whole repository into memory, or copy it into
  the run dir, for every item: each file is recorded by its git blob id. A codegen or codefix Run
  started on an earlier version should be started again. A `git gc` that prunes a Run's recorded
  files is reported as `snapshot_pruned`, and the item is started again.
- A `.qa/` value may hold a backslash (written `\\` inside double quotes), and a `__proto__` key is
  refused instead of setting fields the file never wrote.
- The suggested commit command quotes a path or message a shell would split or expand.
- A Convention that states a limit such as "under 120 characters" is no longer warned about as an
  HTTP status code.

## [0.3.3] - 2026-11-02

### Changed

- The agent guidance `/qa-init` offers now routes every command, including `/qa-impact` for a small
  change, `/qa-codegen`, `/qa-codefix`, `/qa-bug`, `/qa-publish` and `/qa-train`.
- `/qa-ask`, `/qa-next` and `/qa-show` read the migration status from their own output instead of
  a separate check.

### Fixed

- The README and first-run guide describe `/qa-impact`'s quick path and no longer call test-code
  generation out of scope; support-matrix links, including the host-version refusal's, point at
  v0.3.0.

## [0.3.2] - 2026-11-01

### Fixed

- The test suite no longer depends on the Claude Code session it runs in, so CI's `test` job
  passes again: a local run used to inherit the real host and pass tests that fail without it.

## [0.3.1] - 2026-11-01

### Changed

- `/qa-fix` is now `/qa-codefix`, pairing it with `/qa-codegen`: type `/qa-codefix --run <dir>`,
  including to resume a Run paused before the upgrade. Its training is `/qa-train codefix` and
  `.qa/train/codefix.md`; an existing `.qa/train/fix.md` keeps working in place, and the CLI's
  `fix` mode still runs as an alias of `codefix`.

## [0.3.0] - 2026-11-01

### Added

- `/qa-execute` runs each selected case's Automations first, through a `test_runner` declared in
  `project.md` (Playwright, Gradle or Maven, built into argv with no shell). A failing Automation is
  re-run (`automation_retries`, default 2), mixed results mark it Flaky, and a case whose Automation
  passes needs no manual Execution. A Failed Automation is followed by the Tester's Execution, and
  the pair routes the case to code fix or bug report.
- After a Run, `execute follow-ups` builds the fix and bug work list and the Run ends with
  CLI-written summaries and one publish question.
- `/qa-fix` repairs test code in a CLI-checked verify loop, with edit guards, regression checks,
  flaky repeats and an optional PR the CLI commits without touching your checkout.
- `/qa-bug` drafts one Bug draft per failing case into `.qa/bugs/`, copied from the scrubbed
  Execution record; `/qa-next` points at drafts waiting to be published.
- `/qa-publish --run` publishes Bug drafts to the tracker behind its own Card: linked to their case,
  with required fields, offered screenshots, open-bug and duplicate checks, and crash recovery.
- `/qa-codegen` writes and binds one Automation per uncovered case in the project's own style,
  proved by repeated passing runs, in the working tree or as a PR.
- `/qa-train codegen` learns code gen Conventions from the conversation or the project's test code,
  and warns when they drift.
- `/qa-init` proposes `test_runner`, `code_host`, `stack.root` and the tracker's bug group.
- `/qa-show [<feature-key>]` writes a private Knowledge page for one Feature or every Feature: the
  snapshot stamp and project legend, then each Feature's Coverage with Deferred functionality,
  Parked questions, Boundaries and Waivers, Rules, and Scenario → Case tree. Open Findings and gaps
  stay in step with `/qa-next`; Rules and cases filter and search, and link to each other across
  Features. Broken knowledge appears in place as an error card.

## [0.2.6] - 2026-10-31

- `/qa-execute` selects live Test Cases with `tag:<name>` and `level:<name>` tokens, with or
  without scope keys: any-of within each kind, AND across kinds, using exact project names.
- Execution confirms name the filters and any requested Test levels that cannot execute;
  frozen plans and Execution records preserve the requested selection, including repeats.

## [0.2.5] - 2026-10-31

- `/qa-publish` writes a case's Tags to the tracker when `tracker.tag_field` is set (a multi-value field, or `labels`, where only the project's own Tags are added or removed).
- `/qa-publish` writes mapped Custom field values when a Custom field names its `tracker_field`; an unclassified case clears the field.
- `/qa-sync` reads the tracker's Tags and Custom field values back as label copies. A difference is never a Divergence and never needs a Review.
- The first publish after configuring labels records copies locally, with no tracker write, where the tracker already matches; changing a label destination never clears the old one.
- `/qa-next` reports label-only changes as publish work, and asks for a Review first when the case's Review is not fresh.
- `/qa-init` and `check` report label destinations that collide with the marker label, the marker field, a built-in publish field or each other.

## [0.2.1] - 2026-10-31

- The `/qa-next --page` Next steps page shows each Feature's own Rule statement when two Features share a Rule slug.

## [0.2.0] - 2026-10-23

- `/qa-execute` checks that the Claude Code host meets the supported version before opening an application.
- Credential scrubbing covers additional credential names and URL query parameters, with data-handling promises clarified.
- A support matrix documents tested configurations, capabilities, evidence, limits, and operational data handling.
- `/qa-init` proposes execution targets and levels; `/qa-train access` helps keep login files out of version control.
- MIT licensing now accompanies the package and installed plugin.
