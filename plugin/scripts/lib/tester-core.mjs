// @ts-check
// Plan-agnostic Tester execution core (`do` and `request`) extracted from `lib/tester.mjs` so
// both v1 `tester.mjs` and v2 `v2/tester.mjs` share the same origin-pinned, secret-scrubbed
// browser and HTTP execution engine without importing `lib/access.mjs`, `UsageError`, or
// `v2/run-journal.mjs`.
/**
 * @import { ShownAccessNote } from "./access-read.mjs"
 * @import { KnownSecretInput } from "./credentials.mjs"
 * @import { ExecutionEvidence, ExecutionGuard, ExecutionGuardStop, ExecutionLogEntry, ExecutionRoute, ExecutionSession, OpenBrowserSessionFailure, PlaywrightResult } from "./execution-guard.mjs"
 * @import { HeaderResolution, ResolvedHeaderCredential } from "./header-credential.mjs"
 * @import { PlatformContext } from "./platform.mjs"
 * @import { RequestTransportResult } from "./request-transport.mjs"
 * @import { TesterAllowedCommand } from "./tester-command.mjs"
 * @import { CredentialVariant } from "./tester-request.mjs"
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { accessFor, accessNoteNamed } from "./access-read.mjs";
import { headerCredential, isRepoRelativePath, needsBrowserLogin } from "./access-note.mjs";
import { MIN_TYPED_LENGTH, maskTypedWords, scrubJsonValue, scrubPageText, scrubText, shownLength, stripUrlQueries } from "./credentials.mjs";
import { isMap } from "./dialect.mjs";
import { cacheAfterCommand, elementEvidence, snapshotNodes } from "./element-evidence.mjs";
import { STOP_TEXTS, admitGuardAction, closeBrowserSession, elementExcerpt, errorReason, executionDir, inspectAfterCommand, keptOutput, landSession, maskTyped, observe, openBlankSession, pageGone, playwright, PROBE_TIMEOUT_MS, sectionsOf, sweepStaleRequestFiles, unreadablePage, withExecutionLock, withTrimmedSecrets, writeGuard } from "./execution-guard.mjs";
import { headerRefusalFacts, loadKnownSecrets, readExpiredHeaderCredential, readHeaderCredential } from "./header-credential.mjs";
import { isContained } from "./paths.mjs";
import { platformRefusalFacts } from "./platform.mjs";
import { refusalsWithoutLines } from "./refusal.mjs";
import { requestTransport } from "./request-transport.mjs";
import { ELEMENT_COMMANDS, REF_LESS_COMMANDS, parseTesterCommand, routePattern } from "./tester-command.mjs";
import { CREDENTIAL_VARIANTS, METHODS, errorLine, inlineBody, parseTesterRequest, responseOf } from "./tester-request.mjs";
import { isPasswordField, markTyped, noteCoversOrigin, readPassword, typedEntry, typedSecrets, unreadableTypedPassword } from "./typed-secret.mjs";

/**
 * Serialised response stored in `executions/<id>/responses/<n>.json`.
 * @typedef {{
 *   status: number,
 *   headers: unknown,
 *   body: unknown,
 * }} TesterResponseFile
 */

/**
 * Result returned by `testerDo` and `testerRequest`.
 * @typedef {{
 *   exit: number,
 *   json: Record<string, unknown>,
 * }} TesterCommandResult
 */

/**
 * Context passed to `testerDo` and `testerRequest`.
 * @typedef {{
 *   dir?: string,
 *   env?: Record<string, string | undefined>,
 *   platformContext?: PlatformContext,
 *   [key: string]: unknown,
 * }} TesterCoreContext
 */

/**
 * Usage/argument validation error thrown by `tester-core` so CLI adapters can map it without
 * `tester-core` importing `cli.mjs:UsageError`.
 * @typedef {Error & { code: "tester_usage_error", kind: "missing_args" | "missing_dir" | "invalid_id", detail: Record<string, unknown> }} TesterUsageError
 */

const { refuse } = refusalsWithoutLines();

/**
 * Valid Tester execution ID pattern.
 * @type {RegExp}
 */
export const EXECUTION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_ARGS = 8;
const MAX_ARG = 200;
const EXPECT_POLL_PAUSE_MS = 200;
/**
 * How long `tester do` looks for the text of `--expect=<text>` after an action, and of `wait <text>`.
 * @type {number}
 */
export const EXPECT_WAIT_MS = 5000;
const WRITE_FAILED = "the response could not be saved";

/**
 * @param {string} message
 * @param {"missing_args" | "missing_dir" | "invalid_id"} kind
 * @param {Record<string, unknown>} [detail]
 * @returns {TesterUsageError}
 */
function testerUsageError(message, kind, detail = {}) {
  return Object.assign(new Error(message), {
    code: /** @type {const} */ ("tester_usage_error"),
    kind,
    detail,
  });
}

/**
 * Whether `err` is a `TesterUsageError` thrown by `tester-core`.
 * @param {unknown} err
 * @returns {err is TesterUsageError}
 */
export function isTesterUsageError(err) {
  return err instanceof Error && "code" in err && err.code === "tester_usage_error";
}

/**
 * Tests may pass a smaller positive integer via `QA_TESTER_EXPECT_WAIT_MS` to keep not-seen cases cheap.
 * @param {Record<string, string | undefined> | undefined} env
 * @param {PlatformContext | undefined} platformContext
 * @returns {number}
 */
function expectWaitBound(env, platformContext) {
  const raw = (platformContext?.env ?? env ?? process.env)?.QA_TESTER_EXPECT_WAIT_MS;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return EXPECT_WAIT_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed < EXPECT_WAIT_MS ? parsed : EXPECT_WAIT_MS;
}

