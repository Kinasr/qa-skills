// @ts-check
// Guarded `tester` mode engine for `qa.mjs` (Wave 4 PR 3):
// exposes `tester do`, `tester request`, and `tester report`, delegating origin-pinned browser
// and HTTP execution to `../tester-core.mjs` + `../execution-guard.mjs`, validating reports
// in-turn under `withExecutionLock`, and enforcing `secret_detected` + atomic `O_NOFOLLOW` writes.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { credentialIn, stripUrlQueries, tokenIn } from "../credentials.mjs";
import { parseYaml } from "../dialect.mjs";
import {
  GUARD_ONLY_STOPS,
  REPORT_FILE,
  closeBrowserSession,
  executionDir,
  guardOutcome,
  readGuard,
  withExecutionLock,
  writeGuard,
} from "../execution-guard.mjs";
import { readRunFile } from "../run-dir.mjs";
import {
  EXECUTION_ID_PATTERN,
  guardSecrets,
  isTesterUsageError,
  testerDo,
  testerRequest,
} from "../tester-core.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { normalizeText } from "./parse.mjs";

/** @import { ExecutionGuard, ExecutionGuardStop, ExecutionSession, GuardUnreadableError } from "../execution-guard.mjs" */
/** @import { PlatformContext } from "../platform.mjs" */
/** @import { TesterCommandResult, TesterCoreContext } from "../tester-core.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */

/**
 * Refusal codes owned by `tester` mode.
 * @type {readonly string[]}
 */
export const TESTER_REFUSAL_CODES = Object.freeze([
  "run_dir_invalid",
  "execution_unknown",
  "cap_reached",
  "origin_forbidden",
  "command_refused",
  "request_refused",
  "report_invalid",
  "secret_detected",
]);

/**
 * Structured refusal returned by `tester` operations.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} TesterRefusal
 */

/**
 * Shallow guard shape at the `tester` dependency seam (within type-depth budget).
 * @typedef {{
 *   id: string,
 *   run: string,
 *   origin: string,
 *   root?: string,
 *   allowed_origins?: string[],
 *   cap: number,
 *   used: number,
 *   stopped: ExecutionGuardStop | null,
 *   sessions: ExecutionSession[],
 *   log: unknown[],
 *   closed?: boolean,
 * }} TesterGuard
 */

/**
 * Shallow core context at the `tester` dependency seam (within type-depth budget).
 * @typedef {{
 *   dir?: string,
 *   env?: Record<string, string | undefined>,
 *   platformContext?: Record<string, unknown>,
 * }} TesterCoreInput
 */

/**
 * Injectable dependencies for `testerMode`.
 * @typedef {{
 *   testerDo: (args: readonly string[], ctx: TesterCoreInput) => TesterCommandResult,
 *   testerRequest: (args: readonly string[], ctx: TesterCoreInput) => TesterCommandResult | Promise<TesterCommandResult>,
 *   readGuard: (execDir: string) => TesterGuard | null,
 *   withExecutionLock: typeof withExecutionLock,
 *   exists: typeof existsSync,
 *   readRunFile: typeof readRunFile,
 *   platformContext?: PlatformContext,
 * }} TesterDeps
 */

