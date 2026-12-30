# qa-skills

**Agentic QA across coding hosts: audit requirements and diffs, build a lean knowledge graph, plan releases, and run tests.**

![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

20 `/qa-*` skills and one zero-dependency Node CLI (`qa.mjs`). Everything they learn lives in your repo's `.qa/` folder (`schema_version: 11`).

- 🛡️ **Audit before writing knowledge.** Spot contradictions, gaps, and white-box code risks across prompts, specs, diffs, and live probes.
- 📄 **Settle normative Rules.** Turn settled behaviour into a lean Feature knowledge graph (`verifies`, `requires`, `observed_via`, `depends_on`, `automates`).
- 🧪 **Design, plan, and run.** Generate Test Cases, detect cross-task collisions and release risk, run manual/automated suites, and verify execution proofs.
- 🐞 **Close the loop.** Compute deterministic cross-feature impact, draft evidence-gated bugs, repair test code, and sync tracker sidecars.

**Identical hookless execution across hosts.** Works across Claude Code, Codex, Antigravity, Cursor, and other MCP/CLI hosts with no host-version gating. The [support matrix](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md)
says what is tested, what the CLI does with your data and what a Run keeps.

## 🔄 How it works

```mermaid
flowchart LR
    setup["⚙️ Set up<br/>qa-init · qa-access"] --> audit["🛡️ Audit<br/>qa-audit · qa-probe"]
    audit --> understand["📄 Settle<br/>qa-deep-dive"]
    understand --> design["🧪 Design & Plan<br/>qa-design · qa-plan"]
    design --> run["▶️ Execute<br/>qa-execute · qa-codegen"]
    run --> report["🐞 Report & Close<br/>qa-bug · qa-publish · qa-plan"]
    run -- broken test code --> fix["🔧 qa-codefix"]
    change["✏️ A change lands"] --> impact["qa-impact · qa-sync"]
    impact --> design
```

![First-run demo of qa-skills v2 workflow: qa-init, qa-audit, qa-deep-dive, qa-design, qa-plan, and qa-execute](docs/assets/first-run.gif)

## 🚀 Quickstart

### You need

- **An agentic coding host** (Claude Code, Codex, Antigravity, Cursor, or another MCP/CLI host).
  `/qa-execute` executes the same hookless CLI flow (`plugin/scripts/qa.mjs`) on every host with no
  host-version gating or acknowledgement flags ([details](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md#hosts)).
- **Node 22 or newer**, Git, and a repository with at least one commit.
- **`playwright-cli` 0.1.22 or newer.** Playwright Test in your project does not replace it.

  ```sh
  npm install -g @playwright/cli@latest
  playwright-cli --version
  ```

- **A non-production target with dedicated test accounts.**

> [!WARNING]
> Executions create and change real application data, and you clean up what they leave behind.
> Anything the app shows (page text, screenshots, browser artifacts) can carry credentials, so
> confidentiality is not guaranteed. Read [data handling](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md#data-handling)
> before you point it at an application.

### Install

In Claude Code:

```text
/plugin marketplace add Kinasr/qa-skills
/plugin install qa-skills@qa-skills
```

On another compatible host, load `plugin/skills/`, `plugin/scripts/` and `plugin/agents/`. The agents
folder holds the `tester` and `qa-filler` subagents that `/qa-execute` and `/qa-design` start.

Install the whole plugin; symlinking single skill folders breaks the CLI paths. Then open your host
in the repository you want to test.

### First run

Every skill runs only when you invoke it (`disable-model-invocation: true`, zero standing prompt
context) and prints the bare `/qa-<cmd>` command for the next step when it finishes.

**Not sure what's next? Run `/qa-skills:qa-next`.** It names the pending work, or the first step on a
new project.

Five core steps for reference:

1. **Configure.** Run `/qa-skills:qa-init` to scaffold `.qa/project.md` (`schema_version: 11`) with
   your application targets and optional automation config; a fresh setup names one next step at
   close.
2. **Log in** (if your app needs it). Run `/qa-skills:qa-access` to record Access notes in
   `.qa/access.md`, `.qa/auth.example`, and the `.gitignore` line keeping auth files out of Git;
   its close hands off to `/qa-skills:qa-deep-dive` or `/qa-skills:qa-audit`.
3. **Audit & settle Rules.** Run `/qa-skills:qa-audit` on your task prompt/spec/diff (or go directly
   to `/qa-skills:qa-deep-dive first-feature file:docs/requirements.md`) to settle normative Rules
   into `.qa/features/<slug>/rules.md`. Already have automated tests? Run
   `/qa-skills:qa-adopt first-feature` to propose Rules and Test Cases from them. For manual cases,
   add the export file or tracker query: `/qa-skills:qa-adopt first-feature cases.csv`.
4. **Design test cases.** Run `/qa-skills:qa-design first-feature` to generate Test Cases with
   static `priority` (`P0`–`P3`) and typed graph edges (`verifies`, `requires`, `observed_via`) in
   `.qa/features/<slug>/<scenario>.md`.
5. **Plan & execute.** Run `/qa-skills:qa-execute first-feature --target staging` (or group tasks
   into a release with `/qa-skills:qa-plan`), then review `.qa/executions/` before committing; if
   fixes or bug drafts remain, its close prints `/qa-codefix --run <dir>` and/or
   `/qa-bug --run <dir>`.

📖 The full walk-through, covering tracker paths, API-only and SSO variants, Access notes, Roles,
YAML quoting, and interrupted-run recovery, is in [docs/first-run.md](docs/first-run.md). CLI
commands are in [docs/cli.md](docs/cli.md). To check every pull request with `qa.mjs drift`, see
[docs/drift-check.md](docs/drift-check.md).

## 🧰 The skills

**Key terms:** a **Feature** is one area of your system's behaviour, stated as **Rules**. A
**Test Case** (`tc_<8>`) links to Rules via `verifies`, `requires`, and `observed_via` edges. An
**Execution** is one pass over one Test Case in the live app. A **Run** is one invocation of a
`/qa-*` command. An **Audit Report** (`.qa/audits/<TASK-ID>.md`) records task contradictions,
gaps, and white-box QA risks under the 4-tier Source Authority Ladder. Every term is defined in
[GLOSSARY.md](GLOSSARY.md).

All 20 commands are explicitly user-invoked under the installed `/qa-skills:` namespace (with zero
standing skill descriptions injected into non-QA turns):

| When | Skill | What it does |
| --- | --- | --- |
| **Any time (6)** | `qa-next` | Says what to do next: pending work (uncovered Rules, open audits and release plans, latest executions, unpublished bug drafts) or the first step on a new project, with an optional HTML snapshot. |
| | `qa-show` | Summarizes Feature Rules, Test Cases, and graph diagnostics, or writes a zero-JS strict-CSP HTML snapshot (`--html`). |
| | `qa-ask` | Answers a business question by running exact-token search over the in-memory knowledge graph and quoting governing Rules. |
| | `qa-audit-spec` | Audits a task prompt and spec against existing `.qa/` Rules and deferred questions, printing findings in chat. |
| | `qa-audit-code` | Audits branch and working-tree code changes against specs and `.qa/` Rules with white-box QA risk analysis, printing findings in chat. |
| | `qa-probe` | Runs a strictly read-only live browser and HTTP probe within a 40-action budget, printing observed facts in chat. |
| **Setting up (3)** | `qa-init` | Scaffolds or inspects `schema_version: 11` `.qa/` state (`.qa/project.md` and `.gitignore` updates), offers to move a version 9 or 10 project to 11, and offers the Agent pointer in `AGENTS.md`/`CLAUDE.md`. |
| | `qa-access` | Sets up and validates Access notes in `.qa/access.md`, `.qa/auth.example`, and auth ignore rules. |
| | `qa-adopt` | Brings a Feature's existing automated tests or manual cases into `.qa/`: proposes the Rules and Test Cases they imply, 25 at a time, and after one confirmation writes them. Tests get a key; manual cases keep their source ID. |
| **For each task (5)** | `qa-audit` | Runs the modular 4-tier task audit (`qa-audit-spec`, `qa-audit-code`, `qa-probe`) with delta re-audits and records open risks in `.qa/audits/<TASK-ID>.md`. |
| | `qa-deep-dive` | Normative Rule settler: settles clean audit findings or direct references into `.qa/features/<slug>/rules.md` Rules and runs `graph lint`. |
| | `qa-design` | Generates Test Scenarios and Test Cases with static `priority` (`P0`–`P3`) and typed graph edges (`verifies`, `requires`, `observed_via`), backfills priorities in place, and checks touched-scope `graph lint`. |
| | `qa-codegen` | Writes and binds one Automation per uncovered Test Case (`automates:`), sampling your test code and `.qa/conventions.md` under `noGitCommit`. |
| | `qa-execute` | Runs plan- or scope-driven manual and automated Test Cases against a target, scrubs and ingests `.qa/executions/<run-id>.md` records, and exports commit-pinned proof JSON. |
| **When code changes (2)** | `qa-impact` | Traverses the in-memory knowledge graph from `--base <ref>` to emit deterministic candidates (`logic_regression`, `setup_review`, `assertion_review`) and check annotations. |
| | `qa-sync` | Reconciles `@AutomationKey` annotations and `.qa/tracker/<feature>.json` sidecars with `.qa/features/` under `noGitCommit`. |
| **After a run (3)** | `qa-codefix` | Repairs failing or flaky Automations standalone or from a completed Run (`--run <dir>` or `--execution <path>`), with runner verification under `noGitCommit`. |
| | `qa-bug` | Drafts one scrubbed Bug (`.qa/bugs/<bg_8>.md`) from failed executions, `/qa-codefix` handoffs, or `W-xx [resolved:defect]` audit findings. |
| | `qa-publish` | Prepares tracker publication diffs against `.qa/tracker/<feature>.json` (`published_digest`) and unpublished Bug drafts, applying results after confirmation. |
| **For a release (1)** | `qa-plan` | Synthesizes sprint and release plans across active task audits, flags 3-rule Graph Collisions and unaudited changes, verifies `--proof`, and archives closed releases. |

## 📚 Reference

<details>
<summary><strong>📁 What it keeps in your repo</strong></summary>

| Path | Holds |
| --- | --- |
| `.qa/project.md` | Project configuration (`schema_version: 11`) |
| `.qa/access.md` | Access notes (plus `.qa/auth.example` template) |
| `.qa/conventions.md` | Optional plain-Markdown team conventions |
| `.qa/fixtures/` | Optional committed upload fixtures for executions |
| `.qa/features/` | One folder per Feature: Rules (`<slug>/rules.md`) and Test Scenarios (`<slug>/<scenario>.md`) |
| `.qa/audits/` | Active task audits and immutable archived release bundles (`archive/<release-id>/`) |
| `.qa/plans/` | Open release plan manifests |
| `.qa/executions/` | Write-once Execution records (`<run-id>.md`) |
| `.qa/bugs/` | Bug drafts (`<bg_8>.md`) |
| `.qa/tracker/` | Per-feature tracker sidecars (`<feature>.json`) |

Commit reviewed knowledge. Keep login states and password files ignored: a Run never commits them,
and `/qa-access` offers the matching `.gitignore` line.

Run directories in the OS temp directory hold pinned case text, briefs, reports and browser
artifacts. Ordinary artifacts survive ingest; ingest removes temporary auth, while your saved login
files stay yours to renew or delete.

The [storage and lifecycle table](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md#storage-and-lifecycle)
covers retention, reset deletion, crash leftovers, model costs, concurrency and incomplete Runs.

</details>

<details>
<summary><strong>🔒 Data and safety</strong></summary>

- Use a reachable **non-production target with dedicated test accounts**. Executions create and
  change application data, and you clean up what they leave behind.
- Cooperative CLI wrapper guardrails scope browser and HTTP actions; origin checks are not network
  isolation, and adversarial CLI-wrapper bypass by a subagent is out of scope ([SECURITY.md](SECURITY.md)).
- Configured credential sources (`.qa/auth`, `.env`, `file:`, and `login_state` files) are kept out
  of model context. Loaded credentials, configured auth headers, and the shared 7-pattern floor are
  scrubbed as `<redacted>` from CLI output, `.playwright-cli/` text snapshots, saved responses,
  execution records, bug drafts, and PR diffs.
- Anything an application exposes—such as page text, screenshots, raw binary browser artifacts, or
  unconfigured opaque non-JWT tokens in JSON response bodies—remains outside the scrubber's scope.
  Confidentiality is not guaranteed.
- macOS and Linux are expected to work (live release evidence is pending). The CLI test
  suite runs in CI on Linux. It last passed on a Windows machine on 2026-12-06.
- Knowledge, design and running cases through the Tester work on any test stack. Linking cases to
  tests works on any stack too, but on most it only checks that the key is in the test files. Running bound
  Automations on those needs your own test command and a small reporter in the test project. Adopting,
  generating and repairing test code need a supported stack: Kotlin with JUnit 5, or
  TypeScript/JavaScript with Playwright Test ([stack coverage](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md#test-stacks)).

Exact configurations, stack coverage and the full data-handling rules are in the
[support matrix](https://github.com/Kinasr/qa-skills/blob/v0.19.0/docs/support.md#data-handling).

</details>

## 🤝 Get involved

- **Bugs and questions:** open an [issue](https://github.com/Kinasr/qa-skills/issues) with a
  sanitised reproduction. Never attach credentials, login states or client artifacts.
- **Security reports:** follow [SECURITY.md](SECURITY.md).
- **Pull requests:** invitation-only; see [CONTRIBUTING.md](CONTRIBUTING.md).

## 📜 License

MIT, see [LICENSE](LICENSE). The framework's licence does not cover your requirements, your `.qa/`
knowledge or material you import. Framework-owned templates written into your repository may be used
there without attribution. Claude Code is named descriptively; no endorsement is implied.
