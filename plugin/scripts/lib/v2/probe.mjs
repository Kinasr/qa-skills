// @ts-check
// Read-only `probe` mode engine for `qa.mjs` (Wave 3a): shares the 40-action `guard.json` kernel
// (`execution-guard.mjs` + `request-transport.mjs`), installs a stateless all-origin Playwright
// route blocker on open, resolves read-only `--role` credentials via index-free `access-read.mjs`,
// isolates sibling target origins onto plain `fetch`, scrubs all outputs, and never touches `.qa/observations/`.
// `probe open --mode api` records a `header-only` session instead: plain `fetch` only, no `playwright-cli`.
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { cliLoginUser, headerCredential, isHeaderOnly, isNoLogin, isRepoRelativePath, needsBrowserLogin } from "../access-note.mjs";
import { matchAccessNotes, readAccessNotes, readAccessSet } from "../access-read.mjs";
import { authFiles, checkoutRoots, credentialEnvRefusal, isGitRepoDir, readSecret, resolveAuthKey } from "../credential-source.mjs";
import { credentialIn, scrubJsonValue, scrubPageText, scrubText, secretsIn, stripUrlQueries } from "../credentials.mjs";
import { isMap } from "../dialect.mjs";
import {
  BLOCKED_REQUESTS_CODE,
  GUARD_FILE,
  MAX_BLOCKED,
  admitGuardAction,
  closeBrowserSession,
  executionDir,
  inspectAfterCommand,
  keptOutput,
  loginUrlOf,
  maskTyped,
  observe,
  openBrowserSession,
  pageGone,
  playwright,
  readGuard,
  sectionsOf,
  slugOf,
  sweepStaleRequestFiles,
  withExecutionLock,
  withTrimmedSecrets,
  writeGuard,
} from "../execution-guard.mjs";
import { runGit } from "../git.mjs";
import { headerRefusalFacts, loadKnownSecrets, readHeaderCredential } from "../header-credential.mjs";
import { isContained, resolvesInside } from "../paths.mjs";
import { platformRefusalFacts } from "../platform.mjs";
import { MIN_PLAYWRIGHT_CLI, UPGRADE_PLAYWRIGHT_CLI, playwrightCliVersion } from "../playwright-version.mjs";
import { requestTransport } from "../request-transport.mjs";
import { newRunDir, newRunId } from "../run-dir.mjs";
import { parseProbeCommand } from "../tester-command.mjs";
import { errorLine, inlineBody, parseTesterRequest, responseOf } from "../tester-request.mjs";
import { usageError } from "./args.mjs";
import { emptyOverlayState, summarizeLocalState } from "./local-overlay.mjs";
import { resolveProbeLoginUrl, runProbeCliLogin, sweepStaleProbeLoginFiles } from "./probe-login.mjs";
import { filterNotesByOrigin } from "./role-resolve.mjs";
import { declaredOrigins, targetsAtOrigin } from "./target-instance.mjs";

/** @import { ParsedAccessNote } from "../access-read.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { ExecutionGuard, ExecutionGuardStop, ExecutionSession, GuardUnreadableError } from "../execution-guard.mjs" */
/** @import { ResolvedHeaderCredential } from "../header-credential.mjs" */
/** @import { PlatformContext } from "../platform.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */

/**
 * Unified read-only probe budget shared across `probe do` and `probe request`.
 * @type {number}
 */
export const PROBE_ACTION_CAP = 40;

/**
 * What a probe session drives: a browser through `playwright-cli`, or plain HTTP alone.
 * @typedef {"browser" | "api"} ProbeSessionMode
 */

/**
 * The accepted `probe open --mode` values; the first is the default.
 * @type {readonly ProbeSessionMode[]}
 */
export const PROBE_SESSION_MODES = Object.freeze(/** @type {const} */ (["browser", "api"]));

/**
 * Refusal codes owned by the `probe` mode.
 * @type {readonly string[]}
 */
export const PROBE_REFUSAL_CODES = Object.freeze([
  "no_targets",
  "target_malformed",
  "off_target_url",
  "target_origin_no_access_note",
  "project_local_key_forbidden",
  "project_local_target_unknown",
  "project_local_invalid",
  "access_local_invalid",
  "access_local_requires_access_md",
  "local_overlay_tracked",
  "local_overlay_not_ignored",
  "local_overlay_symlink_outside",
  "not_open",
  "closed",
  "stopped",
  "action_cap",
  "guard_unreadable",
  "no_playwright_cli",
  "refused_playwright_cli",
  "probe_route_install_failed",
  "probe_login_required",
  "login_secret_missing",
  "login_failed",
  "login_expired",
  "off_target_landing",
  "command_not_read_only",
  "header_only_session",
  "read_only_method_forbidden",
  "read_only_body_forbidden",
  "bad_ref",
  "invalid_request",
  "unreachable",
  "secrets_not_ignored",
]);

/**
 * One request the read-only guard blocked: its method and its path, never its query or origin.
 * @typedef {{ method: string, path: string }} BlockedRequest
 */

/**
 * The blocked requests a read of the browser gave, and why the list may not be whole.
 * @typedef {{ requests: BlockedRequest[], notes: string[] }} BlockedRequests
 */

/**
 * Shallow guard shape used at the `probe` dependency seam to stay within the type-depth budget.
 * @typedef {{
 *   id: string,
 *   run: string,
 *   origin: string,
 *   root?: string,
 *   allowed_origins?: string[],
 *   cap: number,
 *   used: number,
 *   mode?: "read-only",
 *   stopped: ExecutionGuardStop | null,
 *   sessions: ExecutionSession[],
 *   login_sessions?: string[],
 *   uploads?: Record<string, string>,
 *   log: unknown[],
 *   modal?: boolean,
 *   closed?: boolean,
 *   blocked_at_open?: BlockedRequests,
 * }} ProbeGuard
 */

/**
 * Shallow caller-locked action admission result used at the `probe` dependency seam.
 * @typedef {(
 *   { ok: true, guard: ProbeGuard, used: number, reason?: never } |
 *   { ok: false, reason: "not_open" | "closed" | "stopped" | "action_cap", guard?: ProbeGuard, used?: never }
 * )} ProbeAdmitResult
 */

/**
 * Injectable dependencies for `probeMode`, enabling unit tests without module patching.
 * @typedef {{
 *   newRunDir: typeof newRunDir,
 *   newRunId: typeof newRunId,
 *   playwrightCliVersion: typeof playwrightCliVersion,
 *   openBrowserSession: typeof openBrowserSession,
 *   closeBrowserSession: typeof closeBrowserSession,
 *   playwright: typeof playwright,
 *   inspectAfterCommand: typeof inspectAfterCommand,
 *   readGuard: (execDir: string) => ProbeGuard | null,
 *   writeGuard: (execDir: string, guard: ProbeGuard) => void,
 *   admitGuardAction: (execDir: string) => ProbeAdmitResult,
 *   withExecutionLock: typeof withExecutionLock,
 *   sweepStaleRequestFiles: typeof sweepStaleRequestFiles,
 *   requestTransport: typeof requestTransport,
 *   loadKnownSecrets: typeof loadKnownSecrets,
 *   readHeaderCredential: typeof readHeaderCredential,
 *   readAccessNotes: typeof readAccessNotes,
 *   readAccessSet: typeof readAccessSet,
 *   matchAccessNotes: typeof matchAccessNotes,
 *   checkoutRoots: typeof checkoutRoots,
 *   readSecret: typeof readSecret,
 *   runProbeCliLogin: typeof runProbeCliLogin,
 *   sweepStaleProbeLoginFiles: typeof sweepStaleProbeLoginFiles,
 *   platformContext?: PlatformContext,
 * }} ProbeDeps
 */

/**
 * Serialised response stored in `<execDir>/responses/<n>.json`.
 * @typedef {{
 *   status: number,
 *   headers: Record<string, string>,
 *   body: unknown,
 * }} ProbeResponseFile
 */

