// @ts-check
// CLI-owned pre-login for read-only `probe open` (ADR-0019): executes a password login in an
// isolated `<session>-login` browser session via a transient mode-0600 `run-code --filename`
// script, saves storage state to an outside-repo mode-0600 temp file, and cleans up all login
// artifacts unconditionally so the model never sees the password and the probe session stays read-only.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { dropProfile, profileFlag } from "../browser-profile.mjs";
import { checkoutRoots } from "../credential-source.mjs";
import { scrubPageText } from "../credentials.mjs";
import { maskTyped, playwright, sectionsOf, withTrimmedSecrets } from "../execution-guard.mjs";
import { isContained } from "../paths.mjs";

/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { PlatformContext, PlatformRefusal } from "../platform.mjs" */

/** Default selector for the password field when `identifiers.pass_field` is omitted. @type {string} */
export const DEFAULT_PASS_FIELD = "input[type=password] >> nth=0";

/** Default selector for the username field preceding the first password field. @type {string} */
export const DEFAULT_USER_FIELD = "xpath=(//input[@type='password'])[1]/preceding::input[not(@type='hidden' or @type='checkbox' or @type='radio' or @type='submit' or @type='button')][1]";

/** Maximum milliseconds to wait after submitting for the password field to disappear. @type {number} */
export const LOGIN_SETTLE_TIMEOUT_MS = 10000;

const SCRIPT_NAME_RE = /^probe-login-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.js$/i;
const STATE_NAME_RE = /^probe-login-state-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
const TMP_STATE_RE = /^\.probe-login-state-.*\.tmp$/;
const LOGIN_WORK_DIR_RE = /^login-work-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Result of resolving `identifiers.login_url` under strict same-origin validation.
 * @typedef {(
 *   { ok: true, url: string, reason?: never, loginOrigin?: never, hint?: never } |
 *   { ok: false, reason: "invalid_login_url" | "off_origin_login_url", hint: string, loginOrigin?: string, url?: never }
 * )} ResolveProbeLoginUrlResult
 */

/**
 * Location chosen for transient probe pre-login scripts and storage state.
 * @typedef {{ dir: string, ephemeral: boolean }} ProbeAuthBaseDir
 */

/**
 * Parameters used to render the transient Playwright `run-code` login script.
 * @typedef {{
 *   origin: string,
 *   user: string,
 *   password: string,
 *   userField?: string,
 *   passField?: string,
 *   settleTimeoutMs?: number,
 * }} ProbeLoginScriptOptions
 */

/**
 * Options for executing a CLI-owned pre-login for `probe open`.
 * @typedef {{
 *   runDir: string,
 *   root: string,
 *   session: string,
 *   origin: string,
 *   loginUrl: string,
 *   user: string,
 *   password: string,
 *   userField?: string,
 *   passField?: string,
 *   settleTimeoutMs?: number,
 *   env?: NodeJS.ProcessEnv,
 *   platformContext?: PlatformContext,
 *   knownSecrets?: readonly KnownSecretInput[],
 *   headerNames?: readonly string[],
 * }} RunProbeCliLoginOptions
 */

/**
 * Stage at which a CLI-owned pre-login failed.
 * @typedef {"open" | "redirect" | "user_field" | "pass_field" | "submit" | "state-save"} ProbeCliLoginStage
 */

/**
 * Result of `runProbeCliLogin`.
 * @typedef {(
 *   { ok: true, statePath: string, cleanup: () => void, reason?: never, stage?: never, error?: never, refusal?: never, landedOrigin?: never } |
 *   { ok: false, reason: "no_playwright_cli" | "refused_playwright_cli" | "unreachable" | "login_failed", stage?: ProbeCliLoginStage, error?: string, refusal?: PlatformRefusal, landedOrigin?: string | null, statePath?: never, cleanup?: never }
 * )} RunProbeCliLoginResult
 */

/**
 * Best-effort file/directory removal tolerant of transient Windows Chromium handle locks.
 * @param {string} targetPath
 * @param {{ recursive?: boolean }} [options]
 * @returns {void}
 */
