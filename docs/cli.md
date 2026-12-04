# CLI reference

Every `/qa-*` skill reaches one shared CLI, `node plugin/scripts/qa.mjs` (`plugin/scripts/lib/v2/modes.mjs`), backed by the v2 markdown knowledge graph (`schema_version: 8`).

## The v2 CLI (qa.mjs)

The v2 skills (`/qa-init`, `/qa-access`, `/qa-ask`, `/qa-show`, `/qa-audit`, `/qa-audit-spec`, `/qa-audit-code`, `/qa-probe`, `/qa-deep-dive`, `/qa-design`, `/qa-execute`, `/qa-bug`, `/qa-codegen`, `/qa-codefix`, `/qa-sync`, `/qa-publish`, `/qa-next`, `/qa-impact`, and `/qa-plan`) reach the zero-dependency v2 entry point `node plugin/scripts/qa.mjs` (`plugin/scripts/lib/v2/modes.mjs`):

```
node plugin/scripts/qa.mjs check <rel-path> [--input <file> | --stdin]
node plugin/scripts/qa.mjs graph build
node plugin/scripts/qa.mjs graph lookup <id>
node plugin/scripts/qa.mjs graph search <query...>
node plugin/scripts/qa.mjs graph lint
node plugin/scripts/qa.mjs mint rule [--count <n>]
node plugin/scripts/qa.mjs mint case [--count <n>]
node plugin/scripts/qa.mjs impact run --base <ref> [--target <ref>]
node plugin/scripts/qa.mjs impact explain <case-id> --base <ref> [--target <ref>]
node plugin/scripts/qa.mjs impact check-annotations --base <ref> [--target <ref>] --input <file>
node plugin/scripts/qa.mjs probe open <url> [--role <name>] [--dir <run-dir>]
node plugin/scripts/qa.mjs probe do <command> [<arg>...] --dir <run-dir>
node plugin/scripts/qa.mjs probe request <METHOD> <url> [--query k=v]... [--header Name:value]... --dir <run-dir>
node plugin/scripts/qa.mjs probe close --dir <run-dir>
node plugin/scripts/qa.mjs audit init <task-id> [--input <file>]
node plugin/scripts/qa.mjs audit check <task-id>
node plugin/scripts/qa.mjs audit digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>]
node plugin/scripts/qa.mjs audit reconcile <task-id> --input <file>
node plugin/scripts/qa.mjs audit settle <task-id> --input <file>
node plugin/scripts/qa.mjs audit deferred [--feature <slug>]
node plugin/scripts/qa.mjs audit view <task-id> [--release <release-id>]
node plugin/scripts/qa.mjs feature write --input <file>
node plugin/scripts/qa.mjs plan create <release-id> [--task <id>]... [--base <ref>] [--include-case <tc_8>]... [--include-feature <slug>]... [--input <file>]
node plugin/scripts/qa.mjs plan update <release-id> [--add-task <id>]... [--remove-task <id>]... [--base <ref>] [--clear-base] [--include-case <tc_8>]... [--remove-case <tc_8>]... [--include-feature <slug>]... [--remove-feature <slug>]... [--input <file>]
node plugin/scripts/qa.mjs plan list [--archived]
node plugin/scripts/qa.mjs plan cancel <release-id>
node plugin/scripts/qa.mjs plan cases <release-id> [--base <ref>] [--proof <file>] [--priority <P0|P1|P2>]... [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>]... [--summary-only]
node plugin/scripts/qa.mjs plan close <release-id> [--rollover <task-id>]... [--base <ref>] [--proof <file>] [--accept-risk <reason>]
node plugin/scripts/qa.mjs plan view <release-id> [--base <ref>] [--proof <file>]
node plugin/scripts/qa.mjs init state [--root <dir>]
node plugin/scripts/qa.mjs init apply --input <file>
node plugin/scripts/qa.mjs access check [--target <name>] [--input <file>]
node plugin/scripts/qa.mjs access apply --input <file>
node plugin/scripts/qa.mjs ask <query...> [--feature <slug>] [--limit <n>]
node plugin/scripts/qa.mjs show [<feature>] [--html]
node plugin/scripts/qa.mjs design brief <feature>
node plugin/scripts/qa.mjs design write --input <file>
node plugin/scripts/qa.mjs execute plan [--plan <release-id> | <scope...>] [--priority <P0|P1|P2>...] [--feature <slug>...] [--target <name>] [--mode <auto|browser|api>] [--role <name> | --default-role <name> | --unauthenticated]
node plugin/scripts/qa.mjs execute next --dir <run-dir>
node plugin/scripts/qa.mjs execute record --dir <run-dir> --input <file>
node plugin/scripts/qa.mjs execute ingest --dir <run-dir>
node plugin/scripts/qa.mjs execute proof --execution <path>... [--out <file>]
node plugin/scripts/qa.mjs tester do <execution-id> <role> <command> [<arg>...] --dir <run-dir>
node plugin/scripts/qa.mjs tester request <execution-id> <role> <METHOD> <url> [--query k=v]... [--header Name:value]... [--json <body>] [--auth absent|invalid|expired] --dir <run-dir>
node plugin/scripts/qa.mjs tester report <execution-id> --dir <run-dir> [--input <file>]
node plugin/scripts/qa.mjs bug draft [--run <dir> | --execution <path>] --case <tc_8> [--summary <text> --steps <text> --expected <text> --actual <text> | --input <file>]
node plugin/scripts/qa.mjs bug draft --audit <TASK-ID> --finding <W-xx> [--summary <text> --steps <text> --expected <text> --actual <text> | --input <file>]
node plugin/scripts/qa.mjs bug discard <bg_8>
node plugin/scripts/qa.mjs codegen brief <scope...> [--target <name>]
node plugin/scripts/qa.mjs codegen write --input <file>
node plugin/scripts/qa.mjs codefix brief [--run <dir> | --execution <path>] [--case <tc_8>]
node plugin/scripts/qa.mjs codefix verify --input <file>
node plugin/scripts/qa.mjs sync brief [<feature>]
node plugin/scripts/qa.mjs sync apply --input <file>
node plugin/scripts/qa.mjs publish brief [<feature>]
node plugin/scripts/qa.mjs publish apply --input <file>
node plugin/scripts/qa.mjs next summary [<feature>] [--feature <slug>] [--html]
```

