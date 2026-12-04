// @ts-check
// Single-writer `audit` mode engine for `qa.mjs` (Wave 3a/3b): implements `init`, `check`, `digest`,
// `reconcile`, `settle`, `deferred`, and `view` over `.qa/audits/<TASK-ID>.md`, `.qa/audits/archive/`,
// and `.qa/features/*.md`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scrubText } from "../credentials.mjs";
import { LINE_BREAK } from "../dialect.mjs";
import { repositoryOf, resolveCommit, runGit } from "../git.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { isUsageError, usageError } from "./args.mjs";
import { computeAuditDigests } from "./audit-digest.mjs";
import { deriveOpenRisks, nextFindingId, normalizeTouchedCodePath, parseAudit, renderAudit } from "./audit-parse.mjs";
import {
  AUDIT_REFUSAL_CODES,
  FINDING_ID,
  FINDING_LABELS,
  implicatesMatchesCase,
  isAuditPath,
  isFindingPrefix,
  isValidFindingToken,
  isValidImplicateTarget,
  isValidTaskId,
  settledRuleId,
} from "./audit-schema.mjs";
import { collectUntouchedFragments, normalizeGraphChangeset } from "./feature.mjs";
import { byCodeUnit, lookup } from "./graph.mjs";
import { loadWorkingGraph } from "./graph-index.mjs";
import { writeHtmlSnapshot } from "./html-snapshot.mjs";
import { isValidHardenedId } from "./id-rules.mjs";
import { RULE_ID } from "./keys.mjs";
import { parseFile } from "./parse.mjs";
import { validateRuleWrites } from "./rule-check.mjs";
import { compareRules } from "./rule-compare.mjs";
import { fileKind } from "./schema.mjs";
import { renderAuditHtml } from "./view-html.mjs";
import { writeQaV2 } from "./write-qa.mjs";

export { AUDIT_REFUSAL_CODES };

/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { AuditDigestInputs, AuditDigestResult, DigestFailure } from "./audit-digest.mjs" */
/** @import { AuditDoc, AuditFinding } from "./audit-parse.mjs" */
/** @import { AuditRefusal, AuditStatus, FindingPrefix } from "./audit-schema.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */

/**
 * File-system and transactional writer dependencies for `auditMode`.
 * @typedef {{
 *   exists: (path: string) => boolean,
 *   readFile: (path: string, encoding: "utf8") => string,
 *   readdir: (path: string, options: { withFileTypes: true }) => Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>,
 *   writeQa: (input: { root: string, writes: readonly { path: string, content: string }[], deletes?: readonly string[] }) => { ok: true, written: string[], deleted: string[] } | { ok: false, refusal: AuditRefusal },
 * }} AuditFsDeps
 */

/**
 * Git metadata and digest dependencies for `auditMode`.
 * @typedef {{
 *   repositoryOf: (dir: string) => { top: string, prefix: string } | null,
 *   resolveCommit: (repoDir: string, ref: string) => string | null,
 *   computeAuditDigests: (repoDir: string | null | undefined, qaRoot: string | null | undefined, inputs?: AuditDigestInputs) => AuditDigestResult | DigestFailure,
 * }} AuditGitDeps
 */

/**
 * Secret loading and text scrubbing dependencies for `auditMode`.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} AuditScrubDeps
 */

/**
 * Snapshot writer dependency for `auditMode`.
 * @typedef {(input: { qaRoot: string, page: "audit" | "plan", key: string, scopeKey: string, html: string, env?: Record<string, string | undefined> }) => { ok: true, path: string } | { ok: false, refusal: AuditRefusal }} AuditSnapshotFn
 */

/**
 * Injectable dependencies for `auditMode` (kept shallow to stay well within type-depth limits).
 * @typedef {{
 *   fs: AuditFsDeps,
 *   git: AuditGitDeps,
 *   now: () => Date,
 *   scrub: AuditScrubDeps,
 *   snapshot: AuditSnapshotFn,
 * }} AuditDeps
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;

/** @type {AuditDeps} */
export const AUDIT_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
    readdir: readdirSync,
    writeQa: writeQaV2,
  },
  git: {
    repositoryOf,
    resolveCommit,
    computeAuditDigests,
  },
  now: () => new Date(),
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
  snapshot: writeHtmlSnapshot,
};

/**
 * Builds an exit-1 JSON refusal for `audit` mode.
 * @param {AuditRefusal} refusal
 * @returns {V2Result}
 */
function refuse(refusal) {
  return { exit: 1, json: { mode: "audit", ok: false, refusals: [refusal] } };
}

/**
 * Checks whether a value is a plain non-array object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks whether `s` contains line breaks or control characters.
 * @param {string} s
 * @returns {boolean}
 */
function hasControlOrBreak(s) {
  return LINE_BREAK.test(s) || CONTROL_CHARS.test(s);
}

/**
 * Reads and parses a `--input <file>` JSON object. Throws `usageError` when `required` and missing/empty.
 * @param {V2Context} ctx
 * @param {string} action
 * @param {boolean} required
 * @returns {{ ok: true, data: Record<string, unknown> | null } | { ok: false, refusal: AuditRefusal }}
 */
function readInputJson(ctx, action, required) {
  const rawOpt = ctx.options.input;
  if (rawOpt === undefined) {
    if (required) {
      throw usageError("`--input <file>` is required and must be a non-empty file path.", {
        mode: "audit",
        action,
      });
    }
    return { ok: true, data: null };
  }
  if (typeof rawOpt !== "string" || rawOpt.trim() === "") {
    throw usageError("`--input <file>` must be a non-empty file path.", { mode: "audit", action });
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(ctx.readInput());
  } catch (error) {
    if (isUsageError(error)) throw error;
    return { ok: false, refusal: { code: "invalid_input", hint: "`--input` file must contain valid JSON." } };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, refusal: { code: "invalid_input", hint: "`--input` JSON must be an object." } };
  }
  return { ok: true, data: parsed };
}

/**
 * Reads and parses `.qa/audits/<TASK-ID>.md`, validating `taskId` and `doc.task_id`.
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {{ ok: true, doc: AuditDoc, relPath: string } | { ok: false, refusal: AuditRefusal }}
 */
function loadAuditDoc(deps, root, taskId) {
  if (!isValidTaskId(taskId)) {
    return {
      ok: false,
      refusal: { code: "invalid_task_id", task_id: taskId, hint: `Invalid task ID \`${taskId}\`.` },
    };
  }
  const relPath = `audits/${taskId}.md`;
  const absPath = join(root, "audits", `${taskId}.md`);
  if (!deps.fs.exists(absPath)) {
    return {
      ok: false,
      refusal: { code: "audit_not_found", task_id: taskId, path: relPath, hint: `No audit file at \`.qa/${relPath}\`.` },
    };
  }
  /** @type {string} */
  let text;
  try {
    text = deps.fs.readFile(absPath, "utf8");
  } catch {
    return {
      ok: false,
      refusal: { code: "audit_not_found", task_id: taskId, path: relPath, hint: `Cannot read \`.qa/${relPath}\`.` },
    };
  }
  const parsed = parseAudit(text);
  if (!parsed.ok) return { ok: false, refusal: { ...parsed.refusal, path: relPath } };
  if (parsed.doc.task_id !== taskId) {
    return {
      ok: false,
      refusal: {
        code: "audit_invalid_frontmatter",
        field: "task_id",
        expected: taskId,
        actual: parsed.doc.task_id,
        path: relPath,
        hint: `Audit \`task_id\` (\`${parsed.doc.task_id}\`) does not match \`${taskId}\`.`,
      },
    };
  }
  return { ok: true, doc: parsed.doc, relPath };
}