/** @type {ProbeDeps} */
export const PROBE_DEFAULT_DEPS = {
  newRunDir,
  newRunId,
  playwrightCliVersion,
  openBrowserSession,
  closeBrowserSession,
  playwright,
  inspectAfterCommand,
  readGuard: (execDir) => /** @type {ProbeGuard | null} */ (/** @type {unknown} */ (readGuard(execDir))),
  writeGuard: (execDir, guard) => writeGuard(execDir, /** @type {ExecutionGuard} */ (/** @type {unknown} */ (guard))),
  admitGuardAction: (execDir) => /** @type {ProbeAdmitResult} */ (/** @type {unknown} */ (admitGuardAction(execDir))),
  withExecutionLock,
  sweepStaleRequestFiles,
  requestTransport,
  loadKnownSecrets,
  readHeaderCredential,
  readAccessNotes,
  readAccessSet,
  matchAccessNotes,
  checkoutRoots,
  readSecret,
  runProbeCliLogin,
  sweepStaleProbeLoginFiles,
};

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const STANDING_CODES = new Set([
  "credential_env_tracked",
  "credential_env_not_ignored",
  "credential_auth_tracked",
  "credential_auth_not_ignored",
  "login_secret_tracked",
  "login_secret_not_ignored",
  "login_secret_git_check_failed",
]);
const MAX_LOG_ARGS = 8;
const MAX_LOG_ARG_LEN = 200;
const WRITE_FAILED = "the response could not be saved";
/** The most characters of a path the list of blocked requests shows. */
const MAX_BLOCKED_PATH = 200;

const BLOCKED_NOTE = {
  more: `Some blocked requests are left out: the list holds at most ${MAX_BLOCKED}.`,
  modal: "A dialog is open, so the blocked requests are listed after the next command that runs without one.",
  unread: "The browser did not return its list of blocked requests.",
};

/** @type {Record<ExecutionGuardStop, string>} */
const STOP_WHY = {
  "action-cap": "The action budget is spent",
  "off-target": "The browser left the target origin",
  "no-access": "The app sent the browser to a sign-in page on another origin",
  "connection-lost": "The browser or the app was lost",
};

/**
 * Compact guard telemetry returned on every `probe` response.
 * @param {ProbeGuard} guard
 * @returns {{ used: number, cap: number, stopped: ExecutionGuardStop | null }}
 */
function guardTelemetry(guard) {
  return { used: guard.used, cap: guard.cap, stopped: guard.stopped ?? null };
}

/**
 * Build a structured exit-1 refusal result for `probe`.
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [facts]
 * @param {{ guard?: ProbeGuard | null, extra?: Record<string, unknown> }} [meta]
 * @returns {V2Result}
 */
function refuse(code, hint, facts = {}, { guard = null, extra = {} } = {}) {
  return {
    exit: 1,
    json: {
      mode: "probe",
      ok: false,
      refusals: [{ code, ...facts, hint }],
      ...extra,
      ...(guard && { guard: guardTelemetry(guard) }),
    },
  };
}

/**
 * Extract `PlatformContext` from `deps` and `ctx.env`.
 * @param {ProbeDeps} deps
 * @param {V2Context} ctx
 * @returns {PlatformContext}
 */
function platformOf(deps, ctx) {
  return deps.platformContext ? { env: ctx.env, ...deps.platformContext } : { env: ctx.env };
}

/**
 * Load known secrets from `root` (with `{ verifyIgnored: false }` for hot runtime steps).
 * @param {ProbeDeps} deps
 * @param {string | undefined} root
 * @returns {{ knownSecrets: KnownSecretInput[], headerNames: string[] }}
 */
function probeSecrets(deps, root) {
  if (!root) return { knownSecrets: [], headerNames: [] };
  const loaded = deps.loadKnownSecrets(root, undefined, { verifyIgnored: false });
  return { knownSecrets: withTrimmedSecrets(loaded.entries), headerNames: loaded.headerNames };
}

/**
 * The path of a blocked request as it may be shown: no origin, query or `;` parameter (a session id
 * can sit there), scrubbed in the form it was sent and in its decoded form.
 * @param {string} url
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly string[]} headerNames
 * @returns {string}
 */
function blockedPath(url, knownSecrets, headerNames) {
  const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").replace(/[?#].*$/, "").replace(/;[^/]*/g, "") || "/";
  let decoded = path;
  try { decoded = decodeURIComponent(path); } catch {}
  const scrubbed = scrubPageText(decoded, knownSecrets, headerNames);
  const shown = scrubbed === decoded ? scrubPageText(path, knownSecrets, headerNames) : scrubbed;
  return shown.length > MAX_BLOCKED_PATH ? `${shown.slice(0, MAX_BLOCKED_PATH)}…` : shown;
}

/**
 * One list out of several reads, each method and path once and at most `MAX_BLOCKED` of them.
 * @param {readonly BlockedRequests[]} reads
 * @returns {BlockedRequests}
 */
function mergeBlocked(reads) {
  const unique = [...new Map(reads.flatMap((r) => r.requests).map((r) => [`${r.method} ${r.path}`, r])).values()];
  const notes = new Set(reads.flatMap((r) => r.notes));
  if (unique.length > MAX_BLOCKED) notes.add(BLOCKED_NOTE.more);
  return { requests: unique.slice(0, MAX_BLOCKED), notes: [...notes] };
}

/**
 * The requests the read-only guard blocked since the last read, or `null` when the browser gave no
 * list. What it did not give now, a later read gives.
 * @param {(args: readonly string[]) => ReturnType<typeof playwright>} run
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly string[]} headerNames
 * @returns {BlockedRequests | null}
 */
function readBlocked(run, knownSecrets, headerNames) {
  const ran = run(["run-code", BLOCKED_REQUESTS_CODE]);
  if (ran.missing || ran.refused || ran.error) return null;
  try {
    /** @type {{ requests: Array<{ method: string, url: string }>, more: boolean }} */
    const read = JSON.parse(sectionsOf(ran.text).find((s) => s.name === "Result")?.body ?? "");
    return {
      requests: read.requests.map((r) => ({ method: r.method, path: blockedPath(r.url, knownSecrets, headerNames) })),
      notes: read.more ? [BLOCKED_NOTE.more] : [],
    };
  } catch {
    return null;
  }
}

/**
 * Check whether an error thrown by `readGuard` / `admitGuardAction` is `guard_unreadable`.
 * @param {unknown} err
 * @returns {err is GuardUnreadableError}
 */
function isGuardUnreadable(err) {
  return err instanceof Error && "code" in err && err.code === "guard_unreadable";
}

/**
 * Map a failed `admitGuardAction(execDir)` outcome to a structured `probe` refusal.
 * @param {Exclude<ProbeAdmitResult, { ok: true }>} denied
 * @param {string} runDir
 * @returns {V2Result}
 */
function mapDeniedAction(denied, runDir) {
  if (denied.reason === "not_open") {
    return refuse("not_open", "No open probe session exists in this run dir; run `probe open <url>` first.", { dir: runDir });
  }
  if (denied.reason === "closed") {
    return refuse("closed", "This probe session is already closed; run `probe open <url>` for a new session.", { dir: runDir }, { guard: denied.guard ?? null });
  }
  const guard = /** @type {ProbeGuard} */ (denied.guard);
  if (denied.reason === "stopped") {
    const why = guard.stopped ? STOP_WHY[guard.stopped] : "The probe session is stopped";
    return refuse("stopped", `${why} (${guard.stopped}).`, { stopped: guard.stopped }, { guard });
  }
  return refuse("action_cap", `The ${guard.cap}-action probe budget is exhausted.`, { used: guard.used, cap: guard.cap }, { guard });
}

/**
 * Verify that existing `.env` and `.qa/auth` files inside a git repository are gitignored, then
 * run `deps.loadKnownSecrets(root, undefined, { verifyIgnored: true })`.
 * @param {ProbeDeps} deps
 * @param {string} root
 * @returns {{ knownSecrets: KnownSecretInput[], headerNames: string[], refusal?: never } | { refusal: V2Result, knownSecrets?: never, headerNames?: never }}
 */
