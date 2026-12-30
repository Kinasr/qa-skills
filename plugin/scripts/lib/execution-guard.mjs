// @ts-check
// Plan-agnostic origin-pinned session kernel shared by `/qa-execute`, `qa-probe`, and `ui-scout`:
// `guard.json` and its shape, the `playwright-cli` wrapper, unconditional `scrubSnapshots`, and
// the page and origin checks that run after a command.
//
// `<run>/executions/<id>/guard.json`:
//   id, run, origin   the Execution, the Run and the target origin
//   root?             the `.qa/` root when present (omitted for rootless probe runs)
//   allowed_origins?  sibling target origins admitted for `route` and `tester request`
//   cap, used         the action budget and the calls counted so far (refusals count)
//   stopped           null, or the sticky stop: "action-cap" | "off-target" | "no-access" | "connection-lost"
//   sessions          [{role, slug, name, acc, setup, login_url, kind?, header?, user?}] one per Role;
//                     `header: true` records a Header credential at open; `user` is the note's
//                     `identifiers.user` when it has a password source, the name the brief tells
//                     the Tester to `fill` (not a secret, ADR-0015). `role` is the Role or
//                     `-`, `name` the playwright-cli session, `login_url` its note's sign-in page
//                     (origin + path) when the note names one that is not `/`, else null; `setup` once
//                     its browser is open, `blank` while that browser has loaded no page yet
//   login_sessions    [name] the browser sessions a CLI login opens, registered like `sessions`
//   typed_secret      [role] the Roles whose password `fill-password` typed, never a value or its length:
//                     the scrubber reads those passwords again to mask them (ADR-0066)
//   uploads?          {<name>: <path>} what `upload <name>` may attach (`projectUploads`)
//   log               [{n, role, cmd, args, status, code?, page_url?, modal?, evidence?}] the trace
//                     ingest reads: `args` with typed text masked, `page_url` cut to its origin when
//                     off the target, `status` "ok" | "error" | "refused", `evidence` the element
//                     evidence of an admitted element action (or `target: "none"` for a ref-less one)
//   modal             true while a dialog blocks the page (the origin check is deferred)
//   closed            true once the Execution has ended: no command of its Tester is accepted any more
/** @import { KnownSecretInput } from "./credentials.mjs" */
/** @import { PlatformContext, PlatformRefusal, PlatformRefusalCode, PlatformRunnerOptions } from "./platform.mjs" */
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { dropProfile, profileFlag } from "./browser-profile.mjs";
import { defaultPlatformRunner, mapSpawnRefusal, spawnNodeCli } from "./platform.mjs";
import { scrubPageText, scrubText } from "./credentials.mjs";
import { whenDone, withFileLock } from "./file-lock.mjs";
import { isFixtureName } from "./keys.mjs";
import { isContained } from "./paths.mjs";
import { writeJsonAtomic } from "./run-dir.mjs";
import { scrubSnapshots } from "./typed-secret.mjs";

/**
 * Sticky stop reasons for an Execution guard.
 * @typedef {"action-cap" | "off-target" | "no-access" | "connection-lost"} ExecutionGuardStop
 */

/**
 * Every sticky guard stop, in the order the brief names them.
 * @type {readonly ExecutionGuardStop[]}
 */
export const GUARD_STOPS = ["action-cap", "off-target", "no-access", "connection-lost"];

/**
 * The guard stops a Tester report may not choose: they are set only by the guard, while `no-access`
 * is also a reason a Tester may report.
 * @type {readonly ExecutionGuardStop[]}
 */
export const GUARD_ONLY_STOPS = ["action-cap", "off-target", "connection-lost"];

/**
 * What each guard stop means, in words.
 * @type {Readonly<Record<ExecutionGuardStop, string>>}
 */
export const STOP_TEXTS = Object.freeze({
  "action-cap": "The action budget is spent",
  "off-target": "The browser left the target origin",
  "no-access": "The app sent the browser to a sign-in page on another origin",
  "connection-lost": "The browser or the app was lost",
});

/**
 * Session entry recorded in an Execution guard.
 * @typedef {{
 *   role: string,
 *   slug: string,
 *   name: string,
 *   acc: string | null,
 *   setup: boolean,
 *   blank?: true,
 *   login_url: string | null,
 *   kind?: "browser" | "header-only",
 *   header?: boolean,
 *   user?: string,
 * }} ExecutionSession
 */

/**
 * One element in a DOM excerpt: its tag and allow-listed attributes.
 * @typedef {{
 *   tag: string,
 *   attributes: Record<string, string>,
 * }} ExecutionExcerptNode
 */

/**
 * The DOM excerpt of an element action: the target and its ancestors up to `body`, with a boundary
 * when an iframe or shadow root stopped the walk and a marker for anything a limit cut.
 * @typedef {{
 *   element: ExecutionExcerptNode,
 *   ancestors: ExecutionExcerptNode[],
 *   boundary?: "iframe" | "shadow" | "unknown",
 *   truncated?: {
 *     ancestors?: true,
 *     attributes?: true,
 *     classes?: true,
 *     values?: true,
 *     bytes?: true,
 *   },
 * }} ExecutionExcerpt
 */

/**
 * Evidence for one admitted element action: the ref's ARIA path in the snapshot the Tester was
 * shown, the locator playwright-cli emitted, and the DOM excerpt taken before the action. A
 * ref-less action records `target: "none"` instead. A drag's is that of the element dragged, and `to`
 * is that of the element it was dropped on.
 * @typedef {{
 *   aria?: string,
 *   locator?: string,
 *   excerpt?: ExecutionExcerpt | "unavailable",
 *   target?: "none",
 *   to?: ExecutionEvidence,
 *   truncated?: {
 *     aria?: true,
 *     locator?: true,
 *     excerpt?: true,
 *   },
 * }} ExecutionEvidence
 */

/**
 * A validated mock response or clear operation in the Role's browser context. Raw bodies stay out.
 * @typedef {{ pattern: string, status?: number, content_type?: string, body_bytes?: number, unroute?: never } | { unroute: true, pattern?: string }} ExecutionRoute
 */

/**
 * Command log entry in an Execution guard.
 * @typedef {{
 *   n: number,
 *   role: string,
 *   cmd: string,
 *   args: readonly string[],
 *   status: "ok" | "error" | "refused",
 *   code?: string,
 *   page_url?: string,
 *   modal?: boolean,
 *   http_status?: number,
 *   auth_rejected?: boolean,
 *   auth?: import("./tester-request.mjs").CredentialVariant,
 *   screenshot?: string,
 *   session?: string,
 *   evidence?: ExecutionEvidence,
 *   route?: ExecutionRoute,
 *   expect?: { text: string, seen: boolean },
 * }} ExecutionLogEntry
 */

/**
 * `<run>/executions/<id>/guard.json` shape owned by `execution-guard`.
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
 *   typed_secret?: string[],
 *   uploads?: Record<string, string>,
 *   log: ExecutionLogEntry[],
 *   modal?: boolean,
 *   closed?: boolean,
 * }} ExecutionGuard
 */