/**
 * Poll `playwright-cli find -- <expected>` synchronously until a match is reported, a dialog blocks the
 * page or the bound passes. `seen` is `undefined` when a dialog cut the search short or no poll got an
 * answer, so neither reads as "not seen"; `last` is what the last poll printed. The caller holds the Execution's lock
 * meanwhile. That is safe: another session's command waits far longer for the lock than this lasts.
 * @param {string} execDir
 * @param {string} sessionName
 * @param {string} expected
 * @param {Record<string, string | undefined> | undefined} env
 * @param {PlatformContext | undefined} platformContext
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly string[]} headerNames
 * @returns {{ seen: boolean | undefined, last: PlaywrightResult }}
 */
function lookFor(execDir, sessionName, expected, env, platformContext, knownSecrets, headerNames) {
  const boundMs = expectWaitBound(env, platformContext);
  const pauseMs = Math.min(EXPECT_POLL_PAUSE_MS, boundMs);
  const deadline = Date.now() + boundMs;
  const lock = new Int32Array(new SharedArrayBuffer(4));
  let answered = false;
  for (;;) {
    const asked = playwright(execDir, sessionName, ["find", "--", expected], env, PROBE_TIMEOUT_MS, platformContext, knownSecrets, headerNames);
    if (asked.missing || asked.refused) return { seen: undefined, last: asked };
    const text = asked.error ? "" : asked.text.replace(/\r\n/g, "\n");
    if (text.includes("### Result\nFound ")) return { seen: true, last: asked };
    if (text.includes("### Result\nNo matches found")) answered = true;
    const remaining = deadline - Date.now();
    if (sectionsOf(asked.text).some((s) => s.name === "Modal state")) return { seen: undefined, last: asked };
    if (remaining <= 0) return { seen: answered ? false : undefined, last: asked };
    Atomics.wait(lock, 0, 0, Math.min(pauseMs, remaining));
  }
}

/**
 * Format arguments as the guard trace keeps them: typed text is `<typed>`, and long lists/words are cut.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {string} origin
 * @param {readonly string[]} [allowedOrigins]
 * @returns {string[]}
 */
function loggedArgs(command, args, origin, allowedOrigins = []) {
  if (command === "route" || command === "unroute") {
    const resolved = routePattern(args[0], origin, allowedOrigins);
    const pattern = resolved.ok ? resolved.pattern.split(/[?#]/)[0] : resolved.url;
    return [...(pattern ? [pattern] : []), ...args.slice(1).filter((a) => a.startsWith("--")).map((a) => a.split(/[=\s]/)[0])];
  }
  if (command === "fill-password") return [args[0], "<typed>"];
  const masked = command === "fill" ? args.map((a, i) => (i === 1 ? "<typed>" : a)) : command === "dialog-accept" ? args.map(() => "<typed>") : args;
  return /** @type {string[]} */ (masked.slice(0, MAX_ARGS).map((a) => (typeof a === "string" && a.length > MAX_ARG ? `${a.slice(0, MAX_ARG)}…` : a)));
}

/**
 * Extract the screenshot markdown link path from playwright-cli output.
 * @param {string} text
 * @returns {string | undefined}
 */
function screenshotPath(text) {
  return /!?\[[^\]]*\]\(([^)\s]+\.(?:png|jpe?g|webp|gif))\)/i.exec(text)?.[1];
}

/**
 * @param {ExecutionGuard} guard
 * @param {string} role
 * @returns {ExecutionSession | undefined}
 */
const sessionFor = (guard, role) => guard.sessions.find((s) => s.role === role || s.slug === role);

/**
 * @param {ExecutionGuard} guard
 * @returns {{ used: number, cap: number, stopped?: ExecutionGuardStop }}
 */
const trailer = (guard) => ({ used: guard.used, cap: guard.cap, ...(guard.stopped && { stopped: guard.stopped }) });

/**
 * @param {ExecutionGuard} guard
 * @param {string} code
 * @param {Record<string, unknown>} [data]
 * @returns {TesterCommandResult}
 */
const stop = (guard, code, data) => {
  const { exit, json } = refuse(code, data, 1);
  return { exit, json: { ...json, ...trailer(guard) } };
};

/**
 * @typedef {{
 *   execDir: string,
 *   guard: ExecutionGuard,
 *   n: number,
 *   session: ExecutionSession | undefined,
 *   role: string,
 *   words: string[],
 *   entry: (cmd: string, logged: readonly string[]) => { n: number, role: string, cmd: string, args: readonly string[] },
 *   refused: (code: string, data?: Record<string, unknown>, logged?: { n: number, role: string, cmd: string, args: readonly string[] }) => TesterCommandResult,
 *   done?: never,
 * } | {
 *   done: TesterCommandResult,
 *   execDir?: never,
 *   guard?: never,
 *   n?: never,
 *   session?: never,
 *   role?: never,
 *   words?: never,
 *   entry?: never,
 *   refused?: never,
 * }} AdmittedResult
 */

/**
 * Validate CLI target arguments and compute `execDir` before acquiring the per-Execution lock.
 * @param {string} tool
 * @param {string} usage
 * @param {readonly string[]} args
 * @param {{ dir?: string, [key: string]: unknown }} ctx
 * @returns {string}
 */
function targetExecDir(tool, usage, args, { dir }) {
  const [id, role] = args;
  if (id === undefined || role === undefined) throw testerUsageError(`tester ${tool} takes <execution-id> <role> ${usage} --dir <run-dir>`, "missing_args");
  if (dir === undefined) throw testerUsageError(`tester ${tool} needs --dir <run-dir> after the command, the run dir of the brief`, "missing_dir");
  if (!EXECUTION_ID_PATTERN.test(id)) throw testerUsageError(`\`${id}\` is not an Execution id`, "invalid_id");
  return executionDir(resolve(dir), id);
}