const MAX_REPORT_BYTES = 262144;
const VALID_REPORT_RESULTS = new Set(["passed", "failed", "blocked"]);
const REPORT_ALLOWED_LABELS = new Set(["Expected", "Seen", "Why", "Evidence"]);
const URL_QUERY_CREDENTIAL =
  /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]*[?#](?:[^\s<>"'`]*&)?(?:token|access_token|id_token|refresh_token|api_key|apikey|secret|client_secret|password|passwd|auth|authorization|session|session_id|sid|signature|credential|jwt|private_key|bearer)=[^\s&#<>"'`]/i;

/** @type {TesterDeps} */
export const TESTER_DEFAULT_DEPS = {
  testerDo: (args, ctx) => testerDo(args, /** @type {TesterCoreContext} */ (ctx)),
  testerRequest: (args, ctx) => testerRequest(args, /** @type {TesterCoreContext} */ (ctx)),
  readGuard: (execDir) => /** @type {TesterGuard | null} */ (/** @type {unknown} */ (readGuard(execDir))),
  withExecutionLock,
  exists: existsSync,
  readRunFile,
};

/**
 * Builds an exit-1 JSON refusal for `tester` mode.
 * @param {string} action
 * @param {TesterRefusal} refusal
 * @returns {V2Result}
 */
function refuse(action, refusal) {
  return { exit: 1, json: { mode: "tester", action, ok: false, refusals: [refusal] } };
}

/**
 * Resolves and validates `--dir <run-dir>` for a `tester` command.
 * @param {TesterDeps} deps
 * @param {V2Context} ctx
 * @param {string} action
 * @returns {{ ok: true, runDir: string, runMeta: Record<string, unknown> } | { ok: false, result: V2Result }}
 */
function requireRunDir(deps, ctx, action) {
  const rawDir = ctx.options.dir;
  if (typeof rawDir !== "string" || rawDir.trim() === "") {
    throw usageError(`\`tester ${action}\` requires \`--dir <run-dir>\`.`, { mode: "tester", action });
  }
  const runDir = resolve(ctx.cwd, rawDir.trim());
  if (!deps.exists(runDir)) {
    return {
      ok: false,
      result: refuse(action, {
        code: "run_dir_invalid",
        dir: runDir,
        hint: `Run directory \`${runDir}\` does not exist; run \`qa.mjs execute plan\` first.`,
      }),
    };
  }
  const read = deps.readRunFile(runDir, "run.json", {
    by: "execute plan",
    restart: "execute plan",
    missing: `no run.json in ${runDir}: run \`execute plan\` first`,
  });
  if (read.error || !read.value || typeof read.value !== "object" || Array.isArray(read.value)) {
    return {
      ok: false,
      result: refuse(action, {
        code: "run_dir_invalid",
        dir: runDir,
        hint: read.error ?? `Invalid \`run.json\` in \`${runDir}\`.`,
      }),
    };
  }
  return { ok: true, runDir, runMeta: /** @type {Record<string, unknown>} */ (read.value) };
}

/**
 * Maps a `TesterUsageError` or `GuardUnreadableError` thrown by `tester-core` / `execution-guard`.
 * @param {unknown} err
 * @param {string} action
 * @returns {V2Result}
 */
function mapThrownTesterError(err, action) {
  if (isTesterUsageError(err)) {
    throw usageError(err.message, { mode: "tester", action, kind: err.kind, ...err.detail });
  }
  if (err instanceof Error && "code" in err && err.code === "guard_unreadable") {
    const g = /** @type {GuardUnreadableError} */ (err);
    return refuse(action, {
      code: "run_dir_invalid",
      file: g.file,
      reason: g.reason,
      hint: g.message,
    });
  }
  throw err;
}

/**
 * Maps a `tester-core` refusal or stopped response onto `TESTER_REFUSAL_CODES`.
 * @param {"do" | "request"} action
 * @param {string} executionId
 * @param {TesterCommandResult} res
 * @returns {V2Result}
 */
function mapCoreRefusal(action, executionId, res) {
  const json = res.json ?? {};
  const refusals = Array.isArray(json.refusals) ? json.refusals : [];
  const first = /** @type {Record<string, unknown> | undefined} */ (refusals[0]);
  const rawCode = typeof first?.code === "string" ? first.code : typeof json.code === "string" ? json.code : undefined;
  const stopped = typeof json.stopped === "string" ? json.stopped : typeof first?.stopped === "string" ? first.stopped : undefined;
  const rawMessage = typeof first?.message === "string" ? first.message : undefined;

  if (rawCode === "not_open" || rawCode === "closed" || rawCode === "unknown_execution") {
    return refuse(action, {
      code: "execution_unknown",
      execution_id: executionId,
      cause: rawCode,
      hint: rawMessage ?? `Execution \`${executionId}\` is not open in this run directory.`,
    });
  }
  if (rawCode === "action_cap" || stopped === "action-cap") {
    return refuse(action, {
      code: "cap_reached",
      execution_id: executionId,
      ...(rawCode && { cause: rawCode }),
      hint: rawMessage ?? `Action cap reached for execution \`${executionId}\`.`,
    });
  }
  if (rawCode === "off_target_url" || stopped === "off-target") {
    return refuse(action, {
      code: "origin_forbidden",
      execution_id: executionId,
      ...(rawCode && { cause: rawCode }),
      ...(first?.origin !== undefined ? { origin: first.origin } : json.origin !== undefined ? { origin: json.origin } : {}),
      hint: rawMessage ?? (typeof json.error === "string" ? json.error : undefined) ?? `Target origin forbidden for execution \`${executionId}\`.`,
    });
  }

  const fallbackCode = action === "do" ? "command_refused" : "request_refused";
  const detail = rawMessage ?? (typeof json.error === "string" ? json.error : undefined);
  const cause = rawCode ?? stopped;
  const stopHint = stopped === "no-access"
    ? `Execution \`${executionId}\` stopped (${stopped}): ${detail ?? "login state expired or redirected to sign-in."}`
    : stopped === "connection-lost"
      ? `Execution \`${executionId}\` stopped (${stopped}): ${detail ?? "browser or application connection was lost."}`
      : undefined;
  return refuse(action, {
    code: fallbackCode,
    execution_id: executionId,
    ...(cause && { cause }),
    ...(stopped && { stopped }),
    ...(first?.error !== undefined ? { error: first.error } : typeof json.error === "string" ? { error: json.error } : {}),
    hint: stopHint ?? detail ?? `Tester ${action} was refused${cause ? ` (${cause})` : ""}.`,
  });
}

/**
 * Executes `qa.mjs tester do <execution-id> <role> <command> [<arg>...] --dir <run-dir>`.
 * @param {TesterDeps} deps
 * @param {string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDo(deps, args, ctx) {
  const [executionId] = args;
  if (!EXECUTION_ID_PATTERN.test(executionId)) {
    throw usageError(`\`${executionId}\` is not a valid Execution ID.`, { mode: "tester", action: "do" });
  }
  const dirRes = requireRunDir(deps, ctx, "do");
  if (!dirRes.ok) return dirRes.result;

  /** @type {TesterCoreInput} */
  const coreCtx = {
    dir: dirRes.runDir,
    env: ctx.env,
    ...(deps.platformContext !== undefined && { platformContext: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (deps.platformContext)) }),
  };

  /** @type {TesterCommandResult} */
  let res;
  try {
    res = deps.testerDo(args, coreCtx);
  } catch (err) {
    return mapThrownTesterError(err, "do");
  }

  if (res.exit !== 0 || res.json.ok !== true) {
    return mapCoreRefusal("do", executionId, res);
  }

  return {
    exit: 0,
    json: {
      mode: "tester",
      action: "do",
      ok: true,
      execution_id: executionId,
      result: res.json,
    },
  };
}