function verifyAndLoadSecrets(deps, root) {
  const repoDir = dirname(resolve(root));
  const inGit = isGitRepoDir(repoDir);
  if (inGit) {
    const envStanding = credentialEnvRefusal(root);
    if (envStanding) {
      return {
        refusal: refuse("secrets_not_ignored", envStanding.message, {
          file: envStanding.file,
          gitignore_line: envStanding.gitignore_line,
          standing_code: envStanding.code,
        }),
      };
    }
    const existingAuth = authFiles(root).some((loc) => existsSync(loc.file));
    if (existingAuth) {
      const authCheck = resolveAuthKey(root, "__probe_standing_check__", { verifyIgnored: true });
      if (authCheck.refusal && STANDING_CODES.has(authCheck.refusal.code)) {
        return {
          refusal: refuse("secrets_not_ignored", authCheck.refusal.message, {
            ...(authCheck.refusal.file && { file: authCheck.refusal.file }),
            ...(authCheck.refusal.checkout && { checkout: authCheck.refusal.checkout }),
            ...(authCheck.refusal.gitignore_line && { gitignore_line: authCheck.refusal.gitignore_line }),
            standing_code: authCheck.refusal.code,
          }),
        };
      }
    }
  }
  try {
    const loaded = deps.loadKnownSecrets(root, undefined, { verifyIgnored: true });
    return { knownSecrets: withTrimmedSecrets(loaded.entries), headerNames: loaded.headerNames };
  } catch (err) {
    const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "";
    if (code === "secrets_not_ignored" || STANDING_CODES.has(code)) {
      const message = err instanceof Error ? err.message : "Secret files must be gitignored before probing.";
      return { refusal: refuse("secrets_not_ignored", message) };
    }
    throw err;
  }
}

/**
 * Verify that an existing saved `login_state` file is strictly contained inside the repo checkout
 * and ignored by git (when inside a git repository).
 * @param {ProbeDeps} deps
 * @param {string} root
 * @param {string} named
 * @param {string} accessKey
 * @returns {{ path: string, refusal?: never } | { refusal: V2Result, path?: never }}
 */
function resolveSavedLoginState(deps, root, named, accessKey) {
  if (!isRepoRelativePath(named)) {
    return {
      refusal: refuse("probe_login_required", `Access note \`${accessKey}\` names a \`login_state\` outside the repository.`, { access: accessKey }),
    };
  }
  const roots = deps.checkoutRoots(root);
  /** @type {string[]} */
  const candidates = [];
  for (const c of roots) {
    const base = dirname(c.root);
    if (!resolvesInside(resolve(base), named)) {
      return {
        refusal: refuse("probe_login_required", `Access note \`${accessKey}\` names a \`login_state\` outside the repository.`, { access: accessKey }),
      };
    }
    candidates.push(resolve(base, named));
  }
  const found = candidates.find((p) => existsSync(p)) ?? null;
  if (!found) {
    return {
      refusal: refuse("probe_login_required", `The saved login state \`${named}\` for Access note \`${accessKey}\` does not exist; record it with \`/qa-access\`.`, { access: accessKey, login_state: named }),
    };
  }
  let real;
  try {
    real = realpathSync(found);
  } catch (err) {
    return {
      refusal: refuse("probe_login_required", `The saved login state \`${named}\` cannot be read (${err instanceof Error ? err.message : String(err)}).`, { access: accessKey }),
    };
  }
  const topRes = runGit(dirname(real), ["rev-parse", "--show-toplevel"]);
  if (topRes.status === 0) {
    const top = topRes.stdout.trim();
    const topReal = realpathSync(top);
    if (isContained(topReal, real)) {
      const rel = relative(topReal, real).split(sep).join("/");
      const tracked = runGit(top, ["ls-files", "--error-unmatch", "--", rel]).status === 0;
      const ignored = !tracked && runGit(top, ["check-ignore", "-q", "--", rel]).status === 0;
      if (tracked || !ignored) {
        return {
          refusal: refuse("secrets_not_ignored", `Git ${tracked ? "tracks" : "would track"} the saved login state \`${rel}\`; add it to \`.gitignore\` before probing.`, {
            file: rel,
            gitignore_line: `/${rel}`,
          }),
        };
      }
    }
  } else if (!(topRes.status === 128 && /not a git repository/i.test(topRes.stderr ?? ""))) {
    return {
      refusal: refuse("secrets_not_ignored", "Git could not verify that the saved login state is gitignored.", { file: named }),
    };
  }
  return { path: found };
}

/**
 * CLI-owned password pre-login parameters resolved from an Access note.
 * @typedef {{
 *   user: string,
 *   password: string,
 *   loginUrl: string,
 *   userField?: string,
 *   passField?: string,
 * }} ProbeCliLoginConfig
 */

/**
 * Resolve optional `--role` for `probe open` via index-free `access-read.mjs`, allowing `header_via`,
 * saved `login_state`, CLI-owned password login (`cliLoginUser`), or `via: none`. In `api` mode only
 * `header_via` and `via: none` qualify, and a note's login state or password is never used.
 * @param {ProbeDeps} deps
 * @param {string} root
 * @param {string} urlHref
 * @param {string | undefined} roleOption
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly ParsedAccessNote[]} [loadedNotes]
 * @param {Record<string, string | undefined>} [env]
 * @param {ProbeSessionMode} [sessionMode]
 * @returns {{ role: string, acc: string | null, loginStatePath: string | null, hasHeader: boolean, loginUrl: string | null, cliLogin: ProbeCliLoginConfig | null, refusal?: never } | { refusal: V2Result, role?: never, acc?: never, loginStatePath?: never, hasHeader?: never, loginUrl?: never, cliLogin?: never }}
 */