/**
 * Load `guard.json` and count one action for `do` / `request`. Refuses on not open, closed, stopped, or cap.
 * @param {string} tool
 * @param {string} usage
 * @param {readonly string[]} args
 * @param {{ dir?: string, [key: string]: unknown }} ctx
 * @returns {AdmittedResult}
 */
function admit(tool, usage, args, { dir }) {
  const [id, role, ...words] = args;
  if (id === undefined || role === undefined) throw testerUsageError(`tester ${tool} takes <execution-id> <role> ${usage} --dir <run-dir>`, "missing_args");
  if (dir === undefined) throw testerUsageError(`tester ${tool} needs --dir <run-dir> after the command, the run dir of the brief`, "missing_dir");
  if (!EXECUTION_ID_PATTERN.test(id)) throw testerUsageError(`\`${id}\` is not an Execution id`, "invalid_id");
  const execDir = executionDir(resolve(dir), id);
  const admittedAction = admitGuardAction(execDir);
  if (!admittedAction.ok) {
    if (admittedAction.reason === "not_open") return { done: refuse("not_open", { execution: id }, 1) };
    if (admittedAction.reason === "closed") return { done: refuse("closed", { execution: id }, 1) };
    const failedGuard = /** @type {ExecutionGuard} */ (admittedAction.guard);
    if (admittedAction.reason === "stopped") return { done: stop(failedGuard, "stopped", { stopped: failedGuard.stopped }) };
    return { done: stop(failedGuard, "action_cap") };
  }
  const { guard, used: n } = admittedAction;
  const session = sessionFor(guard, role);
  /**
   * @param {string} cmd
   * @param {readonly string[]} logged
   * @returns {{ n: number, role: string, cmd: string, args: readonly string[] }}
   */
  const entry = (cmd, logged) => ({ n, role: session?.role ?? role, cmd, args: logged });
  /**
   * @param {string} code
   * @param {Record<string, unknown>} [data]
   * @param {{ n: number, role: string, cmd: string, args: readonly string[] }} [logged]
   * @returns {TesterCommandResult}
   */
  const refused = (code, data, logged) => {
    guard.log.push({ ...(/** @type {ExecutionLogEntry} */ (logged)), status: "refused", code });
    writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));
    return stop(guard, code, data);
  };
  return { execDir, guard, n, session, role, words, entry, refused };
}

/**
 * Load known secrets from `guard.root` (with `{ verifyIgnored: false }`) and the passwords typed in this
 * Execution, or empty lists when `guard.root` is omitted. `missing` is the Access note of a typed password
 * that can't be read any more: the caller must then show and save no text.
 * @param {ExecutionGuard} guard
 * @returns {{ knownSecrets: KnownSecretInput[], headerNames: string[], missing: string | null }}
 */
export function guardSecrets(guard) {
  if (!guard.root) return { knownSecrets: [], headerNames: [], missing: null };
  const loaded = loadKnownSecrets(guard.root, undefined, { verifyIgnored: false });
  const typed = typedSecrets(guard);
  return { knownSecrets: [...withTrimmedSecrets(loaded.entries), ...typed.entries], headerNames: loaded.headerNames, missing: typed.missing };
}

// What the wrapper itself writes at the top of an answer or a log entry. None of it comes from the page.
const OWN_FIELDS = new Set(["action", "command", "cmd", "method", "auth", "role", "roles", "status", "code", "stopped", "session", "screenshot"]);

/**
 * Scrub an answer or a log entry the wrapper builds. A short typed password can be an ordinary word, such
 * as `admin` or `error`, so it is masked in values only, and never in the wrapper's own fields.
 * @template T
 * @param {T} value
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly string[]} headerNames
 * @returns {T}
 */
function scrubAnswer(value, knownSecrets, headerNames) {
  const typed = knownSecrets.filter((entry) => typeof entry !== "string" && entry.typed);
  if (typed.length === 0) return /** @type {T} */ (scrubJsonValue(value, knownSecrets, headerNames));
  /** @param {unknown} v @returns {unknown} */
  const mask = (v) => {
    if (typeof v === "string") return maskTypedWords(v, typed).text;
    if (Array.isArray(v)) return v.map(mask);
    return isMap(v) ? Object.fromEntries(Object.entries(v).map(([key, x]) => [key, mask(x)])) : v;
  };
  const known = knownSecrets.map((entry) => (typeof entry === "string" ? entry : { ...entry, typed: undefined }));
  const scrubbed = scrubJsonValue(value, known, headerNames);
  return /** @type {T} */ (isMap(scrubbed)
    ? Object.fromEntries(Object.entries(scrubbed).map(([key, x]) => [key, OWN_FIELDS.has(key) ? x : mask(x)]))
    : mask(scrubbed));
}

/**
 * Resolve the session's Access note and its optional header credentials from `guard.root` without spawning git.
 * @param {ExecutionGuard} guard
 * @param {ExecutionSession | undefined} session
 * @returns {{ note: ShownAccessNote | null, header: HeaderResolution, expired: HeaderResolution }}
 */
function resolveSessionAccess(guard, session) {
  const root = guard.root;
  const resolved = session?.acc && root ? accessNoteNamed(root, session.acc, { headerCredentials: true }) : null;
  const note = resolved && !resolved.withheld && noteCoversOrigin(resolved, guard.origin) ? resolved : null;
  if ((session?.header && !root) || (root && session?.acc && !note)) {
    return {
      note,
      header: { refusal: { code: "header_note_missing", ...(session?.acc && { access: session.acc }) } },
      expired: { credential: null },
    };
  }
  const header = session?.header && note?.header_via === undefined
    ? { refusal: { code: "header_credential_invalid", field: "header_via" } }
    : readHeaderCredential(root ?? "", note, { verifyIgnored: false });
  const expired = readExpiredHeaderCredential(root ?? "", note, { verifyIgnored: false });
  return { note, header, expired };
}

