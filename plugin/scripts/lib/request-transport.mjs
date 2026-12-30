// @ts-check
// Plan-agnostic HTTP transport seam: Node `fetch` (`useFetch` / header-only sessions) or browser
// `page.request.fetch`. Secret-bearing browser calls use a transient `<exec-dir>/auth/request-<uuid>.js`
// script deleted in `finally`, while all response and error scrubbing runs in Node via `credentials.mjs`.
/** @import { KnownSecretInput } from "./credentials.mjs" */
/** @import { ExecutionSession } from "./execution-guard.mjs" */
/** @import { ResolvedHeaderCredential } from "./header-credential.mjs" */
/** @import { PlatformContext, PlatformRefusal } from "./platform.mjs" */
/** @import { TesterRequestSuccess } from "./tester-request.mjs" */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REDACTED, scrubJsonValue, scrubText } from "./credentials.mjs";
import { playwright, requestScriptDir, sectionsOf, sweepStaleRequestFiles } from "./execution-guard.mjs";
import { injectHeader } from "./header-credential.mjs";
import { errorLine, isSensitiveHeader, MAX_FETCHED, requestCode } from "./tester-request.mjs";

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** @typedef {{ missing?: boolean, refused?: boolean, refusal?: PlatformRefusal, error?: string, result?: string, credential_sent?: boolean }} RequestTransportResult */
/** @typedef {{ status: number, headers: Record<string, string>, body: string, cut: boolean }} TransportResponse */

/**
 * Execute an HTTP request either via Node `fetch` (`useFetch: true` or `header-only` session) or
 * via Playwright `page.request.fetch`. Writes `<exec-dir>/auth/request-<uuid>.js` only when a
 * browser `page.request.fetch` sends a `header_via` credential, deleting it in `finally`.
 * When `readOnly` is true, rejects mutating HTTP methods and non-undefined request bodies before
 * calling `playwright` or `fetch`.
 * @param {{
 *   execDir: string,
 *   session: ExecutionSession,
 *   request: TesterRequestSuccess,
 *   credential: ResolvedHeaderCredential | null,
 *   useFetch?: boolean,
 *   readOnly?: boolean,
 *   knownSecrets?: readonly KnownSecretInput[],
 *   headerNames?: readonly string[],
 *   env?: NodeJS.ProcessEnv,
 *   platformContext?: PlatformContext,
 * }} options
 * @returns {RequestTransportResult | Promise<RequestTransportResult>}
 */
export function requestTransport({
  execDir,
  session,
  request,
  credential,
  useFetch = false,
  readOnly = false,
  knownSecrets = [],
  headerNames = [],
  env,
  platformContext,
}) {
  if (readOnly) {
    if (!READ_ONLY_METHODS.has(request.method.toUpperCase())) {
      return { error: "read_only_method_forbidden" };
    }
    if (request.data !== undefined) {
      return { error: "read_only_body_forbidden" };
    }
  }
  if (useFetch || session.kind === "header-only") {
    return fetchRequest(request, credential, knownSecrets, headerNames);
  }
  const code = requestCode({
    ...request,
    headers: injectHeader({ ...request.headers, ...(request.auth && { cookie: "" }) }, credential),
  });
  let ran;
  if (credential !== null) {
    const auth = requestScriptDir(execDir);
    sweepStaleRequestFiles(execDir);
    const platform = platformContext?.platform ?? process.platform;
    if (platform === "win32") mkdirSync(auth, { recursive: true });
    else { mkdirSync(auth, { recursive: true, mode: 0o700 }); chmodSync(auth, 0o700); }
    const file = join(auth, `request-${randomUUID()}.js`);
    if (platform === "win32") writeFileSync(file, code, { flag: "wx" });
    else writeFileSync(file, code, { flag: "wx", mode: 0o600 });
    try {
      ran = playwright(execDir, session.name, ["run-code", "--filename", file], env, undefined, platformContext, knownSecrets, headerNames);
    } finally {
      try {
        unlinkSync(file);
      } catch (err) {
        const errno = /** @type {NodeJS.ErrnoException} */ (err)?.code;
        if (errno !== "ENOENT" && errno !== "EBUSY") throw err;
      }
    }
  } else {
    ran = playwright(execDir, session.name, ["run-code", code], env, undefined, platformContext, knownSecrets, headerNames);
  }
  if (ran.missing) return { missing: true };
  if (ran.refused) return { refused: true, refusal: ran.refusal };
  if (ran.error) return { error: ran.error };
  return { result: sectionsOf(ran.text).find((s) => s.name === "Result")?.body, credential_sent: credential !== null };
}

/**
 * @param {TesterRequestSuccess} request
 * @param {ResolvedHeaderCredential | null} credential
 * @param {readonly KnownSecretInput[]} knownSecrets
 * @param {readonly string[]} headerNames
 * @returns {Promise<RequestTransportResult>}
 */
async function fetchRequest(request, credential, knownSecrets, headerNames) {
  try {
    const response = await fetch(request.href, {
      method: request.method,
      headers: injectHeader({ ...(request.data !== undefined && { "content-type": "application/json" }), ...request.headers }, credential),
      ...(request.data !== undefined && { body: JSON.stringify(request.data) }),
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    const text = await response.text();
    let scrubbed = text;
    try {
      scrubbed = JSON.stringify(scrubJsonValue(JSON.parse(text), knownSecrets, headerNames));
    } catch {
      scrubbed = scrubText(text, knownSecrets, headerNames);
    }
    // `fetch` joins a repeated header into one value; only `set-cookie` comes once per line, and it is redacted.
    const headers = Object.fromEntries([...response.headers].map(([name, value]) =>
      [name, isSensitiveHeader(name, headerNames) ? REDACTED : scrubText(value, knownSecrets, headerNames)]));
    /** @type {TransportResponse} */
    const result = { status: response.status, headers, body: scrubbed.slice(0, MAX_FETCHED), cut: scrubbed.length > MAX_FETCHED };
    return { result: JSON.stringify(result), credential_sent: credential !== null };
  } catch (error) {
    return { error: errorLine(error instanceof Error ? error.message : String(error), knownSecrets, headerNames) };
  }
}