/**
 * Validates an optional string-or-null field.
 * @param {unknown} value
 * @param {string} field
 * @returns {{ ok: true, value: string | null } | { ok: false, refusal: AuditRefusal }}
 */
function parseNullableString(value, field) {
  if (value === null) return { ok: true, value: null };
  if (typeof value === "string" && value.length > 0 && !hasControlOrBreak(value)) {
    return { ok: true, value };
  }
  return {
    ok: false,
    refusal: { code: "invalid_input", field, hint: `\`${field}\` must be a non-empty single-line string or \`null\`.` },
  };
}

/**
 * Validates a list of non-empty single-line strings.
 * @param {unknown} value
 * @param {string} field
 * @returns {{ ok: true, items: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function parseStringArray(value, field) {
  if (!Array.isArray(value)) {
    return { ok: false, refusal: { code: "invalid_input", field, hint: `\`${field}\` must be an array of non-empty strings.` } };
  }
  /** @type {string[]} */
  const items = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "" || hasControlOrBreak(item)) {
      return {
        ok: false,
        refusal: { code: "invalid_input", field, hint: `Each entry in \`${field}\` must be a non-empty single-line string.` },
      };
    }
    items.push(item.trim());
  }
  return { ok: true, items };
}

/**
 * Deduplicates strings while preserving insertion order.
 * @param {readonly string[]} items
 * @returns {string[]}
 */
function uniqueOrder(items) {
  return [...new Set(items)];
}

/**
 * Resolves `HEAD` commit SHA when `root` is inside a git repository, or `null` otherwise.
 * @param {AuditDeps} deps
 * @param {string} root
 * @returns {string | null}
 */
function currentHeadSha(deps, root) {
  const repo = deps.git.repositoryOf(root);
  if (!repo) return null;
  return deps.git.resolveCommit(repo.top, "HEAD");
}

/**
 * Safely lists entries of `dirPath`, returning `[]` when missing or unreadable.
 * @param {AuditDeps} deps
 * @param {string} dirPath
 * @returns {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>}
 */
function safeReaddir(deps, dirPath) {
  if (!deps.fs.exists(dirPath)) return [];
  try {
    return deps.fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Scans `.qa/audits/*.md` case-insensitively for a matching `<TASK-ID>.md` filename (metadata-only).
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {string | null}
 */
function findActiveAuditFile(deps, root, taskId) {
  const target = `${taskId.toLowerCase()}.md`;
  const auditsDir = join(root, "audits");
  const entries = safeReaddir(deps, auditsDir)
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
    .sort((a, b) => byCodeUnit(a.name, b.name));
  for (const entry of entries) {
    if (entry.name.toLowerCase() === target) return entry.name;
  }
  const exact = join(auditsDir, `${taskId}.md`);
  return deps.fs.exists(exact) ? `${taskId}.md` : null;
}

/**
 * Scans `.qa/audits/archive/<release-id>/<TASK-ID>.md` filenames case-insensitively
 * (metadata-only, sorted by release ID).
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {Array<{ releaseId: string, fileName: string, relPath: string, absPath: string }>}
 */
function findArchivedAuditMatches(deps, root, taskId) {
  const archiveDir = join(root, "audits", "archive");
  const target = `${taskId.toLowerCase()}.md`;
  const releaseDirs = safeReaddir(deps, archiveDir)
    .filter((e) => e.isDirectory())
    .sort((a, b) => byCodeUnit(a.name, b.name));

  /** @type {Array<{ releaseId: string, fileName: string, relPath: string, absPath: string }>} */
  const matches = [];
  for (const relDir of releaseDirs) {
    const releasePath = join(archiveDir, relDir.name);
    const files = safeReaddir(deps, releasePath)
      .filter((e) => e.isFile() && e.name.toLowerCase() !== "plan.md")
      .sort((a, b) => byCodeUnit(a.name, b.name));
    for (const file of files) {
      if (file.name.toLowerCase() === target) {
        matches.push({
          releaseId: relDir.name,
          fileName: file.name,
          relPath: `audits/archive/${relDir.name}/${file.name}`,
          absPath: join(releasePath, file.name),
        });
      }
    }
  }
  return matches;
}

/**
 * Normalizes `code_touched` entries via `normalizeTouchedCodePath` and deduplicates preserving order.
 * @param {readonly string[]} items
 * @returns {{ ok: true, items: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function normalizeCodeTouchedList(items) {
  /** @type {string[]} */
  const normalized = [];
  for (const item of items) {
    const clean = normalizeTouchedCodePath(item);
    if (clean.length === 0) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "code_touched",
          hint: "Each `code_touched` entry must remain a non-empty path after normalization.",
        },
      };
    }
    normalized.push(clean);
  }
  return { ok: true, items: uniqueOrder(normalized) };
}

/**
 * Executes `qa.mjs audit init <task-id> [--input <file>]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runInit(deps, [taskId], ctx) {
  if (!isValidTaskId(taskId)) {
    return refuse({ code: "invalid_task_id", task_id: taskId, hint: `Invalid task ID \`${taskId}\`.` });
  }
  const activeMatch = findActiveAuditFile(deps, ctx.root, taskId);
  if (activeMatch !== null) {
    const activeRel = `audits/${activeMatch}`;
    return refuse({
      code: "audit_exists",
      task_id: taskId,
      path: activeRel,
      hint: `Audit file \`.qa/${activeRel}\` already exists.`,
    });
  }
  const archivedMatches = findArchivedAuditMatches(deps, ctx.root, taskId);
  if (archivedMatches.length > 0) {
    const first = archivedMatches[0];
    return refuse({
      code: "audit_already_archived",
      task_id: taskId,
      release_id: first.releaseId,
      path: first.relPath,
      suggested_task_id: `${taskId}-r2`,
      hint: `Audit \`${taskId}\` is already archived at \`.qa/${first.relPath}\`; initialize a reopened task as \`${taskId}-r2\`.`,
    });
  }
  const relPath = `audits/${taskId}.md`;

  const inputRes = readInputJson(ctx, "init", false);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = inputRes.data ?? {};

  /** @type {string | null} */
  let headSha = currentHeadSha(deps, ctx.root);
  if (Object.hasOwn(input, "head_sha") && input.head_sha !== undefined) {
    const res = parseNullableString(input.head_sha, "head_sha");
    if (!res.ok) return refuse(res.refusal);
    headSha = res.value;
  }

  /** @type {string | null} */
  let ticketUpdatedAt = null;
  if (Object.hasOwn(input, "ticket_updated_at") && input.ticket_updated_at !== undefined) {
    const res = parseNullableString(input.ticket_updated_at, "ticket_updated_at");
    if (!res.ok) return refuse(res.refusal);
    ticketUpdatedAt = res.value;
  }

  /** @type {string[]} */
  let featuresTouched = [];
  if (input.features_touched !== undefined) {
    const res = parseStringArray(input.features_touched, "features_touched");
    if (!res.ok) return refuse(res.refusal);
    featuresTouched = uniqueOrder(res.items);
  }

  /** @type {string[]} */
  let rulesTouched = [];
  if (input.rules_touched !== undefined) {
    const res = parseStringArray(input.rules_touched, "rules_touched");
    if (!res.ok) return refuse(res.refusal);
    rulesTouched = uniqueOrder(res.items);
  }

  /** @type {string[]} */
  let codeTouched = [];
  if (input.code_touched !== undefined) {
    const res = parseStringArray(input.code_touched, "code_touched");
    if (!res.ok) return refuse(res.refusal);
    const normRes = normalizeCodeTouchedList(res.items);
    if (!normRes.ok) return refuse(normRes.refusal);
    codeTouched = normRes.items;
  }

  /** @type {string[]} */
  let decisions = [];
  if (input.decisions !== undefined) {
    const res = parseStringArray(input.decisions, "decisions");
    if (!res.ok) return refuse(res.refusal);
    decisions = res.items;
  }

  const rendered = renderAudit({
    task_id: taskId,
    status: "open",
    head_sha: headSha,
    ticket_updated_at: ticketUpdatedAt,
    features_touched: featuresTouched,
    rules_touched: rulesTouched,
    code_touched: codeTouched,
    input_digests: [],
    findings: [],
    observed_facts: [],
    decisions,
  });
  if (!rendered.ok) return refuse(rendered.refusal);

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text }],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: taskId,
      path: relPath,
      status: "open",
      head_sha: headSha,
      ticket_updated_at: ticketUpdatedAt,
      features_touched: featuresTouched,
      rules_touched: rulesTouched,
      code_touched: codeTouched,
      input_digests: [],
      open_risks: { total: 0, C: 0, G: 0, W: 0, Q: 0 },
    },
  };
}