/**
 * Bring a browser session to where `command` can run. Its browser opens once, on a blank page, and
 * stays blank while only `route` and `unroute` come, so mocks are in place before anything loads.
 * The first other command loads the page and checks the saved login. The guard is saved between the
 * two, so a command that is cut off leaves a browser the next one goes on with, its mocks included.
 *
 * `landed` is the URL when this call loaded the page. `done` is the answer when the session can't be
 * used: a failure that stops the Execution closes the browser, and every later command says so.
 * @param {{
 *   execDir: string,
 *   guard: ExecutionGuard,
 *   session: ExecutionSession,
 *   note: ShownAccessNote | null,
 *   action: "do" | "request",
 *   command: string,
 *   href?: string,
 *   entry: Pick<ExecutionLogEntry, "n" | "role" | "cmd" | "args">,
 *   refused: (code: string, data?: Record<string, unknown>) => TesterCommandResult,
 *   env: Record<string, string | undefined> | undefined,
 *   platformContext: PlatformContext | undefined,
 *   knownSecrets: readonly KnownSecretInput[],
 *   headerNames: readonly string[],
 * }} input
 * @returns {{ landed?: string, done?: never } | { done: TesterCommandResult, landed?: never }}
 */
function readySession({ execDir, guard, session, note, action, command, href, entry, refused, env, platformContext, knownSecrets, headerNames }) {
  if (session.setup && !session.blank) return {};
  const shared = { cwd: execDir, session: session.name, env, platformContext, knownSecrets, headerNames };
  const safe = /** @template T @param {T} value @returns {T} */ (value) => scrubAnswer(value, knownSecrets, headerNames);
  /** @param {OpenBrowserSessionFailure} failure @returns {{ done: TesterCommandResult }} */
  const failed = (failure) => {
    if (failure.reason === "no_playwright_cli") return { done: refused("no_playwright_cli") };
    if (failure.reason === "refused_playwright_cli") {
      return { done: refused("refused_playwright_cli", { check: failure.refusal?.code, ...(failure.refusal && platformRefusalFacts(failure.refusal)) }) };
    }
    if (session.setup) closeBrowserSession(execDir, session.name, env, platformContext, knownSecrets, headerNames);
    session.setup = false;
    delete session.blank;
    /** @type {ExecutionGuardStop} */
    const stopped = failure.reason === "login_expired" ? "no-access" : failure.reason === "off_target_landing" ? "off-target" : "connection-lost";
    guard.stopped = stopped;
    const error = failure.error ?? (failure.reason === "login_expired" ? "Login state expired or redirected to sign-in." : failure.reason === "off_target_landing" ? "Browser landed outside allowed target origin." : STOP_TEXTS[stopped]);
    guard.log.push(safe({ ...entry, status: "error", code: failure.reason }));
    writeGuard(execDir, guard);
    return {
      done: {
        exit: 0,
        json: safe({
          action,
          ok: false,
          code: failure.reason,
          command,
          error,
          text: `### Error\nError: ${STOP_TEXTS[stopped]} (${stopped}); the Execution is stopped. End your report.`,
          used: guard.used,
          cap: guard.cap,
          ...(failure.reason === "off_target_landing" && failure.seen?.origin !== undefined && { origin: failure.seen.origin }),
          stopped,
        }),
      },
    };
  };

  const loginStatePath = loginStateOf(guard, note);
  if (!session.setup) {
    const opened = openBlankSession({ ...shared, loginStatePath });
    if (!opened.ok) return failed(opened);
    session.setup = true;
    session.blank = true;
    writeGuard(execDir, guard);
  }
  if (command === "route" || command === "unroute") return {};

  const url = href ?? (loginStatePath !== null ? guard.origin : (session.login_url ?? guard.origin));
  const landed = landSession({ ...shared, url, origin: guard.origin, loginUrl: session.login_url ?? null, checkLogin: loginStatePath !== null, checkPasswordShown: loginStatePath !== null });
  if (!landed.ok) return failed(landed);
  delete session.blank;
  writeGuard(execDir, guard);
  return { landed: landed.url ?? url };
}

/**
 * The saved login of a session's Access note, when it names one inside the repository.
 * @param {ExecutionGuard} guard
 * @param {ShownAccessNote | null} note
 * @returns {string | null}
 */
function loginStateOf(guard, note) {
  if (note?.via !== "cli:playwright-cli" || !isMap(note.identifiers) || !guard.root) return null;
  const { login_state: state } = note.identifiers;
  if (typeof state !== "string" || state.trim() === "" || !isRepoRelativePath(state)) return null;
  const repoTop = dirname(resolve(guard.root));
  const file = resolve(repoTop, state);
  return isContained(repoTop, file) ? file : null;
}

/**
 * Execute one `tester do` browser action against `guard.json` under the per-Execution lock.
 * @param {readonly string[]} args
 * @param {TesterCoreContext} ctx
 * @returns {TesterCommandResult}
 */
export function testerDo(args, ctx) {
  const execDir = targetExecDir("do", "<command> [<arg>…]", args, ctx);
  return withExecutionLock(execDir, () => doLocked(args, ctx));
}

/**
 * @param {readonly string[]} args
 * @param {TesterCoreContext} ctx
 * @returns {TesterCommandResult}
 */