function resolveProbeRole(deps, root, urlHref, roleOption, knownSecrets, loadedNotes = undefined, env = undefined, sessionMode = "browser") {
  if (roleOption === undefined) {
    return { role: "-", acc: null, loginStatePath: null, hasHeader: false, loginUrl: null, cliLogin: null };
  }
  const role = roleOption.trim();
  if (!role || role === "-") {
    return { refusal: refuse("probe_login_required", "`--role` requires a non-empty Role name configured in `.qa/access.md`.") };
  }
  const notes = loadedNotes ?? deps.readAccessNotes(root);
  const uri = `url:${urlHref}`;
  const matched = deps.matchAccessNotes([uri], notes, { role })[uri];
  if (!matched) {
    return {
      refusal: refuse("probe_login_required", `No Access note matches ${stripUrlQueries(urlHref)} for role \`${role}\`; configure ${sessionMode === "api" ? "`header_via` (or `via: none` for a signed-out Role)" : "`header_via`, saved `login_state`, or a password-based Access note"} with \`/qa-access\`.`, { role }),
    };
  }
  if (secretsIn(matched, knownSecrets).length > 0 || credentialIn(JSON.stringify(matched), knownSecrets) !== null) {
    return {
      refusal: refuse("probe_login_required", `Access note \`${matched.key}\` appears to hold a literal credential; fix it with \`/qa-access\`.`, { role, access: matched.key }),
    };
  }

  let hasHeader = false;
  if (matched.header_via !== undefined) {
    const header = deps.readHeaderCredential(root, matched, { verifyIgnored: true });
    if (header.refusal) {
      if (STANDING_CODES.has(header.refusal.code)) {
        return {
          refusal: refuse("secrets_not_ignored", `Credential store for Access note \`${matched.key}\` is not gitignored.`, {
            access: matched.key,
            ...headerRefusalFacts(header.refusal),
          }),
        };
      }
      return {
        refusal: refuse("probe_login_required", `Header credential for role \`${role}\` is missing or invalid; configure it with \`/qa-access\`.`, {
          role,
          access: matched.key,
          reason: header.refusal.code,
          ...headerRefusalFacts(header.refusal),
        }),
      };
    }
    hasHeader = true;
  }

  const cliUser = cliLoginUser(matched);
  if (sessionMode === "api") {
    if (!needsBrowserLogin(matched)) {
      return { role, acc: matched.key, loginStatePath: null, hasHeader, loginUrl: null, cliLogin: null };
    }
    const opensInBrowser = cliUser !== null || matched.via === "cli:playwright-cli";
    return {
      refusal: refuse("probe_login_required", [
        `Access note \`${matched.key}\` supplies no header credential, which \`--mode api\` needs to act as role \`${role}\`.`,
        `Add \`header_via\` to it with \`/qa-access\`${opensInBrowser ? ", or open this Role with `--mode browser`" : ""}.`,
      ].join(" "), { role, access: matched.key }),
    };
  }

  const origin = new URL(urlHref).origin;
  const ids = isMap(matched.identifiers) ? matched.identifiers : undefined;
  const loginUrl = loginUrlOf({ identifiers: ids }, origin);

  if (cliUser !== null) {
    const urlCheck = resolveProbeLoginUrl(ids?.login_url, origin);
    if (!urlCheck.ok) {
      return {
        refusal: refuse("probe_login_required", urlCheck.hint, {
          role,
          access: matched.key,
          reason: urlCheck.reason,
          ...(urlCheck.loginOrigin && { login_origin: urlCheck.loginOrigin }),
        }),
      };
    }
    if (ids?.user_field !== undefined && (typeof ids.user_field !== "string" || ids.user_field.trim() === "")) {
      return {
        refusal: refuse("probe_login_required", `Access note \`${matched.key}\` has an invalid \`identifiers.user_field\` selector; fix it with \`/qa-access\`.`, {
          role,
          access: matched.key,
          field: "identifiers.user_field",
        }),
      };
    }
    if (ids?.pass_field !== undefined && (typeof ids.pass_field !== "string" || ids.pass_field.trim() === "")) {
      return {
        refusal: refuse("probe_login_required", `Access note \`${matched.key}\` has an invalid \`identifiers.pass_field\` selector; fix it with \`/qa-access\`.`, {
          role,
          access: matched.key,
          field: "identifiers.pass_field",
        }),
      };
    }
    const secret = deps.readSecret(root, matched, { env, verifyIgnored: true });
    if (secret.refusal) {
      if (STANDING_CODES.has(secret.refusal.code)) {
        return {
          refusal: refuse("secrets_not_ignored", secret.refusal.message, {
            access: matched.key,
            standing_code: secret.refusal.code,
            ...(secret.refusal.file && { file: secret.refusal.file }),
            ...(secret.refusal.checkout && { checkout: secret.refusal.checkout }),
            ...(secret.refusal.gitignore_line && { gitignore_line: secret.refusal.gitignore_line }),
          }),
        };
      }
      if (secret.refusal.code === "login_secret_missing") {
        return {
          refusal: refuse("login_secret_missing", `${secret.refusal.message}; configure it outside git or update with \`/qa-access\`.`, {
            role,
            access: matched.key,
            ...(secret.refusal.key && { key: secret.refusal.key }),
            ...(secret.refusal.env && { env: secret.refusal.env }),
            ...(secret.refusal.file && { file: secret.refusal.file }),
            ...(secret.refusal.checkout && { checkout: secret.refusal.checkout }),
          }),
        };
      }
      return {
        refusal: refuse("probe_login_required", secret.refusal.message, {
          role,
          access: matched.key,
          reason: secret.refusal.code,
          ...(secret.refusal.file && { file: secret.refusal.file }),
          ...(secret.refusal.checkout && { checkout: secret.refusal.checkout }),
          ...(secret.refusal.key && { key: secret.refusal.key }),
        }),
      };
    }
    return {
      role,
      acc: matched.key,
      loginStatePath: null,
      hasHeader,
      loginUrl,
      cliLogin: {
        user: cliUser,
        password: secret.value,
        loginUrl: urlCheck.url,
        ...(typeof ids?.user_field === "string" && { userField: ids.user_field.trim() }),
        ...(typeof ids?.pass_field === "string" && { passField: ids.pass_field.trim() }),
      },
    };
  }

  if (matched.via === "cli:playwright-cli") {
    const named = ids?.login_state;
    if (typeof named !== "string" || !named) {
      return {
        refusal: refuse("probe_login_required", `Access note \`${matched.key}\` names no \`identifiers.login_state\`; record one with \`/qa-access\`.`, {
          role,
          access: matched.key,
        }),
      };
    }
    const resolvedState = resolveSavedLoginState(deps, root, named, matched.key);
    if (resolvedState.refusal) return { refusal: resolvedState.refusal };
    return { role, acc: matched.key, loginStatePath: resolvedState.path, hasHeader, loginUrl, cliLogin: null };
  }

  if (isNoLogin(matched) || isHeaderOnly(matched)) {
    return { role, acc: matched.key, loginStatePath: null, hasHeader, loginUrl, cliLogin: null };
  }

  return {
    refusal: refuse("probe_login_required", `Access note \`${matched.key}\` uses \`via: ${String(matched.via ?? "")}\`, which read-only \`probe\` cannot open; use \`header_via\`, saved \`login_state\`, or a password-based Access note.`, {
      role,
      access: matched.key,
    }),
  };
}

/**
 * Sanitize command args for `guard.log`, capping count/length and stripping query strings on `goto`.
 * @param {string} command
 * @param {readonly string[]} args
 * @returns {string[]}
 */