/**
 * Executes `qa.mjs audit check <task-id>`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runCheck(deps, [taskId], ctx) {
  const loaded = loadAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  const working = loadWorkingGraph(ctx.root, deps.fs);
  if ("refusal" in working) return refuse(working.refusal);

  /** @type {string[]} */
  const missingRules = [];
  for (const f of doc.findings) {
    const ruleId = settledRuleId(f.status);
    if (!ruleId) continue;
    const node = lookup(working.graph, ruleId);
    if (!node || node.kind !== "rule") {
      missingRules.push(ruleId);
    }
  }
  if (missingRules.length > 0) {
    return refuse({
      code: "settlement_rule_missing",
      task_id: doc.task_id,
      rule_id: missingRules[0],
      missing_rules: uniqueOrder(missingRules),
      hint: `Settled Rule \`${missingRules[0]}\` does not exist in the working graph.`,
    });
  }

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      path: relPath,
      status: doc.status,
      head_sha: doc.head_sha,
      ticket_updated_at: doc.ticket_updated_at,
      features_touched: doc.features_touched,
      rules_touched: doc.rules_touched,
      code_touched: doc.code_touched,
      input_digests: doc.input_digests,
      open_risks: doc.open_risks,
      findings: doc.findings,
      observed_facts: doc.observed_facts,
      decisions: doc.decisions,
    },
  };
}

/**
 * Executes `qa.mjs audit digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDigest(deps, [taskId], ctx) {
  const loaded = loadAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc } = loaded;

  const inputRes = readInputJson(ctx, "digest", false);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = inputRes.data ?? {};

  const repo = deps.git.repositoryOf(ctx.root);
  const base = typeof ctx.options.base === "string" ? ctx.options.base : undefined;
  const head = typeof ctx.options.head === "string" ? ctx.options.head : undefined;
  const committedOnly = ctx.options["committed-only"] === true;

  const digestRes = deps.git.computeAuditDigests(repo?.top ?? null, ctx.root, {
    base,
    head,
    committedOnly,
    prompt: /** @type {string | undefined} */ (input.prompt),
    tracker: /** @type {{ id: string, payload: unknown } | undefined} */ (input.tracker),
    inspected_files: /** @type {readonly string[] | undefined} */ (input.inspected_files),
    stored_digests: doc.input_digests,
  });
  if (!digestRes.ok) return refuse(digestRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      status: doc.status,
      digests: digestRes.digests,
      entries: digestRes.entries,
      changed_keys: digestRes.changed_keys,
      unchanged_keys: digestRes.unchanged_keys,
      merge_base: digestRes.merge_base,
      scope_key: digestRes.scope_key,
      scope_banner: digestRes.scope_banner,
      head_sha: digestRes.head_sha,
      scope_mode: digestRes.mode,
    },
  };
}

/**
 * Parses stored `"<kind>:<id>=<digest>"` entries into a lookup Map.
 * @param {readonly string[]} entries
 * @returns {Map<string, string>}
 */
function parseDigestMap(entries) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq > 0 && eq < entry.length - 1) {
      map.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
  }
  return map;
}

/**
 * Applies `{ mode: "union" | "replace", items: string[] }` onto an existing list.
 * @param {readonly string[]} existing
 * @param {unknown} patch
 * @param {string} field
 * @returns {{ ok: true, items: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function applyTouchedList(existing, patch, field) {
  if (patch === undefined) return { ok: true, items: [...existing] };
  if (!isPlainObject(patch)) {
    return {
      ok: false,
      refusal: { code: "invalid_input", field, hint: `\`${field}\` must be \`{ mode?: "union" | "replace", items: string[] }\`.` },
    };
  }
  const mode = patch.mode === undefined ? "union" : patch.mode;
  if (mode !== "union" && mode !== "replace") {
    return {
      ok: false,
      refusal: { code: "invalid_input", field, hint: `\`${field}.mode\` must be "union" or "replace".` },
    };
  }
  const parsed = parseStringArray(patch.items, `${field}.items`);
  if (!parsed.ok) return parsed;
  if (mode === "replace") return { ok: true, items: uniqueOrder(parsed.items) };
  return { ok: true, items: uniqueOrder([...existing, ...parsed.items]) };
}

/**
 * Scrubs `observed_facts` using `loadKnownSecrets` and `scrubText`.
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {readonly string[]} rawFacts
 * @returns {{ ok: true, facts: string[] } | { ok: false, refusal: AuditRefusal }}
 */
function scrubObservedFacts(deps, root, rawFacts) {
  /** @type {{ entries: KnownSecretInput[], headerNames: string[] }} */
  let bundle = { entries: [], headerNames: [] };
  try {
    bundle = deps.scrub.loadKnownSecrets(root);
  } catch {
    // Fall back to baseline 7-pattern and auth-header scrubbing if secrets cannot be loaded.
  }

  /** @type {string[]} */
  const facts = [];
  for (const raw of rawFacts) {
    const scrubbed = deps.scrub.scrubText(raw, bundle.entries, bundle.headerNames).trim();
    if (scrubbed.length === 0 || hasControlOrBreak(scrubbed)) {
      return {
        ok: false,
        refusal: {
          code: "invalid_input",
          field: "observed_facts",
          hint: "Each `observed_facts` entry must be a non-empty single-line string after scrubbing.",
        },
      };
    }
    facts.push(scrubbed);
  }
  return { ok: true, facts };
}

/**
 * Validates and merges `upsert_findings` into an existing `AuditFinding[]` list.
 * @param {readonly AuditFinding[]} existingFindings
 * @param {unknown} rawUpserts
 * @returns {{ ok: true, findings: AuditFinding[], added: string[], updated: string[], hasNewPromoteToRule: boolean } | { ok: false, refusal: AuditRefusal }}
 */
