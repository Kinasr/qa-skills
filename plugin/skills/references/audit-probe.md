# Live Probe Procedure (Tier 4, Read-Only)

Shared procedure for read-only live application observation (Tier 4) using `qa.mjs probe`. Follow [audit-format.md](audit-format.md) for finding prefixes and the 4-Tier Source Authority Ladder.

## 1. Strictly Read-Only Scope

- **Non-production targets only:** `probe open` pins the URL origin against configured `targets` (shared `.qa/project.md` with any `.qa/project.local.md` override). Discover configured target URLs from CLI output (`qa.mjs init state` or `qa.mjs access check`) rather than reading `.qa/project.md` directly.
- **No state mutations:** `qa-probe` never submits forms, never uploads files, never modifies browser routes interactively, and never accepts dialogs. State-mutating testing belongs in `/qa-execute`.
- **No interactive login:** `--role <name>` resolves read-only `header_via` HTTP credentials and pre-saved `login_state` cookies from `.qa/access.md` (with `.qa/access.local.md` applied on top, or standalone `.qa/access.local.md`; legacy `train/access.md` cannot be combined with `.qa/access.local.md`). If a role requires password/form sign-in without saved state, stop and instruct the engineer to save state with `/qa-access`; never ask the engineer for credentials or passwords.
- **No `.qa/observations/`:** never read from or write to `.qa/observations/`. All probe evidence goes into `## Observed Facts` via `audit reconcile` (when orchestrated) or into chat (when standalone).

## 2. Shared 40-Action Budget and CLI Calls

Every browser command (`probe do`) and HTTP call (`probe request`) increments the same 40-action counter (`guard.used` / `guard.cap`). Run each CLI command as a single plain `node` invocation from the repo root (never pipe, chain with `&&`/`;`, use `cd`, or use variable prefixes):

1. **Open session:**

   ```text
   node <this skill's directory>/../../scripts/qa.mjs probe open <url> [--role <name>] [--dir <run-dir>]
   ```

   Save the returned `dir` and pass `--dir "<dir>"` to all subsequent calls.
2. **Drive read-only browser actions:**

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

- `probe open` installs an all-origin route blocker that aborts any non-`GET`/`HEAD`/`OPTIONS` request at the browser network layer. Background `POST`/`PUT`/`PATCH`/`DELETE` requests (analytics beacons, telemetry, or form submits triggered by a click) will appear as aborted/failed requests in console or network output. Recognize those as expected read-only enforcement rather than reporting them as application defects.
- `qa.mjs probe` scrubs loaded secrets and auth headers with `<redacted>` and strips query secrets where configured. Never echo raw tokens or paste sensitive headers into findings or `## Observed Facts`.

## 4. Cross-Checking `.qa/` and Formatting `## Observed Facts`

Check whether observed live behavior matches existing Rules via:

```text
node <this skill's directory>/../../scripts/qa.mjs graph search <query...>
node <this skill's directory>/../../scripts/qa.mjs graph lookup <id>
```

Format each observed fact as a concise, chronological single-line statement naming the route/endpoint, observed state or status, and any discrepancy against Tiers 1–3 or `.qa/` Rules:

- **Under `/qa-audit`:** return `observed_facts` (single-line strings) plus any `C-xx` / `G-xx` / `W-xx` / `Q-xx` `upsert_findings` for `qa.mjs audit reconcile <task-id> --input <file>`.
- **Standalone (`/qa-probe`):** print `## Observed Facts` and any discrepancies against `.qa/` Rules in chat only. Do not write `.qa/audits/` or `.qa/observations/`.
