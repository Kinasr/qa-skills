# Support

What this version of qa-skills supports, what it does with your data, and what it keeps. Every factual
statement here is grounded in the code (`plugin/scripts/`) and in the automated test suite.

## Support matrix

Each row names its exact tested configuration, the capability exercised, the evidence, and the
limits, with one of four statuses:

- **Supported** — exercised by the automated suite in CI or by a verified run.
- **Expected to work** — not exercised in this release; issue reports are welcome.
- **Simulated** — the code paths for this platform exist and the automated suite exercises
  them by simulating the platform on another operating system. Nothing has run on the
  platform itself. Expect failures, and report them.
- **Unsupported** — does not work and is not targeted.

### Hosts

- **Status:** Expected to work across agentic coding hosts with CLI and subagent support (such as
  Claude Code, Codex, Antigravity, Cursor, or another MCP/CLI host).
- **Tested configuration:** Identical hookless CLI execution on every host—no Claude Code
  version-floor gating, no `PreToolUse`/`PostToolUse` hook enforcement, no `agentId` hook binding,
  and no host-admission acknowledgement flags.
- **Capability exercised:** a background Tester subagent (`plugin/agents/tester.md`) driving
  browser and HTTP actions through the cooperative CLI `tester` wrapper (`tester do`,
  `tester request`, and `tester report`). Codes, paths, and login steps are CLI-written; the
  model briefs, reports, and maps Replies.