/**
 * One `### Name` section from playwright-cli's output.
 * @typedef {{
 *   name: string,
 *   body: string,
 * }} OutputSection
 */

/**
 * Result of running a command via playwright-cli: `stderr` is kept for infrastructure classification,
 * already scrubbed by the existing credential redaction.
 * @typedef {(
 *   { missing: true, refused?: undefined, refusal?: undefined, text?: undefined, error?: undefined, stderr?: undefined } |
 *   { refused: true, refusal: PlatformRefusal, missing?: undefined, text?: undefined, error?: undefined, stderr?: undefined } |
 *   { missing?: false, refused?: undefined, refusal?: undefined, text: string, error?: string, stderr?: string }
 * )} PlaywrightResult
 */

/**
 * Observation of current session page URL and modal state; `error` is the probe's own failure, if it
 * could not read the page.
 * @typedef {{
 *   url: string | undefined,
 *   modal: boolean,
 *   error?: string,
 *   refused?: boolean,
 * }} SessionObservation
 */

/**
 * Information on an open browser tab in a session.
 * @typedef {{
 *   index: number,
 *   current: boolean,
 *   url: string,
 * }} SessionTab
 */

/**
 * The tabs a probe could list, and the probe's own failure when it could not.
 * @typedef {{
 *   tabs: SessionTab[],
 *   error?: string,
 *   refused?: boolean,
 *   unparseable?: boolean,
 * }} TabsObservation
 */

/**
 * Classification category of a page URL relative to target and sign-in URL.
 * @typedef {"ok" | "login" | "sso" | "off" | "neutral"} PageKind
 */

/**
 * Result of classifying a page URL.
 * @typedef {{
 *   kind: PageKind,
 *   origin?: string,
 * }} PageClassification
 */

/** @type {"guard.json"} */
export const GUARD_FILE = "guard.json";
// The Tester's report name. It must stay outside Claude Code's refused report names
// (`/^(REPORT|SUMMARY|FINDINGS|ANALYSIS).*\.md$/i`), which its Write tool rejects.
/** @type {string} */
export const REPORT_FILE = "tester.report.md";
const CALL_TIMEOUT_MS = 60000;

/**
 * @param {string} runDir
 * @param {string} id
 * @returns {string}
 */
export const executionDir = (runDir, id) => join(runDir, "executions", id);

/**
 * Error thrown when an existing `guard.json` cannot be read or is malformed.
 * @typedef {Error & { code: "guard_unreadable", file: string, reason: string }} GuardUnreadableError
 */

/**
 * @param {string} message
 * @param {string} file
 * @param {string} reason
 * @returns {GuardUnreadableError}
 */
function guardUnreadableError(message, file, reason) {
  return Object.assign(new Error(message), { code: /** @type {const} */ ("guard_unreadable"), file, reason });
}

/**
 * The guard of the Execution in `execDir`, or null when `execute open` has not made one.
 * Fails closed (`GuardUnreadableError`) when an existing `guard.json` cannot be read or is malformed.
 * @param {string} execDir
 * @returns {ExecutionGuard | null}
 */
export function readGuard(execDir) {
  const file = join(execDir, GUARD_FILE);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === "ENOENT") return null;
    const reason = /** @type {NodeJS.ErrnoException} */ (err)?.code ?? /** @type {Error} */ (err)?.message ?? String(err);
    throw guardUnreadableError(`${file} cannot be read: ${reason}`, file, reason);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw guardUnreadableError(`${file} is not valid JSON: start a new Run`, file, "invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw guardUnreadableError(`${file} is not a guard object: start a new Run`, file, "not_an_object");
  }
  return /** @type {ExecutionGuard} */ (parsed);
}

/**
 * Normalized action count and validated sticky stop from an Execution's `guard.json`.
 * @param {ExecutionGuard | null | undefined} guard
 * @param {number} [cap]
 * @returns {{ used: number, stopped: ExecutionGuardStop | null }}
 */
export function guardOutcome(guard, cap = Infinity) {
  const rawUsed = guard?.used;
  const used = Number.isSafeInteger(rawUsed) && /** @type {number} */ (rawUsed) > 0 ? Math.min(/** @type {number} */ (rawUsed), cap) : 0;
  const stopped = GUARD_STOPS.includes(/** @type {ExecutionGuardStop} */ (guard?.stopped)) ? /** @type {ExecutionGuardStop} */ (guard?.stopped) : null;
  return { used, stopped };
}

const LOCK_FILE = "guard.lock";
/** @type {Map<string, number>} */
const ACTIVE_LOCKS = new Map();

/**
 * Canonical key for `execDir` used to assert `admitGuardAction` runs inside `withExecutionLock`.
 * @param {string} execDir
 * @returns {string}
 */