/**
 * Executes `qa.mjs tester request <execution-id> <role> <METHOD> <url> [...] --dir <run-dir>`.
 * @param {TesterDeps} deps
 * @param {string[]} positionals
 * @param {V2Context} ctx
 * @returns {Promise<V2Result>}
 */
async function runRequest(deps, positionals, ctx) {
  const [executionId, role, method, url] = positionals;
  if (!EXECUTION_ID_PATTERN.test(executionId)) {
    throw usageError(`\`${executionId}\` is not a valid Execution ID.`, { mode: "tester", action: "request" });
  }
  const dirRes = requireRunDir(deps, ctx, "request");
  if (!dirRes.ok) return dirRes.result;

  /** @type {string[]} */
  const words = [executionId, role, method, url];
  const queries = Array.isArray(ctx.options.query)
    ? ctx.options.query
    : typeof ctx.options.query === "string"
      ? [ctx.options.query]
      : [];
  for (const q of queries) words.push("--query", q);

  const headers = Array.isArray(ctx.options.header)
    ? ctx.options.header
    : typeof ctx.options.header === "string"
      ? [ctx.options.header]
      : [];
  for (const h of headers) words.push("--header", h);

  if (typeof ctx.options.json === "string") {
    words.push("--json", ctx.options.json);
  }
  if (typeof ctx.options.auth === "string") {
    words.push("--auth", ctx.options.auth);
  }

  /** @type {TesterCoreInput} */
  const coreCtx = {
    dir: dirRes.runDir,
    env: ctx.env,
    ...(deps.platformContext !== undefined && { platformContext: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (deps.platformContext)) }),
  };

  /** @type {TesterCommandResult} */
  let res;
  try {
    res = await deps.testerRequest(words, coreCtx);
  } catch (err) {
    return mapThrownTesterError(err, "request");
  }

  if (res.exit !== 0 || res.json.ok !== true) {
    return mapCoreRefusal("request", executionId, res);
  }

  return {
    exit: 0,
    json: {
      mode: "tester",
      action: "request",
      ok: true,
      execution_id: executionId,
      status: res.json.status,
      headers: res.json.headers,
      body: res.json.body,
      result: res.json,
    },
  };
}