function loggableDoArgs(command, args) {
  const sliced = args.slice(0, MAX_LOG_ARGS).map((a) => {
    const cleaned = command === "goto" ? (a.startsWith("/") ? a.replace(/[?#].*$/, "") : stripUrlQueries(a)) : a;
    return cleaned.length > MAX_LOG_ARG_LEN ? `${cleaned.slice(0, MAX_LOG_ARG_LEN)}…` : cleaned;
  });
  return sliced;
}

/**
 * Validate `ctx.options.dir` and resolve `<runDir>/executions/probe`.
 * @param {V2Context} ctx
 * @param {string} action
 * @returns {{ runDir: string, execDir: string }}
 */
function requireProbeDir(ctx, action) {
  const dirOpt = ctx.options.dir;
  if (typeof dirOpt !== "string" || dirOpt === "") {
    throw usageError(`\`probe ${action}\` requires \`--dir <run-dir>\`.`, { mode: "probe", action });
  }
  const runDir = resolve(ctx.cwd, dirOpt);
  return { runDir, execDir: executionDir(runDir, "probe") };
}

/**
 * Read `probe open --mode`, defaulting to `browser`.
 * @param {V2Context} ctx
 * @returns {ProbeSessionMode}
 */
function readSessionMode(ctx) {
  const raw = ctx.options.mode ?? PROBE_SESSION_MODES[0];
  const found = PROBE_SESSION_MODES.find((m) => m === raw);
  if (found === undefined) {
    throw usageError(`Invalid \`--mode\` value \`${String(raw)}\`; expected one of ${PROBE_SESSION_MODES.join(", ")}.`, {
      mode: "probe",
      action: "open",
      option: "mode",
    });
  }
  return found;
}

/**
 * `probe open <url> [--role <name>] [--mode <browser|api>] [--dir <run-dir>]`
 * @param {ProbeDeps} deps
 * @param {string[]} positionals
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runOpen(deps, [rawUrl], ctx) {
  const sessionMode = readSessionMode(ctx);
  if (ctx.project.invalidTargets.length > 0) {
    return refuse("target_malformed", "`.qa/project.md` has malformed `targets`; fix them before probing.", {
      invalid_targets: ctx.project.invalidTargets,
    });
  }
  if (Object.keys(ctx.project.targets).length === 0) {
    return refuse("no_targets", "Configure HTTP(S) `targets` in `.qa/project.md` before running `probe open`.");
  }

  /** @type {URL} */
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return refuse("invalid_request", "`probe open` requires a valid http or https URL.", { url: stripUrlQueries(rawUrl) });
  }
  if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || parsedUrl.username || parsedUrl.password) {
    return refuse("invalid_request", "`probe open` requires an http or https URL without embedded credentials.", {
      origin: parsedUrl.origin,
    });
  }
  const origin = parsedUrl.origin;
  // The port of the URL picks the Target instance, so the session reaches no other one.
  const targetsHere = targetsAtOrigin(ctx, origin);
  if (targetsHere.length === 0) {
    const targetSourceText = ctx.overlay?.project_local
      ? "`.qa/project.md` or `.qa/project.local.md`"
      : "`.qa/project.md`";
    return refuse("off_target_url", `Target URL origin \`${origin}\` is not listed in ${targetSourceText} \`targets\`.`, {
      origin,
      targets: declaredOrigins(ctx.project),
    });
  }
  const { allowedOrigins } = targetsHere[0];

  const accessSet = deps.readAccessSet(ctx.root, { checkStanding: false, validate: false });
  if (accessSet.refusal !== null) {
    return refuse(accessSet.refusal.code, accessSet.refusal.hint, accessSet.refusal);
  }

  const secretsCheck = verifyAndLoadSecrets(deps, ctx.root);
  if (secretsCheck.refusal) return secretsCheck.refusal;
  const { knownSecrets, headerNames } = secretsCheck;
  const safe = /** @template T @param {T} value @returns {T} */ (value) => /** @type {T} */ (scrubJsonValue(value, knownSecrets, headerNames));

  const roleOpt = typeof ctx.options.role === "string" ? ctx.options.role : undefined;
  if (roleOpt !== undefined) {
    const needingNote = targetsHere.filter((target) => target.source === "local" || target.declared);
    if (needingNote.length > 0 && filterNotesByOrigin(accessSet.notes, origin).length === 0) {
      const localMatchingTargets = needingNote.map((target) => target.slug);
      const originFile = needingNote.some((target) => target.source === "local") ? ".qa/project.local.md" : ".qa/project.md";
      const sharedTargets = (ctx.sharedProject ?? ctx.project).targets;
      const sharedNotes = (accessSet.shared?.access_notes ?? []).map((e) => ({
        ...e.data,
        key: e.key,
        rel: e.rel,
        source: e.source,
        line: e.line,
      }));
      /** @type {string | null} */
      let sharedOrigin = null;
      /** @type {ParsedAccessNote | null} */
      let sharedNote = null;
      for (const slug of localMatchingTargets) {
        const sharedUrl = sharedTargets[slug];
        if (!sharedUrl) continue;
        try {
          const candidateOrigin = new URL(sharedUrl).origin;
          if (candidateOrigin === origin) continue;
          if (sharedOrigin === null) sharedOrigin = candidateOrigin;
          const hit = filterNotesByOrigin(sharedNotes, candidateOrigin)[0] ?? null;
          if (hit) {
            sharedOrigin = candidateOrigin;
            sharedNote = /** @type {ParsedAccessNote} */ (hit);
            break;
          }
        } catch {
          // Ignore invalid shared URL.
        }
      }
      const trimmedRole = roleOpt.trim();
      const skeleton = [
        `### acc_${localMatchingTargets[0].replace(/_/g, "-")}-local: Local login for ${localMatchingTargets[0]}`,
        "```yaml",
        `match: ["url:${origin}/"]`,
        ...(trimmedRole && trimmedRole !== "-" ? [`role: ${trimmedRole}`] : []),
        ...(sessionMode === "api"
          ? ["header_via: env:LOCAL_API_KEY", "identifiers: {header: X-API-Key}"]
          : ["via: cli:playwright-cli", `identifiers: {login_state: .qa/.auth/${localMatchingTargets[0]}.json}`]),
        "```",
      ].join("\n");
      return safe(refuse(
        "target_origin_no_access_note",
        [
          `Local target(s) \`${localMatchingTargets.join(", ")}\` resolve to \`${origin}\` (from \`${originFile}\`), and no Access note matches that origin.`,
          ...(sharedNote && sharedOrigin
            ? [`Shared note \`${sharedNote.key}\` (for \`${sharedOrigin}\`) is not used because credentials are never carried across origins.`]
            : []),
          `Add a note to \`.qa/access.local.md\`, for example:\n${skeleton}`,
        ].join(" "),
        {
          targets: localMatchingTargets,
          origin,
          origin_file: originFile,
          ...(sharedNote && sharedOrigin ? { shared_note: sharedNote.key, shared_origin: sharedOrigin } : {}),
        },
      ));
    }
  }

  const roleRes = resolveProbeRole(deps, ctx.root, parsedUrl.href, roleOpt, knownSecrets, accessSet.notes, ctx.env, sessionMode);
  if (roleRes.refusal) return safe(roleRes.refusal);

  const activeSecrets = roleRes.cliLogin
    ? withTrimmedSecrets([...knownSecrets, { value: roleRes.cliLogin.password, user: roleRes.cliLogin.user }])
    : knownSecrets;
  /** @param {string} text @returns {string} */
  const maskOpenError = (text) => {
    const scrubbed = scrubPageText(text, activeSecrets, headerNames);
    return roleRes.cliLogin ? maskTyped(scrubbed, roleRes.cliLogin.password) : scrubbed;
  };
  const safeOpen = /** @template T @param {T} value @returns {T} */ (value) =>
    /** @type {T} */ (scrubJsonValue(value, activeSecrets, headerNames));

  const dirOpt = typeof ctx.options.dir === "string" && ctx.options.dir !== "" ? resolve(ctx.cwd, ctx.options.dir) : undefined;
  const runSpec = deps.newRunDir(dirOpt, "qa-probe-");
  if (runSpec.error !== undefined || !runSpec.make) {
    throw usageError(runSpec.error ?? "Invalid run dir.", { mode: "probe", action: "open" });
  }
  if (runSpec.exists && runSpec.dir) {
    const existingExecDir = executionDir(runSpec.dir, "probe");
    try {
      if (deps.readGuard(existingExecDir)) {
        return refuse("invalid_request", "This run directory already holds a probe session; pass a fresh `--dir`.", { dir: runSpec.dir });
      }
    } catch (err) {
      if (isGuardUnreadable(err)) {
        return refuse("guard_unreadable", err.message, { file: err.file, reason: err.reason });
      }
      throw err;
    }
  }

  const platformContext = platformOf(deps, ctx);
  if (sessionMode === "browser") {
    const cli = deps.playwrightCliVersion(ctx.env, platformContext);
    if (cli.status === "missing") {
      return refuse("no_playwright_cli", `\`playwright-cli\` is not on PATH. Install it with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`, { upgrade: UPGRADE_PLAYWRIGHT_CLI });
    }
    if (cli.status === "refused") {
      return refuse("refused_playwright_cli", cli.refusal.message, { check: cli.refusal.code, ...platformRefusalFacts(cli.refusal) });
    }
    if (cli.status === "old") {
      return refuse("no_playwright_cli", `\`playwright-cli\` ${cli.found ?? ""} is older than ${MIN_PLAYWRIGHT_CLI}. Upgrade with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`, {
        ...(cli.found && { found: cli.found }),
        ...(cli.failure && { failure: cli.failure }),
        minimum: MIN_PLAYWRIGHT_CLI,
        upgrade: UPGRADE_PLAYWRIGHT_CLI,
      });
    }
  }

  const runDir = runSpec.make();
  const runId = deps.newRunId();
  const execDir = executionDir(runDir, "probe");
  const resolvedRoot = resolve(ctx.root);
  const slug = slugOf(roleRes.role);
  const sessionName = `probe-${runId}-${slug}`;
  /** @type {ExecutionSession} */
  const session = {
    role: roleRes.role,
    slug,
    name: sessionName,
    acc: roleRes.acc,
    setup: false,
    login_url: roleRes.loginUrl,
    kind: sessionMode === "api" ? "header-only" : "browser",
    ...(roleRes.hasHeader && { header: true }),
  };
  /** @type {ProbeGuard} */
  const guard = {
    id: "probe",
    run: runId,
    origin,
    ...(allowedOrigins.length > 0 && { allowed_origins: allowedOrigins }),
    root: resolvedRoot,
    cap: PROBE_ACTION_CAP,
    used: 0,
    mode: "read-only",
    stopped: null,
    sessions: [session],
    log: [],
    closed: false,
  };

  /** @returns {V2Result} */
  const openedResult = () => safeOpen({
    exit: 0,
    json: {
      mode: "probe",
      ok: true,
      dir: runDir,
      run_id: runId,
      session_mode: sessionMode,
      origin,
      allowed_origins: allowedOrigins,
      local: summarizeLocalState(ctx.root, ctx.overlay ?? emptyOverlayState(ctx.project), accessSet),
      guard: guardTelemetry(guard),
    },
  });

  if (sessionMode === "browser") mkdirSync(join(runDir, ".playwright"), { recursive: true });
  mkdirSync(execDir, { recursive: true });
  deps.writeGuard(execDir, guard);
  if (sessionMode === "api") return openedResult();

  const cleanupOpenFailure = () => {
    try { rmSync(join(execDir, GUARD_FILE), { force: true }); } catch {}
    if (!runSpec.exists) {
      try { rmSync(runDir, { recursive: true, force: true }); } catch {}
    }
  };

  /** @type {string | null} */
  let loginStatePath = roleRes.loginStatePath;
  /** @type {() => void} */
  let cleanupLoginState = () => {};
  let opened;

  try {
    if (roleRes.cliLogin) {
      const loginRes = deps.runProbeCliLogin({
        runDir,
        root: resolvedRoot,
        session: sessionName,
        origin,
        loginUrl: roleRes.cliLogin.loginUrl,
        user: roleRes.cliLogin.user,
        password: roleRes.cliLogin.password,
        userField: roleRes.cliLogin.userField,
        passField: roleRes.cliLogin.passField,
        env: ctx.env,
        platformContext,
        knownSecrets: activeSecrets,
        headerNames,
      });
      if (!loginRes.ok) {
        cleanupOpenFailure();
        if (loginRes.reason === "no_playwright_cli") {
          return refuse("no_playwright_cli", `\`playwright-cli\` is not on PATH. Install it with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`, { upgrade: UPGRADE_PLAYWRIGHT_CLI });
        }
        if (loginRes.reason === "refused_playwright_cli" && loginRes.refusal) {
          return safeOpen(refuse("refused_playwright_cli", loginRes.refusal.message, { check: loginRes.refusal.code, ...platformRefusalFacts(loginRes.refusal) }));
        }
        if (loginRes.reason === "unreachable") {
          const cleanedErr = loginRes.error ? maskOpenError(loginRes.error) : "unreachable";
          return safeOpen(refuse("unreachable", `Could not reach ${roleRes.cliLogin.loginUrl}: ${cleanedErr}`, {
            origin,
            ...(loginRes.error && { error: cleanedErr }),
          }));
        }
        const cleanedErr = loginRes.error ? maskOpenError(loginRes.error) : "CLI login failed.";
        return safeOpen(refuse("login_failed", cleanedErr, {
          ...(roleRes.acc && { access: roleRes.acc }),
          ...(loginRes.stage && { stage: loginRes.stage }),
          ...(loginRes.landedOrigin !== undefined && loginRes.landedOrigin !== null && { landed_origin: loginRes.landedOrigin }),
        }));
      }
      loginStatePath = loginRes.statePath;
      cleanupLoginState = loginRes.cleanup;
    }

    try {
      opened = deps.openBrowserSession({
        cwd: execDir,
        session: sessionName,
        url: parsedUrl.href,
        loginStatePath,
        origin,
        loginUrl: roleRes.loginUrl,
        checkLogin: loginStatePath !== null,
        checkPasswordShown: loginStatePath !== null,
        allowOffTarget: false,
        readOnly: true,
        env: ctx.env,
        platformContext,
        knownSecrets: activeSecrets,
        headerNames,
      });
    } finally {
      cleanupLoginState();
    }
  } catch (err) {
    cleanupLoginState();
    cleanupOpenFailure();
    throw err;
  }

  if (!opened.ok) {
    cleanupOpenFailure();
    if (opened.reason === "no_playwright_cli") {
      return refuse("no_playwright_cli", `\`playwright-cli\` is not on PATH. Install it with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`, { upgrade: UPGRADE_PLAYWRIGHT_CLI });
    }
    if (opened.reason === "refused_playwright_cli" && opened.refusal) {
      return safeOpen(refuse("refused_playwright_cli", opened.refusal.message, { check: opened.refusal.code, ...platformRefusalFacts(opened.refusal) }));
    }
    if (opened.reason === "route_install_failed") {
      const cleanedErr = opened.error ? maskOpenError(opened.error) : "unknown error";
      return safeOpen(refuse("probe_route_install_failed", `Failed to install read-only route blocker: ${cleanedErr}`, {
        ...(opened.error && { error: cleanedErr }),
        ...(opened.refusal && { check: opened.refusal.code }),
      }));
    }
    if (opened.reason === "login_expired") {
      if (roleRes.cliLogin) {
        return safeOpen(refuse("login_expired", "CLI login succeeded, but navigating to the target landed on a sign-in, MFA, or interstitial page; switch this Access note to a saved `login_state` with `/qa-access`.", {
          ...(roleRes.acc && { access: roleRes.acc }),
          ...(opened.stage && { stage: opened.stage }),
          cli_login: true,
        }));
      }
      return safeOpen(refuse("login_expired", "The saved login state landed on a sign-in page or failed to load; refresh it with `/qa-access`.", {
        ...(roleRes.acc && { access: roleRes.acc }),
        ...(opened.stage && { stage: opened.stage }),
      }));
    }
    if (opened.reason === "off_target_landing") {
      return safeOpen(refuse(
        "off_target_landing",
        roleRes.cliLogin
          ? "The initial navigation landed off the target origin (such as an external SSO or MFA redirect); configure a saved `login_state` with `/qa-access`."
          : "The initial navigation landed off the target origin.",
        {
          origin,
          ...(opened.seen?.origin && { landed_origin: opened.seen.origin }),
          ...(roleRes.cliLogin && { cli_login: true }),
        },
      ));
    }
    if (opened.reason === "unreachable") {
      const cleanedErr = opened.error ? maskOpenError(opened.error) : "unreachable";
      return safeOpen(refuse("unreachable", `Could not reach ${origin}: ${cleanedErr}`, {
        origin,
        ...(opened.error && { error: cleanedErr }),
      }));
    }
    return safeOpen(refuse(opened.reason, opened.error ? maskOpenError(opened.error) : "Browser open failed."));
  }

  const readOpen = (/** @type {readonly string[]} */ args) => deps.playwright(execDir, sessionName, args, ctx.env, undefined, platformContext, activeSecrets, headerNames);
  const blocked = readBlocked(readOpen, activeSecrets, headerNames);
  if (blocked && (blocked.requests.length > 0 || blocked.notes.length > 0)) {
    guard.blocked_at_open = blocked;
    deps.writeGuard(execDir, guard);
  }

  return openedResult();
}

