---
name: qa-access
description: Set up or update Access notes in .qa/access.md for References and application targets behind a login.
disable-model-invocation: true
---

# /qa-access

`/qa-access` sets up and maintains **Access notes** (`acc_<slug>`) in `.qa/access.md` for trackers, URL References, and application targets behind a login, or signed-out Roles (`via: none`), without storing credentials in `.qa/`. It also keeps `.qa/auth.example` current and adds `.qa/auth` to `.gitignore` when confirmed.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never run git to stage or commit yourself.** Write `.qa/access.md` and `.qa/auth.example` only through `qa.mjs access apply`; the only write outside `.qa/` is adding `.qa/auth` to `.gitignore` through `qa.mjs access apply`.
- **Keep credentials with the engineer: never ask for a credential or secret.** An Access note names the env var, connector, CLI, or git-ignored login-state or auth key that carries it; never ask for, read, or repeat a credential, token, or password.
- **The tracker is read-only except `/qa-publish`.**
- **Run it yourself, in this conversation.** Setting up access is an interactive dialogue with the engineer: confirm the drafted notes and any `.gitignore` update before writing.

## The CLI

Run every deterministic command from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one plain `node` line per call—never pipe, heredoc, chain with `&&`/`;`, prefix variables, pass standard input, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs access <action> ... [--root <qa-dir>]
```

Commands that take `--input <file>` read JSON from a file you write in an OS temp or scratch directory (never inside `.qa/` or the repository); quote the path if it may contain spaces.

- `access check [--target <name>] [--input <file>]`: validate `.qa/access.md` (or a staged draft) and `.qa/auth` gitignore status.
- `access apply --input <file>`: atomically write `.qa/access.md`, `.qa/auth.example`, and optionally add `.qa/auth` to `.gitignore`.

**`ok: false`**: read each entry in `refusals` (`hint` and facts), explain in plain words what failed and how to proceed without citing internal refusal codes, and stop.

## Steps

1. **Inspect existing access setup.** Run `access check` (passing `--target <name>` when targeting one configured origin) to read existing Access notes and check whether `.qa/auth` is gitignored.
2. **Collect Access note proposals.** Identify each tracker, URL Reference, or application target needing access, or a signed-out Role needing `via: none`. Every `### acc_<slug>: <what it reaches>` heading uses a hyphen-only kebab-case slug (`^[a-z0-9]+(-[a-z0-9]+)*$`—never underscores) followed immediately by a fenced `yaml` block containing non-secret fields only (`match`, `via` or `header_via`, `identifiers`, optional `role`, `credential_from`, `sources`, `added`):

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
3. **Validate the draft and confirm.** Draft the complete `.qa/access.md` (`type: access`, `key: access`), write `{ "access_md": "..." }` to an OS temp JSON file, and run `access check --input "<file>"`. Fix any validation errors and re-check before presenting the draft. Show the proposed `.qa/access.md` changes, note that `.qa/auth.example` will be generated automatically from the Access notes along with local setup steps for the engineer outside git, and confirm whether `.qa/auth` should be appended to `.gitignore`. Wait for explicit confirmation.
4. **Apply and close.** Once confirmed, omit `auth_example` so `access apply` auto-generates `.qa/auth.example` directly from `access_md`: write `{ "access_md": "...", "gitignore_auth": true }` (omitting `gitignore_auth` if not requested) to an OS temp JSON file and run `access apply --input "<file>"`. Report the written files and remind the engineer to fill `.qa/auth` or save login state locally outside git. Recommend `/qa-audit <TASK-ID>` or `/qa-deep-dive <TASK-ID>` when ready, and stop.