Every `qa.mjs` command accepts `[--root <dir>]` (defaulting to the nearest `.qa/` directory at or above the working directory, or resolving `<repoTop>/.qa` / `<cwd>/.qa` when `projectPolicy: "optional"` on `init`), validates `.qa/project.md` (`schema_version: 8`) up front via `readProject`, prints one JSON object on stdout with `mode` first (and `action` when present), and exits `0` on success, `1` on refusals (`{ mode, [action,] ok: false, refusals: [{ code, ...facts }] }`, including scrubbed `internal_error` on unexpected throws with empty stderr), or `2` on usage errors (`usage_error`).

- **Input files (`--input <file>`):** Skills write JSON or candidate file payloads to an OS temp or scratch directory outside `.qa/` and the repository and pass `--input <file>` as one plain `node` invocation. `check <rel-path> [--input <file> | --stdin]` accepts either `--input <file>` or `--stdin` (never both together); `audit init <task-id> [--input <file>]`, `audit digest <task-id> [--input <file>]`, `impact check-annotations --base <ref> [--target <ref>] --input <file>`, `plan create <release-id> [--input <file>]`, `plan update <release-id> [--input <file>]`, `access check [--target <name>] [--input <file>]`, `tester report <execution-id> --dir <run-dir> [--input <file>]`, and `bug draft [--input <file>]` read `--input <file>` when provided (required on `impact check-annotations`); and `audit reconcile <task-id> --input <file>`, `audit settle <task-id> --input <file>`, `feature write --input <file>`, `init apply --input <file>`, `access apply --input <file>`, `design write --input <file>`, `execute record --dir <run-dir> --input <file>`, `codegen write --input <file>`, `codefix verify --input <file>`, `sync apply --input <file>`, and `publish apply --input <file>` require a non-empty `--input <file>` path and never read stdin.
- **`check` and `graph`:** `check <rel-path> [--input <file> | --stdin]` runs local v2 parser and Automation-key checks on one `.qa/features/` file. `graph build`, `graph lookup <id>`, `graph search <query...>`, and `graph lint` build the in-memory Feature/Rule/Test Case graph, inspect nodes and `depends_on` / `verifies` / `requires` / `observed_via` edges, run exact-token search (`kind,id` order), and report graph diagnostics without blocking.
- **`mint` and `impact`:** `mint rule [--count <n>]` and `mint case [--count <n>]` draw `1`–`100` unused 8-hex IDs. `impact run --base <ref> [--target <ref>]`, `impact explain <case-id> --base <ref> [--target <ref>]`, and `impact check-annotations --base <ref> [--target <ref>] --input <file>` compute deterministic Rule-diff blast radius and verify judge annotations against `annotations.json`.
- **`probe`:** Strictly read-only Tier 4 live probing sharing a 40-action budget across browser and HTTP calls (`probe open <url> [--role <name>] [--dir <run-dir>]`, `probe do <command> [<arg>...] --dir <run-dir>`, `probe request <METHOD> <url> [--query k=v]... [--header Name:value]... --dir <run-dir>`, `probe close --dir <run-dir>`). `probe open` pins `<url>` to `.qa/project.md` `targets`, restricts `--role` to read-only `header_via` or pre-saved `login_state`, and installs a stateless all-origin route abort for non-`GET`/`HEAD`/`OPTIONS` methods; `probe do` parses only `--dir` and `--root` as tail options so negative arguments pass through verbatim; `probe request` accepts repeatable `--query` and `--header` flags for `GET`, `HEAD`, and `OPTIONS` requests with no body; outputs are scrubbed and never written to `.qa/observations/`.
- **`audit` and `feature`:** `audit init <task-id> [--input <file>]`, `audit check <task-id>`, `audit digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>]`, `audit reconcile <task-id> --input <file>`, `audit settle <task-id> --input <file>`, `audit deferred [--feature <slug>]`, and `audit view <task-id> [--release <release-id>]` manage `.qa/audits/<TASK-ID>.md` offline with rebase-resilient SHA-256 `input_digests`, `Implicates:` conflict guards, `[settled:rule_<8>]` tracking, dynamic `[deferred]` `Q-xx` queries, and read-only HTML snapshots under `$TMPDIR/qa-skills/` (checking active audits first and falling back to `.qa/audits/archive/<release-id>/`). `feature write --input <file>` commits schema- and Rule-graph-checked `.qa/features/*.md` updates atomically for Direct Mode via `writeQaV2`.
- **`plan`:** `plan create <release-id> [--task <id>]... [--base <ref>] [--include-case <tc_8>]... [--include-feature <slug>]... [--input <file>]`, `plan update <release-id> [--add-task <id>]... [--remove-task <id>]... [--base <ref>] [--clear-base] [--include-case <tc_8>]... [--remove-case <tc_8>]... [--include-feature <slug>]... [--remove-feature <slug>]... [--input <file>]`, `plan list [--archived]`, `plan cancel <release-id>`, `plan cases <release-id> [--base <ref>] [--proof <file>] [--priority <P0|P1|P2>]... [--disposition <manual_required|automated_conditional|verified_skip>]... [--feature <slug>]... [--summary-only]`, `plan close <release-id> [--rollover <task-id>]... [--base <ref>] [--proof <file>] [--accept-risk <reason>]`, and `plan view <release-id> [--base <ref>] [--proof <file>]` manage lean `.qa/plans/<release-id>.md` manifests, compute live 3-rule Graph/Behavioral Collisions and fail-closed `--proof <file>` dispositions (`contract_version: 1`), write zero-JS secret-scrubbed HTML snapshots under `$TMPDIR/qa-skills/`, and atomically archive closed release bundles into `.qa/audits/archive/<release-id>/`.
- **`init`, `access`, `ask`, and `show`:** `init state [--root <dir>]` and `init apply --input <file>` inspect or initialize/update `schema_version: 8` `.qa/project.md` and `.qa/` scaffolding through `writeQaV2` and `gitignore-line.mjs` (`projectPolicy: "optional"`). `access check [--target <name>] [--input <file>]` and `access apply --input <file>` validate and atomically write `.qa/access.md`, `.qa/auth.example`, and repo `.gitignore` entries. `ask <query...> [--feature <slug>] [--limit <n>]` queries `loadWorkingGraph` and `graph-search.mjs` with a bounded match cap. `show [<feature>] [--html]` summarizes Feature Rules, Test Cases, uncovered Rules, and graph diagnostics, writing a zero-JS strict-CSP HTML snapshot under `$TMPDIR/qa-skills/` (`snapshot_path`) when `--html` is passed.
- **`design`:** `design brief <feature>` refuses Features with zero Rules and returns Rules, `graph lint` uncovered Rules, `.qa/conventions.md` sections, and capped sibling Case summaries; `design write --input <file>` validates staged `.qa/features/` scenario writes on touched-scope `lintGraph` and `checkAutomationKeys` before committing atomically via `writeQaV2`.
- **`execute`:** `execute plan [--plan <release-id> | <scope...>] [--priority <P0|P1|P2>...] [--feature <slug>...] [--target <name>] [--mode <auto|browser|api>] [--role <name> | --default-role <name> | --unauthenticated]` expands an open Release Plan or explicit scope, checks non-`.qa/` git status and `HEAD`, runs `automated_conditional` suites (stopping failures for `/qa-codefix` or `/qa-bug`), and prepares the manual queue under `$TMPDIR/qa-skills/runs/`. `execute next --dir <run-dir>` acquires per-Access-note locks and writes `<run-dir>/brief.md` with scrubbed white-box test hints; `execute record --dir <run-dir> --input <file>` validates results and releases locks; `execute ingest --dir <run-dir>` re-verifies `HEAD` and clean non-`.qa/` status, scrubs evidence, and writes immutable `.qa/executions/<run-id>.md` records (`absent: true`); and `execute proof --execution <path>... [--out <file>]` merges clean same-commit execution records into `ProofPayload` JSON outside `.qa/`.
- **`tester`:** `tester do <execution-id> <role> <command> [<arg>...] --dir <run-dir>`, `tester request <execution-id> <role> <METHOD> <url> [--query k=v]... [--header Name:value]... [--json <body>] [--auth absent|invalid|expired] --dir <run-dir>`, and `tester report <execution-id> --dir <run-dir> [--input <file>]` delegate browser/HTTP actions and scrubbed report submission to `lib/tester-core.mjs` and `execution-guard.mjs`.
- **`bug`:** `bug draft [--run <dir> | --execution <path>] --case <tc_8> [--summary <text> --steps <text> --expected <text> --actual <text> | --input <file>]`, `bug draft --audit <TASK-ID> --finding <W-xx> [--summary <text> --steps <text> --expected <text> --actual <text> | --input <file>]`, and `bug discard <bg_8>` mint or delete `.qa/bugs/<bg_8>.md` drafts via `writeQaV2`, gating `--audit` drafting on active `W-xx [resolved:defect]` findings with persisted offline `## Observed Facts`, scrubbing secrets, preventing duplicate provenance, and enforcing published bug immutability.
- **`codegen`:** `codegen brief <scope...> [--target <name>]` resolves explicit scope (`tc_<8>`, `<feature>`, or scenario file) against `loadWorkingGraph`, `code-index.mjs`, and `stack.mjs` to return the target, stack, runner, scoped Cases, active conventions, and existing `@AutomationKey`s; `codegen write --input <file>` guards `source_edits` via `edit-guard.mjs` and `secret-scan.mjs` and updates only `automates:` on `### tc_<8>` via `writeQaV2` under `noGitCommit` without modifying `verifies`, `requires`, `observed_via`, or Case prose.
- **`codefix`:** `codefix brief [--run <dir> | --execution <path>] [--case <tc_8>]` parses failing items from a run directory or `.qa/executions/<run-id>.md` record alongside linked Rule and Case claims from `loadWorkingGraph` and `.qa/conventions.md`; `codefix verify --input <file>` validates and applies `source_edits` under `edit-guard.mjs` and `secret-scan.mjs` and verifies bound tests through `runners/index.mjs` and `test-proof.mjs` under `noGitCommit`.
- **`sync`:** `sync brief [<feature>]` reconciles code `@AutomationKey` annotations (`sync-code.mjs`, `code-index.mjs`, and `stacks/*`) against working-graph `automates:` bindings (working with zero tracker configured) and, when a tracker is configured, checks `.qa/tracker/<feature>.json` sidecars for `former_keys` / `retired_keys` transitions on re-keyed, deleted, or cross-feature-moved `tc_<8>` items; `sync apply --input <file>` atomically persists `automates:`-only `feature_writes` and `.qa/tracker/<feature>.json` `tracker_writes` via `writeQaV2`.
- **`publish`:** `publish brief [<feature>]` inspects pending new or modified Test Cases (`current_digest !== published_digest`, computed from raw `### tc_<8>` blocks with block and flow `automates:` lines stripped) and unpublished `.qa/bugs/<bg_8>.md` drafts without making remote HTTP calls; `publish apply --input <file>` validates tracker configuration and `published_digest`, enforces published-bug immutability, and atomically writes `.qa/tracker/<feature>.json` sidecars and `.qa/bugs/<bg_8>.md` (`status: "published"`, `tracker_key`) via `writeQaV2`.
- **`next`:** `next summary [<feature>] [--feature <slug>] [--html]` (bare `qa.mjs next` or `qa.mjs next --...` defaults to `next summary`) aggregates uncovered Rules from `lintGraph`, open `.qa/audits/`, open `.qa/plans/`, latest `.qa/executions/`, unpublished `.qa/bugs/`, and informational unautomated Case counts, optionally writing a zero-JS strict-CSP ADR-0032 `"next"` HTML snapshot (`key: null`) under `$TMPDIR/qa-skills/` when `--html` is set.