function doLocked(args, ctx) {
  const { env } = ctx;
  const platformContext = ctx.platformContext;
  const admitted = admit("do", "<command> [<arg>…]", args, ctx);
  if (admitted.done) return admitted.done;
  const { execDir, guard, session, role, words } = admitted;
  const { knownSecrets, headerNames, missing } = guardSecrets(guard);
  const { note, header, expired } = resolveSessionAccess(guard, session);
  const safe = /** @template T @param {T} value @returns {T} */ (value) => scrubAnswer(value, knownSecrets, headerNames);
  if (header.refusal?.code === "header_note_missing") {
    return admitted.refused("header_note_missing", headerRefusalFacts(header.refusal), admitted.entry("do", []));
  }
  if (missing !== null) return admitted.refused("password_unavailable", { access: missing, error: unreadableTypedPassword(missing) }, admitted.entry("do", []));
  if (words[0] === "fill-password" && session && (session.kind === "header-only" || session.acc === null)) {
    return admitted.refused("no_password_source", { ...(session.acc !== null && { access: session.acc }), role: session.role }, admitted.entry("fill-password", words.length > 1 ? [words[1], "<typed>"] : []));
  }
  if (session?.kind === "header-only") return admitted.refused("header_only_session", {}, admitted.entry("do", []));
  if (header.refusal) return admitted.refused(header.refusal.code, headerRefusalFacts(header.refusal), admitted.entry("do", []));
  if (expired.refusal) return admitted.refused(expired.refusal.code, headerRefusalFacts(expired.refusal), admitted.entry("do", []));
  const allowedOrigins = guard.allowed_origins ?? [];
  const [command = "", ...rest] = words;
  const stripTraceUrl = (/** @type {string} */ value) => (value.startsWith("/") ? value.replace(/[?#].*$/, "") : stripUrlQueries(value));
  const traceWords = loggedArgs(command, safe(rest), guard.origin, allowedOrigins);
  const refusalEntry = safe(admitted.entry(command, command === "goto" || command === "route" || command === "unroute" ? traceWords.map(stripTraceUrl) : traceWords));
  /**
   * @param {string} code
   * @param {Record<string, unknown>} [data]
   * @returns {TesterCommandResult}
   */
  const refused = (code, data) => admitted.refused(code, safe(data), refusalEntry);

  if (!session) return refused("unknown_role", { role, roles: guard.sessions.map((s) => s.role) });
  const parsed = parseTesterCommand(words, { origin: guard.origin, uploads: guard.uploads ?? {}, allowedOrigins });
  if (!parsed.ok && command === "goto" && parsed.code === "bad_url") {
    return admitted.refused(parsed.code, safe({ error: parsed.error }), safe(admitted.entry(command, parsed.url ? [parsed.url] : [])));
  }
  if (!parsed.ok) return refused(parsed.code, { error: parsed.error });
  if (parsed.href && new URL(parsed.href).origin !== guard.origin) {
    return refused("off_target_url", { origin: guard.origin });
  }
  const entry = parsed.logged
    ? safe(admitted.entry(command, parsed.logged.map(stripTraceUrl)))
    : parsed.expect !== undefined
      ? safe(admitted.entry(command, traceWords.slice(0, -1)))
      : refusalEntry;
  const ready = readySession({ execDir, guard, session, note, action: "do", command: parsed.command, href: parsed.href, entry, refused, env, platformContext, knownSecrets, headerNames });
  if (ready.done) return ready.done;
  // The page a first `goto` loaded is the one it asked for.
  if (parsed.command === "goto" && ready.landed !== undefined) {
    const page_url = scrubPageText(ready.landed, knownSecrets, headerNames);
    try {
      cacheAfterCommand({ execDir, session: session.name, command: "goto", text: "", url: page_url, knownSecrets, headerNames });
    } catch {
      // The cache is best-effort.
    }
    guard.log.push(safe({ ...entry, status: "ok", page_url }));
    writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));
    return {
      exit: 0,
      json: safe({ action: "do", ok: true, command: "goto", text: `### Result\ndone\n### Page\n- Page URL: ${page_url}`, used: guard.used, cap: guard.cap, page_url }),
    };
  }
  /** @type {ExecutionRoute | undefined} */
  const route = parsed.route && { ...parsed.route, ...(parsed.route.pattern && { pattern: stripUrlQueries(parsed.route.pattern) }) };
  /** @type {string[] | undefined} */
  let fillArgs;
  if (parsed.secret) {
    const found = readPassword(guard.root ?? "", note);
    if (found.none) return refused("no_password_source", { ...(session.acc !== null && { access: session.acc }), role: session.role });
    if (found.error !== undefined) return refused("password_unavailable", { ...(session.acc !== null && { access: session.acc }), ...found.facts });
    if (shownLength(found.password) < MIN_TYPED_LENGTH) {
      return refused("password_too_short", {
        ...(session.acc !== null && { access: session.acc }),
        role: session.role,
        error: `The password of Access note \`${session.acc}\` has fewer than ${MIN_TYPED_LENGTH} characters. It can't be hidden in what the page shows, so it was not typed. Report that you can't sign in, and that an engineer has to give this account a longer password.`,
      });
    }
    const onPage = observe(execDir, session.name, "", env, platformContext, knownSecrets, headerNames).url;
    if (onPage === undefined || unreadablePage(onPage) || new URL(onPage).origin !== guard.origin) return refused("password_off_target", { origin: guard.origin });
    if (!isPasswordField(execDir, session.name, parsed.argv[0], env, platformContext, knownSecrets, headerNames)) return refused("not_password_field", {});
    // Saved with the guard below, before the password is typed: a command cut off then still leaves the mark.
    markTyped(guard, session);
    knownSecrets.push(...withTrimmedSecrets([typedEntry(found.password, session)]));
    fillArgs = ["fill", parsed.argv[0], "--", found.password];
  }
  writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));

  const ref = ELEMENT_COMMANDS.has(/** @type {TesterAllowedCommand} */ (parsed.command)) ? parsed.argv[0] : undefined;
  const dropRef = parsed.command === "drag" ? parsed.argv[1] : undefined;
  const excerptOf = (/** @type {string} */ at) => elementExcerpt(execDir, session.name, at, env, platformContext, knownSecrets, headerNames);
  const probe = ref === undefined ? null : excerptOf(ref);
  const dropProbe = dropRef === undefined ? null : excerptOf(dropRef);
  const waited = parsed.command === "wait" ? lookFor(execDir, session.name, parsed.argv[0], env, platformContext, knownSecrets, headerNames) : null;
  const ran = waited ? waited.last : playwright(execDir, session.name, fillArgs ?? [parsed.command, ...parsed.argv], env, undefined, platformContext, knownSecrets, headerNames);
  if (ran.missing) return refused("no_playwright_cli");
  if (ran.refused) return refused("refused_playwright_cli", { check: ran.refusal.code, ...platformRefusalFacts(ran.refusal) });
  const wasModal = guard.modal === true;
  const { seen, tabs, check, lost, currentUrl } = inspectAfterCommand({
    cwd: execDir,
    session: session.name,
    text: ran.text,
    origin: guard.origin,
    loginUrl: session.login_url,
    checkTabs: parsed.tabs,
    wasModal,
    ranError: Boolean(ran.error || ran.stderr),
    blank: session.blank === true,
    env,
    platformContext,
    knownSecrets,
    headerNames,
  });
  if (seen.modal) guard.modal = true;
  else delete guard.modal;
  const stopped = /** @type {ExecutionGuardStop | null} */ (check.kind === "sso" ? "no-access" : check.kind === "off" ? "off-target" : lost ? "connection-lost" : null);
  if (stopped) guard.stopped = stopped;
  /** @type {{ text: string, seen: boolean } | undefined} */
  let expectResult;
  const expected = waited ? parsed.argv[0] : parsed.expect;
  if (expected !== undefined) {
    const answer = waited ?? (!ran.error && !stopped && !lost && !seen.modal ? lookFor(execDir, session.name, expected, env, platformContext, knownSecrets, headerNames) : undefined);
    if (answer?.seen !== undefined && !stopped) expectResult = { text: scrubPageText(safe(expected), knownSecrets, headerNames), seen: answer.seen };
  }
  const failed = waited ? waited.seen === undefined : Boolean(ran.error);
  const left = check.kind === "off" || check.kind === "sso";
  const page_url = left ? check.origin : lost || currentUrl === undefined ? undefined : scrubPageText(currentUrl, knownSecrets, headerNames);
  const evidenceOf = (/** @type {string} */ at, /** @type {ReturnType<typeof elementExcerpt> | null} */ read, dropped = false) =>
    elementEvidence({ nodes: safe(snapshotNodes(execDir, session.name)), ref: at, text: safe(ran.text), typed: parsed.typed, probe: safe(read ?? { ok: false }), dropped, knownSecrets, headerNames });
  /** @type {ExecutionEvidence | undefined} */
  const evidence = ref !== undefined
    ? { ...evidenceOf(ref, probe), ...(dropRef !== undefined && { to: evidenceOf(dropRef, dropProbe, true) }) }
    : REF_LESS_COMMANDS.has(/** @type {TesterAllowedCommand} */ (parsed.command)) ? { target: "none" } : undefined;
  try {
    cacheAfterCommand({ execDir, session: session.name, command: parsed.command, text: safe(ran.text), url: safe(seen.url), tab: tabs.find((t) => t.current)?.index, knownSecrets, headerNames });
  } catch {
    // The cache is best-effort.
  }
  const shot = parsed.command === "screenshot" && !ran.error && !lost ? screenshotPath(ran.text) : undefined;
  guard.log.push(safe({
    ...entry, status: failed || lost ? "error" : "ok", ...(route && { route }), ...(expectResult && { expect: expectResult }), ...(evidence && { evidence }), ...(page_url !== undefined && { page_url }),
    ...(shot && { screenshot: shot }), ...(parsed.command === "screenshot" && session && { session: session.name }),
    ...(seen.modal && { modal: true }),
  }));
  writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));

  const text = stopped
    ? `### Error\nError: ${STOP_TEXTS[stopped]} (${stopped}); the Execution is stopped. End your report.`
    : waited && !failed
      ? `### Result\n${waited.seen ? "seen" : `not seen within ${EXPECT_WAIT_MS / 1000} seconds`}`
      : keptOutput(ran.text, parsed.typed, knownSecrets, headerNames);
  // Masked before a line is picked: what was typed may be cut there, and would no longer match.
  const error = failed && !left ? errorReason(maskTyped(ran.text, parsed.typed)) ?? ran.error : undefined;
  return { exit: 0, json: safe({ action: "do", ok: !failed && !stopped, command: parsed.command, ...(error !== undefined && { error: scrubPageText(error, knownSecrets, headerNames) }), text, ...(expectResult && { expect: expectResult }), used: guard.used, cap: guard.cap, page_url, ...(seen.modal && { modal: true }), ...(stopped && { stopped }) }) };
}

