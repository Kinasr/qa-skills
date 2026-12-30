# Live Probe Procedure (Tier 4, Read-Only)

Shared procedure for read-only live application observation (Tier 4) using `qa.mjs probe`. Follow [audit-format.md](audit-format.md) for finding prefixes and the 4-Tier Source Authority Ladder.

Apply the Conventions (`## General` and `## Audit`) the `/qa-audit` orchestrator passes, or run `node <this skill's directory>/../../scripts/qa.mjs conventions --topic general --topic audit` when running standalone. They steer audit workflow, scope focus, finding-priority rubric, and phrasing only and never override Invariants, the 4-Tier Source Authority Ladder, or committed `.qa/features/` Rules.

## 1. Strictly Read-Only Scope

- **Non-production targets only:** `probe open` pins the URL origin against configured `targets` (shared `.qa/project.md` with any `.qa/project.local.md` override). Discover configured target URLs from CLI output (`qa.mjs init state` or `qa.mjs access check`) rather than reading `.qa/project.md` directly.
- **No state mutations:** `qa-probe` never submits forms, never uploads files, never modifies browser routes interactively, and never accepts dialogs. State-mutating testing belongs in `/qa-execute`.
- **CLI-owned pre-login, never agent-driven login:** `--role <name>` resolves `header_via` HTTP credentials, pre-saved `login_state` cookies, or password-based Access notes from `.qa/access.md` (with `.qa/access.local.md` applied on top, or standalone `.qa/access.local.md`; legacy `train/access.md` cannot be combined with `.qa/access.local.md`). For password-based notes, `qa.mjs probe open` performs an isolated CLI-owned pre-login and hands off temporary storage state to the read-only probe session—the agent never sees passwords or invokes interactive login commands. If a role requires SSO, MFA, or multi-step sign-in without saved state, stop and instruct the engineer to save state with `/qa-access`; never ask the engineer for credentials or passwords.
- **No `.qa/observations/`:** never read from or write to `.qa/observations/`. All probe evidence goes into `## Observed Facts` via `audit reconcile` (when orchestrated) or into chat (when standalone).

## 2. Shared 40-Action Budget and CLI Calls

Every browser command (`probe do`) and HTTP call (`probe request`) increments the same 40-action counter (`guard.used` / `guard.cap`). Run each CLI command as a single plain `node` invocation from the repo root (never pipe, chain with `&&`/`;`, use `cd`, or use variable prefixes):

1. **Open session:**

   ```text
   node <this skill's directory>/../../scripts/qa.mjs probe open <url> [--role <name>] [--mode <browser|api>] [--dir <run-dir>]
   ```

   Choose the mode by what the probe must observe:
   - **`browser`** (default): anything rendered, clicked, or logged in the console. Needs `playwright-cli`.
   - **`api`**: endpoints whose status, headers, and body settle every question. Only `probe request` is available, sent over plain HTTP without `playwright-cli`. Requests carry no credential unless `--role` names a Role whose Access note has `header_via`; a Role with only a saved login state or password needs `browser`.

   Save the returned `dir` and pass `--dir "<dir>"` to all subsequent calls.
2. **Drive read-only browser actions (browser mode only):**

   ```text
   node <this skill's directory>/../../scripts/qa.mjs probe do <command> [<arg>...] --dir <run-dir>
   ```

   Allowed commands: `goto`, `go-back`, `reload`, `snapshot`, `screenshot`, `click`, `hover`, `press`, `mousewheel`, `resize`, `tab-list`, `tab-select`, `dialog-dismiss`, `console`.
   Use `snapshot` intentionally before clicking, and do not click links or controls that trigger state-mutating `GET` endpoints (such as `/logout`).
3. **Run read-only HTTP checks:**

   ```text
   node <this skill's directory>/../../scripts/qa.mjs probe request <METHOD> <url> [--query k=v]... [--header Name:value]... --dir <run-dir>
   ```

   Allowed methods: `GET`, `HEAD`, `OPTIONS` only (no request body).
4. **Always close session:**

   ```text
   node <this skill's directory>/../../scripts/qa.mjs probe close --dir <run-dir>
   ```

   Always run `probe close --dir <run-dir>` when finishing or after an early stop so temporary auth files are cleaned up.

## 3. Handling Blocked Mutating Requests and Secret Scrubbing

- In browser mode, `probe open` installs an all-origin route blocker that aborts any non-`GET`/`HEAD`/`OPTIONS` request at the browser network layer. Background `POST`/`PUT`/`PATCH`/`DELETE` requests (analytics beacons, telemetry, or form submits triggered by a click) will appear as aborted/failed requests in console or network output. Recognize those as expected read-only enforcement rather than reporting them as application defects.
- Each `probe do` lists what the block stopped since the command before it. An empty page, an error message or an endless spinner may come from the block: name the blocked requests that could explain it and record the behavior as unverified, not as a defect.
- `qa.mjs probe` scrubs loaded secrets and auth headers with `<redacted>` and strips query secrets where configured. Never echo raw tokens or paste sensitive headers into findings or `## Observed Facts`.

## 4. Cross-Checking `.qa/` and Formatting `## Observed Facts`

Check whether observed live behavior matches existing Rules via (`graph search` uses exact-token AND matching—every token must appear in the same Rule or Test Case—so run separate 1–2 keyword queries per domain synonym):

```text
node <this skill's directory>/../../scripts/qa.mjs graph search <query...>
node <this skill's directory>/../../scripts/qa.mjs graph lookup <id>
```

Format each observed fact as a concise, chronological single-line statement naming the route/endpoint, observed state or status, and any discrepancy against Tiers 1–3 or `.qa/` Rules:

- **Under `/qa-audit`:** return `observed_facts` (single-line strings) plus any `C-xx` / `G-xx` / `W-xx` / `Q-xx` `upsert_findings` (with `priority` where assigned), `V-xx` `upsert_verified` candidates, and `I-xx` `upsert_impacts` candidates (cross-feature UI/state couplings or sanity check areas, deduplicated against compact existing `I-xx` entries) for `qa.mjs audit reconcile <task-id> --input <file>`.
- **Settled findings:** omit `status` when updating a `[settled:...]` finding, since `audit reconcile` never changes it. Report a regression against a settled finding as a new `[open]` `C-xx` with `implicates` naming its settled Rule(s) (see [audit-format.md](audit-format.md)).
- **Standalone (`/qa-probe`):** print `## Observed Facts`, any Verified behaviors (`V-xx`), and any discrepancies against `.qa/` Rules in chat only. Do not write `.qa/audits/` or `.qa/observations/`.

## 5. Verified Behaviors and Priority

- Report a `V-xx` only for live behavior the task's change directly exercises and that matches Tiers 1–3: `[pending-rule]` when no committed Rule covers it, or `[matches:rule_<8>[,rule_<8>...]]` when committed Rule(s) do. Apply the diff-scoped inclusion bar in [audit-format.md](audit-format.md), and never report behavior you did not observe in this probe.
- Assign each finding a Finding Priority (`P0`–`P3`) using the `## Audit` rubric from the returned Conventions when it defines one, otherwise the built-in rubric in [audit-format.md](audit-format.md); omit `priority` on a delta re-audit for findings whose severity has not changed so the stored value stays.
