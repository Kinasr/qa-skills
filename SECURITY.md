# Security

## Reporting a vulnerability

Please do not report security issues in a public issue. GitHub private vulnerability reporting must be enabled on the public repository; the maintainer enables it at release. If GitHub private vulnerability reporting is not available, contact the maintainer privately through the contact option on their GitHub profile.

Reports are welcome for vulnerabilities in the latest `0.2.x` release. There is no response time commitment and no SLA.

## Scope

`qa-skills` relies on **cooperative CLI wrapper guardrails** designed for **non-production and staging targets with dedicated test accounts**. Within that boundary, please report:

- unintended credential disclosure or insecure credential storage (credential issues are in scope whether or not the affected file is git-ignored);
- bypasses or failures of the CLI wrapper guardrails during cooperative execution (such as off-origin navigation or requests escaping configured targets, `fill-password` typing into non-password inputs, malformed report acceptance by `tester report`, or leaks of loaded `.qa/auth`/`.env`/`file:` credentials, configured auth headers, or shared 7-pattern floor tokens across scrubbed CLI output, snapshots, saved responses, execution records, bug drafts, or PR diffs using `<redacted>`).

### Intentional auth storage

Some authentication data is intentionally stored to support configured access, including saved login states, password files, `.env` entries, `.qa/auth` (kept git-ignored and untracked), and files in `.qa/.auth/`, `auth/`, or a Run's authentication directory. An unintended disclosure or insecure handling of that data remains in scope.

### Out of scope

- **Adversarial subagent containment:** Preventing a prompt-injected or misbehaving subagent from bypassing the CLI wrapper (for example, invoking raw `curl` or `playwright-cli` directly, or reading `.qa/auth`, `.env`, or login-state files outside the wrapper).
- **Unconfigured opaque JSON-body tokens:** Opaque non-JWT tokens returned inside HTTP JSON response bodies that are neither loaded from configured credentials nor carried in redacted HTTP auth headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, or configured `header_via` headers).
- **Target isolation and application mutations:** Permitted actions mutate application data, nothing enforces that a configured target is non-production, and there is no network-egress control. Origin checks run before explicit navigation and requests; navigation triggered by an action is checked only after it happens, so it cannot prevent that navigation. Destructive-action limits are prompt instructions rather than OS or host enforcement.