/**
 * Select the header credential for `tester request` honoring `--auth absent|invalid|expired`,
 * appending synthetic `invalid` tokens to `knownSecrets` in memory.
 * @param {{
 *   header: HeaderResolution,
 *   expired: HeaderResolution,
 *   auth: CredentialVariant | undefined,
 *   acc: string | null | undefined,
 *   requireReal: boolean,
 *   knownSecrets: KnownSecretInput[],
 *   refuseCall: (code: string, data?: Record<string, unknown>) => TesterCommandResult,
 * }} params
 * @returns {{ credential: ResolvedHeaderCredential | null, refusal?: never } | { refusal: TesterCommandResult, credential?: never }}
 */
function selectRequestCredential({ header, expired, auth, acc, requireReal, knownSecrets, refuseCall }) {
  if (header.refusal && !(auth === "absent" && header.refusal.code === "header_credential_missing")) {
    return { refusal: refuseCall(header.refusal.code, headerRefusalFacts(header.refusal)) };
  }
  const real = header.credential ?? null;
  if (!auth && requireReal && real === null) return { refusal: refuseCall("header_credential_invalid", { field: "header_via" }) };
  if (expired.refusal) return { refusal: refuseCall(expired.refusal.code, headerRefusalFacts(expired.refusal)) };
  if ((auth === "invalid" || auth === "expired") && !real) {
    return { refusal: refuseCall("header_credential_required", { auth, ...(acc && { access: acc }) }) };
  }
  if (auth === "expired" && !expired.credential) {
    return { refusal: refuseCall("expired_credential_missing", { field: "expired_via", ...(acc && { access: acc }) }) };
  }
  if (auth === "expired" && expired.credential?.value.trim() === real?.value.trim()) {
    return { refusal: refuseCall("expired_credential_invalid", { field: "expired_via", matches: "header_via", ...(acc && { access: acc }) }) };
  }
  if (auth === "absent") return { credential: null };
  if (auth === "expired") return { credential: expired.credential ?? null };
  if (auth === "invalid" && real) {
    let value;
    do { value = randomBytes(32).toString("hex"); } while (value === real.value || value === expired.credential?.value);
    knownSecrets.push({ value, ...(real.scheme && { scheme: real.scheme }) });
    return { credential: { ...real, value } };
  }
  return { credential: real };
}