- **Evidence:** the automated suite exercises the CLI wrapper, `tester report` validation,
  origin pinning, and `<redacted>` scrubbing with a fake `playwright-cli`, in CI (see
  [Automated suite](#automated-suite)). No live host run is recorded in this release.
- **Limits:** cooperative CLI wrapper guardrails target non-production and staging environments
  with dedicated test accounts; adversarial subagent bypass of the CLI wrapper is out of scope
  (see [SECURITY.md](../SECURITY.md)). Header credentials and mocking are qualified in their own
  rows below.

### Node

- **Status:** Supported.
- **Tested configuration:** Node >= 22, as `package.json` states in `engines.node`. CI is
  configured to pin Node 22 on Ubuntu.
- **Capability exercised:** the whole CLI — every command the automated suite touches, through the
  real `plugin/scripts/qa.mjs` entry point.
- **Evidence:** the automated suite is configured for CI on ubuntu-latest with Node 22; GitHub
  Actions has not run on `main` since 2026-11-14 (billing).
- **Limits:** the suite drives a fake `playwright-cli` and no real browser or host. Newer Node
  releases are expected to work and unexercised.

### playwright-cli

- **Status:** Expected to work.
- **Tested configuration:** `playwright-cli` 0.1.22 or newer, the floor the code enforces
  (`MIN_PLAYWRIGHT_CLI`). `execute plan` and `probe open` check `playwright-cli --version`
  with a five-second bound and refuse missing, older or unreadable versions, naming the upgrade
  command; the found version is recorded in the Run metadata and in the Execution record.
- **Capability exercised:** the cooperative browser and HTTP surface `/qa-execute` drives through the
  CLI `tester` wrapper: sessions, page commands, snapshots, `page.request`, state save and load.
- **Evidence:** the automated suite exercises the wrapper against a fake `playwright-cli` (argv,
  caps, stops, scrubbing) and the version check against fake versions. The command grammar has
  been checked against documented and installed releases of the real CLI through 0.1.22.
- **Limits:** the CLI is pre-1.0 and changes fast. No live run against a real browser is recorded in
  this release. A real application writes browser artifacts this document's scrubbing does not cover
  (see [Raw artifacts outside the promise](#raw-artifacts-outside-the-promise)). Install with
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
  and injected header, the credential-bearing call runs via transient `<run>/auth/request-<uuid>.js`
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
  record's `routes`, and the brief with a fake `playwright-cli`, in CI.
- **Limits:** no live application run is recorded in this release.

### Operating systems

- **macOS** — Expected to work. Live Executions during development ran on macOS.
- **Linux** — Supported for the automated suite, configured for CI on ubuntu-latest, Node 22
  (with a fake `playwright-cli`, no browser); Actions has not run on `main` since 2026-11-14. A live Execution on Linux is expected to work, with no
  recorded evidence yet.
- **WSL2** — Unsupported. The ladder: **Expected to work** once the drvfs refusal and the PATH
  fixes land and the suite has passed inside WSL2; **Supported** on its own PASS rows, with the
  repo on ext4. A Linux end-to-end row does not move it, and it does not move Linux: the two tracks
  finish separately.
- **Windows** — Simulated. No test has run on a Windows machine; the automated suite simulates
  win32 on macOS. If you run qa-skills on Windows, open an issue with the command, the JSON
  refusal or output, and your Windows version. A maintainer-verified run on a Windows machine is
  what moves this row to Expected to work. The ladder: **Expected to work** once the Windows spawn
  module and the CRLF work have landed and `windows-latest` is green and required; **Supported** on
  its own verified PASS rows. No row recorded on another OS is read as a Windows claim. Simulation
  cannot prove:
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
- **Capability exercised:** the source scan that finds a stack's Key carriers by name and
  annotation and binds Automation keys to code (`function`/`class` locations in scan results), and
  the parse checks a keyed test file must satisfy.
- **Evidence:** the automated suite exercises both adapters with synthetic fixtures, including the
  TypeScript adapter parsing with a pinned real `typescript`, in CI.
- **Limits:** no real Kotlin or TypeScript repository run is recorded in this release's evidence;
  any other framework or language is unsupported and would need its own adapter.

#### On any stack

Knowledge, design and Tester Execution do not depend on the test stack: `/qa-init`,
`/qa-deep-dive`, `/qa-design`, and `/qa-execute` running cases through the Tester against the
application work on any stack. They still need what they always need: a `project.md`, cases, a
reachable target and, behind a login, Access notes. What needs one of the two stacks above is the
code side: indexing test code and binding Automation keys (`/qa-sync`'s code section), running
bound Automations in `/qa-execute`, generation (`/qa-codegen`) and repair (`/qa-codefix`).

Today's route on an unsupported stack: `/qa-init` records the stack it finds; design and run cases
as on any stack; `/qa-sync` skips its code section and says so; `codegen brief` refuses immediately
as the stack has no matching test runner or code adapter;
and with no bound Automation, `/qa-codefix` has nothing to repair. Your existing test code keeps
running in your own pipeline, unbound to any case.

## Operational limits

- **Model usage and cost.** Each Execution in a Run is served by a background Tester subagent on
  the model the project's Tier configuration binds, so a Run's cost and quota use follow the
  project's own Tier choices. Skills are interactive only: never run `/qa-execute` unattended.
- **Quota and refusal.** A tester attempt is retried at most 3 times per Delegate (after a 15 s
  per-attempt cooldown, kind-blind), and a per-Delegate breaker trips on a quota failure, a
  refused spawn, or 3 consecutive failed retries. On a trip, the Run's remaining Executions move
  to the Fallback Tier with a fresh budget; if the Fallback trips too, dispatch stops and the Run
  ends incomplete, with `execute ingest` recording what happened.
- **Concurrency.** At most `concurrency_cap` Executions (project config, 4 when unset) are in
  flight; a freed slot is filled by the next scheduled call.
- **Access-note locks.** While an Execution runs, its case Roles' notes are held exclusively and
  its setup-only Roles' notes shared, so two Executions never drive one login at once. Locks
  resolve contention inside one Run only; nothing coordinates separate Runs.
- **Action cap.** One Execution may make up to 10 + 5 × (steps + preconditions) counted calls;
  hitting the cap stops it as Blocked, never Failed.

## Evidence

The automated suite proves script behaviour through public CLI commands and module interfaces in
CI-configured runs; no live host probe or real browser run is included.

### Automated suite

The `node --test` suite (CI configured: ubuntu-latest, Node 22; not run since 2026-11-14; `npm test`, `npm run lint:skills`,
`npm ci`, `npm run typecheck`) proves script behaviour through public CLI commands and module
interfaces:

- the unified credential scrubber, variant expander, unconditional auth-header redaction, 7-pattern
  floor, and static `secretsIn()` YAML check (`tests/v2/credentials-scrubber.test.mjs`);
- the plan-agnostic session kernel (`tests/v2/execution-kernel.test.mjs`) and surfaces that show
  scrubbed output (`tester do`, `tester request`, saved responses, guard trace, `page_url`,
  `Location`, `.playwright-cli/` text snapshots);
- in-turn `tester report` scrubbing, format validation, and atomic writes (`tests/v2/tester-report.test.mjs`);
- document contracts that pin this document's floors to the code constants
  (`tests/support-doc.test.mjs`), and the wrapper's version check (`tests/playwright-version.test.mjs`).

It never runs a live host, never drives a real browser, and never calls a real tracker.

## Data handling

`/qa-execute` surfaces a summary of this section, with a link to it, in the plan summary `execute plan`
prints, before the engineer confirms and before anything opens a login or a browser. Two separate
guarantees, worded narrowly:

**Credential protection.** Configured credential **sources** are kept out of model context: an Access
note's login-state file and password files (commonly under `.qa/.auth/`), `.env`, `.qa/auth`
(which `/qa-access` helps keep git-ignored — `access check` is read-only and names every file that
isn't, with the exact `.gitignore` line), and the Run's kept-login directory `auth/` are never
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

A **Header credential** uses `header_via`, `identifiers.header` (an HTTP header name), and
optionally `identifiers.scheme` (one HTTP token, such as `Bearer`). The keys name metadata and a
source, never a credential value. `header_via: auth:KEY` reads the key from the Auth file
`.qa/auth`, which must be git-ignored and untracked as `.env` must; `header_via: env:NAME` uses the
same environment-first, literal `.env` resolver and Git protection described above. A note must cover its origin: execution
selects accounts at `url:<origin>/`, so a note matching only `/api/` is never selected. `cookie`,
`host` and `proxy-authorization` cannot be the configured header.

A note with `header_via` and no `via` opens a **header-only session**: no browser, navigation or
landing check. Only `tester request` is available; `tester do` refuses `header_only_session`.
The CLI sends requests with Node's `fetch` (`redirect: "manual"`), after the ordinary grammar and
allowed-origin checks, with a 30-second timeout. It reads the session's own note and the Run's
pinned knowledge root, so a Tester's `--root` cannot select a different source. The configured header
name is also forbidden in Tester-supplied headers, case-insensitively. When `tester request` targets
a configured sibling target origin (`guard.allowed_origins`), it sends plain Node `fetch` without
forwarding primary-origin `header_via` credentials or browser cookies, attaching only an explicitly
matching sibling Access note's `header_via` when present.

A shared note with both `via` and `header_via` keeps its browser login and adds the header only
to `tester request`. Browser and shared sessions still require `playwright-cli`.

On every `tester` call and during `execute ingest`, loaded credentials from `.qa/auth` and Access
notes (`via`, `header_via`, `expired_via`, with `>= 8`-character secrets expanded across raw,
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
- **HTTP request responses** (`tester request`): JSON/text bodies, response headers, and error lines
  scrubbed in Node as `<redacted>`; `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`,
  and configured `header_via` headers are unconditionally redacted in payloads and refused alongside
  `Host` on `--header`. A `location` header on an allowed origin keeps its URL with query and
  fragment stripped; an off-allowed-origin `location` is reduced to `to.origin`.
- **Playwright snapshots** (`executions/<id>/.playwright-cli/`): non-symlink regular text files are
  scrubbed unconditionally (`scrubSnapshots`) after every browser open, action, and close.
- **Saved responses** (`executions/<id>/responses/<n>.json`): the whole response is scrubbed before
  the file is written.
- **The guard trace** (`executions/<id>/guard.json`, `log`): typed text masked as `<typed>`, page
  URLs and `goto` arguments stripped of query strings and fragments, and off-origin URLs reduced to
  their origin.
- **Tester reports and Execution records** (`tester report` and `execute ingest`): `tester report`
  scrubs `<redacted>` and strips URL queries/fragments before validating and atomically writing
  `tester.report.md`; `execute ingest` re-applies `scrubRecordTextWithHit` and sets `redacted: true`
  on the block when credential scrubbing changed anything beyond URL stripping.

### Raw artifacts outside the promise

Playwright text snapshots under `executions/<id>/.playwright-cli/` are scrubbed unconditionally by
`scrubSnapshots`, whereas screenshots, binary files, raw browser profiles under `profiles/`, and
unconfigured opaque non-JWT tokens in JSON response bodies remain outside the scrubbing promise.
Adversarial subagent reads bypassing the CLI wrapper are also out of scope
([SECURITY.md](../SECURITY.md)).

### Storage and lifecycle

A Run's directory lives in the OS temp dir: `execute plan` makes one and prints its absolute path
as `Run dir:`. Nothing deletes a run dir automatically, and ordinary artifacts survive ingest;
deleting it is the engineer's job. One row per store:

| Store | What it holds | Normal retention | Retry or reset | Left by a crash |
|---|---|---|---|---|
| `<run>/run.json` | the pinned Run manifest: case text, priorities, risk tiers, inclusion sources, Roles, target, caps | kept; no retry deletes it | never deleted | remains |
| `<run>/dispatch.json` | mutable scheduling state: locks, pauses, retries, breaker, the Tester's raw reply | kept, but `execute ingest` removes the reply once the record is written | updated in place | remains |
| `<run>/task-plan.md` | Task Execution Plan markdown snapshot written when `execute plan --task <task-id>` runs | kept | never deleted | remains |
| `<run>/.playwright/` | the session anchor `playwright-cli` scopes its sessions to | kept | kept | remains |
| `<run>/auth/<acc>.json` | a CLI login state made for one Execution (best-effort POSIX `0o700`/`0o600`; OS defaults on Windows); transient `request-<uuid>.js` scripts for `header_via` browser requests are deleted in `finally` and swept on startup/close/ingest | deleted once no queued Execution needs its note; every Execution logs in fresh | remade by the next Execution's login | removed by `execute ingest`; otherwise remains |
| `<run>/brief.md` | the Tester's brief | kept | replaced on each `execute next` | remains |
| `<run>/executions/<id>/guard.json` | the action trace ingest reads: used calls, stops, sessions | kept | removed with the directory | remains |
| `<run>/executions/<id>/tester.report.md` | the Tester's scrubbed and validated report (written atomically by `tester report`) | kept | removed with the directory | remains |
| `<run>/executions/<id>/responses/<n>.json` | saved HTTP responses, scrubbed before saving | kept | removed with the directory | remains |
| `<run>/executions/<id>/uploads/` | files materialized from `synthetic_uploads` or `.qa/fixtures/` the Tester may attach | kept | removed with the directory | remains |
| `<run>/executions/<id>/.playwright-cli/` | the files `playwright-cli` writes: non-binary text snapshots are scrubbed unconditionally (`scrubSnapshots`); screenshots, binary files, and traces stay unscrubbed | kept | removed with the directory | remains |
| `<run>/executions/<id>/profiles/<session>/` | a browser session's Chromium profile, with its cookies and Local Storage, a Role's signed-in session among them | removed once its session is closed or on ingest | removed with the directory | remains |
| `<run>/executions/<id>/` (whole) | an Execution's working directory | kept | deleted when a failed attempt is retried before any command reached the app, so a re-run repeats nothing | remains |
| `<repo>/.qa/executions/<run-id>.md` | the Execution record (below) | written once by `execute ingest` (`absent: true`), never rewritten | never deleted by a retry | absent, or already written: a re-run refuses rather than rewriting |
| `<repo>/.qa/bugs/<bg_8>.md` | one Bug draft per failed case or `W-xx [resolved:defect]` audit finding, scrubbed; a published draft keeps `status: "published"` and `tracker_key` | committed by the engineer, beside the knowledge; published drafts are history | `bug discard` deletes a draft, never a published one | absent until `bug draft` writes it; an interrupted turn leaves no placeholder |
| `<repo>/.qa/tracker/<feature>.json` | sharded tracker sidecar mapping `tc_<8>` to `tracker_key`, `former_keys`, and `published_digest` | updated by `sync apply` and `publish apply` | kept | unchanged until `apply` |
| engineer's `login_state` files | the saved states Access notes name | owned by the engineer; never copied or deleted by a Run | never | never |
| `<tmpdir>/qa-skills/` | zero-JS strict-CSP HTML snapshots written by `show --html`, `next summary --html`, `audit view`, and `plan view`; read-only Task Execution Plans under `task-plans/` (`execute task-plan`); and Run working directories under `runs/` (`execute plan`) | replaced on demand or kept until cleaned up | not touched unless re-run | remains until the OS clears it |

### What the record holds

`execute ingest` writes one Execution record at `.qa/executions/<run-id>.md`,
outside the knowledge layer. It is **uncommitted**: v2 commands follow universal `noGitCommit`
and never stage or commit files automatically.
Review the record before committing it: it holds origin, Role names, `Expected`/`Seen`/`Why`
prose, evidence lines, a numbered command trace, preconditions, Tracker and Access note keys,
digests, Review state, flags (unedited, stale, redacted), reached steps and
action counts, and what was created. The record carries prose only — it does not copy the Run's
files, so the browser's raw artifacts stay in the temp run dir and are not durable attachments.

### Interrupted runs

Recovery from a stopped or interrupted Run is an explicit engineer action, and returns the Run to
a recordable end state:

1. Stop or drain the running Testers (let in-flight ones finish or stop them).
2. Run the ingest command the confirm printed, `execute ingest --dir <run-dir>`, once on the same
   run dir.

Then: an Execution that acted but wrote no valid report is recorded as Blocked; Executions Blocked
before dispatch (with their reason) are recorded; Executions that never acted are listed as not
run — in the summary, and as the record front's `not_run` keys, with no block of their own — so
their previous result stays the latest; kept login states are removed and every recorded
session is closed first. Nothing is rolled back: the application keeps whatever was done, and a
browser a crash left open must be closed by hand. The record is written once; a second ingest
refuses rather than rewriting it. Follow-up repairs and bug drafts can then read the run dir or
ingested execution record directly via `qa.mjs codefix brief --run <dir>` and
`qa.mjs bug draft --run <dir> --case <tc_8>`.

### Entities left in the application

Everything the Tester creates in the application stays in it. Case prose may instruct tagging or
listed created entities, and the report may name them, but `created` is optional and an
interrupted run can lose the list. Nothing is torn down: `execute ingest` and `probe close` close
sessions but delete no application data, and cleaning up entities the Tester leaves behind is the
engineer's job.

The ingest summary groups what was left by case and Role: one line per case block that reports
`created` entities, `<Key> (<Roles>): <label>; <label>…`, from the record's already scrubbed
labels. The group is capped like the other summary groups, and past the cap `and N more` points at
the Execution record for the rest. Its heading keeps the tag note: entities are tagged
`qa-<run-id>` where the application's free-text fields allowed it, so the application can be
searched for what the list misses.

An Execution that acted without a valid report (its report is missing or off-contract) left
entities the record cannot list: the summary warns with how many, and names those case Keys, saying
anything they created is unlisted. `execute ingest`'s JSON carries that count as
`unreported_acted`, beside `created`. Ingest still deletes nothing and adds no report field.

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
- **Cap accounting:** every `route` and `unroute` call, whether admitted or refused, counts toward
  the per-Execution action cap.
- **The record:** each admitted call is recorded in the Execution record's `routes` list in call order
  (`"<pattern> → <status>"` or `"unroute …"`), with bodies recorded only as byte counts, so downstream
  evidence, Bug drafts and follow-ups see that the run was mocked.
- **Lifetime:** routes end with the sessions when the Execution closes (`execute ingest`);
  no mock outlives its Execution, and one Role's routes never affect another Role's
  session.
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