function lockKey(execDir) {
  const abs = resolve(execDir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Run `fn` (sync or async) while holding an exclusive per-Execution file lock (`guard.lock`) so
 * concurrent `tester` / `probe` calls serialize their guard mutations. A lock whose process is alive
 * is never taken: after `timeoutMs` a `LockBusyError` is thrown.
 * @template T
 * @param {string} execDir
 * @param {() => T} fn
 * @param {{ timeoutMs?: number }} [options]
 * @returns {T}
 */
export function withExecutionLock(execDir, fn, { timeoutMs = 70000 } = {}) {
  const keys = new Set([lockKey(execDir), resolve(execDir)]);
  const locked = () => {
    for (const key of keys) ACTIVE_LOCKS.set(key, (ACTIVE_LOCKS.get(key) ?? 0) + 1);
    return whenDone(fn, () => {
      for (const key of keys) {
        const left = (ACTIVE_LOCKS.get(key) ?? 1) - 1;
        if (left <= 0) ACTIVE_LOCKS.delete(key);
        else ACTIVE_LOCKS.set(key, left);
      }
    });
  };
  return existsSync(execDir) ? withFileLock(join(execDir, LOCK_FILE), locked, { timeoutMs }) : locked();
}

/**
 * Result of caller-locked `admitGuardAction(execDir)`.
 * @typedef {(
 *   { ok: true, guard: ExecutionGuard, used: number, reason?: never } |
 *   { ok: false, reason: "not_open" | "closed" | "stopped" | "action_cap", guard?: ExecutionGuard, used?: never }
 * )} AdmitGuardActionResult
 */

/**
 * Synchronous, caller-locked action admission against `<execDir>/guard.json`.
 * Must be called from within `withExecutionLock(execDir, ...)` and never acquires `guard.lock`
 * internally. Enforces closed/stopped/action-cap checks and persists `guard.used += 1` (or
 * `guard.stopped = "action-cap"` on exhaustion).
 * @param {string} execDir
 * @returns {AdmitGuardActionResult}
 */
export function admitGuardAction(execDir) {
  if (!ACTIVE_LOCKS.has(lockKey(execDir)) && !ACTIVE_LOCKS.has(resolve(execDir))) {
    throw new Error("admitGuardAction must be called from within withExecutionLock");
  }
  const guard = readGuard(execDir);
  if (!guard) return { ok: false, reason: "not_open" };
  if (guard.closed) return { ok: false, reason: "closed", guard };
  if (guard.stopped) return { ok: false, reason: "stopped", guard };
  if (guard.used >= guard.cap) {
    guard.stopped = "action-cap";
    writeGuard(execDir, guard);
    return { ok: false, reason: "action_cap", guard };
  }
  guard.used += 1;
  writeGuard(execDir, guard);
  return { ok: true, guard, used: guard.used };
}

/**
 * Closes an Execution to its Tester for good: `admitGuardAction` and `tester report` refuse from then on.
 * Must be called from within `withExecutionLock(execDir, ...)` with the guard read there, so no command
 * is half-way through, and none that started earlier can save its own copy over this one.
 * @param {string} execDir
 * @param {ExecutionGuard} guard
 * @returns {void}
 */
export function closeGuard(execDir, guard) {
  if (!ACTIVE_LOCKS.has(lockKey(execDir))) throw new Error("closeGuard must be called from within withExecutionLock");
  if (guard.closed) return;
  guard.closed = true;
  writeGuard(execDir, guard);
}

/**
 * Written whole through a unique temp file and rename, so concurrent callers never collide and a
 * Tester killed mid-write never leaves half a guard behind.
 * @param {string} execDir
 * @param {ExecutionGuard} guard
 * @returns {void}
 */
export function writeGuard(execDir, guard) {
  writeJsonAtomic(join(execDir, GUARD_FILE), guard);
}

/**
 * A Role's slug in a session name: lower case, runs of other characters one `-`; the role-less `-` is "default".
 * @param {string} role
 * @returns {string}
 */
export const slugOf = (role) => (role === "-" ? "default" : role.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "role");

/**
 * The sessions of an Execution, each given its `slug` and `name` (`<run-id>-<exec-id>-<slug>`, a
 * collision `-2`, `-3`…): `sessions` is the plan's `{role, acc, setup}`.
 * @template {{ role: string }} S
 * @param {string} run
 * @param {string} id
 * @param {readonly S[]} sessions
 * @returns {Array<S & { slug: string, name: string }>}
 */
export function namedSessions(run, id, sessions) {
  /** @type {Map<string, number>} */
  const taken = new Map();
  return sessions.map((s) => {
    const base = slugOf(s.role);
    const seen = (taken.get(base) ?? 0) + 1;
    taken.set(base, seen);
    const slug = seen === 1 ? base : `${base}-${seen}`;
    return { ...s, slug, name: `${run}-${id}-${slug}` };
  });
}

/**
 * The files the project gives a Tester to upload, by name: those in `.qa/fixtures/`, and those in
 * `.qa/fixtures/<feature>/`, which win over one of the same name. A hidden file, a name `upload` can't
 * take, and a link that leads out of the folder are left out.
 * @param {string} root the `.qa/` folder
 * @param {string} feature
 * @returns {Record<string, string>} each name with the file's path
 */
export function projectUploads(root, feature) {
  /** @type {Map<string, string>} */
  const found = new Map();
  /** @type {string} */
  let fixtures;
  try {
    const realRoot = realpathSync(root);
    fixtures = realpathSync(join(realRoot, "fixtures"));
    if (!isContained(realRoot, fixtures, { strict: true })) return {};
  } catch {
    return {}; // The project gives no files.
  }
  for (const folder of [fixtures, join(fixtures, feature)]) {
    /** @type {string[]} */
    let names;
    try {
      names = readdirSync(folder);
    } catch {
      continue; // No files for this Feature alone.
    }
    for (const name of names) {
      if (!isFixtureName(name) || /^[.-]/.test(name)) continue;
      try {
        const file = join(folder, name);
        if (isContained(fixtures, realpathSync(file), { strict: true }) && statSync(file).isFile()) found.set(name, file);
      } catch {
        // A link that leads nowhere.
      }
    }
  }
  return Object.fromEntries([...found].sort(([a], [b]) => (a < b ? -1 : 1)));
}

const REQUEST_SCRIPT_NAME = /^request-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.js$/i;

/**
 * The folder for the `request-<uuid>.js` scripts of the Execution in `execDir`, which hold a credential
 * while a request runs. It is the Execution's own, so what clears it never meets another one's request,
 * and no Tester may read it.
 * @param {string} execDir
 * @returns {string}
 */
export const requestScriptDir = (execDir) => join(execDir, "auth");

/**
 * Remove the `request-<uuid>.js` scripts a killed command left in the Execution in `execDir`, ignoring a
 * missing folder or a busy handle. No command of this Execution may be running: call it under
 * `withExecutionLock`, or once the Execution is closed.
 * @param {string} execDir
 * @returns {void}
 */
export function sweepStaleRequestFiles(execDir) {
  const authDir = requestScriptDir(execDir);
  if (!existsSync(authDir)) return;
  try {
    for (const name of readdirSync(authDir)) {
      if (!REQUEST_SCRIPT_NAME.test(name)) continue;
      try { rmSync(join(authDir, name), { force: true }); } catch {}
    }
  } catch {}
}

/**
 * Whether `value` is on `origin`: it starts with `origin + "/"`, so the origin itself and a longer
 * host that shares the prefix are not.
 * @param {string} value a URL or route pattern
 * @param {string} origin a URL origin
 * @returns {boolean}
 */
export const urlUnder = (value, origin) => value.startsWith(`${origin}/`);

/**
 * A note's `login_url` as `origin + path`, or null when it names none or only the root (a root login
 * URL would flag every page of the app).
 * @param {{ identifiers?: { login_url?: unknown } | null } | null | undefined} note
 * @param {string} origin
 * @returns {string | null}
 */
export function loginUrlOf(note, origin) {
  const named = note?.identifiers?.login_url;
  if (typeof named !== "string" || !named) return null;
  try {
    const url = new URL(named, `${origin}/`);
    return url.pathname === "/" ? null : url.origin + url.pathname;
  } catch {
    return null;
  }
}

/**
 * Scrub any `### Error` section inside playwright-cli output while keeping other sections intact.
 * @param {string} text
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly string[]} headerNames
 * @returns {string}
 */
function scrubErrorSection(text, knownSecrets, headerNames) {
  return text.replace(/(^|\r?\n)### Error(\r?\n)([\s\S]*?)(?=\r?\n### |\s*$)/, (_m, pre, nl, body) =>
    `${pre}### Error${nl}${scrubPageText(body, knownSecrets, headerNames)}`);
}

/**
 * Why a call failed, from the `### Error` block of its output: the line that starts with `Error: `, or
 * the first line, since 0.1.24 leaves that prefix out. `undefined` when there is no such block.
 * @param {string} text
 * @returns {string | undefined}
 */
export function errorReason(text) {
  const section = sectionsOf(text).find((s) => s.name === "Error");
  if (!section) return undefined;
  const lines = section.body.split("\n").map((l) => l.trim());
  return lines.find((l) => l.startsWith("Error: "))?.slice("Error: ".length) ?? (lines.find((l) => l !== "") || "playwright-cli failed");
}

/**
 * One `playwright-cli` call in session `session`, run from `cwd` (the Execution's dir): `{missing}`
 * when it is not on the PATH, else `{text, error?}`, `error` the `errorReason`. It can repeat what the
 * call typed: mask `text` before you show it.
 * Scrubs `### Error`, `stderr`, and `.playwright-cli/` snapshots unconditionally via `scrubText` / `scrubSnapshots`.
 * @param {string} cwd
 * @param {string} session
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv | undefined} [env]
 * @param {number} [timeoutMillis]
 * @param {PlatformContext} [context]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {PlaywrightResult}
 */
export function playwright(cwd, session, args, env, timeoutMillis = CALL_TIMEOUT_MS, context = {}, knownSecrets = [], headerNames = []) {
  const effectiveEnv = context.env ?? env ?? process.env;
  /** @type {PlatformRunnerOptions} */
  const spawnOptions = { cwd, env: effectiveEnv, encoding: "utf8", timeout: timeoutMillis };
  const resolved = spawnNodeCli(
    { kind: "playwright-cli", file: "playwright-cli", args: [`-s=${session}`, ...args], options: spawnOptions },
    { ...context, env: effectiveEnv },
  );
  if (resolved.refusal) return mapSpawnRefusal(resolved.refusal);
  const runner = context.run ?? defaultPlatformRunner;
  try {
    const r = runner(resolved.file, resolved.args, resolved.options);
    if (/** @type {NodeJS.ErrnoException | undefined} */ (r.error)?.code === "ENOENT") return { missing: true };
    const stderr = scrubPageText(typeof r.stderr === "string" ? r.stderr : "", knownSecrets, headerNames);
    if (r.error) {
      const errorText = /** @type {NodeJS.ErrnoException} */ (r.error).code === "ETIMEDOUT"
        ? "playwright-cli timed out"
        : scrubPageText(r.error.message, knownSecrets, headerNames);
      return { text: scrubText(typeof r.stdout === "string" ? r.stdout : "", knownSecrets, headerNames), error: errorText, ...(stderr && { stderr }) };
    }
    const text = scrubErrorSection(/** @type {string} */ (r.stdout), knownSecrets, headerNames);
    const reason = errorReason(text);
    if (reason !== undefined) return { text, error: scrubPageText(reason, knownSecrets, headerNames), ...(stderr && { stderr }) };
    return r.status === 0 ? { text, ...(stderr && { stderr }) } : { text, error: "playwright-cli failed", ...(stderr && { stderr }) };
  } finally {
    scrubSnapshots(cwd, knownSecrets, headerNames);
  }
}

/**
 * playwright-cli's output as `[{name, body}]`, one per `### Name` block. From 0.1.26 it numbers the
 * snapshot's (`### Snapshot r12`); that block is named `Snapshot` too.
 * @param {string} text
 * @returns {OutputSection[]}
 */
export function sectionsOf(text) {
  return text.split(/^### /m).slice(1).map((block) => {
    const at = block.indexOf("\n");
    const name = (at === -1 ? block : block.slice(0, at)).trim().replace(/^Snapshot r\d+$/, "Snapshot");
    return { name, body: at === -1 ? "" : block.slice(at + 1).trim() };
  });
}

/**
 * The blocks a Tester sees: Result, Page, Snapshot, Modal state and Error. `### Ran Playwright code`
 * is dropped since it echoes what was typed, `typed` is masked wherever the rest repeats it, and
 * `scrubText` redacts loaded secrets, auth headers, and the 7-pattern floor.
 * @param {string} text
 * @param {string | undefined} typed
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {string}
 */
export function keptOutput(text, typed, knownSecrets = [], headerNames = []) {
  const keep = ["Result", "Page", "Snapshot", "Modal state", "Error"];
  return sectionsOf(text).filter((s) => keep.includes(s.name))
    .map((s) => `### ${s.name}\n${scrubText(maskTyped(s.body, typed), knownSecrets, headerNames)}`)
    .join("\n");
}

/**
 * What touches a short typed text without being it: part of a word, a path, a URL or a query.
 */
const WORD_CHARS = "A-Za-z0-9_/.:?&=#%~@+-";

/**
 * `body` without `typed`, whatever its length: its JSON-quoted form always, and the bare text wherever it
 * occurs, except that a text of under four characters is masked only as a whole token, since it would
 * otherwise mangle a word, a path or a number that merely contains it.
 * @param {string} body
 * @param {string | undefined} typed
 * @returns {string}
 */
export function maskTyped(body, typed) {
  if (typeof typed !== "string" || typed === "") return body;
  const out = body.replaceAll(JSON.stringify(typed), '"<typed>"');
  if (typed.length >= 4) return out.replaceAll(typed, "<typed>");
  const text = typed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return out.replace(new RegExp(`(?<![${WORD_CHARS}])${text}(?![${WORD_CHARS}])`, "g"), "<typed>");
}

/**
 * What the sign-in check asks of a page: is a password field on it? It tells a sign-in page apart where
 * the session has no `login_url` to go by.
 */
const PASSWORD_SHOWN = "() => document.querySelector('input[type=password]') !== null";

/**
 * @param {string} cwd
 * @param {string} session
 * @param {NodeJS.ProcessEnv | undefined} [env]
 * @param {PlatformContext} [context]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {boolean}
 */
export function passwordShown(cwd, session, env, context = {}, knownSecrets = [], headerNames = []) {
  const asked = playwright(cwd, session, ["eval", PASSWORD_SHOWN], env, CALL_TIMEOUT_MS, context, knownSecrets, headerNames);
  if (asked.error || asked.missing || asked.refused) return false;
  return sectionsOf(asked.text).find((section) => section.name === "Result")?.body.split("\n")[0].trim() === "true";
}

// The wrapper's own element excerpt probe, beside the sign-in and URL probes: the target's tag and
// allow-listed attributes, then each ancestor's up to `body`, stopping at an iframe or shadow root
// with `boundary`. No text and no child content; the wrapper bounds and scrubs what comes back.
export const ELEMENT_EXCERPT_PROBE = [
  "el => {",
  "const fixed = {id:1,name:1,type:1,role:1,placeholder:1,for:1,href:1,class:1};",
  "const attrs = (n) => {const a = {}; for (const at of n.attributes) {const k = at.name.toLowerCase(); if (fixed[k] || k.startsWith('aria-') || k.startsWith('data-')) a[k] = at.value;} return a;};",
  "const chain = [];",
  "let node = el;",
  "let boundary;",
  "for (let i = 0; node && i < 32; i++) {",
  "chain.push({tag: node.tagName.toLowerCase(), attributes: attrs(node)});",
  "if (node.tagName.toLowerCase() === 'body') {try {if (node.ownerDocument && node.ownerDocument.defaultView && node.ownerDocument.defaultView.frameElement) boundary = 'iframe';} catch (e) {} break;}",
  "const parent = node.parentElement;",
  "if (parent) {node = parent; continue;}",
  "let root = null;",
  "try {root = node.getRootNode ? node.getRootNode() : null;} catch (e) {}",
  "if (root && root.host) boundary = 'shadow';",
  "else {try {boundary = node.ownerDocument && node.ownerDocument.defaultView && node.ownerDocument.defaultView.frameElement ? 'iframe' : 'unknown';} catch (e) {boundary = 'unknown';}}",
  "node = null;",
  "}",
  "const first = chain[0] || {tag: '', attributes: {}};",
  "return {element: first, ancestors: chain.slice(1), ...(boundary ? {boundary} : {})};",
  "}",
].join(" ");

/** A probe's own bound: five seconds, separate from a command's. */
export const PROBE_TIMEOUT_MS = 5000;

/**
 * What the wrapper asks of the element a `fill-password` or pre-`fill` probe names; the caller cannot choose or change it.
 * @type {string}
 */
export const PASSWORD_FIELD_PROBE = "el => el instanceof HTMLInputElement && el.type === 'password'";

/**
 * Tri-state result of probing whether `ref` is an `input[type=password]` element.
 * @typedef {(
 *   { ok: true, isPassword: boolean, reason?: never } |
 *   { ok: false, reason: string, isPassword?: never }
 * )} PasswordFieldProbe
 */

/**
 * Probe whether `ref` is an `input` of `type=password` now, failing closed on errors, timeouts,
 * open modals, or missing/non-boolean results.
 * @param {string} cwd
 * @param {string} session
 * @param {string} ref
 * @param {NodeJS.ProcessEnv | undefined} [env]
 * @param {PlatformContext} [context]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {PasswordFieldProbe}
 */
export function probePasswordField(cwd, session, ref, env, context = {}, knownSecrets = [], headerNames = []) {
  try {
    const asked = playwright(cwd, session, ["eval", PASSWORD_FIELD_PROBE, ref], env, PROBE_TIMEOUT_MS, context, knownSecrets, headerNames);
    if (asked.missing) return { ok: false, reason: "no_playwright_cli" };
    if (asked.refused) return { ok: false, reason: "refused_playwright_cli" };
    if (asked.error) return { ok: false, reason: scrubText(asked.error, knownSecrets, headerNames) || "probe_error" };
    const sections = sectionsOf(asked.text);
    if (sections.some((s) => s.name === "Modal state")) return { ok: false, reason: "modal" };
    const value = sections.find((s) => s.name === "Result")?.body.split("\n")[0].trim();
    if (value === "true") return { ok: true, isPassword: true };
    if (value === "false") return { ok: true, isPassword: false };
    return { ok: false, reason: value === undefined ? "no_result" : "invalid_result" };
  } finally {
    scrubSnapshots(cwd, knownSecrets, headerNames);
  }
}

/**
 * What the wrapper's fixed excerpt probe returned for `ref` before an action: its parsed object,
 * or `{ok: false}` when playwright-cli, the locator or the JSON failed. The action runs either way.
 * @param {string} cwd
 * @param {string} session
 * @param {string} ref
 * @param {NodeJS.ProcessEnv | undefined} [env]
 * @param {PlatformContext} [context]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {{ ok: true, value: unknown } | { ok: false }}
 */
export function elementExcerpt(cwd, session, ref, env, context = {}, knownSecrets = [], headerNames = []) {
  try {
    const asked = playwright(cwd, session, ["eval", ELEMENT_EXCERPT_PROBE, ref], env, PROBE_TIMEOUT_MS, context, knownSecrets, headerNames);
    if (asked.missing || asked.refused || asked.error) return { ok: false };
    const result = sectionsOf(asked.text).find((section) => section.name === "Result");
    if (!result) return { ok: false };
    try {
      return { ok: true, value: JSON.parse(result.body) };
    } catch {
      return { ok: false };
    }
  } finally {
    scrubSnapshots(cwd, knownSecrets, headerNames);
  }
}

const PAGE_URL = /^- Page URL: (\S.*)$/m;

/**
 * The page a call left the session on, and whether a dialog blocks it: from `### Page`, else one
 * internal `eval` (not counted); no URL while a dialog is open.
 * @param {string} cwd
 * @param {string} session
 * @param {string} text
 * @param {NodeJS.ProcessEnv | undefined} [env]
 * @param {PlatformContext} [context]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {SessionObservation}
 */
export function observe(cwd, session, text, env, context = {}, knownSecrets = [], headerNames = []) {
  const modal = sectionsOf(text).some((s) => s.name === "Modal state");
  const page = sectionsOf(text).find((s) => s.name === "Page");
  let url = page && PAGE_URL.exec(page.body)?.[1].trim();
  /** @type {string | undefined} */
  let error;
  /** @type {boolean | undefined} */
  let refused;
  if (!url && !modal) {
    const asked = playwright(cwd, session, ["eval", "() => location.href"], env, CALL_TIMEOUT_MS, context, knownSecrets, headerNames);
    if (asked.missing) error = "playwright-cli is not on the PATH";
    else if (asked.refused) {
      refused = true;
      error = asked.refusal.code;
    } else if (asked.error) error = scrubText(asked.error, knownSecrets, headerNames);
    else {
      const result = sectionsOf(asked.text).find((s) => s.name === "Result");
      if (!result) error = "the page probe returned no result";
      else {
        try {
          url = JSON.parse(result.body.split("\n")[0]);
        } catch {
          url = undefined;
          error = "the page probe returned no URL";
        }
      }
    }
  }
  return { url: typeof url === "string" && url ? url : undefined, modal, ...(error && { error }), ...(refused && { refused }) };
}

/**
 * Whether a page URL is unreadable as the app's active page: none, `about:blank`, or a browser's
 * own error page.
 * @param {string | undefined} url
 * @returns {boolean}
 */
export const unreadablePage = (url) => url === undefined || url === "" || url === "about:blank" || url.startsWith("about:neterror") || /^(?:chrome|edge|chromium)-error:/.test(url);

/**
 * Whether the active page of an observation is gone: its probe failed, or the page it read is
 * unreadable as the app.
 * @param {SessionObservation} observation
 * @returns {boolean}
 */
export const pageGone = (observation) => Boolean(observation.error) || unreadablePage(observation.url);

/**
 * Every tab of the session: `[{index, current, url}]` from `tab-list` (an internal call, not
 * counted), and the probe's own `error` when it could not list them.
 * @param {string} cwd
 * @param {string} session
 * @param {NodeJS.ProcessEnv | undefined} [env]
 * @param {PlatformContext} [context]
 * @returns {TabsObservation}
 */
/**
 * Checks whether parentheses inside a parsed tab URL balance cleanly.
 * @param {string} url
 * @returns {boolean}
 */
function hasBalancedParens(url) {
  let depth = 0;
  for (const ch of url) {
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * Parses one `- <n>: ...` tab entry from the right up to `](<url>)` (with optional ` [crashed]`),
 * preserving HTML `<title>` values containing `]` and returning null when malformed.
 * @param {string} rawLine
 * @returns {SessionTab | null}
 */
function parseTabLine(rawLine) {
  const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  const withoutCrashed = clean.endsWith(" [crashed]") ? clean.slice(0, -" [crashed]".length) : clean;
  const head = /^- (\d+):( \(current\))? \[/.exec(withoutCrashed);
  if (!head || !withoutCrashed.endsWith(")")) return null;
  const inner = withoutCrashed.slice(head[0].length, -1);
  /** @type {string | null} */
  let fallbackUrl = null;
  let idx = inner.lastIndexOf("](");
  while (idx !== -1) {
    const url = inner.slice(idx + 2);
    if (url.length > 0 && !/\s/.test(url)) {
      if (hasBalancedParens(url)) return { index: Number(head[1]), current: Boolean(head[2]), url };
      fallbackUrl ??= url;
    }
    idx = inner.lastIndexOf("](", idx - 1);
  }
  return fallbackUrl === null ? null : { index: Number(head[1]), current: Boolean(head[2]), url: fallbackUrl };
}

/**
 * Lists every open tab's URL in `session`. Fails closed when any `- <n>:` tab line is unparseable.
 * @param {string} cwd
 * @param {string} session
 * @param {NodeJS.ProcessEnv} [env]
 * @param {PlatformContext} [context]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {TabsObservation}
 */
export function tabsOf(cwd, session, env, context = {}, knownSecrets = [], headerNames = []) {
  const listed = playwright(cwd, session, ["tab-list"], env, CALL_TIMEOUT_MS, context, knownSecrets, headerNames);
  if (listed.missing) return { tabs: [], error: "playwright-cli is not on the PATH" };
  if (listed.refused) return { tabs: [], error: listed.refusal.code, refused: true };
  if (listed.error) return { tabs: [], error: scrubText(listed.error, knownSecrets, headerNames) };
  /** @type {SessionTab[]} */
  const tabs = [];
  for (const rawLine of listed.text.split(/\r?\n/)) {
    if (!/^\s*- \d+:/.test(rawLine)) continue;
    const tab = parseTabLine(rawLine);
    if (!tab) return { tabs: [], error: "Could not parse tab-list entry", unparseable: true };
    tabs.push(tab);
  }
  return { tabs };
}

/**
 * What a page URL is to the Execution, `origin` its target and `loginUrl` its session's sign-in page:
 *   ok       on the target
 *   login    on a same-origin sign-in page (checked at session open)
 *   sso      on a sign-in page of another origin: no access (ahead of `off`)
 *   off      off the target origin, `origin` the only thing kept of it
 *   neutral  about:blank, which a new tab shows until its page loads
 * @param {string} url
 * @param {string} origin
 * @param {string | null} loginUrl
 * @returns {PageClassification}
 */
export function classify(url, origin, loginUrl) {
  if (url === "about:blank") return { kind: "neutral" };
  let u;
  try {
    u = new URL(url);
  } catch {
    return { kind: "off", origin: "null" };
  }
  const atLogin = loginUrl !== null && u.origin + u.pathname === loginUrl;
  if (atLogin && new URL(loginUrl).origin !== origin) return { kind: "sso", origin: u.origin };
  if (u.origin !== origin) return { kind: "off", origin: u.origin };
  return { kind: atLogin ? "login" : "ok" };
}

/** @type {Record<PageKind, number>} */
const RANK = { sso: 4, off: 3, login: 2, ok: 1, neutral: 0 };

/**
 * The checks after a command: `urls` the page URL and, when `tabs` were listed, every tab's. Returns
 * `{kind, origin?}` of the worst one. On `off` and `sso` the offending tabs are put away first: a
 * new tab is closed, the original tab goes `go-back` once. Fails closed when tab listing failed to parse.
 * @param {{
 *   cwd: string,
 *   session: string,
 *   origin: string,
 *   loginUrl: string | null,
 *   url: string | undefined,
 *   tabs: readonly SessionTab[],
 *   env?: NodeJS.ProcessEnv,
 *   context?: PlatformContext,
 *   tabsUnparseable?: boolean,
 *   knownSecrets?: readonly KnownSecretInput[],
 *   headerNames?: readonly string[],
 * }} options
 * @returns {PageClassification}
 */
export function verdict({ cwd, session, origin, loginUrl, url, tabs, env, context = {}, tabsUnparseable = false, knownSecrets = [], headerNames = [] }) {
  if (tabsUnparseable) return { kind: "off", origin: "null" };
  /** @type {Array<SessionTab & PageClassification>} */
  const seen = tabs.length ? tabs.map((t) => ({ ...t, ...classify(t.url, origin, loginUrl) })) : url === undefined ? [] : [{ index: 0, current: true, url, ...classify(url, origin, loginUrl) }];
  const worst = seen.reduce((w, s) => (RANK[s.kind] > RANK[w.kind] ? s : w), /** @type {PageClassification} */ ({ kind: "ok" }));
  if (worst.kind === "off" || worst.kind === "sso") {
    const away = seen.filter((s) => s.kind === "off" || s.kind === "sso");
    for (const s of away.filter((a) => a.index > 0).sort((a, b) => b.index - a.index)) playwright(cwd, session, ["tab-close", String(s.index)], env, CALL_TIMEOUT_MS, context, knownSecrets, headerNames);
    if (away.some((a) => a.index === 0)) {
      if (tabs.length && !tabs.find((t) => t.index === 0)?.current) playwright(cwd, session, ["tab-select", "0"], env, CALL_TIMEOUT_MS, context, knownSecrets, headerNames);
      playwright(cwd, session, ["go-back"], env, CALL_TIMEOUT_MS, context, knownSecrets, headerNames);
    }
  }
  return worst;
}

/**
 * Close a playwright-cli browser session, remove its isolated Chromium profile directory, sweep
 * any stale `request-<uuid>.js` scripts, and scrub `.playwright-cli/` snapshots.
 * @param {string} cwd
 * @param {string} session
 * @param {NodeJS.ProcessEnv | undefined} [env]
 * @param {PlatformContext} [platformContext]
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {PlaywrightResult}
 */
export function closeBrowserSession(cwd, session, env, platformContext = {}, knownSecrets = [], headerNames = []) {
  try {
    return playwright(cwd, session, ["close"], env, undefined, platformContext, knownSecrets, headerNames);
  } finally {
    dropProfile(cwd, session);
    sweepStaleRequestFiles(cwd);
    scrubSnapshots(cwd, knownSecrets, headerNames);
  }
}

/**
 * The most requests the read-only guard keeps between two reads of its record.
 * @type {number}
 */
export const MAX_BLOCKED = 50;

/**
 * The read-only guard, installed once at `openBrowserSession({ readOnly: true })`, before any page
 * loads. A stateless route handler across all origins allows `GET`/`HEAD`/`OPTIONS` and aborts every
 * other method with `blockedbyclient`. Beside it, a listener records what was blocked on every page,
 * popup and service worker; a request the page's own content policy stopped, or one that failed for
 * another reason, is left out. `BLOCKED_REQUESTS_CODE` empties the record; nothing else touches it.
 */
const READ_ONLY_ROUTE_CODE = `async (page) => {
  await page.context().route("**/*", (route) => {
    const method = route.request().method().toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return route.continue();
    return route.abort("blockedbyclient");
  });
  const record = page.context().__qaProbeBlocked = { requests: [], more: false };
  page.context().on("requestfailed", (request) => {
    const method = request.method().toUpperCase();
    if (["GET", "HEAD", "OPTIONS"].includes(method)) return;
    if (!request.failure()?.errorText.startsWith("net::ERR_BLOCKED_BY_CLIENT")) return;
    const url = request.url().replace(/[?#].*$/, "");
    if (record.requests.some((r) => r.method === method && r.url === url)) return;
    if (record.requests.length < ${MAX_BLOCKED}) record.requests.push({ method, url });
    else record.more = true;
  });
  return { installed: true };
}`;

/**
 * Hands over what the read-only guard blocked since the last run of this code, as
 * `{requests: [{method, url}], more}`: `more` when some were left out. It fails without the guard.
 * @type {string}
 */
export const BLOCKED_REQUESTS_CODE = `async (page) => {
  const record = page.context().__qaProbeBlocked;
  const { requests, more } = record;
  record.requests = [];
  record.more = false;
  return { requests, more };
}`;

/**
 * Options for opening and landing a browser session.
 * @typedef {{
 *   cwd: string,
 *   session: string,
 *   url: string,
 *   loginStatePath?: string | null,
 *   origin: string,
 *   loginUrl?: string | null,
 *   checkLogin?: boolean,
 *   checkPasswordShown?: boolean,
 *   allowOffTarget?: boolean,
 *   readOnly?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   platformContext?: PlatformContext,
 *   knownSecrets?: readonly KnownSecretInput[],
 *   headerNames?: readonly string[],
 * }} OpenBrowserSessionOptions
 */

/**
 * Failure reasons returned by `openBrowserSession`.
 * @typedef {(
 *   "no_playwright_cli"
 *   | "refused_playwright_cli"
 *   | "route_install_failed"
 *   | "unreachable"
 *   | "off_target_landing"
 *   | "login_expired"
 *   | PlatformRefusalCode
 * )} OpenBrowserSessionFailureReason
 */

/**
 * Why a browser session could not be opened or landed.
 * @typedef {{ ok: false, reason: OpenBrowserSessionFailureReason, error?: string, refusal?: PlatformRefusal, stage?: "state-load" | "landing", seen?: PageClassification, url?: string | undefined }} OpenBrowserSessionFailure
 */

/**
 * Result of opening and landing a browser session.
 * @typedef {(
 *   { ok: true, seen: PageClassification, url: string | undefined, reason?: never, error?: never, refusal?: never, stage?: never } |
 *   OpenBrowserSessionFailure
 * )} OpenBrowserSessionResult
 */

/**
 * Open an isolated browser session on a blank page: load the login state, then install the read-only
 * guard, so both are there before any page is. On failure the session is closed and its profile removed.
 * @param {Pick<OpenBrowserSessionOptions, "cwd" | "session" | "loginStatePath" | "readOnly" | "env" | "platformContext" | "knownSecrets" | "headerNames">} options
 * @returns {{ ok: true } | OpenBrowserSessionFailure}
 */
export function openBlankSession({ cwd, session, loginStatePath = null, readOnly = false, env, platformContext = {}, knownSecrets = [], headerNames = [] }) {
  const call = (/** @type {readonly string[]} */ args) => playwright(cwd, session, args, env, undefined, platformContext, knownSecrets, headerNames);
  const failed = (/** @type {OpenBrowserSessionFailure} */ failure) => {
    closeBrowserSession(cwd, session, env, platformContext, knownSecrets, headerNames);
    return failure;
  };
  try {
    const opened = call(["open", profileFlag(cwd, session)]);
    if (opened.missing) return failed({ ok: false, reason: "no_playwright_cli" });
    if (opened.refused) return failed({ ok: false, reason: "refused_playwright_cli", refusal: opened.refusal });
    if (opened.error) return failed({ ok: false, reason: "unreachable", error: opened.error });
    if (loginStatePath) {
      const loaded = call(["state-load", loginStatePath]);
      if (loaded.refused) return failed({ ok: false, reason: "refused_playwright_cli", refusal: loaded.refusal });
      if (loaded.error) return failed({ ok: false, reason: "login_expired", stage: "state-load", error: loaded.error });
    }
    if (readOnly) {
      const routed = call(["run-code", READ_ONLY_ROUTE_CODE]);
      if (routed.missing) return failed({ ok: false, reason: "route_install_failed", error: "playwright-cli is not on the PATH" });
      if (routed.refused) return failed({ ok: false, reason: "route_install_failed", error: routed.refusal.message || routed.refusal.code, refusal: routed.refusal });
      if (routed.error) return failed({ ok: false, reason: "route_install_failed", error: routed.error });
    }
    return { ok: true };
  } finally {
    scrubSnapshots(cwd, knownSecrets, headerNames);
  }
}

/**
 * Load the first page of a session `openBlankSession` opened, and check once where it landed: off the
 * target, or on a sign-in page. It leaves the session open on failure, for the caller to close or keep.
 * @param {Omit<OpenBrowserSessionOptions, "loginStatePath" | "readOnly">} options
 * @returns {OpenBrowserSessionResult}
 */
export function landSession({ cwd, session, url, origin, loginUrl = null, checkLogin = false, checkPasswordShown = false, allowOffTarget = false, env, platformContext = {}, knownSecrets = [], headerNames = [] }) {
  try {
    const landed = playwright(cwd, session, ["goto", url], env, undefined, platformContext, knownSecrets, headerNames);
    if (landed.missing) return { ok: false, reason: "no_playwright_cli" };
    if (landed.refused) return { ok: false, reason: "refused_playwright_cli", refusal: landed.refusal };
    if (landed.error) return { ok: false, reason: "unreachable", error: landed.error };
    const { url: observedUrl } = observe(cwd, session, landed.text, env, platformContext, knownSecrets, headerNames);
    const seen = observedUrl === undefined
      ? /** @type {PageClassification} */ ({ kind: "off" })
      : verdict({ cwd, session, origin, loginUrl, url: observedUrl, tabs: [], env, context: platformContext, knownSecrets, headerNames });
    // `checkLogin` refuses a stale login landing; `checkPasswordShown` only adds the one-time
    // password-field probe at session open.
    if (checkLogin && (seen.kind === "login" || seen.kind === "sso" || (seen.kind === "ok" && checkPasswordShown && passwordShown(cwd, session, env, platformContext, knownSecrets, headerNames)))) {
      return { ok: false, reason: "login_expired", stage: "landing", seen, url: observedUrl };
    }
    if (!allowOffTarget && (seen.kind === "off" || seen.kind === "sso")) return { ok: false, reason: "off_target_landing", seen, url: observedUrl };
    return { ok: true, seen, url: observedUrl };
  } finally {
    scrubSnapshots(cwd, knownSecrets, headerNames);
  }
}

/**
 * Open a browser session and load its first page: `openBlankSession`, then `landSession`. On failure
 * the session is closed and its profile removed.
 * @param {OpenBrowserSessionOptions} options
 * @returns {OpenBrowserSessionResult}
 */
export function openBrowserSession(options) {
  const opened = openBlankSession(options);
  if (!opened.ok) return opened;
  const landed = landSession(options);
  if (!landed.ok) closeBrowserSession(options.cwd, options.session, options.env, options.platformContext, options.knownSecrets, options.headerNames);
  return landed;
}

/**
 * What a page check found: the classification used for the stop, whether the active page is gone,
 * and the URL the output may keep.
 * @typedef {{
 *   check: PageClassification,
 *   lost: boolean,
 *   currentUrl: string | undefined,
 * }} PageCheck
 */

/**
 * The page check after a command: positive off-origin/SSO evidence first, then a fresh probe when a
 * structured command or probe error was seen, then the ordinary fail-closed path. A session that has
 * loaded no page yet (`blank`) is lost only when it can't be read. A defined URL with
 * no candidate error is always classified, `about:blank` included; only no URL at all fails closed.
 * @param {{
 *   cwd: string,
 *   session: string,
 *   origin: string,
 *   loginUrl: string | null,
 *   seen: SessionObservation,
 *   tabs: readonly SessionTab[],
 *   errorSeen: boolean,
 *   blank?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   platformContext?: PlatformContext,
 *   tabsUnparseable?: boolean,
 *   knownSecrets?: readonly KnownSecretInput[],
 *   headerNames?: readonly string[],
 * }} options
 * @returns {PageCheck}
 */
export function pageCheck({ cwd, session, origin, loginUrl, seen, tabs, errorSeen, blank = false, env, platformContext = {}, tabsUnparseable = false, knownSecrets = [], headerNames = [] }) {
  /**
   * @param {string | undefined} url
   * @param {readonly SessionTab[]} listed
   * @returns {PageClassification}
   */
  const judge = (url, listed) => verdict({ cwd, session, origin, loginUrl, url, tabs: listed, env, context: platformContext, tabsUnparseable, knownSecrets, headerNames });
  if (tabsUnparseable) return { check: judge(seen.url, []), lost: false, currentUrl: seen.url };
  const tabOffOrSso = tabs.some((t) => ["off", "sso"].includes(classify(t.url, origin, loginUrl).kind));
  const urlOffOrSso = seen.url !== undefined && !unreadablePage(seen.url) && ["off", "sso"].includes(classify(seen.url, origin, loginUrl).kind);
  if (tabOffOrSso) return { check: judge(seen.url, tabs), lost: false, currentUrl: seen.url };
  if (urlOffOrSso) return { check: judge(seen.url, []), lost: false, currentUrl: seen.url };
  if (errorSeen) {
    const probe = observe(cwd, session, "", env, platformContext, knownSecrets, headerNames);
    if (blank ? probe.url === undefined : pageGone(probe)) return { check: { kind: "ok" }, lost: true, currentUrl: seen.url };
    return { check: judge(probe.url, tabs), lost: false, currentUrl: probe.url };
  }
  if (tabs.length) return { check: judge(seen.url, tabs), lost: false, currentUrl: seen.url };
  // With no candidate error a defined URL is classified as before: `about:blank` is neutral.
  if (seen.url !== undefined) return { check: judge(seen.url, []), lost: false, currentUrl: seen.url };
  return { check: { kind: "off" }, lost: false, currentUrl: undefined };
}

/**
 * Result of post-command browser inspection: observation, tab listing, page classification,
 * connectivity-loss flag, resolved URL, and modal state.
 * @typedef {{
 *   seen: SessionObservation,
 *   tabs: SessionTab[],
 *   check: PageClassification,
 *   lost: boolean,
 *   currentUrl: string | undefined,
 *   modal: boolean,
 * }} PostCommandInspection
 */

/**
 * Inspect the browser page after a command: observe URL and modal state, defer origin/tab checks
 * while a JS modal is open, list tabs when the command or a prior modal could have switched tabs,
 * classify the active page/tabs via `pageCheck()`, and unconditionally scrub `.playwright-cli/`
 * snapshots in `finally`.
 * @param {{
 *   cwd: string,
 *   session: string,
 *   text: string,
 *   origin: string,
 *   loginUrl: string | null,
 *   checkTabs: boolean,
 *   wasModal: boolean,
 *   ranError?: boolean,
 *   blank?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   platformContext?: PlatformContext,
 *   knownSecrets?: readonly KnownSecretInput[],
 *   headerNames?: readonly string[],
 * }} options
 * @returns {PostCommandInspection}
 */
export function inspectAfterCommand({
  cwd,
  session,
  text,
  origin,
  loginUrl,
  checkTabs,
  wasModal,
  ranError = false,
  blank = false,
  env,
  platformContext = {},
  knownSecrets = [],
  headerNames = [],
}) {
  try {
    const seen = observe(cwd, session, text, env, platformContext, knownSecrets, headerNames);
    const tabsSeen = !seen.modal && (checkTabs || wasModal) ? tabsOf(cwd, session, env, platformContext, knownSecrets, headerNames) : { tabs: [] };
    // A structured command or probe error is only a candidate: the active page decides.
    const errorSeen = Boolean(ranError || seen.error || tabsSeen.error);
    let check = /** @type {PageClassification} */ ({ kind: "ok" });
    let lost = false;
    let currentUrl = seen.url;
    if (!seen.modal) {
      ({ check, lost, currentUrl } = pageCheck({
        cwd,
        session,
        origin,
        loginUrl,
        seen,
        tabs: tabsSeen.tabs,
        errorSeen,
        blank,
        env,
        platformContext,
        tabsUnparseable: Boolean(tabsSeen.unparseable),
        knownSecrets,
        headerNames,
      }));
    }
    return { seen, tabs: tabsSeen.tabs, check, lost, currentUrl, modal: seen.modal };
  } finally {
    scrubSnapshots(cwd, knownSecrets, headerNames);
  }
}

/**
 * Append trimmed variants for secrets whose source includes leading or trailing whitespace
 * (HTTP headers trim OWS before sending on the wire).
 * @param {readonly KnownSecretInput[]} entries
 * @returns {KnownSecretInput[]}
 */
export function withTrimmedSecrets(entries) {
  /** @type {KnownSecretInput[]} */
  const out = [];
  for (const entry of entries) {
    out.push(entry);
    const value = typeof entry === "string" ? entry : entry.value;
    const trimmed = value.trim();
    if (trimmed && trimmed !== value) {
      out.push(typeof entry === "string" ? trimmed : { ...entry, value: trimmed });
    }
  }
  return out;
}