/**
 * Why a request with the session's own login can't be sent from an API-only session.
 * @param {ExecutionSession} session
 * @param {ShownAccessNote | null} note
 * @returns {string}
 */
function noApiLogin(session, note) {
  return needsBrowserLogin(note)
    ? `Role \`${session.role}\` can't sign in here: this session has no browser, and Access note \`${session.acc}\` has no \`header_via\`. Nothing was sent. For a step with no credential use \`--auth absent\`. A step that needs the login is \`blocked\` with \`step\`: report that an engineer has to add \`header_via\` with \`/qa-access\`, or run the Case in browser mode.`
    : "This session is signed out, so it has no login to send. Nothing was sent. Use `--auth absent`.";
}

/**
 * Execute one `tester request` HTTP action against `guard.json` under the per-Execution lock.
 * @param {readonly string[]} args
 * @param {TesterCoreContext} ctx
 * @returns {TesterCommandResult | Promise<TesterCommandResult>}
 */
export function testerRequest(args, ctx) {
  const execDir = targetExecDir("request", `<METHOD> <url> [--query k=v]… [--header Name:value]… [--json <body>] [--auth ${CREDENTIAL_VARIANTS.join("|")}]`, args, ctx);
  return withExecutionLock(execDir, () => requestLocked(args, ctx));
}

/**
 * @param {readonly string[]} args
 * @param {TesterCoreContext} ctx
 * @returns {TesterCommandResult | Promise<TesterCommandResult>}
 */