function safeRemove(targetPath, { recursive = false } = {}) {
  try {
    rmSync(targetPath, { recursive, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort cleanup; never mask prior results on Windows handle locks.
  }
}

/**
 * Resolve optional `identifiers.login_url` against `origin` under strict same-origin rules.
 * Rejects non-HTTP(S) schemes, embedded credentials, and off-origin login URLs (directing the
 * engineer to saved `login_state`).
 * @param {unknown} rawLoginUrl
 * @param {string} origin
 * @returns {ResolveProbeLoginUrlResult}
 */
export function resolveProbeLoginUrl(rawLoginUrl, origin) {
  if (rawLoginUrl === undefined) {
    return { ok: true, url: origin };
  }
  if (typeof rawLoginUrl !== "string" || rawLoginUrl.trim() === "") {
    return {
      ok: false,
      reason: "invalid_login_url",
      hint: "Access note `identifiers.login_url` must be a non-empty same-origin HTTP(S) path or URL; fix it with `/qa-access`.",
    };
  }
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(rawLoginUrl.trim(), `${origin}/`);
  } catch {
    return {
      ok: false,
      reason: "invalid_login_url",
      hint: "Access note `identifiers.login_url` is not a valid URL; fix it with `/qa-access`.",
    };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "invalid_login_url",
      hint: "Access note `identifiers.login_url` must be an HTTP(S) URL without embedded credentials; fix it with `/qa-access`.",
    };
  }
  if (parsed.origin !== origin) {
    return {
      ok: false,
      reason: "off_origin_login_url",
      loginOrigin: parsed.origin,
      hint: `Access note \`identifiers.login_url\` resolves to \`${parsed.origin}\`, which is off the target origin \`${origin}\`; cross-origin or SSO logins require a saved \`login_state\` via \`/qa-access\`.`,
    };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Choose a directory outside the repository checkout for transient login scripts and storage state.
 * Uses `<runDir>/auth` when `runDir` lies outside every repo checkout; otherwise allocates a
 * private OS temp directory (`qa-probe-auth-*`).
 * @param {string} runDir
 * @param {string} root
 * @param {PlatformContext} [platformContext]
 * @returns {ProbeAuthBaseDir}
 */
export function resolveProbeAuthBaseDir(runDir, root, platformContext = {}) {
  const platform = platformContext.platform ?? process.platform;
  const isWin = platform === "win32";
  const pathOpts = isWin ? { path: win32 } : {};
  const authDir = isWin ? win32.join(runDir, "auth") : join(runDir, "auth");
  /** @param {string} p @returns {{ path: string, dangling: boolean }} */
  const resolveCanonical = (p) => {
    const abs = isWin ? win32.resolve(p) : resolve(p);
    if (platform !== process.platform) return { path: abs, dangling: false };
    /** @type {string[]} */
    const tail = [];
    let probe = abs;
    for (;;) {
      try {
        return { path: join(realpathSync.native(probe), ...tail), dangling: false };
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
        if (code !== "ENOENT") return { path: abs, dangling: true };
        try {
          if (lstatSync(probe).isSymbolicLink()) return { path: abs, dangling: true };
        } catch {
          // Not present; continue walking to deepest existing ancestor.
        }
        const parent = dirname(probe);
        if (parent === probe) return { path: abs, dangling: false };
        tail.unshift(basename(probe));
        probe = parent;
      }
    }
  };

  const runTarget = resolveCanonical(runDir);
  const authTarget = resolveCanonical(authDir);
  const rootParent = isWin ? win32.dirname(win32.resolve(root)) : dirname(resolve(root));
  const candidates = platform === process.platform
    ? [...checkoutRoots(root).map((c) => c.top), rootParent]
    : [rootParent];
  const unsafe =
    runTarget.dangling ||
    authTarget.dangling ||
    candidates.some((base) => {
      const baseRes = resolveCanonical(base);
      return (
        baseRes.dangling ||
        isContained(baseRes.path, runTarget.path, pathOpts) ||
        isContained(baseRes.path, authTarget.path, pathOpts)
      );
    });
  if (!unsafe) {
    return { dir: authDir, ephemeral: false };
  }
  const dir = mkdtempSync(join(tmpdir(), "qa-probe-auth-"));
  if (!isWin) chmodSync(dir, 0o700);
  return { dir, ephemeral: true };
}

/**
 * Remove stale `probe-login-*` transient files and `login-work-*` directories from `authDir`,
 * leaving unrelated files intact.
 * @param {string} authDir
 * @returns {void}
 */
export function sweepStaleProbeLoginFiles(authDir) {
  if (!authDir || !existsSync(authDir)) return;
  try {
    for (const name of readdirSync(authDir)) {
      if (SCRIPT_NAME_RE.test(name) || STATE_NAME_RE.test(name) || TMP_STATE_RE.test(name) || LOGIN_WORK_DIR_RE.test(name)) {
        safeRemove(join(authDir, name), { recursive: true });
      }
    }
  } catch {
    // Ignore unreadable/vanished auth dirs during cleanup.
  }
}

/**
 * Build the `playwright-cli run-code --filename` script that verifies same-origin before typing,
 * fills username and password, submits via Enter, and waits with a bounded timeout for transition.
 * @param {ProbeLoginScriptOptions} options
 * @returns {string}
 */
export function buildProbeLoginScript({
  origin,
  user,
  password,
  userField = DEFAULT_USER_FIELD,
  passField = DEFAULT_PASS_FIELD,
  settleTimeoutMs = LOGIN_SETTLE_TIMEOUT_MS,
}) {
  const cfg = JSON.stringify({ origin, user, password, userField, passField, settleTimeoutMs });
  return [
    "async (page) => {",
    `  const cfg = ${cfg};`,
    "  const checkOrigin = () => {",
    "    let parsed = null;",
    "    try {",
    "      const u = new URL(page.url());",
    '      if (u.protocol === "http:" || u.protocol === "https:") parsed = u;',
    "    } catch {}",
    "    const landedOrigin = parsed ? parsed.origin : null;",
    "    if (landedOrigin !== cfg.origin) {",
    '      return { ok: false, code: "off_origin_redirect", landedOrigin };',
    "    }",
    "    return null;",
    "  };",
    "  const preCheck = checkOrigin();",
    "  if (preCheck) return preCheck;",
    "  const userLoc = page.locator(cfg.userField).first();",
    "  try {",
    '    await userLoc.waitFor({ state: "visible", timeout: 5000 });',
    "  } catch {",
    "    const off = checkOrigin();",
    "    if (off) return off;",
    '    return { ok: false, code: "user_field_missing" };',
    "  }",
    "  const userCheck = checkOrigin();",
    "  if (userCheck) return userCheck;",
    "  try {",
    "    await userLoc.fill(cfg.user);",
    "  } catch {",
    "    const off = checkOrigin();",
    "    if (off) return off;",
    '    return { ok: false, code: "user_field_missing" };',
    "  }",
    "  const passLoc = page.locator(cfg.passField).first();",
    "  try {",
    '    await passLoc.waitFor({ state: "visible", timeout: 5000 });',
    "  } catch {",
    "    const off = checkOrigin();",
    "    if (off) return off;",
    '    return { ok: false, code: "pass_field_missing" };',
    "  }",
    "  const passWaitCheck = checkOrigin();",
    "  if (passWaitCheck) return passWaitCheck;",
    "  try {",
    "    await passLoc.fill(cfg.password);",
    "  } catch {",
    "    const off = checkOrigin();",
    "    if (off) return off;",
    '    return { ok: false, code: "pass_field_missing" };',
    "  }",
    "  const submitCheck = checkOrigin();",
    "  if (submitCheck) return submitCheck;",
    '  await passLoc.press("Enter");',
    "  try {",
    '    await passLoc.waitFor({ state: "hidden", timeout: cfg.settleTimeoutMs });',
    "  } catch {",
    '    return { ok: false, code: "password_still_shown" };',
    "  }",
    '  await page.waitForLoadState("domcontentloaded", { timeout: 2000 }).catch(() => {});',
    '  await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});',
    "  const stillVisible = await page.locator(cfg.passField).first().isVisible().catch(() => false);",
    '  if (stillVisible) return { ok: false, code: "password_still_shown" };',
    "  return { ok: true };",
    "}",
  ].join("\n");
}

/**
 * Run a CLI-owned password login in an isolated `<session>-login` browser session and hand off an
 * ephemeral mode-0600 Playwright storage-state file for `openBrowserSession` to `state-load`.
 * @param {RunProbeCliLoginOptions} options
 * @returns {RunProbeCliLoginResult}
 */
export function runProbeCliLogin({
  runDir,
  root,
  session,
  origin,
  loginUrl,
  user,
  password,
  userField = DEFAULT_USER_FIELD,
  passField = DEFAULT_PASS_FIELD,
  settleTimeoutMs = LOGIN_SETTLE_TIMEOUT_MS,
  env,
  platformContext = {},
  knownSecrets = [],
  headerNames = [],
}) {
  const platform = platformContext.platform ?? process.platform;
  const isWin = platform === "win32";
  const loginSecrets = withTrimmedSecrets([...knownSecrets, { value: password, user }]);
  /** @param {string} raw @returns {string} */
  const scrubErr = (raw) => maskTyped(scrubPageText(raw, loginSecrets, headerNames), password);

  const { dir: authBaseDir, ephemeral } = resolveProbeAuthBaseDir(runDir, root, platformContext);
  const loginSession = `${session}-login`;
  /** @type {string | null} */
  let loginWorkDir = null;
  /** @type {string | null} */
  let scriptPath = null;
  /** @type {string | null} */
  let tmpState = null;
  /** @type {string | null} */
  let statePath = null;
  let browserAttempted = false;
  let succeeded = false;

  try {
    if (isWin) {
      mkdirSync(authBaseDir, { recursive: true });
    } else {
      mkdirSync(authBaseDir, { recursive: true, mode: 0o700 });
      chmodSync(authBaseDir, 0o700);
    }

    loginWorkDir = join(authBaseDir, `login-work-${randomUUID()}`);
    if (isWin) {
      mkdirSync(loginWorkDir, { recursive: true });
    } else {
      mkdirSync(loginWorkDir, { recursive: true, mode: 0o700 });
      chmodSync(loginWorkDir, 0o700);
    }

    scriptPath = join(authBaseDir, `probe-login-${randomUUID()}.js`);
    const scriptSource = buildProbeLoginScript({ origin, user, password, userField, passField, settleTimeoutMs });
    if (isWin) {
      writeFileSync(scriptPath, scriptSource, { flag: "wx" });
    } else {
      writeFileSync(scriptPath, scriptSource, { flag: "wx", mode: 0o600 });
    }

    const opened = playwright(
      loginWorkDir,
      loginSession,
      ["open", loginUrl, profileFlag(loginWorkDir, loginSession)],
      env,
      undefined,
      platformContext,
      loginSecrets,
      headerNames,
    );
    if (opened.missing) return { ok: false, reason: "no_playwright_cli", stage: "open" };
    if (opened.refused) return { ok: false, reason: "refused_playwright_cli", stage: "open", refusal: opened.refusal };
    browserAttempted = true;
    if (opened.error) {
      return { ok: false, reason: "unreachable", stage: "open", error: scrubErr(opened.error) };
    }

    const ran = playwright(
      loginWorkDir,
      loginSession,
      ["run-code", "--filename", scriptPath],
      env,
      undefined,
      platformContext,
      loginSecrets,
      headerNames,
    );
    if (ran.missing) return { ok: false, reason: "no_playwright_cli", stage: "submit" };
    if (ran.refused) return { ok: false, reason: "refused_playwright_cli", stage: "submit", refusal: ran.refusal };
    if (ran.error) {
      return { ok: false, reason: "login_failed", stage: "submit", error: scrubErr(ran.error) };
    }

    const resultBody = sectionsOf(ran.text).find((s) => s.name === "Result")?.body ?? "";
    /** @type {{ ok?: unknown, code?: unknown, landedOrigin?: unknown } | null} */
    let outcome = null;
    try {
      const parsed = JSON.parse(resultBody.trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        outcome = /** @type {{ ok?: unknown, code?: unknown, landedOrigin?: unknown }} */ (parsed);
      }
    } catch {
      outcome = null;
    }

    if (!outcome || outcome.ok !== true) {
      const code = typeof outcome?.code === "string" ? outcome.code : "submit_failed";
      if (code === "off_origin_redirect") {
        const landedOrigin = typeof outcome?.landedOrigin === "string" ? outcome.landedOrigin : null;
        return {
          ok: false,
          reason: "login_failed",
          stage: "redirect",
          landedOrigin,
          error: `Opening the login page redirected off ${origin}${landedOrigin ? ` to ${landedOrigin}` : ""}; SSO or external IdP logins require a saved \`login_state\` via \`/qa-access\`.`,
        };
      }
      if (code === "user_field_missing") {
        return {
          ok: false,
          reason: "login_failed",
          stage: "user_field",
          error: `Could not locate the username field on ${loginUrl}; configure \`identifiers.user_field\` with \`/qa-access\`.`,
        };
      }
      if (code === "pass_field_missing") {
        return {
          ok: false,
          reason: "login_failed",
          stage: "pass_field",
          error: `Could not locate the password field on ${loginUrl}; configure \`identifiers.pass_field\` with \`/qa-access\`.`,
        };
      }
      if (code === "password_still_shown") {
        return {
          ok: false,
          reason: "login_failed",
          stage: "submit",
          error: `${loginUrl} still shows the password field after submitting; check the stored password, or switch to saved \`login_state\` if the page requires a CAPTCHA or MFA.`,
        };
      }
      return {
        ok: false,
        reason: "login_failed",
        stage: "submit",
        error: `CLI login did not complete cleanly on ${loginUrl}.`,
      };
    }

    tmpState = join(authBaseDir, `.probe-login-state-${randomUUID()}.tmp`);
    statePath = join(authBaseDir, `probe-login-state-${randomUUID()}.json`);
    const saved = playwright(
      loginWorkDir,
      loginSession,
      ["state-save", tmpState],
      env,
      undefined,
      platformContext,
      loginSecrets,
      headerNames,
    );
    if (saved.missing) return { ok: false, reason: "no_playwright_cli", stage: "state-save" };
    if (saved.refused) return { ok: false, reason: "refused_playwright_cli", stage: "state-save", refusal: saved.refusal };
    if (saved.error) {
      return { ok: false, reason: "login_failed", stage: "state-save", error: scrubErr(saved.error) };
    }
    try {
      if (!isWin) chmodSync(tmpState, 0o600);
      renameSync(tmpState, statePath);
      if (!isWin) chmodSync(statePath, 0o600);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: "login_failed", stage: "state-save", error: scrubErr(`could not save the login state: ${msg}`) };
    }
    tmpState = null;

    const finalStatePath = statePath;
    succeeded = true;
    return {
      ok: true,
      statePath: finalStatePath,
      cleanup: () => {
        safeRemove(finalStatePath);
        if (ephemeral) safeRemove(authBaseDir, { recursive: true });
      },
    };
  } finally {
    if (scriptPath) safeRemove(scriptPath);
    if (tmpState) safeRemove(tmpState);
    if (browserAttempted && loginWorkDir) {
      try {
        playwright(loginWorkDir, loginSession, ["close"], env, undefined, platformContext, loginSecrets, headerNames);
      } catch {
        // Best-effort browser close.
      }
    }
    if (loginWorkDir) {
      try {
        dropProfile(loginWorkDir, loginSession);
      } catch {
        // Best-effort profile cleanup.
      }
      safeRemove(loginWorkDir, { recursive: true });
    }
    if (!succeeded) {
      if (statePath) safeRemove(statePath);
      if (ephemeral) safeRemove(authBaseDir, { recursive: true });
    }
  }
}