/**
 * `probe do <command> [<arg>...] --dir <run-dir>`
 * @param {ProbeDeps} deps
 * @param {string[]} words
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDo(deps, words, ctx) {
  const { runDir, execDir } = requireProbeDir(ctx, "do");
  const platformContext = platformOf(deps, ctx);
  return deps.withExecutionLock(execDir, () => {
    let admitted;
    try {
      admitted = deps.admitGuardAction(execDir);
    } catch (err) {
      if (isGuardUnreadable(err)) {
        return refuse("guard_unreadable", err.message, { file: err.file, reason: err.reason });
      }
      throw err;
    }
    if (!admitted.ok) return mapDeniedAction(admitted, runDir);

    const { guard, used: n } = admitted;
    const session = guard.sessions[0];
    const { knownSecrets, headerNames } = probeSecrets(deps, guard.root ?? ctx.root);
    const safe = /** @template T @param {T} value @returns {T} */ (value) => /** @type {T} */ (scrubJsonValue(value, knownSecrets, headerNames));
    const allowedOrigins = guard.allowed_origins ?? [];
    const [rawCmd = "", ...rawRest] = words;

    /**
     * @param {string} code
     * @param {string} hint
     * @param {Record<string, unknown>} [data]
     * @param {readonly string[]} [loggedArgs]
     * @returns {V2Result}
     */
    const refused = (code, hint, data = {}, loggedArgs = loggableDoArgs(rawCmd, rawRest)) => {
      guard.log.push(safe({ n, role: session.role, cmd: rawCmd || "do", args: loggedArgs, status: /** @type {const} */ ("refused"), code }));
      deps.writeGuard(execDir, guard);
      return safe(refuse(code, hint, data, { guard, extra: { dir: runDir } }));
    };

    if (session.kind === "header-only") {
      return refused("header_only_session", "This probe session was opened with `--mode api` and has no browser; use `probe request`, or open a new session with `--mode browser`.", {}, []);
    }

    const parsed = parseProbeCommand(words, { origin: guard.origin, allowedOrigins });
    if (!parsed.ok) {
      const logged = rawCmd === "goto" ? (parsed.url ? [parsed.url] : []) : loggableDoArgs(rawCmd, rawRest);
      return refused(parsed.code, parsed.error, {}, logged);
    }
    if (parsed.href && new URL(parsed.href).origin !== guard.origin) {
      return refused("off_target_url", `Cannot navigate outside target origin \`${guard.origin}\`.`, { origin: guard.origin }, [new URL(parsed.href).origin]);
    }

    const ran = deps.playwright(execDir, session.name, [parsed.command, ...parsed.argv], ctx.env, undefined, platformContext, knownSecrets, headerNames);
    if (ran.missing) return refused("no_playwright_cli", `\`playwright-cli\` is not on PATH. Install it with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`, { upgrade: UPGRADE_PLAYWRIGHT_CLI });
    if (ran.refused) return refused("refused_playwright_cli", ran.refusal.message, { check: ran.refusal.code, ...platformRefusalFacts(ran.refusal) });

    const wasModal = guard.modal === true;
    const inspected = deps.inspectAfterCommand({
      cwd: execDir,
      session: session.name,
      text: ran.text,
      origin: guard.origin,
      loginUrl: session.login_url,
      checkTabs: parsed.tabs,
      wasModal,
      ranError: Boolean(ran.error || ran.stderr),
      env: ctx.env,
      platformContext,
      knownSecrets,
      headerNames,
    });
    if (inspected.seen.modal) guard.modal = true;
    else delete guard.modal;

    const stopped = /** @type {ExecutionGuardStop | null} */ (
      inspected.check.kind === "sso"
        ? "no-access"
        : inspected.check.kind === "off"
          ? "off-target"
          : inspected.lost
            ? "connection-lost"
            : null
    );
    if (stopped) guard.stopped = stopped;

    const left = inspected.check.kind === "off" || inspected.check.kind === "sso";
    const pageUrl = left
      ? inspected.check.origin
      : inspected.lost || inspected.currentUrl === undefined
        ? undefined
        : scrubPageText(inspected.currentUrl, knownSecrets, headerNames);

    const logEntry = safe({
      n,
      role: session.role,
      cmd: parsed.command,
      args: loggableDoArgs(parsed.command, parsed.argv),
      status: /** @type {"error" | "ok"} */ (ran.error || inspected.lost ? "error" : "ok"),
      ...(pageUrl !== undefined && { page_url: pageUrl }),
      ...(inspected.seen.modal && { modal: true }),
    });
    guard.log.push(logEntry);
    // Saved before the next browser call, so a stop holds even if that call is cut off.
    deps.writeGuard(execDir, guard);
    const blocked = mergeBlocked([
      ...(guard.blocked_at_open ? [guard.blocked_at_open] : []),
      inspected.seen.modal
        ? { requests: [], notes: [BLOCKED_NOTE.modal] }
        : inspected.lost
          ? { requests: [], notes: [BLOCKED_NOTE.unread] }
          : readBlocked((args) => deps.playwright(execDir, session.name, args, ctx.env, undefined, platformContext, knownSecrets, headerNames), knownSecrets, headerNames)
            ?? { requests: [], notes: [BLOCKED_NOTE.unread] },
    ]);
    if (guard.blocked_at_open) {
      delete guard.blocked_at_open;
      deps.writeGuard(execDir, guard);
    }

    const text = stopped
      ? `### Error\nError: ${STOP_WHY[stopped]} (${stopped}); the probe session is stopped.`
      : keptOutput(ran.text, parsed.typed, knownSecrets, headerNames);

    return {
      exit: 0,
      json: safe({
        mode: "probe",
        ok: !ran.error && !stopped,
        dir: runDir,
        command: parsed.command,
        text,
        ...(pageUrl !== undefined && { page_url: pageUrl }),
        ...(inspected.seen.modal && { modal: true }),
        blocked_requests: blocked.requests,
        ...(blocked.notes.length > 0 && { blocked_requests_note: blocked.notes.join(" ") }),
        guard: guardTelemetry(guard),
      }),
    };
  });
}