function mergeFindings(existingFindings, rawUpserts) {
  /** @type {AuditFinding[]} */
  const findings = existingFindings.map((f) => ({ ...f, implicates: [...f.implicates] }));
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const updated = [];
  let hasNewPromoteToRule = false;

  if (rawUpserts === undefined) {
    return { ok: true, findings, added, updated, hasNewPromoteToRule };
  }
  if (!Array.isArray(rawUpserts)) {
    return { ok: false, refusal: { code: "invalid_input", field: "upsert_findings", hint: "`upsert_findings` must be an array." } };
  }

  for (const entry of rawUpserts) {
    if (!isPlainObject(entry)) {
      return { ok: false, refusal: { code: "invalid_input", field: "upsert_findings", hint: "Each `upsert_findings` entry must be an object." } };
    }
    if (typeof entry.status !== "string" || entry.status === "") {
      return { ok: false, refusal: { code: "audit_invalid_token", hint: "Each finding must have a non-empty string `status`." } };
    }
    if (entry.body !== undefined && typeof entry.body !== "string") {
      return { ok: false, refusal: { code: "audit_invalid_finding", hint: "Finding `body` must be a string." } };
    }

    if (entry.id !== undefined) {
      if (typeof entry.id !== "string" || !FINDING_ID.test(entry.id)) {
        return { ok: false, refusal: { code: "audit_invalid_finding", id: entry.id, hint: `Invalid finding ID \`${String(entry.id)}\`.` } };
      }
      const existing = findings.find((f) => f.id === entry.id);
      if (!existing) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_finding",
            id: entry.id,
            hint: `Finding \`${entry.id}\` does not exist; omit \`id\` and supply \`prefix\` to allocate a new finding.`,
          },
        };
      }
      if (entry.prefix !== undefined && entry.prefix !== existing.prefix) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_finding",
            id: entry.id,
            hint: `Finding prefix \`${String(entry.prefix)}\` disagrees with \`${entry.id}\`.`,
          },
        };
      }
      if (!isValidFindingToken(existing.prefix, entry.status)) {
        return {
          ok: false,
          refusal: {
            code: "audit_invalid_token",
            id: existing.id,
            prefix: existing.prefix,
            token: entry.status,
            hint: `Status token \`[${entry.status}]\` is not allowed on \`${existing.id}\`.`,
          },
        };
      }

      const nextSummary = entry.summary === undefined ? existing.summary : entry.summary;
      if (typeof nextSummary !== "string" || nextSummary.trim() === "" || hasControlOrBreak(nextSummary)) {
        return {
          ok: false,
          refusal: { code: "audit_invalid_finding", id: existing.id, hint: `Finding \`${existing.id}\` summary must be a non-empty single line.` },
        };
      }

      const implicatesRes = validateImplicatesInput(entry.implicates, existing.prefix, existing.id);
      if (!implicatesRes.ok) return implicatesRes;

      if (existing.prefix === "W" && entry.status === "resolved:promote-to-rule" && existing.status !== "resolved:promote-to-rule") {
        hasNewPromoteToRule = true;
      }

      existing.status = entry.status;
      existing.summary = nextSummary.trim();
      if (implicatesRes.implicates !== undefined) existing.implicates = implicatesRes.implicates;
      if (entry.body !== undefined) existing.body = entry.body;
      updated.push(existing.id);
      continue;
    }

    if (!isFindingPrefix(entry.prefix)) {
      return {
        ok: false,
        refusal: { code: "audit_invalid_finding", hint: "New findings without `id` must specify `prefix` (`C`, `G`, `W`, or `Q`)." },
      };
    }
    const prefix = /** @type {FindingPrefix} */ (entry.prefix);
    if (!isValidFindingToken(prefix, entry.status)) {
      return {
        ok: false,
        refusal: {
          code: "audit_invalid_token",
          prefix,
          token: entry.status,
          hint: `Status token \`[${entry.status}]\` is not allowed on \`${prefix}-xx\`.`,
        },
      };
    }
    if (typeof entry.summary !== "string" || entry.summary.trim() === "" || hasControlOrBreak(entry.summary)) {
      return {
        ok: false,
        refusal: { code: "audit_invalid_finding", hint: "New finding `summary` must be a non-empty single-line string." },
      };
    }

    const newId = nextFindingId(findings, prefix);
    const num = Number(newId.slice(2));
    const implicatesRes = validateImplicatesInput(entry.implicates, prefix, newId);
    if (!implicatesRes.ok) return implicatesRes;

    if (prefix === "W" && entry.status === "resolved:promote-to-rule") {
      hasNewPromoteToRule = true;
    }

    findings.push({
      id: newId,
      prefix,
      number: num,
      label: FINDING_LABELS[prefix],
      status: entry.status,
      summary: entry.summary.trim(),
      implicates: implicatesRes.implicates ?? [],
      body: entry.body ?? "",
      line: 0,
    });
    added.push(newId);
  }

  return { ok: true, findings, added, updated, hasNewPromoteToRule };
}

/**
 * Validates `implicates` supplied on an `upsert_findings` item.
 * @param {unknown} rawImplicates
 * @param {FindingPrefix} prefix
 * @param {string} id
 * @returns {{ ok: true, implicates: string[] | undefined } | { ok: false, refusal: AuditRefusal }}
 */
function validateImplicatesInput(rawImplicates, prefix, id) {
  if (rawImplicates === undefined) return { ok: true, implicates: undefined };
  if (prefix !== "C") {
    return {
      ok: false,
      refusal: {
        code: "audit_invalid_finding",
        id,
        hint: `\`implicates\` is only allowed on \`C-xx\` findings, not \`${id}\`.`,
      },
    };
  }
  if (!Array.isArray(rawImplicates)) {
    return {
      ok: false,
      refusal: { code: "audit_invalid_finding", id, hint: `\`implicates\` must be an array on \`${id}\`.` },
    };
  }
  /** @type {string[]} */
  const targets = [];
  for (const target of rawImplicates) {
    if (!isValidImplicateTarget(target)) {
      return {
        ok: false,
        refusal: { code: "audit_invalid_finding", id, target, hint: `Malformed \`implicates\` target \`${String(target)}\` on \`${id}\`.` },
      };
    }
    targets.push(target);
  }
  return { ok: true, implicates: uniqueOrder(targets) };
}

/**
 * Computes the next lifecycle status on `audit reconcile`.
 * @param {AuditStatus} currentStatus
 * @param {number} openTotal
 * @param {boolean} hasNewPromoteToRule
 * @param {string | undefined} deltaKind
 * @param {number} changedCount
 * @returns {AuditStatus}
 */
function nextReconcileStatus(currentStatus, openTotal, hasNewPromoteToRule, deltaKind, changedCount) {
  if (openTotal > 0) return "open";
  if (currentStatus === "settled") {
    if (hasNewPromoteToRule || deltaKind === "behavioral" || (changedCount > 0 && deltaKind === undefined)) {
      return "clean";
    }
    return "settled";
  }
  return "clean";
}

/**
 * Executes `qa.mjs audit reconcile <task-id> --input <file>`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
/**
 * Loads an active audit doc for mutation (`reconcile`/`settle`), refusing active or archived
 * archive records with `audit_archived_immutable`.
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @returns {{ ok: true, doc: AuditDoc, relPath: string } | { ok: false, refusal: AuditRefusal }}
 */
function loadMutableAuditDoc(deps, root, taskId) {
  const loaded = loadAuditDoc(deps, root, taskId);
  if (loaded.ok) return loaded;
  if (loaded.refusal.code === "audit_not_found") {
    const archivedMatches = findArchivedAuditMatches(deps, root, taskId);
    if (archivedMatches.length > 0) {
      const first = archivedMatches[0];
      return {
        ok: false,
        refusal: {
          code: "audit_archived_immutable",
          task_id: taskId,
          release_id: first.releaseId,
          path: first.relPath,
          hint: `Audit \`${taskId}\` is archived at \`.qa/${first.relPath}\` and is immutable.`,
        },
      };
    }
  }
  return loaded;
}