function requestLocked(args, ctx) {
  const { env } = ctx;
  const platformContext = ctx.platformContext;
  const admitted = admit("request", `<METHOD> <url> [--query k=v]… [--header Name:value]… [--json <body>] [--auth ${CREDENTIAL_VARIANTS.join("|")}]`, args, ctx);
  if (admitted.done) return admitted.done;
  const { execDir, guard, n, session, words } = admitted;
  sweepStaleRequestFiles(execDir);
  const { knownSecrets, headerNames, missing } = guardSecrets(guard);
  const early = typeof words[0] === "string" && METHODS.includes(words[0].toUpperCase()) ? [words[0].toUpperCase()] : [];
  /** @type {CredentialVariant | undefined} */
  let auth;
  const safe = /** @template T @param {T} value @returns {T} */ (value) => scrubAnswer(value, knownSecrets, headerNames);
  /**
   * @param {string} code
   * @param {Record<string, unknown>} [data]
   * @param {readonly string[]} [logged]
   * @returns {TesterCommandResult}
   */
  const refused = (code, data, logged = early) => admitted.refused(code, safe(data), { ...admitted.entry("request", safe(logged)), ...(auth && { auth }) });

  if (!session) return refused("unknown_role", { role: admitted.role, roles: guard.sessions.map((s) => s.role) });
  const { note, header, expired } = resolveSessionAccess(guard, session);
  if (header.refusal?.code === "header_note_missing" || (session.kind === "header-only" && !guard.root)) {
    return refused("header_note_missing", header.refusal ? headerRefusalFacts(header.refusal) : { ...(session.acc && { access: session.acc }) });
  }
  if (missing !== null) return refused("password_unavailable", { access: missing, error: unreadableTypedPassword(missing) });
  const allowedOrigins = guard.allowed_origins ?? [];
  const parsed = parseTesterRequest(words, { origin: guard.origin, allowedOrigins, header: headerCredential(note)?.header });
  if (parsed.ok) auth = parsed.auth;
  if (!parsed.ok) return refused(parsed.code, { error: parsed.error }, parsed.method ? [parsed.method, /** @type {string} */ (parsed.url)] : early);

  const logged = [parsed.method, parsed.url];
  const reqOrigin = new URL(parsed.href).origin;
  const isPrimary = reqOrigin === guard.origin;
  if (!isPrimary && !allowedOrigins.includes(reqOrigin)) {
    return refused("off_target_url", { origin: guard.origin }, [parsed.method, reqOrigin]);
  }

  /** @type {ResolvedHeaderCredential | null} */
  let credential = null;
  let useFetch = false;
  if (isPrimary) {
    // Without a browser there is no other login to send, so only `--auth absent` can go out.
    if (session.kind === "header-only" && !auth && header.credential === null) {
      return refused("api_login_missing", { ...(session.acc && { access: session.acc }), role: session.role, error: noApiLogin(session, note) }, logged);
    }
    const selected = selectRequestCredential({
      header,
      expired,
      auth,
      acc: session.acc,
      requireReal: false,
      knownSecrets,
      refuseCall: (code, data) => refused(code, data, logged),
    });
    if (selected.refusal) return selected.refusal;
    credential = selected.credential;
  } else {
    useFetch = true;
    const roleArg = session.role === "-" ? null : session.role;
    const sibNote = guard.root
      ? accessFor(guard.root, [`url:${parsed.href}`], { headerCredentials: true, role: roleArg })[`url:${parsed.href}`]
      : null;
    if (sibNote) {
      if (sibNote.withheld) return refused("header_withheld", { access: sibNote.key }, logged);
      const sibHeaderName = headerCredential(sibNote)?.header
        ?? (typeof sibNote.identifiers?.header === "string" && sibNote.identifiers.header.trim() ? sibNote.identifiers.header.trim() : undefined);
      if (sibHeaderName && Object.hasOwn(parsed.headers, sibHeaderName.toLowerCase())) {
        return refused("forbidden_header", { error: `the \`${sibHeaderName.toLowerCase()}\` header is the session's, never the Tester's` }, logged);
      }
      const sibHeader = readHeaderCredential(/** @type {string} */ (guard.root), sibNote, { verifyIgnored: false });
      const sibExpired = readExpiredHeaderCredential(/** @type {string} */ (guard.root), sibNote, { verifyIgnored: false });
      const selected = selectRequestCredential({
        header: sibHeader,
        expired: sibExpired,
        auth,
        acc: sibNote.key,
        // A login works only in the browser, so a note without a header credential sends none here.
        requireReal: sibNote.header_via !== undefined,
        knownSecrets,
        refuseCall: (code, data) => refused(code, data, logged),
      });
      if (selected.refusal) return selected.refusal;
      credential = selected.credential;
    } else if (auth === "invalid" || auth === "expired") {
      return refused("header_credential_required", { auth }, logged);
    }
  }
  if (!useFetch && session.kind !== "header-only") {
    const ready = readySession({
      execDir, guard, session, note, action: "request", command: "request", entry: { ...admitted.entry("request", safe(logged)), ...(auth && { auth }) },
      refused: (code, data) => refused(code, data, logged), env, platformContext, knownSecrets, headerNames,
    });
    if (ready.done) return ready.done;
  }
  writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));

  /** @param {RequestTransportResult} ran @returns {TesterCommandResult} */
  const finish = (ran) => {
    if (ran.missing) return refused("no_playwright_cli", {}, logged);
    if (ran.refused) return refused("refused_playwright_cli", { check: ran.refusal?.code, ...(ran.refusal && platformRefusalFacts(ran.refusal)) }, logged);
    if (ran.refusal) return refused(ran.refusal.code, platformRefusalFacts(ran.refusal), logged);
    const got = ran.error
      ? { error: errorLine(ran.error, knownSecrets, headerNames) }
      : ran.result
        ? responseOf(ran.result, { href: parsed.href, origin: guard.origin, allowedOrigins, knownSecrets, headerNames })
        : { error: "the request returned no result" };
    const entry = { ...admitted.entry("request", safe(logged)), ...(auth && { auth }) };
    const shown = safe({ method: parsed.method, url: parsed.url });
    if (got.error !== undefined) {
      const probe = useFetch || session.kind === "header-only" || guard.modal ? undefined : observe(execDir, session.name, "", env, platformContext, knownSecrets, headerNames);
      if (probe && pageGone(probe)) guard.stopped = "connection-lost";
      guard.log.push({ ...entry, status: "error" });
      writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));
      return { exit: 0, json: { action: "request", ok: false, ...shown, error: got.error, used: guard.used, cap: guard.cap, ...(guard.stopped && { stopped: guard.stopped }) } };
    }

    const authRejected = !auth && got.status === 401 && ran.credential_sent === true ? { auth_rejected: true } : {};
    const headers = /** @type {Record<string, string>} */ (scrubJsonValue(got.headers, knownSecrets, headerNames));
    const body = typeof got.body === "string" ? scrubText(got.body, knownSecrets, headerNames) : scrubJsonValue(got.body, knownSecrets, headerNames);
    const inline = inlineBody(body);
    let file;
    try {
      mkdirSync(join(execDir, "responses"), { recursive: true });
      file = join(realpathSync(execDir), "responses", `${n}.json`);
      writeFileSync(file, `${JSON.stringify(/** @type {TesterResponseFile} */ ({ status: got.status, headers, body }), null, 2)}\n`);
    } catch {
      guard.log.push({ ...entry, status: "error", ...authRejected });
      writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));
      return { exit: 0, json: { action: "request", ok: false, ...shown, ...authRejected, error: WRITE_FAILED, used: guard.used, cap: guard.cap } };
    }
    guard.log.push({ ...entry, status: "ok", http_status: got.status, ...authRejected });
    writeGuard(execDir, /** @type {ExecutionGuard} */ (guard));
    return { exit: 0, json: { action: "request", ok: true, ...shown, ...authRejected, status: got.status, headers, body: inline.body, ...((inline.trimmed || got.cut) && { truncated: true }), response: file, used: guard.used, cap: guard.cap } };
  };
  const ran = requestTransport({ execDir, session, request: parsed, credential, useFetch, knownSecrets, headerNames, env, platformContext });
  return ran instanceof Promise ? ran.then(finish) : finish(ran);
}