/**
 * Resolve primary or sibling Access note + `header_via` for `probe request`.
 * @param {ProbeDeps} deps
 * @param {string | undefined} root
 * @param {ExecutionSession} session
 * @param {string} href
 * @param {boolean} isPrimary
 * @param {Record<string, string>} reqHeaders
 * @returns {{ credential: ResolvedHeaderCredential | null, primaryHeader?: string, refusal?: { code: string, hint: string, data?: Record<string, unknown> } }}
 */
function resolveRequestHeader(deps, root, session, href, isPrimary, reqHeaders) {
  if (!root) return { credential: null };
  const notes = deps.readAccessNotes(root);
  if (isPrimary) {
    const note = session.acc ? notes.find((n) => n.key === session.acc) ?? null : null;
    const primaryHeader = headerCredential(note)?.header;
    if (!session.header && note?.header_via === undefined) return { credential: null, ...(primaryHeader && { primaryHeader }) };
    if (session.header && (!note || note.header_via === undefined)) {
      return {
        credential: null,
        refusal: { code: "probe_login_required", hint: "Session header note is missing or lacks `header_via`." },
      };
    }
    const header = deps.readHeaderCredential(root, note, { verifyIgnored: false });
    if (header.refusal) {
      return {
        credential: null,
        refusal: {
          code: "probe_login_required",
          hint: "Role header credential could not be resolved; verify it with `/qa-access`.",
          data: headerRefusalFacts(header.refusal, session.acc ? { access: session.acc } : {}),
        },
      };
    }
    return { credential: header.credential ?? null, ...(primaryHeader && { primaryHeader }) };
  }

  const roleArg = session.role === "-" ? null : session.role;
  const sibNote = deps.matchAccessNotes([`url:${href}`], notes, { role: roleArg })[`url:${href}`];
  if (!sibNote) return { credential: null };
  const sibHeaderName = headerCredential(sibNote)?.header
    ?? (isMap(sibNote.identifiers) && typeof sibNote.identifiers.header === "string" && sibNote.identifiers.header.trim()
      ? sibNote.identifiers.header.trim()
      : undefined);
  if (sibHeaderName && Object.hasOwn(reqHeaders, sibHeaderName.toLowerCase())) {
    return {
      credential: null,
      refusal: {
        code: "invalid_request",
        hint: `The \`${sibHeaderName.toLowerCase()}\` header is managed by the sibling Access note, never passed directly.`,
      },
    };
  }
  // An API session opened without `--role` is anonymous everywhere, so a role-less sibling note adds nothing.
  const anonymous = session.kind === "header-only" && roleArg === null;
  if (sibNote.header_via === undefined || anonymous) return { credential: null };
  const sibHeader = deps.readHeaderCredential(root, sibNote, { verifyIgnored: false });
  if (sibHeader.refusal) {
    return {
      credential: null,
      refusal: {
        code: "probe_login_required",
        hint: `Sibling header credential for \`${sibNote.key}\` could not be resolved; configure it with \`/qa-access\`.`,
        data: headerRefusalFacts(sibHeader.refusal, { access: sibNote.key }),
      },
    };
  }
  return { credential: sibHeader.credential ?? null };
}

/**
 * `probe request <METHOD> <url> [--query k=v]... [--header Name:value]... --dir <run-dir>`
 * @param {ProbeDeps} deps
 * @param {string[]} positionals
 * @param {V2Context} ctx
 * @returns {Promise<V2Result>}
 */