/**
 * Executes `qa.mjs audit reconcile <task-id> --input <file>`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runReconcile(deps, [taskId], ctx) {
  const inputRes = readInputJson(ctx, "reconcile", true);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = /** @type {Record<string, unknown>} */ (inputRes.data);

  const loaded = loadMutableAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  let headSha = doc.head_sha;
  if (Object.hasOwn(input, "head_sha") && input.head_sha !== undefined) {
    const res = parseNullableString(input.head_sha, "head_sha");
    if (!res.ok) return refuse(res.refusal);
    headSha = res.value;
  }

  let ticketUpdatedAt = doc.ticket_updated_at;
  if (Object.hasOwn(input, "ticket_updated_at") && input.ticket_updated_at !== undefined) {
    const res = parseNullableString(input.ticket_updated_at, "ticket_updated_at");
    if (!res.ok) return refuse(res.refusal);
    ticketUpdatedAt = res.value;
  }

  /** @type {"behavioral" | "non_behavioral" | undefined} */
  let deltaKind;
  if (input.delta_kind !== undefined) {
    if (input.delta_kind !== "behavioral" && input.delta_kind !== "non_behavioral") {
      return refuse({ code: "invalid_input", field: "delta_kind", hint: "`delta_kind` must be `\"behavioral\"` or `\"non_behavioral\"`." });
    }
    deltaKind = input.delta_kind;
  }

  const featuresRes = applyTouchedList(doc.features_touched, input.features_touched, "features_touched");
  if (!featuresRes.ok) return refuse(featuresRes.refusal);
  const rulesRes = applyTouchedList(doc.rules_touched, input.rules_touched, "rules_touched");
  if (!rulesRes.ok) return refuse(rulesRes.refusal);
  const codePatchRes = applyTouchedList(doc.code_touched.map(normalizeTouchedCodePath).filter(Boolean), input.code_touched, "code_touched");
  if (!codePatchRes.ok) return refuse(codePatchRes.refusal);
  const codeRes = normalizeCodeTouchedList(codePatchRes.items);
  if (!codeRes.ok) return refuse(codeRes.refusal);

  const prevDigestMap = parseDigestMap(doc.input_digests);
  const mergedDigestMap = new Map(prevDigestMap);
  /** @type {string[]} */
  const changedKeys = [];
  /** @type {string[]} */
  const unchangedKeys = [];
  if (input.input_digests !== undefined) {
    if (!isPlainObject(input.input_digests)) {
      return refuse({ code: "invalid_input", field: "input_digests", hint: "`input_digests` must be an object mapping `<kind>:<id>` to digest strings." });
    }
    for (const key of Object.keys(input.input_digests).sort(byCodeUnit)) {
      const value = input.input_digests[key];
      if (key.trim() === "" || key.includes("=") || hasControlOrBreak(key)) {
        return refuse({ code: "invalid_input", field: "input_digests", hint: `Invalid digest key \`${key}\`.` });
      }
      if (typeof value !== "string" || value.trim() === "" || hasControlOrBreak(value)) {
        return refuse({ code: "invalid_input", field: "input_digests", hint: `Digest value for \`${key}\` must be a non-empty single-line string.` });
      }
      if (prevDigestMap.get(key) === value) unchangedKeys.push(key);
      else changedKeys.push(key);
      mergedDigestMap.set(key, value);
    }
  }
  const nextDigests = [...mergedDigestMap.entries()]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([k, v]) => `${k}=${v}`);

  const findingsRes = mergeFindings(doc.findings, input.upsert_findings);
  if (!findingsRes.ok) return refuse(findingsRes.refusal);

  let nextObservedFacts = [...doc.observed_facts];
  if (input.observed_facts !== undefined) {
    if (!Array.isArray(input.observed_facts) || !input.observed_facts.every((item) => typeof item === "string")) {
      return refuse({ code: "invalid_input", field: "observed_facts", hint: "`observed_facts` must be an array of strings." });
    }
    const scrubbed = scrubObservedFacts(deps, ctx.root, input.observed_facts);
    if (!scrubbed.ok) return refuse(scrubbed.refusal);
    nextObservedFacts = [...nextObservedFacts, ...scrubbed.facts];
  }

  let nextDecisions = [...doc.decisions];
  if (input.decisions !== undefined) {
    const decRes = parseStringArray(input.decisions, "decisions");
    if (!decRes.ok) return refuse(decRes.refusal);
    nextDecisions = [...nextDecisions, ...decRes.items];
  }

  const nextOpenRisks = deriveOpenRisks(findingsRes.findings);
  const nextStatus = nextReconcileStatus(
    doc.status,
    nextOpenRisks.total,
    findingsRes.hasNewPromoteToRule,
    deltaKind,
    changedKeys.length,
  );

  const rendered = renderAudit({
    task_id: doc.task_id,
    status: nextStatus,
    head_sha: headSha,
    ticket_updated_at: ticketUpdatedAt,
    features_touched: featuresRes.items,
    rules_touched: rulesRes.items,
    code_touched: codeRes.items,
    input_digests: nextDigests,
    findings: findingsRes.findings,
    observed_facts: nextObservedFacts,
    decisions: nextDecisions,
  });
  if (!rendered.ok) return refuse(rendered.refusal);

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [{ path: relPath, content: rendered.text }],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      path: relPath,
      previous_status: doc.status,
      status: nextStatus,
      open_risks: nextOpenRisks,
      changed_keys: changedKeys,
      unchanged_keys: unchangedKeys,
      delta_kind: deltaKind ?? (changedKeys.length > 0 && doc.status === "settled" ? "behavioral" : null),
      added_findings: findingsRes.added,
      updated_findings: findingsRes.updated,
    },
  };
}

/**
 * Validates `{ finding_id, rule_id }` entries in `audit settle --input`.
 * @param {readonly AuditFinding[]} findings
 * @param {unknown} rawSettlements
 * @returns {{ ok: true, settlements: Array<{ finding_id: string, rule_id: string }> } | { ok: false, refusal: AuditRefusal }}
 */
