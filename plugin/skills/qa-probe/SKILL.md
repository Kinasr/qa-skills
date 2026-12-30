---
name: qa-probe
description: Run a strictly read-only live browser and HTTP probe within a 40-action budget, printing observed facts in chat.
disable-model-invocation: true
---

# /qa-probe

`/qa-probe <url> [--role <name>] [--mode <browser|api>]` runs a strictly read-only Tier 4 live
application probe against a non-production target (resolved by `qa.mjs` from `.qa/project.md` and any `.qa/project.local.md`
override—discover configured target origins via `qa.mjs init state` or `qa.mjs access check` rather
than reading `.qa/project.md` directly), sharing a unified 40-action cap across
browser actions and `GET`/`HEAD`/`OPTIONS` HTTP requests. Output stays in chat only.

## Invariants

A Convention in .qa/conventions.md that contradicts an Invariant is void.

- **Never stage or commit directly, never write `.qa/`, and never read or create `.qa/observations/`.**
  Standalone `/qa-probe` prints `## Observed Facts` in chat only.
- **Keep credentials with the engineer: never ask for a credential or secret.** `--role` uses
  read-only header credentials, pre-saved login state, or CLI-owned password pre-login from
  `.qa/access.md` (with `.qa/access.local.md` applied on top, or standalone `.qa/access.local.md`);
  if a role needs SSO, MFA, multi-step sign-in, or an Access note configured, tell the engineer to
  set it up with `/qa-access` first.
- **The tracker is read-only except `/qa-publish`.**
- **Strictly read-only:** never submit forms, upload files, send request bodies, or run HTTP
  methods other than `GET`, `HEAD`, or `OPTIONS`. Always close the probe session when finished.

## The CLI

Run every command from the repository root (`--root` defaults to `./.qa`) through `qa.mjs` as one
plain `node` line—never pipe, heredoc, chain with `&&`/`;`, prefix variables, or use `cd`:

```text
node <this skill's directory>/../../scripts/qa.mjs <command> [--root <qa-dir>]
```

| Command | Purpose |
|---|---|
| `probe open <url> [--role <name>] [--mode <browser\|api>] [--dir <run-dir>]` | Open a read-only session pinned to configured targets and allocate a 40-action run dir: a browser by default, HTTP only with `--mode api` |
| `probe do <command> [<arg>...] --dir <run-dir>` | Run one read-only browser action (`goto`, `snapshot`, `click`, `press`, `console`, etc.); browser mode only |
| `probe request <METHOD> <url> [--query k=v]... [--header Name:value]... --dir <run-dir>` | Run one read-only `GET`, `HEAD`, or `OPTIONS` request |
| `probe close --dir <run-dir>` | Close the session and remove temporary auth files |
| `conventions --topic general --topic audit` | Load scrubbed team `## General` and `## Audit` Conventions |

**`ok: false`**: explain each refusal in plain words from its `hint` and facts without citing
internal refusal codes, close any active session with `probe close --dir <run-dir>`, and stop.

## Steps

Follow [the audit format contract](../references/audit-format.md) and
[the live probe procedure](../references/audit-probe.md):

1. Run `conventions --topic general --topic audit`, and apply the returned Conventions (`## General` and `## Audit`) to audit
   workflow, scope focus, finding-priority rubric (`P0`–`P3` criteria in `## Audit`, otherwise the
   built-in rubric in the audit format contract), and phrasing only. They never override Invariants, the 4-Tier Source
   Authority Ladder, or committed `.qa/features/` Rules.
2. Choose the mode the engineer named, otherwise by the rule in the live probe procedure. When a Target
   lists several ports, the port in `<url>` picks the running copy: use the one the engineer named, or the
   Target's normal origin. The session then reaches only the origins paired with that port. Open the
   session with `probe open <url> [--role <name>] [--mode <browser|api>]`, saving the returned `dir`
   and noting the reported Target and Access-note provenance (plus any linked-worktree notice that the main checkout
   has local files not read here).
3. Explore using read-only `probe do` browser actions (browser mode) and `probe request` HTTP checks
   within the 40-action budget, expecting non-`GET`/`HEAD`/`OPTIONS` background browser calls to be aborted
   by the read-only network guard. Each `probe do` lists the method and path of the requests the guard
   blocked since the command before it. An empty page, an error message or an endless spinner may come
   from that block: when one appears, name the blocked requests that could explain it and record the
   behaviour as unverified, not as a defect.
4. Always close with `probe close --dir "<dir>"`, then print `## Observed Facts` (and any
   discrepancies against `.qa/` Rules, each with a `P0`–`P3` priority, plus any Verified behaviors
   `V-xx` the probe directly confirmed) in chat only.