async function runRequest(deps, [rawMethod, rawUrl], ctx) {
  const { runDir, execDir } = requireProbeDir(ctx, "request");
  const platformContext = platformOf(deps, ctx);
  return deps.withExecutionLock(execDir, async () => {
    let admitted;
    try {
      admitted = deps.admitGuardAction(execDir);
    } catch (err) {
      if (isGuardUnreadable(err)) {
        return refuse("guard_unreadable", err.message, { file: err.file, reason: err.reason });
      }
      throw err;
    }
    if (!admitted.ok) return mapDeniedAction(admitted, runDir);

    const { guard, used: n } = admitted;
    const session = guard.sessions[0];
    const root = guard.root ?? ctx.root;
    deps.sweepStaleRequestFiles(execDir);
    const { knownSecrets, headerNames } = probeSecrets(deps, root);
    const safe = /** @template T @param {T} value @returns {T} */ (value) => /** @type {T} */ (scrubJsonValue(value, knownSecrets, headerNames));
    const method = rawMethod.toUpperCase();

    /**
     * @param {string} code
     * @param {string} hint
     * @param {Record<string, unknown>} [data]
     * @param {readonly string[]} [logged]
     * @returns {V2Result}
     */
    const refused = (code, hint, data = {}, logged = READ_ONLY_METHODS.has(method) ? [method] : []) => {
      guard.log.push(safe({ n, role: session.role, cmd: "request", args: logged, status: /** @type {const} */ ("refused"), code }));
      deps.writeGuard(execDir, guard);
      return safe(refuse(code, hint, data, { guard, extra: { dir: runDir } }));
    };

    if (!READ_ONLY_METHODS.has(method)) {
      return refused("read_only_method_forbidden", `Read-only probe allows only GET, HEAD, or OPTIONS (received ${method}).`, { method }, [method]);
    }

    /** @type {string[]} */
    const words = [method, rawUrl];
    const queries = Array.isArray(ctx.options.query)
      ? ctx.options.query
      : typeof ctx.options.query === "string"
        ? [ctx.options.query]
        : [];
    for (const q of queries) words.push("--query", q);
    const headersOpt = Array.isArray(ctx.options.header)
      ? ctx.options.header
      : typeof ctx.options.header === "string"
        ? [ctx.options.header]
        : [];
    for (const h of headersOpt) words.push("--header", h);

    const allowedOrigins = guard.allowed_origins ?? [];
    const primaryNote = session.acc && root ? deps.readAccessNotes(root).find((item) => item.key === session.acc) ?? null : null;
    const parsed = parseTesterRequest(words, {
      origin: guard.origin,
      allowedOrigins,
      header: headerCredential(primaryNote)?.header,
    });
    if (!parsed.ok) {
      const logged = parsed.method && parsed.url ? [parsed.method, parsed.url] : [method];
      return refused("invalid_request", parsed.error, { reason: parsed.code }, logged);
    }

    const logged = [parsed.method, parsed.url];
    const reqOrigin = new URL(parsed.href).origin;
    const isPrimary = reqOrigin === guard.origin;
    if (!isPrimary && !allowedOrigins.includes(reqOrigin)) {
      return refused("off_target_url", `Request origin \`${reqOrigin}\` is outside the target and configured sibling targets.`, { origin: guard.origin }, [parsed.method, reqOrigin]);
    }

    const resolvedHeader = resolveRequestHeader(deps, root, session, parsed.href, isPrimary, parsed.headers);
    if (resolvedHeader.refusal) {
      return refused(resolvedHeader.refusal.code, resolvedHeader.refusal.hint, resolvedHeader.refusal.data ?? {}, logged);
    }

    const useFetch = !isPrimary || session.kind === "header-only";
    const ran = await deps.requestTransport({
      execDir,
      session,
      request: parsed,
      credential: resolvedHeader.credential,
      useFetch,
      readOnly: true,
      knownSecrets,
      headerNames,
      env: ctx.env,
      platformContext,
    });

    if (ran.missing) return refused("no_playwright_cli", `\`playwright-cli\` is not on PATH. Install it with \`${UPGRADE_PLAYWRIGHT_CLI}\`.`, { upgrade: UPGRADE_PLAYWRIGHT_CLI }, logged);
    if (ran.refused) return refused("refused_playwright_cli", ran.refusal?.message ?? "playwright-cli was refused.", { ...(ran.refusal && { check: ran.refusal.code, ...platformRefusalFacts(ran.refusal) }) }, logged);
    if (ran.error === "read_only_method_forbidden") return refused("read_only_method_forbidden", "Read-only probe allows only GET, HEAD, or OPTIONS.", { method: parsed.method }, logged);
    if (ran.error === "read_only_body_forbidden") return refused("read_only_body_forbidden", "Read-only probe forbids request bodies.", { method: parsed.method }, logged);

    const got = ran.error
      ? { error: errorLine(ran.error, knownSecrets, headerNames) }
      : ran.result
        ? responseOf(ran.result, { href: parsed.href, origin: guard.origin, allowedOrigins, knownSecrets, headerNames })
        : { error: "the request returned no result" };

    const shown = safe({ method: parsed.method, url: parsed.url });
    if (got.error !== undefined) {
      const probe = useFetch || guard.modal ? undefined : observe(execDir, session.name, "", ctx.env, platformContext, knownSecrets, headerNames);
      if (probe && pageGone(probe)) guard.stopped = "connection-lost";
      guard.log.push(safe({ n, role: session.role, cmd: "request", args: logged, status: /** @type {const} */ ("error") }));
      deps.writeGuard(execDir, guard);
      return {
        exit: 0,
        json: safe({
          mode: "probe",
          ok: false,
          dir: runDir,
          ...shown,
          error: got.error,
          guard: guardTelemetry(guard),
        }),
      };
    }

    const headers = /** @type {Record<string, string>} */ (scrubJsonValue(got.headers, knownSecrets, headerNames));
    const body = typeof got.body === "string" ? scrubText(got.body, knownSecrets, headerNames) : scrubJsonValue(got.body, knownSecrets, headerNames);
    const inline = inlineBody(body);
    let bodyFile;
    try {
      mkdirSync(join(execDir, "responses"), { recursive: true });
      bodyFile = join(realpathSync(execDir), "responses", `${n}.json`);
      /** @type {ProbeResponseFile} */
      const artifact = { status: got.status, headers, body };
      writeFileSync(bodyFile, `${JSON.stringify(artifact, null, 2)}\n`);
    } catch {
      guard.log.push(safe({ n, role: session.role, cmd: "request", args: logged, status: /** @type {const} */ ("error") }));
      deps.writeGuard(execDir, guard);
      return {
        exit: 0,
        json: safe({
          mode: "probe",
          ok: false,
          dir: runDir,
          ...shown,
          error: WRITE_FAILED,
          guard: guardTelemetry(guard),
        }),
      };
    }

    guard.log.push(safe({ n, role: session.role, cmd: "request", args: logged, status: /** @type {const} */ ("ok"), http_status: got.status }));
    deps.writeGuard(execDir, guard);
    return {
      exit: 0,
      json: safe({
        mode: "probe",
        ok: true,
        dir: runDir,
        ...shown,
        status: got.status,
        headers,
        body: inline.body,
        body_file: bodyFile,
        ...((inline.trimmed || got.cut) && { truncated: true }),
        guard: guardTelemetry(guard),
      }),
    };
  });
}

/**
 * `probe close --dir <run-dir>`
 * @param {ProbeDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runClose(deps, ctx) {
  const { runDir, execDir } = requireProbeDir(ctx, "close");
  const platformContext = platformOf(deps, ctx);
  return deps.withExecutionLock(execDir, () => {
    let guard;
    try {
      guard = deps.readGuard(execDir);
    } catch (err) {
      if (isGuardUnreadable(err)) {
        return refuse("guard_unreadable", err.message, { file: err.file, reason: err.reason });
      }
      throw err;
    }
    if (!guard) {
      return refuse("not_open", "No open probe session exists in this run dir.", { dir: runDir });
    }
    const { knownSecrets, headerNames } = probeSecrets(deps, guard.root ?? ctx.root);
    if (!guard.closed) {
      for (const s of guard.sessions) {
        if (s.kind === "header-only") continue;
        deps.closeBrowserSession(execDir, s.name, ctx.env, platformContext, knownSecrets, headerNames);
      }
      deps.sweepStaleRequestFiles(execDir);
      deps.sweepStaleProbeLoginFiles(join(runDir, "auth"));
      guard.closed = true;
      deps.writeGuard(execDir, guard);
    }
    return {
      exit: 0,
      json: {
        mode: "probe",
        ok: true,
        dir: runDir,
        guard: guardTelemetry(guard),
      },
    };
  });
}

/**
 * The `probe` mode for `qa.mjs` (`open`, `do`, `request`, `close`).
 * @param {ProbeDeps} [deps]
 * @returns {V2Mode}
 */
export function probeMode(deps = PROBE_DEFAULT_DEPS) {
  return {
    usage: "probe <open <url> [--role <name>] [--mode <browser|api>] [--dir <run-dir>] | do <command> [<arg>...] --dir <run-dir> | request <METHOD> <url> [--query k=v]... [--header Name:value]... --dir <run-dir> | close --dir <run-dir>>",
    actions: {
      open: {
        usage: "probe open <url> [--role <name>] [--mode <browser|api>] [--dir <run-dir>]",
        options: { role: "value", mode: "value", dir: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runOpen(deps, args, ctx),
      },
      do: {
        usage: "probe do <command> [<arg>...] --dir <run-dir>",
        options: { dir: "value" },
        tailOptions: ["dir", "root"],
        localOverlayPolicy: "skip",
        positionals: { min: 1, max: Infinity },
        run: (args, ctx) => runDo(deps, args, ctx),
      },
      request: {
        usage: "probe request <METHOD> <url> [--query k=v]... [--header Name:value]... --dir <run-dir>",
        options: { dir: "value", query: "values", header: "values" },
        localOverlayPolicy: "skip",
        positionals: { min: 2, max: 2 },
        run: (args, ctx) => runRequest(deps, args, ctx),
      },
      close: {
        usage: "probe close --dir <run-dir>",
        options: { dir: "value" },
        localOverlayPolicy: "skip",
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runClose(deps, ctx),
      },
    },
  };
}