function validateSettlements(findings, rawSettlements) {
  if (!Array.isArray(rawSettlements)) {
    return { ok: false, refusal: { code: "invalid_input", field: "settlements", hint: "`settlements` must be an array of `{ finding_id, rule_id }`." } };
  }
  /** @type {Map<string, AuditFinding>} */
  const byId = new Map();
  for (const f of findings) byId.set(f.id, f);
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Array<{ finding_id: string, rule_id: string }>} */
  const settlements = [];

  for (const item of rawSettlements) {
    if (!isPlainObject(item) || typeof item.finding_id !== "string" || typeof item.rule_id !== "string") {
      return {
        ok: false,
        refusal: { code: "invalid_input", field: "settlements", hint: "Each settlement must provide string `finding_id` and `rule_id`." },
      };
    }
    const { finding_id, rule_id } = item;
    if (!RULE_ID.test(rule_id)) {
      return {
        ok: false,
        refusal: {
          code: "settlement_invalid_finding",
          finding_id,
          rule_id,
          hint: `Settlement target \`${rule_id}\` must match \`rule_<8>\`.`,
        },
      };
    }
    const finding = byId.get(finding_id);
    if (!finding) {
      return {
        ok: false,
        refusal: { code: "settlement_invalid_finding", finding_id, hint: `Finding \`${finding_id}\` does not exist in this audit.` },
      };
    }
    if (seen.has(finding_id)) {
      return {
        ok: false,
        refusal: { code: "settlement_invalid_finding", finding_id, hint: `Duplicate settlement entry for \`${finding_id}\`.` },
      };
    }
    seen.add(finding_id);

    const existingSettled = settledRuleId(finding.status);
    if (existingSettled !== null) {
      if (existingSettled !== rule_id) {
        return {
          ok: false,
          refusal: {
            code: "settlement_invalid_finding",
            finding_id,
            rule_id,
            existing_rule_id: existingSettled,
            hint: `Finding \`${finding_id}\` is already settled as \`${existingSettled}\`, not \`${rule_id}\`.`,
          },
        };
      }
      settlements.push({ finding_id, rule_id });
      continue;
    }

    if (finding.prefix === "W") {
      if (finding.status !== "resolved:promote-to-rule") {
        return {
          ok: false,
          refusal: {
            code: "settlement_invalid_finding",
            finding_id,
            status: finding.status,
            hint: `\`${finding_id}\` has status \`[${finding.status}]\`; only \`[resolved:promote-to-rule]\` \`W-xx\` findings can promote into Rules.`,
          },
        };
      }
    } else if (finding.status !== "resolved") {
      return {
        ok: false,
        refusal: {
          code: "settlement_invalid_finding",
          finding_id,
          status: finding.status,
          hint: `Finding \`${finding_id}\` must have status \`[resolved]\` before settling (found \`[${finding.status}]\`).`,
        },
      };
    }

    settlements.push({ finding_id, rule_id });
  }

  return { ok: true, settlements };
}

/**
 * Checks `[open]` `C-xx` conflict `implicates` guards across both Feature `writes` and `settlements`.
 * Reuses `implicatesMatchesCase` and fails closed whenever any `[open]` `C-xx` omits `implicates`.
 * @param {readonly AuditFinding[]} findings
 * @param {readonly { path: string, content: string }[]} writes
 * @param {readonly { finding_id: string, rule_id: string }[]} settlements
 * @param {import("./graph.mjs").Graph} beforeGraph
 * @param {import("./graph.mjs").Graph} afterGraph
 * @returns {AuditRefusal | null}
 */
function findBlockingConflict(findings, writes, settlements, beforeGraph, afterGraph) {
  const openConflicts = findings.filter((f) => f.prefix === "C" && f.status === "open");
  if (openConflicts.length === 0) return null;

  const unscoped = openConflicts.find((c) => c.implicates.length === 0);
  if (unscoped) {
    if (writes.length > 0 || settlements.length > 0) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: unscoped.id,
        reason: "unscoped_open_conflict",
        hint: `Open conflict \`${unscoped.id}\` has no \`Implicates:\` targets and blocks all Feature writes and Rule settlements until resolved or scoped.`,
      };
    }
    return null;
  }

  for (const w of writes) {
    const fk = fileKind(w.path);
    if (!fk) continue;
    const match = openConflicts.find((c) => implicatesMatchesCase(c, fk.feature, [], []));
    if (match) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: match.id,
        target: `feature:${fk.feature}`,
        path: w.path,
        hint: `Open conflict \`${match.id}\` implicates \`feature:${fk.feature}\` and blocks writing \`${w.path}\`.`,
      };
    }
  }

  for (const changed of compareRules(beforeGraph, afterGraph)) {
    const features = [changed.feature.base, changed.feature.target].filter((f) => typeof f === "string");
    const match = openConflicts.find((c) => implicatesMatchesCase(c, "", [changed.id], features));
    if (!match) continue;
    if (implicatesMatchesCase(match, "", [changed.id], [])) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: match.id,
        target: changed.id,
        hint: `Open conflict \`${match.id}\` implicates \`${changed.id}\` and blocks modifying or removing it.`,
      };
    }
    const feature = features.find((f) => implicatesMatchesCase(match, f, [], [])) ?? features[0];
    return {
      code: "conflict_blocks_settlement",
      conflict_id: match.id,
      target: `feature:${feature}`,
      rule_id: changed.id,
      hint: `Open conflict \`${match.id}\` implicates \`feature:${feature}\`.`,
    };
  }

  for (const s of settlements) {
    const ruleNode = lookup(afterGraph, s.rule_id);
    const ruleFeatures = ruleNode ? [ruleNode.feature] : [];
    const match = openConflicts.find((c) => implicatesMatchesCase(c, "", [s.rule_id], ruleFeatures));
    if (!match) continue;
    if (implicatesMatchesCase(match, "", [s.rule_id], [])) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: match.id,
        finding_id: s.finding_id,
        target: s.rule_id,
        hint: `Open conflict \`${match.id}\` implicates \`${s.rule_id}\` and blocks settling \`${s.finding_id}\`.`,
      };
    }
    if (ruleNode) {
      return {
        code: "conflict_blocks_settlement",
        conflict_id: match.id,
        finding_id: s.finding_id,
        target: `feature:${ruleNode.feature}`,
        rule_id: s.rule_id,
        hint: `Open conflict \`${match.id}\` implicates \`feature:${ruleNode.feature}\` and blocks settling \`${s.finding_id}\`.`,
      };
    }
  }

  return null;
}

