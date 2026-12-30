---
name: qa-access
description: Set up or update Access notes in .qa/access.md (and optional local overrides in .qa/access.local.md) for References and application targets behind a login.
disable-model-invocation: true
---

# /qa-access

`/qa-access` sets up and maintains **Access notes** (`acc_<slug>`) in `.qa/access.md` (and optional git-ignored `.qa/access.local.md` overrides) for trackers, URL References, and application targets behind a login, or signed-out Roles (`via: none`), without storing credentials in `.qa/`. It also keeps `.qa/auth.example` current from shared `.qa/access.md` and updates `.gitignore` when confirmed.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write `.qa/access.md`, `.qa/access.local.md`, and `.qa/auth.example` only through `qa.mjs access apply`; the only write outside `.qa/` is adding `.qa/auth` or local overlay paths to `.gitignore` through `qa.mjs access apply`.
- **Keep credentials with the engineer: never ask for a credential or secret.** An Access note names the env var, connector, CLI, or git-ignored login-state or auth key that carries it; never ask for, read, or repeat a credential, token, or password.
- **The tracker is read-only except `/qa-publish`.**
- **Run it yourself, in this conversation.** Setting up access is an interactive dialogue with the engineer: confirm the drafted notes and any `.gitignore` update before writing.

## The CLI

Run every deterministic command from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs access <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

- `access check [--target <name>] [--port <n>] [--input <file>]`: validate `.qa/access.md` and `.qa/access.local.md` (or a staged draft) and credential/local gitignore status.
- `access apply --input <file>`: atomically write `.qa/access.md`, optional `.qa/access.local.md`, shared `.qa/auth.example`, and optionally add `.qa/auth` or local overlay entries to `.gitignore`.

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Inspect existing access setup.** Run `access check` (passing `--target <name>` when targeting one configured origin) to inspect existing shared and local Access notes, verify Target and note provenance, and check whether `.qa/auth` and any local overlay files are gitignored. If a local Target override in `.qa/project.local.md` shadows a shared Target, warn when editing the shared Target or note that credentials never carry across origins—the local origin needs its own matching Access note in `.qa/access.local.md`.
2. **Collect Access note proposals.** Identify each tracker, URL Reference, or application target needing access, or a signed-out Role needing `via: none`. A Test Case that acts as several Roles needs a note for each, with its own account. Every `### acc_<slug>: <what it reaches>` heading uses a hyphen-only kebab-case slug (`^[a-z0-9]+(-[a-z0-9]+)*$`—never underscores) followed immediately by a fenced `yaml` block containing non-secret fields only (`match`, `via` or `header_via`, `identifiers`, optional `role`, `credential_from`, `sources`, `added`):
   - **Shared vs. opt-in local notes:** Keep team-wide notes in `.qa/access.md`. When the engineer needs machine-local access (for a `.qa/project.local.md` Target origin or personal credentials), offer creating `.qa/access.local.md` (same `type: access`, `key: access` frontmatter; matching `acc_<slug>` replaces the shared note wholesale, and new slugs add local-only notes without modifying `.qa/access.md` or `.qa/auth.example`; cannot be combined with legacy `train/access.md`). When a matching shared note exists for that Target or Role, pre-populate the local draft from that shared note with `match` rewritten to the local origin and confirm any local account or credential source with the engineer. Explain that `gitignore_local: true` adds `/.qa/project.local.md` and `/.qa/access.local.md` to root `.gitignore`, or the engineer can place those lines in `.git/info/exclude` instead to keep `.gitignore` clean on an active branch.
   - **Several ports:** when `.qa/project.local.md` lists several ports for a Target, one local note can cover them with a range in its prefix, such as `match: ["url:http://localhost:4200-4210/"]` (at most 32 ports, only in `.qa/access.local.md`). Every declared port needs a note, also when the Target's own URL is shared. Write `login_url` as a path there, so each port logs in on itself. Prefer a CLI login to a saved login state, which usually belongs to one port. Run `access check --target <name> --port <n>` to see which notes cover one port.
   - **Shared Target:** when several engineers or pipelines use one Target, recommend a dedicated account for each, with personal accounts in `.qa/access.local.md` and the shared note kept as the team default. Give the reason: Access-note locks don't reach across Runs.

   ````markdown
   ### acc_customer-web: Customer portal login
   ```yaml
   role: Customer
   match: ["url:http://localhost:3000/"]
   via: auth:CUSTOMER_PASSWORD
   identifiers:
     user: customer@example.com
   ```
   ````

   - **Saved login state** (SSO, MFA, or multi-page login): `via: cli:playwright-cli`, `identifiers: { login_state: .qa/.auth/<slug>.json }`
   - **CLI login** (username/password form): `via: auth:<SLUG>_PASSWORD` (or `env:NAME`), `identifiers: { user: <name> }` (plus optional `user_field`, `pass_field`, `login_url`)
   - **Header credential** (API key/token): `header_via: auth:<SLUG>_TOKEN` (or `env:NAME`), optional `expired_via`, `identifiers: { header: <name>, scheme?: <scheme> }`
   - **Signed-out Role**: `via: none`, `role: <Role>`, `url:` prefixes only, with no `identifiers` or `credential_from`
   - **Tracker or Reference**: `match: ["tracker:<PREFIX>-"]` (or `url:` prefix) with `via: mcp:<name>`, `cli:<name>`, or `env:NAME`
3. **Validate the draft and confirm.** Draft the complete `.qa/access.md` and/or `.qa/access.local.md` (`type: access`, `key: access`), write `{ "access_md": "...", "access_local_md": "..." }` (omitting unused keys) to an OS temp JSON file, and run `access check --input "<file>"`. Fix any validation or cross-file coherence errors and re-check before presenting the draft. Show the proposed changes, note that `.qa/auth.example` is generated only from shared `.qa/access.md` (never from `.qa/access.local.md`) along with local setup steps for the engineer outside git, and confirm whether `.qa/auth` (`gitignore_auth: true`) and/or local overlay files (`gitignore_local: true`) should be appended to `.gitignore`. Wait for explicit confirmation.
4. **Apply and close.** Once confirmed, omit `auth_example` so `access apply` auto-generates `.qa/auth.example` when writing `access_md` (leaving `.qa/auth.example` untouched when only `access_local_md` is written): write `{ "access_md": "...", "access_local_md": "...", "gitignore_auth": true, "gitignore_local": true }` (omitting unused keys) to an OS temp JSON file and run `access apply --input "<file>"`. Report the written files and remind the engineer to fill `.qa/auth` or save login state locally outside git. Recommend `/qa-audit <TASK-ID>` or `/qa-deep-dive <TASK-ID>` when ready, and stop.