/**
 * Whether `inputPath` resolves directly to `<execDir>/tester.report.md`.
 * @param {string} inputPath
 * @param {string} execDir
 * @returns {boolean}
 */
function isDirectReportTarget(inputPath, execDir) {
  const dest = join(execDir, REPORT_FILE);
  if (resolve(inputPath) === resolve(dest)) return true;
  try {
    const realExecDir = realpathSync(execDir);
    const realDest = join(realExecDir, REPORT_FILE);
    if (resolve(inputPath) === realDest) return true;
    try {
      if (realpathSync(inputPath) === realDest) return true;
    } catch {
      // Input path may not resolve yet; check parent dir + basename below.
    }
    try {
      if (join(realpathSync(dirname(inputPath)), basename(inputPath)) === realDest) return true;
    } catch {
      // Parent directory may not exist.
    }
  } catch {
    // execDir may not exist yet.
  }
  return false;
}

/**
 * Validates v2 Tester Markdown report grammar against guard outcome (`used` / `stopped`).
 * @param {string} text
 * @param {{ used?: number, stopped?: ExecutionGuardStop | null }} guard
 * @returns {{ ok: true } | { ok: false, problems: Array<{ line?: number, message: string }> }}
 */
export function validateTesterReportContent(text, guard) {
  if (Buffer.byteLength(text, "utf8") > MAX_REPORT_BYTES) {
    return { ok: false, problems: [{ message: `Report exceeds ${MAX_REPORT_BYTES} bytes.` }] };
  }
  const normalized = normalizeText(text);
  const lines = normalized.split("\n");
  const open = lines.findIndex((l) => l.trim() !== "");
  if (open < 0 || lines[open].trim() !== "```yaml") {
    return { ok: false, problems: [{ line: Math.max(open, 0) + 1, message: "Report must open with a `yaml` fenced block." }] };
  }
  const close = lines.findIndex((l, i) => i > open && l.trim() === "```");
  if (close < 0) {
    return { ok: false, problems: [{ line: open + 1, message: "Report `yaml` fenced block is never closed." }] };
  }

  const yaml = parseYaml(lines.slice(open + 1, close).join("\n"), open + 2);
  /** @type {Array<{ line?: number, message: string }>} */
  const problems = [];
  for (const err of yaml.errors) {
    problems.push({ line: err.line, message: `Invalid YAML in report header: ${err.message}` });
  }
  const d = yaml.data;
  const result = d.result;
  if (typeof result !== "string" || !VALID_REPORT_RESULTS.has(result)) {
    problems.push({ line: yaml.keyLines.result ?? open + 2, message: "`result` must be `passed`, `failed`, or `blocked`." });
  }
  if (!Number.isSafeInteger(d.reached) || /** @type {number} */ (d.reached) < 0) {
    problems.push({ line: yaml.keyLines.reached ?? open + 2, message: "`reached` must be a non-negative integer." });
  } else if ((result === "passed" || result === "failed") && /** @type {number} */ (d.reached) < 1) {
    problems.push({ line: yaml.keyLines.reached ?? open + 2, message: "A `passed` or `failed` report must have `reached >= 1`." });
  }

  if (result === "blocked") {
    if (typeof d.reason !== "string" || d.reason.trim() === "") {
      problems.push({ line: yaml.keyLines.reason ?? open + 2, message: "A `blocked` report requires a non-empty `reason`." });
    } else if (GUARD_ONLY_STOPS.includes(/** @type {ExecutionGuardStop} */ (d.reason)) && d.reason !== guard.stopped) {
      problems.push({ line: yaml.keyLines.reason ?? open + 2, message: `Reason \`${d.reason}\` can only be reported when the guard stopped with it.` });
    }
  } else if (d.reason !== undefined) {
    problems.push({ line: yaml.keyLines.reason ?? open + 2, message: "`reason` is only allowed when `result` is `blocked`." });
  }

  const { used, stopped } = guardOutcome(/** @type {ExecutionGuard} */ (/** @type {unknown} */ (guard)));
  if ((result === "passed" || result === "failed") && !stopped && used < 1) {
    problems.push({ message: "A `passed` or `failed` report requires at least one counted action." });
  }

  /** @type {Map<string, string>} */
  const sections = new Map();
  /** @type {string | null} */
  let currentLabel = null;
  for (let i = close + 1; i < lines.length; i++) {
    const lineText = lines[i];
    if (/^\s*(?:```|~~~)/.test(lineText) || /^#{1,6}(?:\s|$)/.test(lineText)) {
      problems.push({ line: i + 1, message: "Report prose after the `yaml` block must not contain headings or code fences." });
      continue;
    }
    const labelMatch = /^\*\*([A-Za-z]+)\.\*\*(?:\s+(.*))?$/.exec(lineText);
    if (labelMatch) {
      const labelName = labelMatch[1];
      if (!REPORT_ALLOWED_LABELS.has(labelName) || sections.has(labelName)) {
        problems.push({ line: i + 1, message: "Labels must be `Expected`, `Seen`, `Why`, or `Evidence`, at most once each." });
      } else {
        sections.set(labelName, labelMatch[2] ?? "");
        currentLabel = labelName;
      }
    } else if (/^\*\*[^*]+\.\*\*/.test(lineText)) {
      problems.push({ line: i + 1, message: "Labels must be `Expected`, `Seen`, `Why`, or `Evidence`, at most once each." });
    } else if (currentLabel) {
      sections.set(currentLabel, `${sections.get(currentLabel)}\n${lineText}`);
    } else if (lineText.trim() !== "") {
      problems.push({ line: i + 1, message: "Report prose must open with a label (`**Expected.**`, `**Seen.**`, `**Why.**`, or `**Evidence.**`)." });
    }
  }

  if (result === "failed") {
    if (!sections.get("Expected")?.trim()) problems.push({ line: close + 1, message: "A `failed` report requires non-empty `**Expected.**`." });
    if (!sections.get("Seen")?.trim()) problems.push({ line: close + 1, message: "A `failed` report requires non-empty `**Seen.**`." });
    if (sections.has("Why")) problems.push({ line: close + 1, message: "`failed` reports must not include `**Why.**`." });
  } else if (result === "blocked") {
    if (!sections.get("Why")?.trim()) problems.push({ line: close + 1, message: "A `blocked` report requires non-empty `**Why.**`." });
    if (sections.has("Expected") || sections.has("Seen")) {
      problems.push({ line: close + 1, message: "`blocked` reports must not include `**Expected.**` or `**Seen.**`." });
    }
  } else if (result === "passed") {
    if (sections.has("Expected") || sections.has("Why")) {
      problems.push({ line: close + 1, message: "`passed` reports must not include `**Expected.**` or `**Why.**`." });
    }
  }

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

/**
 * Atomically writes `content` to `<execDir>/tester.report.md` using `O_NOFOLLOW`, refusing symlinks.
 * @param {string} execDir
 * @param {string} content
 * @returns {{ ok: true, file: string } | { ok: false, message: string }}
 */
function writeReportAtomic(execDir, content) {
  const dest = join(execDir, REPORT_FILE);
  try {
    const st = lstatSync(dest);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, message: `${REPORT_FILE} must be a regular file.` };
    }
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== "ENOENT") throw err;
  }
  const temp = join(execDir, `.${REPORT_FILE}.${process.pid}.${randomUUID()}.tmp`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(temp, flags, 0o644);
  try {
    writeSync(fd, content, undefined, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, dest);
  } catch (err) {
    try { unlinkSync(temp); } catch {}
    throw err;
  }
  return { ok: true, file: dest };
}

/**
 * Executes `qa.mjs tester report <execution-id> --dir <run-dir> [--input <file>]`.
 * @param {TesterDeps} deps
 * @param {string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runReport(deps, [executionId], ctx) {
  if (!EXECUTION_ID_PATTERN.test(executionId)) {
    throw usageError(`\`${executionId}\` is not a valid Execution ID.`, { mode: "tester", action: "report" });
  }
  const dirRes = requireRunDir(deps, ctx, "report");
  if (!dirRes.ok) return dirRes.result;
  const { runDir } = dirRes;
  const execDir = executionDir(runDir, executionId);

  const inputOpt = typeof ctx.options.input === "string" && ctx.options.input.trim() !== ""
    ? resolve(ctx.cwd, ctx.options.input.trim())
    : undefined;
  if (inputOpt !== undefined && isDirectReportTarget(inputOpt, execDir)) {
    return refuse("report", {
      code: "report_invalid",
      execution_id: executionId,
      hint: `Draft \`--input\` path must not resolve directly to \`${REPORT_FILE}\`; write a separate draft file.`,
    });
  }

  /** @type {string} */
  let rawContent;
  try {
    rawContent = ctx.readInput();
  } catch (err) {
    if (isUsageError(err)) throw err;
    return refuse("report", {
      code: "report_invalid",
      execution_id: executionId,
      hint: "Could not read report input.",
    });
  }

  return deps.withExecutionLock(execDir, () => {
    /** @type {TesterGuard | null} */
    let guard;
    try {
      guard = deps.readGuard(execDir);
    } catch (err) {
      return mapThrownTesterError(err, "report");
    }
    if (!guard) {
      return refuse("report", {
        code: "execution_unknown",
        execution_id: executionId,
        hint: `Execution \`${executionId}\` is not open in \`${runDir}\`.`,
      });
    }

    const { knownSecrets, headerNames } = guardSecrets(/** @type {ExecutionGuard} */ (/** @type {unknown} */ (guard)));
    const cred = credentialIn(rawContent, knownSecrets);
    if (cred !== null || tokenIn(rawContent) !== null || URL_QUERY_CREDENTIAL.test(rawContent)) {
      return refuse("report", {
        code: "secret_detected",
        execution_id: executionId,
        hint: "Report content contains a credential or query-string secret; remove it before submitting.",
      });
    }

    const validated = validateTesterReportContent(rawContent, guard);
    if (!validated.ok) {
      return refuse("report", {
        code: "report_invalid",
        execution_id: executionId,
        problems: validated.problems,
        hint: validated.problems.map((p) => (p.line ? `line ${p.line}: ${p.message}` : p.message)).join(" "),
      });
    }

    const cleaned = stripUrlQueries(normalizeText(rawContent));
    const written = writeReportAtomic(execDir, cleaned);
    if (!written.ok) {
      return refuse("report", {
        code: "report_invalid",
        execution_id: executionId,
        hint: written.message,
      });
    }

    let closedAny = false;
    for (const sess of guard.sessions ?? []) {
      if (sess.kind === "browser" && sess.setup) {
        try {
          closeBrowserSession(execDir, sess.name, ctx.env, deps.platformContext ?? {}, knownSecrets, headerNames);
        } catch {
          // Best-effort browser session teardown on report submission.
        }
        sess.setup = false;
        closedAny = true;
      }
    }
    if (closedAny) {
      try {
        writeGuard(execDir, /** @type {ExecutionGuard} */ (/** @type {unknown} */ (guard)));
      } catch {
        // Best-effort guard persistence after session teardown.
      }
    }

    return {
      exit: 0,
      json: {
        mode: "tester",
        action: "report",
        ok: true,
        execution_id: executionId,
        report_path: written.file,
      },
    };
  });
}

/**
 * The `tester` mode for `qa.mjs` (`do`, `request`, `report`).
 * @param {TesterDeps} [deps]
 * @returns {V2Mode}
 */
export function testerMode(deps = TESTER_DEFAULT_DEPS) {
  return {
    usage: "tester <do <execution-id> <role> <command> [<arg>...] --dir <run-dir> | request <execution-id> <role> <METHOD> <url> [--query k=v]... [--header Name:value]... [--json <body>] [--auth absent|invalid|expired] --dir <run-dir> | report <execution-id> --dir <run-dir> [--input <file>]>",
    localOverlayPolicy: "skip",
    actions: {
      do: {
        usage: "tester do <execution-id> <role> <command> [<arg>...] --dir <run-dir>",
        options: { dir: "value" },
        tailOptions: ["dir", "root"],
        positionals: { min: 3, max: Infinity },
        run: (args, ctx) => runDo(deps, args, ctx),
      },
      request: {
        usage: "tester request <execution-id> <role> <METHOD> <url> [--query k=v]... [--header Name:value]... [--json <body>] [--auth absent|invalid|expired] --dir <run-dir>",
        options: { dir: "value", query: "values", header: "values", json: "value", auth: "value" },
        positionals: { min: 4, max: 4 },
        run: (args, ctx) => runRequest(deps, args, ctx),
      },
      report: {
        usage: "tester report <execution-id> --dir <run-dir> [--input <file>]",
        options: { dir: "value", input: "value", stdin: "flag" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runReport(deps, args, ctx),
      },
    },
  };
}