/**
 * Executes `qa.mjs audit settle <task-id> --input <file>`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runSettle(deps, [taskId], ctx) {
  const inputRes = readInputJson(ctx, "settle", true);
  if (!inputRes.ok) return refuse(inputRes.refusal);
  const input = /** @type {Record<string, unknown>} */ (inputRes.data);

  const loaded = loadMutableAuditDoc(deps, ctx.root, taskId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath } = loaded;

  const writesRes = normalizeGraphChangeset(ctx.root, input.writes, undefined, false);
  if (!writesRes.ok) return refuse(writesRes.refusal);

  const settlementsRes = validateSettlements(doc.findings, input.settlements);
  if (!settlementsRes.ok) return refuse(settlementsRes.refusal);

  let nextDecisions = [...doc.decisions];
  if (input.decisions !== undefined) {
    const decRes = parseStringArray(input.decisions, "decisions");
    if (!decRes.ok) return refuse(decRes.refusal);
    nextDecisions = [...nextDecisions, ...decRes.items];
  }

  const working = deps.fs ? loadWorkingGraph(ctx.root, deps.fs) : loadWorkingGraph(ctx.root);
  if ("refusal" in working) return refuse(working.refusal);

  const modifiedRelPaths = writesRes.writes.map((w) => w.path);
  const untouchedFragments = collectUntouchedFragments(ctx.root, deps.fs, new Set(modifiedRelPaths));
  const nextFragments = writesRes.writes.map((w) => parseFile(w.path, w.content));

  /** @type {string[]} */
  const existingSettledIds = [];
  for (const f of doc.findings) {
    const id = settledRuleId(f.status);
    if (id) existingSettledIds.push(id);
  }
  const settlementRuleIds = uniqueOrder([
    ...existingSettledIds,
    ...settlementsRes.settlements.map((s) => s.rule_id),
  ]);

  const ruleCheck = validateRuleWrites({
    nextFragments,
    untouchedFragments,
    project: working.project,
    modifiedRelPaths,
    settlementRuleIds,
  });

  const conflictRefusal = findBlockingConflict(
    doc.findings,
    writesRes.writes,
    settlementsRes.settlements,
    working.graph,
    ruleCheck.graph,
  );
  if (conflictRefusal) return refuse(conflictRefusal);

  if (ruleCheck.missingSettlementRules.length > 0) {
    return refuse({
      code: "settlement_rule_missing",
      rule_id: ruleCheck.missingSettlementRules[0],
      missing_rules: ruleCheck.missingSettlementRules,
      hint: `Settled Rule \`${ruleCheck.missingSettlementRules[0]}\` does not exist in the resulting graph.`,
    });
  }

  if (!ruleCheck.ok) {
    return refuse({
      code: "graph_rule_error",
      errors: ruleCheck.blockingErrors,
      hint: ruleCheck.blockingErrors[0]?.hint ?? "Fix Rule graph errors before settling.",
    });
  }

  /** @type {Map<string, string>} */
  const settleByFinding = new Map();
  for (const s of settlementsRes.settlements) settleByFinding.set(s.finding_id, s.rule_id);
  const nextFindings = doc.findings.map((f) => {
    const ruleId = settleByFinding.get(f.id);
    return ruleId ? { ...f, status: `settled:${ruleId}` } : { ...f };
  });

  /** @type {string[]} */
  const touchedFeaturesFromRun = [];
  for (const w of writesRes.writes) {
    const fk = fileKind(w.path);
    if (fk) touchedFeaturesFromRun.push(fk.feature);
  }
  for (const s of settlementsRes.settlements) {
    const node = lookup(ruleCheck.graph, s.rule_id);
    if (node) touchedFeaturesFromRun.push(node.feature);
  }

  const nextFeaturesTouched = uniqueOrder([...doc.features_touched, ...touchedFeaturesFromRun]);
  const nextRulesTouched = uniqueOrder([...doc.rules_touched, ...settlementsRes.settlements.map((s) => s.rule_id)]);
  const nextOpenRisks = deriveOpenRisks(nextFindings);
  const nextStatus = nextOpenRisks.total === 0 ? "settled" : "open";

  const rendered = renderAudit({
    task_id: doc.task_id,
    status: nextStatus,
    head_sha: doc.head_sha,
    ticket_updated_at: doc.ticket_updated_at,
    features_touched: nextFeaturesTouched,
    rules_touched: nextRulesTouched,
    code_touched: doc.code_touched,
    input_digests: doc.input_digests,
    findings: nextFindings,
    observed_facts: doc.observed_facts,
    decisions: nextDecisions,
  });
  if (!rendered.ok) return refuse(rendered.refusal);

  const writeRes = deps.fs.writeQa({
    root: ctx.root,
    writes: [...writesRes.writes, { path: relPath, content: rendered.text }],
  });
  if (!writeRes.ok) return refuse(writeRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      task_id: doc.task_id,
      path: relPath,
      status: nextStatus,
      open_risks: nextOpenRisks,
      settled: settlementsRes.settlements,
      written: writeRes.written,
      lint_diagnostics: ruleCheck.diagnostics,
    },
  };
}

/**
 * Executes `qa.mjs audit deferred [--feature <slug>]`.
 * Scans top-level `.qa/audits/*.md` (ignoring `archive/`) for `[deferred]` `Q-xx` items.
 * @param {AuditDeps} deps
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runDeferred(deps, ctx) {
  const rawFeature = ctx.options.feature;
  /** @type {string | undefined} */
  let featureSlug;
  if (rawFeature !== undefined) {
    if (typeof rawFeature !== "string" || rawFeature.trim() === "") {
      throw usageError("`--feature <slug>` must be a non-empty feature slug.", {
        mode: "audit",
        action: "deferred",
      });
    }
    featureSlug = rawFeature.trim();
  }

  const auditsDir = join(ctx.root, "audits");
  /** @type {Array<{ name: string, isFile(): boolean, isDirectory(): boolean }>} */
  let entries = [];
  if (deps.fs.exists(auditsDir)) {
    try {
      entries = deps.fs.readdir(auditsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
  }

  const files = entries
    .filter((e) => e.isFile() && isAuditPath(`audits/${e.name}`))
    .map((e) => e.name)
    .sort(byCodeUnit);

  /** @type {Array<{ task_id: string, path: string, status: AuditStatus, features_touched: string[], id: string, summary: string, body: string, line: number }>} */
  const deferred = [];

  for (const name of files) {
    const relPath = `audits/${name}`;
    const text = deps.fs.readFile(join(auditsDir, name), "utf8");
    const parsed = parseAudit(text);
    if (!parsed.ok) return refuse({ ...parsed.refusal, path: relPath });

    const { doc } = parsed;
    if (featureSlug !== undefined && !doc.features_touched.includes(featureSlug)) {
      continue;
    }
    for (const f of doc.findings) {
      if (f.prefix === "Q" && f.status === "deferred") {
        deferred.push({
          task_id: doc.task_id,
          path: relPath,
          status: doc.status,
          features_touched: doc.features_touched,
          id: f.id,
          summary: f.summary,
          body: f.body,
          line: f.line,
        });
      }
    }
  }

  return {
    exit: 0,
    json: {
      mode: "audit",
      ok: true,
      ...(featureSlug !== undefined && { feature: featureSlug }),
      count: deferred.length,
      deferred,
    },
  };
}

/**
 * Loads an active or archived audit document for read-only `audit view`.
 * Checks active `.qa/audits/<TASK-ID>.md` first (unless `--release` is passed), then falls back
 * read-only to `.qa/audits/archive/<release-id>/<TASK-ID>.md`.
 * @param {AuditDeps} deps
 * @param {string} root
 * @param {string} taskId
 * @param {string | undefined} releaseId
 * @returns {{ ok: true, doc: AuditDoc, relPath: string, archived: boolean, releaseId?: string } | { ok: false, refusal: AuditRefusal }}
 */
function loadAuditForView(deps, root, taskId, releaseId) {
  if (releaseId === undefined) {
    const activeRel = `audits/${taskId}.md`;
    const activeAbs = join(root, "audits", `${taskId}.md`);
    if (deps.fs.exists(activeAbs)) {
      const loaded = loadAuditDoc(deps, root, taskId);
      if (!loaded.ok) return loaded;
      return { ok: true, doc: loaded.doc, relPath: activeRel, archived: false };
    }
  }

  const matches = findArchivedAuditMatches(deps, root, taskId);
  const filtered = releaseId === undefined
    ? matches
    : matches.filter((m) => m.releaseId.toLowerCase() === releaseId.toLowerCase());

  if (filtered.length === 0) {
    const missingRel = releaseId !== undefined
      ? `audits/archive/${releaseId}/${taskId}.md`
      : `audits/${taskId}.md`;
    return {
      ok: false,
      refusal: {
        code: "audit_not_found",
        task_id: taskId,
        ...(releaseId !== undefined && { release_id: releaseId }),
        path: missingRel,
        hint: releaseId !== undefined
          ? `No archived audit for \`${taskId}\` in release \`${releaseId}\`.`
          : `No active or archived audit found for \`${taskId}\`.`,
      },
    };
  }

  if (filtered.length > 1) {
    const releases = filtered.map((m) => m.releaseId);
    return {
      ok: false,
      refusal: {
        code: "audit_archive_ambiguous",
        task_id: taskId,
        releases,
        hint: `Multiple archived releases contain \`${taskId}\` (${releases.join(", ")}); pass \`--release <release-id>\`.`,
      },
    };
  }

  const match = filtered[0];
  /** @type {string} */
  let text;
  try {
    text = deps.fs.readFile(match.absPath, "utf8");
  } catch {
    return {
      ok: false,
      refusal: {
        code: "audit_not_found",
        task_id: taskId,
        release_id: match.releaseId,
        path: match.relPath,
        hint: `Cannot read \`.qa/${match.relPath}\`.`,
      },
    };
  }

  const parsed = parseAudit(text, { allowArchived: true });
  if (!parsed.ok) return { ok: false, refusal: { ...parsed.refusal, path: match.relPath } };

  const expectedId = match.fileName.replace(/\.md$/i, "");
  if (parsed.doc.task_id !== expectedId) {
    return {
      ok: false,
      refusal: {
        code: "audit_invalid_frontmatter",
        field: "task_id",
        expected: expectedId,
        actual: parsed.doc.task_id,
        path: match.relPath,
        hint: `Archived audit \`task_id\` (\`${parsed.doc.task_id}\`) does not match \`${expectedId}\`.`,
      },
    };
  }

  return {
    ok: true,
    doc: parsed.doc,
    relPath: match.relPath,
    archived: true,
    releaseId: match.releaseId,
  };
}

/**
 * Executes `qa.mjs audit view <task-id> [--release <release-id>]`.
 * @param {AuditDeps} deps
 * @param {readonly string[]} args
 * @param {V2Context} ctx
 * @returns {V2Result}
 */
function runView(deps, [taskId], ctx) {
  if (!isValidTaskId(taskId)) {
    return refuse({ code: "invalid_task_id", task_id: taskId, hint: `Invalid task ID \`${taskId}\`.` });
  }

  const rawRelease = ctx.options.release;
  /** @type {string | undefined} */
  let releaseId;
  if (rawRelease !== undefined) {
    if (typeof rawRelease !== "string" || rawRelease.trim() === "" || !isValidHardenedId(rawRelease.trim())) {
      return refuse({
        code: "invalid_input",
        field: "release",
        release_id: rawRelease,
        hint: `Invalid \`--release\` ID \`${String(rawRelease)}\`.`,
      });
    }
    releaseId = rawRelease.trim();
  }

  const loaded = loadAuditForView(deps, ctx.root, taskId, releaseId);
  if (!loaded.ok) return refuse(loaded.refusal);
  const { doc, relPath, archived, releaseId: resolvedReleaseId } = loaded;

  /** @type {{ entries: KnownSecretInput[], headerNames: string[] }} */
  let bundle = { entries: [], headerNames: [] };
  try {
    bundle = deps.scrub.loadKnownSecrets(ctx.root);
  } catch {
    // Fall back to baseline 7-pattern and auth-header scrubbing if secrets cannot be loaded.
  }

  /** @param {unknown} value @returns {string} */
  const scrub = (value) => deps.scrub.scrubText(value, bundle.entries, bundle.headerNames);

  const repo = deps.git.repositoryOf(ctx.root);
  const headSha = repo ? (deps.git.resolveCommit(repo.top, "HEAD") ?? "none") : "none";
  let qaDirty = false;
  if (repo) {
    const relQa = repo.prefix.replace(/\\/g, "/").replace(/\/+$/, "") || ".";
    const statusRes = runGit(repo.top, ["status", "--porcelain", "-z", "--", relQa]);
    qaDirty = statusRes.status === 0 && statusRes.stdout.length > 0;
  }

  const refreshCommand = resolvedReleaseId !== undefined
    ? `node plugin/scripts/qa.mjs audit view ${doc.task_id} --release ${resolvedReleaseId}`
    : `node plugin/scripts/qa.mjs audit view ${doc.task_id}`;

  const scrubbedModel = {
    task_id: scrub(doc.task_id),
    status: doc.status,
    head_sha: doc.head_sha === null ? null : scrub(doc.head_sha),
    ticket_updated_at: doc.ticket_updated_at === null ? null : scrub(doc.ticket_updated_at),
    features_touched: doc.features_touched.map(scrub),
    rules_touched: doc.rules_touched.map(scrub),
    code_touched: doc.code_touched.map(scrub),
    input_digests: doc.input_digests.map(scrub),
    open_risks: doc.open_risks,
    findings: doc.findings.map((f) => ({
      id: f.id,
      prefix: f.prefix,
      label: f.label,
      status: f.status,
      summary: scrub(f.summary),
      implicates: f.implicates.map(scrub),
      body: scrub(f.body),
    })),
    observed_facts: doc.observed_facts.map(scrub),
    decisions: doc.decisions.map(scrub),
    path: scrub(relPath),
    release_id: resolvedReleaseId !== undefined ? scrub(resolvedReleaseId) : null,
  };

  const meta = {
    generatedAt: deps.now().toISOString(),
    headSha: scrub(headSha),
    qaDirty,
    qaRoot: scrub(ctx.root),
    archived,
    releaseId: resolvedReleaseId !== undefined ? scrub(resolvedReleaseId) : null,
    refreshCommand: scrub(refreshCommand),
  };

  const html = renderAuditHtml(scrubbedModel, meta);
  const snapRes = (deps.snapshot ?? writeHtmlSnapshot)({
    qaRoot: ctx.root,
    page: "audit",
    key: doc.task_id,
    scopeKey: archived && resolvedReleaseId ? resolvedReleaseId : "active",
    html,
    ...(ctx.env !== undefined && { env: ctx.env }),
  });
  if (!snapRes.ok) return refuse(snapRes.refusal);

  return {
    exit: 0,
    json: {
      mode: "audit",
      action: "view",
      ok: true,
      task_id: doc.task_id,
      archived,
      ...(resolvedReleaseId !== undefined && { release_id: resolvedReleaseId }),
      path: relPath,
      snapshot_path: snapRes.path,
    },
  };
}

/**
 * The `audit` mode for `qa.mjs` (`init`, `check`, `digest`, `reconcile`, `settle`, `deferred`, `view`).
 * @param {AuditDeps} [deps]
 * @returns {V2Mode}
 */
export function auditMode(deps = AUDIT_DEFAULT_DEPS) {
  return {
    usage: "audit <init <task-id> [--input <file>] | check <task-id> | digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>] | reconcile <task-id> --input <file> | settle <task-id> --input <file> | deferred [--feature <slug>] | view <task-id> [--release <release-id>]>",
    actions: {
      init: {
        usage: "audit init <task-id> [--input <file>]",
        options: { input: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runInit(deps, args, ctx),
      },
      check: {
        usage: "audit check <task-id>",
        options: {},
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runCheck(deps, args, ctx),
      },
      digest: {
        usage: "audit digest <task-id> [--base <ref>] [--head <ref>] [--committed-only] [--input <file>]",
        options: { base: "value", head: "value", "committed-only": "flag", input: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runDigest(deps, args, ctx),
      },
      reconcile: {
        usage: "audit reconcile <task-id> --input <file>",
        options: { input: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runReconcile(deps, args, ctx),
      },
      settle: {
        usage: "audit settle <task-id> --input <file>",
        options: { input: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runSettle(deps, args, ctx),
      },
      deferred: {
        usage: "audit deferred [--feature <slug>]",
        options: { feature: "value" },
        positionals: { min: 0, max: 0 },
        run: (_args, ctx) => runDeferred(deps, ctx),
      },
      view: {
        usage: "audit view <task-id> [--release <release-id>]",
        options: { release: "value" },
        positionals: { min: 1, max: 1 },
        run: (args, ctx) => runView(deps, args, ctx),
      },
    },
  };
}
