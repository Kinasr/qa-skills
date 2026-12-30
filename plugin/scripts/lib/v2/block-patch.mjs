// @ts-check
// Pure byte-preserving block-level patch engine for v2 `.qa/features/<f>/{rules,<scenario>}.md` files.
// Zero I/O: reads existing files strictly through an injected `readText(relPath)` callback.
// Supports `upsert_rules`, `retire`, `upsert_cases`, block-level `delete`, `bind_automates`,
// `rewriteBlockYamlKeys`, BOM/EOL preservation, block-boundary injection guards, and post-render
// `parseFile` verification.
import { normalizeText, splitFile } from "../markdown.mjs";
import { token } from "../render.mjs";
import { scanBlocks } from "./block-scan.mjs";
import { byCodeUnit, lookup } from "./graph.mjs";
import { WINDOWS_RESERVED_STEM_REGEX, isValidFeatureSlug } from "./id-rules.mjs";
import { CASE_ID, RULE_ID } from "./keys.mjs";
import { parseFile, statementParagraphs } from "./parse.mjs";
import {
  CASE_AUTOMATION_VALUES,
  CASE_PRIORITY_VALUES,
  LINT_CODES,
  featurePathRefusal,
  featureRulesPath,
  fileKind,
  stripCaseYamlKeys,
  toPosix,
} from "./schema.mjs";

/** @import { Graph } from "./graph.mjs" */
/** @import { Diagnostic } from "./parse.mjs" */
/** @import { CasePriority } from "./schema.mjs" */

const CONTROL_OR_LINE_BREAK = /[\r\n\u2028\u2029\u0000-\u001f\u007f]/;
const YAML_TOP_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/;
const YAML_FENCE_OPEN = /^```yaml\s*$/;
const YAML_FENCE_CLOSE = /^```\s*$/;
const ELABORATION_HEADING = /^#### Elaboration\s*$/;

const UPSERT_RULE_KEYS = new Set(["feature", "path", "id", "title", "depends_on", "statement", "elaboration"]);
const UPSERT_CASE_KEYS = new Set([
  "path",
  "id",
  "title",
  "priority",
  "verifies",
  "requires",
  "observed_via",
  "automates",
  "automation",
  "body",
]);
const BIND_AUTOMATES_KEYS = new Set(["id", "automates", "add", "remove"]);

/**
 * Error kind returned by `block-patch.mjs` normalization or compilation.
 * @typedef {"invalid_patch" | "layout" | "dual_write" | "not_found" | "conflict" | "render_error"} PatchErrorKind
 */

/**
 * Structured error returned by `block-patch.mjs`.
 * @typedef {{
 *   kind: PatchErrorKind,
 *   code: string,
 *   hint: string,
 *   field?: string,
 *   path?: string,
 *   paths?: string[],
 *   id?: string,
 *   ids?: string[],
 *   diagnostics?: Diagnostic[],
 * }} PatchError
 */

/**
 * Callback that reads an existing `.qa/`-relative file as UTF-8 text, returning `null` if absent.
 * @typedef {(relPath: string) => string | null} ReadQaText
 */

/**
 * Normalized `upsert_rules` entry.
 * @typedef {{
 *   path: string,
 *   feature: string,
 *   id: string,
 *   title?: string,
 *   depends_on?: string[],
 *   statement?: string,
 *   elaboration?: string | null,
 * }} NormalizedRulePatch
 */

/**
 * Normalized `upsert_cases` entry.
 * @typedef {{
 *   path: string,
 *   feature: string,
 *   id: string,
 *   title?: string,
 *   priority?: CasePriority,
 *   verifies?: string[],
 *   requires?: string[],
 *   observed_via?: string[],
 *   automates?: string[],
 *   automation?: "never" | null,
 *   body?: string,
 * }} NormalizedCasePatch
 */

/**
 * Normalized `bind_automates` entry.
 * @typedef {{
 *   id: string,
 *   automates?: string[],
 *   add?: string[],
 *   remove?: string[],
 * }} NormalizedBindPatch
 */

/**
 * Compiled whole-file write produced by `block-patch.mjs`.
 * @typedef {{ path: string, content: string }} CompiledPatchWrite
 */

/**
 * Result of `rewriteBlockYamlKeys` or patch normalization/compilation.
 * @typedef {{ ok: true, writes: CompiledPatchWrite[], touchedPaths: string[], retiredIds?: string[] } | { ok: false, error: PatchError }} CompileRulePatchesResult
 */

/**
 * Result of compiling `upsert_cases` and block-level `delete` patches.
 * @typedef {{
 *   ok: true,
 *   writes: CompiledPatchWrite[],
 *   touchedPaths: string[],
 *   upsertedIdsByPath: Map<string, string[]>,
 *   deletedIdsByPath: Map<string, string[]>,
 *   omittedDeleteIds: string[],
 * } | { ok: false, error: PatchError }} CompileCasePatchesResult
 */

/**
 * Result of compiling `bind_automates` patches.
 * @typedef {{ ok: true, writes: CompiledPatchWrite[], touchedPaths: string[] } | { ok: false, error: PatchError }} CompileBindPatchesResult
 */

/**
 * Result of `normalizeExpectHashes`.
 * @typedef {{ ok: true, expectHashes: Record<string, string | null> | undefined } | { ok: false, error: PatchError }} NormalizeExpectHashesResult
 */

/**
 * @param {PatchErrorKind} kind
 * @param {string} code
 * @param {string} hint
 * @param {Partial<Omit<PatchError, "kind" | "code" | "hint">>} [extra]
 * @returns {{ ok: false, error: PatchError }}
 */
function failPatch(kind, code, hint, extra = {}) {
  return { ok: false, error: { kind, code, hint, ...extra } };
}

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Formats a feature or scenario slug into a human-readable Markdown `#` title.
 * @param {string} slug
 * @returns {string}
 */
function humanizeSlug(slug) {
  const words = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return words.length > 0 ? words.join(" ") : slug;
}

/**
 * Validates that a `.qa/`-relative path has no traversal, NUL, drive prefix, `.qa/` or `./` prefix,
 * or empty/`.` segments.
 * @param {unknown} rawPath
 * @param {string} field
 * @returns {{ ok: true, relPath: string } | { ok: false, error: PatchError }}
 */
function checkCanonicalRelPath(rawPath, field) {
  if (
    typeof rawPath !== "string" ||
    rawPath.length === 0 ||
    rawPath.includes("\0") ||
    rawPath.startsWith("/") ||
    rawPath.startsWith("\\") ||
    /^[A-Za-z]:/.test(rawPath) ||
    rawPath.split(/[\\/]/).includes("..")
  ) {
    return failPatch("layout", "path_traversal", `Unsafe path \`${String(rawPath ?? "")}\`.`, {
      field,
      path: typeof rawPath === "string" ? rawPath : "",
    });
  }
  const relPath = toPosix(rawPath);
  if (
    relPath === ".qa" ||
    relPath.startsWith(".qa/") ||
    relPath === "." ||
    relPath.startsWith("./") ||
    relPath.split("/").some((seg) => seg === "" || seg === ".")
  ) {
    return failPatch(
      "layout",
      "path_not_allowed",
      `Path \`${relPath}\` must be a canonical \`.qa/\`-relative path without \`.qa/\`, \`./\`, or empty/\`.\` segments.`,
      { field, path: relPath },
    );
  }
  return { ok: true, relPath };
}

/**
 * Validates a single-line block heading title (non-empty trimmed, no control or line-break chars).
 * @param {unknown} rawTitle
 * @param {string} field
 * @param {string} id
 * @returns {{ ok: true, title: string } | { ok: false, error: PatchError }}
 */
function validateTitle(rawTitle, field, id) {
  if (typeof rawTitle !== "string") {
    return failPatch("invalid_patch", "invalid_title", `\`${id}\` \`title\` must be a non-empty single-line string.`, {
      field,
      id,
    });
  }
  const title = rawTitle.trim();
  if (title.length === 0 || CONTROL_OR_LINE_BREAK.test(title)) {
    return failPatch(
      "invalid_patch",
      "invalid_title",
      `\`${id}\` \`title\` must be a non-empty single-line string without line breaks or control characters.`,
      { field, id },
    );
  }
  return { ok: true, title };
}

const ELABORATION_SUBHEADING = /^####\s+Elaboration\s*$/;

/**
 * Checks whether normalized Markdown text has unfenced headings up to `maxLevel`, unclosed fences,
 * git conflict markers, or (optionally) an unfenced `#### Elaboration` subheading.
 * @param {string} normalized
 * @param {number} maxHeadingLevel
 * @param {{ forbidElaborationHeading?: boolean }} [options]
 * @returns {string | null}
 */
function checkBlockBoundarySyntax(normalized, maxHeadingLevel, { forbidElaborationHeading = false } = {}) {
  const wrapped = `---\n---\n\n${normalized}`;
  const split = splitFile(wrapped);
  if (split.errors.length > 0) {
    return split.errors[0].message;
  }
  const fences = split.elements.filter((el) => el.kind === "fence");
  const lines = normalized.split("\n");
  const headingPattern = new RegExp(`^#{1,${maxHeadingLevel}}(?:\\s|$)`);
  for (let i = 0; i < lines.length; i++) {
    const splitLine = i + 4; // `---\n---\n\n` shifts lines by +3 (1-based line 4)
    const inFence = fences.some((f) => splitLine >= f.line && splitLine <= f.endLine);
    if (!inFence && headingPattern.test(lines[i])) {
      return `unfenced level-1..${maxHeadingLevel} heading \`${lines[i]}\` would break block boundaries`;
    }
    if (!inFence && forbidElaborationHeading && ELABORATION_SUBHEADING.test(lines[i])) {
      return "unfenced `#### Elaboration` heading cannot appear inside Rule `elaboration`";
    }
  }
  return null;
}

/**
 * Validates a Rule `statement` (non-empty trimmed single paragraph, no `^#{1,4}` headings, no unclosed fence).
 * @param {unknown} rawStatement
 * @param {string} field
 * @param {string} id
 * @returns {{ ok: true, statement: string } | { ok: false, error: PatchError }}
 */
function validateRuleStatement(rawStatement, field, id) {
  if (typeof rawStatement !== "string") {
    return failPatch("invalid_patch", "invalid_statement", `\`${id}\` \`statement\` must be a non-empty string.`, {
      field,
      id,
    });
  }
  const statement = normalizeText(rawStatement).trim();
  if (statement.length === 0) {
    return failPatch("invalid_patch", "invalid_statement", `\`${id}\` \`statement\` must be non-empty.`, {
      field,
      id,
    });
  }
  if (statementParagraphs(statement).length > 1) {
    return failPatch(
      "invalid_patch",
      "invalid_statement",
      `\`${id}\` \`statement\` must be a single paragraph without blank separator lines; put extended details in \`elaboration\`.`,
      { field, id },
    );
  }
  const boundaryErr = checkBlockBoundarySyntax(statement, 4);
  if (boundaryErr !== null) {
    return failPatch("invalid_patch", "invalid_statement", `\`${id}\` \`statement\` is invalid: ${boundaryErr}.`, {
      field,
      id,
    });
  }
  return { ok: true, statement };
}

/**
 * Validates a Rule `elaboration` (`null | ""` removes it) or Case `body` (must be non-empty).
 * @param {unknown} rawBody
 * @param {string} field
 * @param {string} id
 * @param {{ allowNullOrEmpty: boolean }} options
 * @returns {{ ok: true, value: string | null } | { ok: false, error: PatchError }}
 */
function validateMarkdownSectionBody(rawBody, field, id, { allowNullOrEmpty }) {
  if (rawBody === null) {
    if (allowNullOrEmpty) return { ok: true, value: null };
    return failPatch("invalid_patch", "invalid_body", `\`${id}\` \`${field}\` cannot be null.`, { field, id });
  }
  if (typeof rawBody !== "string") {
    return failPatch("invalid_patch", "invalid_body", `\`${id}\` \`${field}\` must be a string.`, { field, id });
  }
  const normalized = normalizeText(rawBody).trim();
  if (normalized.length === 0) {
    if (allowNullOrEmpty) return { ok: true, value: null };
    return failPatch("invalid_patch", "invalid_body", `\`${id}\` \`${field}\` must be non-empty.`, { field, id });
  }
  const boundaryErr = checkBlockBoundarySyntax(normalized, 3, {
    forbidElaborationHeading: field === "elaboration",
  });
  if (boundaryErr !== null) {
    return failPatch("invalid_patch", "invalid_body", `\`${id}\` \`${field}\` is invalid: ${boundaryErr}.`, {
      field,
      id,
    });
  }
  return { ok: true, value: normalized };
}

/**
 * Validates an array of `rule_<8>` IDs, preserving caller order while deduplicating.
 * @param {unknown} rawList
 * @param {string} field
 * @param {string} id
 * @param {{ requireNonEmpty?: boolean }} [options]
 * @returns {{ ok: true, ids: string[] } | { ok: false, error: PatchError }}
 */
function validateRuleIdList(rawList, field, id, { requireNonEmpty = false } = {}) {
  if (!Array.isArray(rawList) || !rawList.every((x) => typeof x === "string" && RULE_ID.test(x))) {
    return failPatch(
      "invalid_patch",
      "invalid_rule_list",
      `\`${id}\` \`${field}\` must be an array of \`rule_<8>\` IDs.`,
      { field, id },
    );
  }
  const deduped = [...new Set(rawList)];
  if (requireNonEmpty && deduped.length === 0) {
    return failPatch(
      "invalid_patch",
      "empty_rule_list",
      `\`${id}\` \`${field}\` must contain at least one \`rule_<8>\` ID.`,
      { field, id },
    );
  }
  return { ok: true, ids: deduped };
}

/**
 * Validates an array of non-empty scalar list items (`automates` / `add` / `remove`).
 * @param {unknown} rawList
 * @param {string} field
 * @param {string} id
 * @returns {{ ok: true, items: string[] } | { ok: false, error: PatchError }}
 */
function validateScalarList(rawList, field, id) {
  if (!Array.isArray(rawList)) {
    return failPatch("invalid_patch", "invalid_scalar_list", `\`${id}\` \`${field}\` must be an array of strings.`, {
      field,
      id,
    });
  }
  /** @type {string[]} */
  const items = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of rawList) {
    if (typeof raw !== "string" || raw.length === 0 || CONTROL_OR_LINE_BREAK.test(raw)) {
      return failPatch(
        "invalid_patch",
        "invalid_scalar_list",
        `Each entry in \`${id}\` \`${field}\` must be a non-empty string without line breaks or control characters.`,
        { field, id },
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      items.push(raw);
    }
  }
  return { ok: true, items };
}

/**
 * Finds the leading ```` ```yaml ```` ... ```` ``` ```` fence in a normalized `###` block's lines.
 * @param {readonly string[]} blockLines
 * @returns {{ open: number, close: number } | null}
 */
function findLeadingYamlFence(blockLines) {
  let idx = 1;
  while (idx < blockLines.length && blockLines[idx].trim() === "") idx++;
  if (idx >= blockLines.length || !YAML_FENCE_OPEN.test(blockLines[idx])) {
    return null;
  }
  const open = idx;
  let close = open + 1;
  while (close < blockLines.length && !YAML_FENCE_CLOSE.test(blockLines[close])) close++;
  if (close >= blockLines.length) {
    return null;
  }
  return { open, close };
}

/**
 * Formats one YAML top-level key update (`scalar`, `string[]`, or `null` to omit).
 * @param {string} key
 * @param {string | readonly string[]} value
 * @returns {string[]}
 */
function formatYamlKeyLines(key, value) {
  if (typeof value === "string") {
    return [`${key}: ${token(value)}`];
  }
  return [`${key}:`, ...value.map((item) => `  - ${token(item)}`)];
}

/**
 * Surgically updates, adds, or removes specified top-level YAML keys in a `###` block's leading
 * ```` ```yaml ```` fence while preserving all untouched YAML keys, order, heading, and prose
 * verbatim. Returns `null` if the block lacks a closed leading ```` ```yaml ```` fence, if any
 * value contains control/line-break characters, or if the strict invariance check
 * `stripCaseYamlKeys(beforeBlock, changedKeys) === stripCaseYamlKeys(afterBlock, changedKeys)` fails.
 * @param {string} beforeBlock
 * @param {Readonly<Record<string, string | readonly string[] | null>>} updates
 * @returns {string | null}
 */
export function rewriteBlockYamlKeys(beforeBlock, updates) {
  const changedKeys = Object.keys(updates);
  if (changedKeys.length === 0) {
    return normalizeText(beforeBlock).replace(/\n+$/, "");
  }

  for (const key of changedKeys) {
    const val = updates[key];
    if (val === null) continue;
    if (typeof val === "string") {
      if (val.length === 0 || CONTROL_OR_LINE_BREAK.test(val)) return null;
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item !== "string" || item.length === 0 || CONTROL_OR_LINE_BREAK.test(item)) return null;
      }
    } else {
      return null;
    }
  }

  const normalizedBefore = normalizeText(beforeBlock).replace(/\n+$/, "");
  const lines = normalizedBefore.split("\n");
  const fence = findLeadingYamlFence(lines);
  if (fence === null) {
    return null;
  }

  const yamlLines = lines.slice(fence.open + 1, fence.close);
  /** @type {Array<{ key: string | null, lines: string[] }>} */
  const segments = [];
  for (const line of yamlLines) {
    const topMatch = YAML_TOP_KEY.exec(line);
    if (topMatch) {
      segments.push({ key: topMatch[1], lines: [line] });
      continue;
    }
    const last = segments[segments.length - 1];
    if (last && (line.trim() === "" || /^\s+/.test(line))) {
      last.lines.push(line);
    } else {
      segments.push({ key: null, lines: [line] });
    }
  }

  /** @type {Set<string>} */
  const replacedKeys = new Set();
  /** @type {Array<{ key: string | null, lines: string[] }>} */
  const nextSegments = [];

  for (const seg of segments) {
    if (seg.key !== null && Object.hasOwn(updates, seg.key)) {
      replacedKeys.add(seg.key);
      const nextVal = updates[seg.key];
      if (nextVal === null || (Array.isArray(nextVal) && nextVal.length === 0)) {
        continue;
      }
      nextSegments.push({ key: seg.key, lines: formatYamlKeyLines(seg.key, nextVal) });
    } else {
      nextSegments.push(seg);
    }
  }

  // Insert newly added keys: `priority` first (matching `design classify-write`), others appended.
  /** @type {Array<{ key: string, lines: string[] }>} */
  const prepends = [];
  /** @type {Array<{ key: string, lines: string[] }>} */
  const appends = [];
  for (const key of changedKeys) {
    if (replacedKeys.has(key)) continue;
    const nextVal = updates[key];
    if (nextVal === null || (Array.isArray(nextVal) && nextVal.length === 0)) continue;
    const entry = { key, lines: formatYamlKeyLines(key, nextVal) };
    if (key === "priority") prepends.push(entry);
    else appends.push(entry);
  }

  const combinedLines = [...prepends, ...nextSegments, ...appends].flatMap((seg) => seg.lines);
  /** @type {string[]} */
  const collapsed = [];
  for (const line of combinedLines) {
    const isBlank = line.trim() === "";
    if (isBlank && (collapsed.length === 0 || collapsed[collapsed.length - 1] === "")) {
      continue;
    }
    collapsed.push(isBlank ? "" : line);
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }

  const afterBlock = [...lines.slice(0, fence.open + 1), ...collapsed, ...lines.slice(fence.close)].join("\n");
  if (stripCaseYamlKeys(normalizedBefore, changedKeys) !== stripCaseYamlKeys(afterBlock, changedKeys)) {
    return null;
  }
  return afterBlock;
}

/**
 * Runs a patch-compilation callback, converting any OS file-read error (`Error` with `.code`) into
 * a structured `write_failed` refusal instead of an uncaught exception.
 * @template T
 * @param {() => T} run
 * @param {string} targetLabel
 * @returns {{ ok: true, value: T } | { ok: false, refusal: { code: "write_failed", hint: string } }}
 */
export function compilePatchSafely(run, targetLabel) {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      return {
        ok: false,
        refusal: {
          code: "write_failed",
          hint: `Could not read existing ${targetLabel} file while compiling patch operations: ${error.message}`,
        },
      };
    }
    throw error;
  }
}

/**
 * Pure normalization of `expect_hashes` at command boundaries, optionally stripping a leading `.qa/`
 * prefix before checking for case-insensitive duplicates and invalid segments/values.
 * @param {unknown} rawExpectHashes
 * @param {{ stripQaPrefix?: boolean }} [options]
 * @returns {NormalizeExpectHashesResult}
 */
export function normalizeExpectHashes(rawExpectHashes, { stripQaPrefix = false } = {}) {
  if (rawExpectHashes === undefined) {
    return { ok: true, expectHashes: undefined };
  }
  if (!isPlainObject(rawExpectHashes)) {
    return failPatch(
      "invalid_patch",
      "invalid_expect_hashes",
      "`expect_hashes` must be a plain object mapping `.qa/`-relative paths to 64-char hex SHA-256 hashes or `null`.",
      { field: "expect_hashes" },
    );
  }

  /** @type {Record<string, string | null>} */
  const normalized = {};
  /** @type {Set<string>} */
  const seenLower = new Set();

  for (const [rawKey, value] of Object.entries(rawExpectHashes)) {
    if (
      rawKey.length === 0 ||
      rawKey.includes("\0") ||
      rawKey.includes("\\") ||
      rawKey.startsWith("/") ||
      /^[A-Za-z]:/.test(rawKey) ||
      rawKey.split("/").includes("..")
    ) {
      return failPatch(
        "layout",
        "path_traversal",
        `Unsafe path \`${rawKey}\` in \`expect_hashes\`.`,
        { field: "expect_hashes", path: rawKey },
      );
    }
    const stripped = stripQaPrefix && rawKey.startsWith(".qa/") ? rawKey.slice(".qa/".length) : rawKey;
    if (
      stripped.length === 0 ||
      stripped === ".qa" ||
      stripped.startsWith(".qa/") ||
      stripped === "." ||
      stripped.startsWith("./") ||
      stripped.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      return failPatch(
        "invalid_patch",
        "invalid_expect_hashes",
        `Path \`${rawKey}\` in \`expect_hashes\` must be a canonical \`.qa/\`-relative POSIX path.`,
        { field: "expect_hashes", path: rawKey },
      );
    }
    const lower = stripped.toLowerCase();
    if (seenLower.has(lower)) {
      return failPatch(
        "dual_write",
        "duplicate_path",
        `Duplicate path \`${stripped}\` in \`expect_hashes\`.`,
        { field: "expect_hashes", path: stripped },
      );
    }
    seenLower.add(lower);

    if (value !== null && (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value))) {
      return failPatch(
        "invalid_patch",
        "invalid_expect_hashes",
        `Expected hash for \`${stripped}\` must be a 64-character lowercase hex SHA-256 string or \`null\`.`,
        { field: "expect_hashes", path: stripped },
      );
    }
    normalized[stripped] = value;
  }

  return { ok: true, expectHashes: normalized };
}

/**
 * Checks whether any path in `patchPaths` collides case-insensitively with any path in `wholeFilePaths`.
 * @param {readonly string[]} patchPaths
 * @param {readonly string[]} wholeFilePaths
 * @returns {{ ok: true } | { ok: false, error: PatchError }}
 */
export function checkDualWriteConflicts(patchPaths, wholeFilePaths) {
  /** @type {Set<string>} */
  const wholeLower = new Set(wholeFilePaths.map((p) => toPosix(p).toLowerCase()));
  for (const patchPath of patchPaths) {
    const posix = toPosix(patchPath);
    if (wholeLower.has(posix.toLowerCase())) {
      return failPatch(
        "dual_write",
        "dual_write_conflict",
        `Path \`${posix}\` cannot appear in both whole-file \`writes\`/\`deletes\` and block patch operations.`,
        { path: posix },
      );
    }
  }
  return { ok: true };
}

/**
 * Validates and normalizes an `upsert_rules` patch array.
 * @param {unknown} rawUpsertRules
 * @returns {{ ok: true, items: NormalizedRulePatch[] } | { ok: false, error: PatchError }}
 */
export function normalizeUpsertRules(rawUpsertRules) {
  if (!Array.isArray(rawUpsertRules)) {
    return failPatch("invalid_patch", "invalid_upsert_rules", "`upsert_rules` must be an array of rule patch objects.", {
      field: "upsert_rules",
    });
  }
  /** @type {NormalizedRulePatch[]} */
  const items = [];
  /** @type {Set<string>} */
  const seenIds = new Set();

  for (const raw of rawUpsertRules) {
    if (!isPlainObject(raw)) {
      return failPatch("invalid_patch", "invalid_upsert_rules", "Each entry in `upsert_rules` must be an object.", {
        field: "upsert_rules",
      });
    }
    for (const key of Object.keys(raw)) {
      if (!UPSERT_RULE_KEYS.has(key)) {
        return failPatch(
          "invalid_patch",
          "unknown_key",
          `Unknown key \`${key}\` in \`upsert_rules\`; allowed keys are \`feature\`, \`path\`, \`id\`, \`title\`, \`depends_on\`, \`statement\`, \`elaboration\`.`,
          { field: "upsert_rules" },
        );
      }
    }

    if (typeof raw.id !== "string" || !RULE_ID.test(raw.id)) {
      return failPatch(
        "invalid_patch",
        "invalid_rule_id",
        `Invalid \`upsert_rules[].id\` (\`${String(raw.id ?? "")}\`); expected \`rule_<8>\`.`,
        { field: "upsert_rules", ...(typeof raw.id === "string" && { id: raw.id }) },
      );
    }
    const id = raw.id;
    if (seenIds.has(id)) {
      return failPatch("invalid_patch", "duplicate_id", `Duplicate Rule ID \`${id}\` in \`upsert_rules\`.`, {
        field: "upsert_rules",
        id,
      });
    }
    seenIds.add(id);

    const hasFeature = raw.feature !== undefined;
    const hasPath = raw.path !== undefined;
    if (hasFeature === hasPath) {
      return failPatch(
        "invalid_patch",
        "invalid_target",
        `Rule \`${id}\` in \`upsert_rules\` must specify exactly one of \`feature\` or \`path\`.`,
        { field: "upsert_rules", id },
      );
    }

    /** @type {string} */
    let relPath;
    /** @type {string} */
    let feature;
    if (hasFeature) {
      if (!isValidFeatureSlug(raw.feature)) {
        return failPatch(
          "invalid_patch",
          "invalid_feature",
          `Invalid feature slug \`${String(raw.feature ?? "")}\` in \`upsert_rules\` for \`${id}\`.`,
          { field: "upsert_rules", id },
        );
      }
      feature = raw.feature;
      relPath = featureRulesPath(feature);
    } else {
      const safe = checkCanonicalRelPath(raw.path, "upsert_rules");
      if (!safe.ok) return safe;
      const layout = featurePathRefusal(safe.relPath);
      if (layout !== null) {
        return failPatch("layout", layout.code, layout.hint, {
          field: "upsert_rules",
          path: layout.path,
          paths: layout.paths,
          id,
        });
      }
      const fk = fileKind(safe.relPath);
      if (!fk || fk.kind !== "rule" || !isValidFeatureSlug(fk.feature)) {
        return failPatch(
          "layout",
          "path_not_allowed",
          `Path \`${safe.relPath}\` in \`upsert_rules\` must be \`features/<feature>/rules.md\`.`,
          { field: "upsert_rules", path: safe.relPath, id },
        );
      }
      relPath = safe.relPath;
      feature = fk.feature;
    }

    /** @type {NormalizedRulePatch} */
    const normalized = { path: relPath, feature, id };
    if (raw.title !== undefined) {
      const titleRes = validateTitle(raw.title, "upsert_rules", id);
      if (!titleRes.ok) return titleRes;
      normalized.title = titleRes.title;
    }
    if (raw.depends_on !== undefined) {
      const depsRes = validateRuleIdList(raw.depends_on, "depends_on", id);
      if (!depsRes.ok) return depsRes;
      normalized.depends_on = depsRes.ids;
    }
    if (raw.statement !== undefined) {
      const stmtRes = validateRuleStatement(raw.statement, "upsert_rules", id);
      if (!stmtRes.ok) return stmtRes;
      normalized.statement = stmtRes.statement;
    }
    if (raw.elaboration !== undefined) {
      const elabRes = validateMarkdownSectionBody(raw.elaboration, "elaboration", id, { allowNullOrEmpty: true });
      if (!elabRes.ok) return elabRes;
      normalized.elaboration = elabRes.value;
    }
    items.push(normalized);
  }

  return { ok: true, items };
}

/**
 * Validates and normalizes a `retire` array of `rule_<8>` IDs, rejecting duplicates and overlap
 * with `upsertRuleIds`.
 * @param {unknown} rawRetire
 * @param {ReadonlySet<string>} [upsertRuleIds]
 * @returns {{ ok: true, ids: string[] } | { ok: false, error: PatchError }}
 */
export function normalizeRetireRules(rawRetire, upsertRuleIds = new Set()) {
  if (!Array.isArray(rawRetire)) {
    return failPatch("invalid_patch", "invalid_retire", "`retire` must be an array of `rule_<8>` IDs.", {
      field: "retire",
    });
  }
  /** @type {string[]} */
  const ids = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of rawRetire) {
    if (typeof raw !== "string" || !RULE_ID.test(raw)) {
      return failPatch(
        "invalid_patch",
        "invalid_rule_id",
        `Invalid ID \`${String(raw ?? "")}\` in \`retire\`; expected \`rule_<8>\`.`,
        { field: "retire", ...(typeof raw === "string" && { id: raw }) },
      );
    }
    if (seen.has(raw)) {
      return failPatch("invalid_patch", "duplicate_id", `Duplicate Rule ID \`${raw}\` in \`retire\`.`, {
        field: "retire",
        id: raw,
      });
    }
    if (upsertRuleIds.has(raw)) {
      return failPatch(
        "invalid_patch",
        "overlapping_rule_id",
        `Rule ID \`${raw}\` cannot appear in both \`upsert_rules\` and \`retire\`.`,
        { field: "retire", id: raw },
      );
    }
    seen.add(raw);
    ids.push(raw);
  }
  return { ok: true, ids };
}

/**
 * Validates and normalizes an `upsert_cases` patch array.
 * @param {unknown} rawUpsertCases
 * @returns {{ ok: true, items: NormalizedCasePatch[] } | { ok: false, error: PatchError }}
 */
export function normalizeUpsertCases(rawUpsertCases) {
  if (!Array.isArray(rawUpsertCases)) {
    return failPatch("invalid_patch", "invalid_upsert_cases", "`upsert_cases` must be an array of case patch objects.", {
      field: "upsert_cases",
    });
  }
  /** @type {NormalizedCasePatch[]} */
  const items = [];
  /** @type {Set<string>} */
  const seenIds = new Set();

  for (const raw of rawUpsertCases) {
    if (!isPlainObject(raw)) {
      return failPatch("invalid_patch", "invalid_upsert_cases", "Each entry in `upsert_cases` must be an object.", {
        field: "upsert_cases",
      });
    }
    for (const key of Object.keys(raw)) {
      if (!UPSERT_CASE_KEYS.has(key)) {
        return failPatch(
          "invalid_patch",
          "unknown_key",
          `Unknown key \`${key}\` in \`upsert_cases\`; allowed keys are \`path\`, \`id\`, \`title\`, \`priority\`, \`verifies\`, \`requires\`, \`observed_via\`, \`automates\`, \`automation\`, \`body\`.`,
          { field: "upsert_cases" },
        );
      }
    }

    if (typeof raw.id !== "string" || !CASE_ID.test(raw.id)) {
      return failPatch(
        "invalid_patch",
        "invalid_case_id",
        `Invalid \`upsert_cases[].id\` (\`${String(raw.id ?? "")}\`); expected \`tc_<8>\`.`,
        { field: "upsert_cases", ...(typeof raw.id === "string" && { id: raw.id }) },
      );
    }
    const id = raw.id;
    if (seenIds.has(id)) {
      return failPatch("invalid_patch", "duplicate_id", `Duplicate Case ID \`${id}\` in \`upsert_cases\`.`, {
        field: "upsert_cases",
        id,
      });
    }
    seenIds.add(id);

    const safe = checkCanonicalRelPath(raw.path, "upsert_cases");
    if (!safe.ok) return safe;
    const layout = featurePathRefusal(safe.relPath, { rejectRules: true });
    if (layout !== null) {
      return failPatch("layout", layout.code, layout.hint, {
        field: "upsert_cases",
        path: layout.path,
        paths: layout.paths,
        id,
      });
    }
    const fk = fileKind(safe.relPath);
    if (!fk || fk.kind !== "case" || !isValidFeatureSlug(fk.feature)) {
      return failPatch(
        "layout",
        "path_not_allowed",
        `Path \`${safe.relPath}\` in \`upsert_cases\` must be \`features/<feature>/<scenario>.md\`.`,
        { field: "upsert_cases", path: safe.relPath, id },
      );
    }
    const stem = safe.relPath.split("/")[2].slice(0, -".md".length);
    if (stem.includes("..") || stem.endsWith(".") || WINDOWS_RESERVED_STEM_REGEX.test(stem)) {
      return failPatch(
        "invalid_patch",
        "invalid_scenario_filename",
        `Scenario filename \`${stem}.md\` in \`upsert_cases\` is not cross-platform safe.`,
        { field: "upsert_cases", path: safe.relPath, id },
      );
    }

    /** @type {NormalizedCasePatch} */
    const normalized = { path: safe.relPath, feature: fk.feature, id };
    if (raw.title !== undefined) {
      const titleRes = validateTitle(raw.title, "upsert_cases", id);
      if (!titleRes.ok) return titleRes;
      normalized.title = titleRes.title;
    }
    if (raw.priority !== undefined) {
      if (
        typeof raw.priority !== "string" ||
        !/** @type {readonly string[]} */ (CASE_PRIORITY_VALUES).includes(raw.priority)
      ) {
        return failPatch(
          "invalid_patch",
          "invalid_priority",
          `\`${id}\` \`priority\` must be one of ${CASE_PRIORITY_VALUES.join(", ")}.`,
          { field: "upsert_cases", id },
        );
      }
      normalized.priority = /** @type {CasePriority} */ (raw.priority);
    }
    if (raw.verifies !== undefined) {
      const verRes = validateRuleIdList(raw.verifies, "verifies", id, { requireNonEmpty: true });
      if (!verRes.ok) return verRes;
      normalized.verifies = verRes.ids;
    }
    if (raw.requires !== undefined) {
      const reqRes = validateRuleIdList(raw.requires, "requires", id);
      if (!reqRes.ok) return reqRes;
      normalized.requires = reqRes.ids;
    }
    if (raw.observed_via !== undefined) {
      const obsRes = validateRuleIdList(raw.observed_via, "observed_via", id);
      if (!obsRes.ok) return obsRes;
      normalized.observed_via = obsRes.ids;
    }
    if (raw.automates !== undefined) {
      const autRes = validateScalarList(raw.automates, "automates", id);
      if (!autRes.ok) return autRes;
      normalized.automates = autRes.items;
    }
    if (raw.automation !== undefined) {
      if (raw.automation !== null && !CASE_AUTOMATION_VALUES.includes(/** @type {string} */ (raw.automation))) {
        return failPatch(
          "invalid_patch",
          "invalid_automation",
          `\`${id}\` \`automation\` takes \`never\`, or \`null\` to remove it.`,
          { field: "upsert_cases", id },
        );
      }
      normalized.automation = /** @type {"never" | null} */ (raw.automation);
    }
    if (raw.body !== undefined) {
      const bodyRes = validateMarkdownSectionBody(raw.body, "body", id, { allowNullOrEmpty: false });
      if (!bodyRes.ok) return bodyRes;
      normalized.body = /** @type {string} */ (bodyRes.value);
    }
    items.push(normalized);
  }

  return { ok: true, items };
}

/**
 * Validates and normalizes a block-level `delete` array of unique `tc_<8>` IDs.
 * @param {unknown} rawDelete
 * @returns {{ ok: true, ids: string[] } | { ok: false, error: PatchError }}
 */
export function normalizeDeleteCases(rawDelete) {
  if (!Array.isArray(rawDelete)) {
    return failPatch("invalid_patch", "invalid_delete", "`delete` must be an array of `tc_<8>` IDs.", {
      field: "delete",
    });
  }
  /** @type {string[]} */
  const ids = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const raw of rawDelete) {
    if (typeof raw !== "string" || !CASE_ID.test(raw)) {
      return failPatch(
        "invalid_patch",
        "invalid_case_id",
        `Invalid ID \`${String(raw ?? "")}\` in \`delete\`; expected \`tc_<8>\`.`,
        { field: "delete", ...(typeof raw === "string" && { id: raw }) },
      );
    }
    if (seen.has(raw)) {
      return failPatch("invalid_patch", "duplicate_id", `Duplicate Case ID \`${raw}\` in \`delete\`.`, {
        field: "delete",
        id: raw,
      });
    }
    seen.add(raw);
    ids.push(raw);
  }
  return { ok: true, ids };
}

/**
 * Validates and normalizes a `bind_automates` patch array (`{ id, automates }` or `{ id, add?, remove? }`).
 * @param {unknown} rawBindAutomates
 * @returns {{ ok: true, items: NormalizedBindPatch[] } | { ok: false, error: PatchError }}
 */
export function normalizeBindAutomates(rawBindAutomates) {
  if (!Array.isArray(rawBindAutomates)) {
    return failPatch(
      "invalid_patch",
      "invalid_bind_automates",
      "`bind_automates` must be an array of automation binding patch objects.",
      { field: "bind_automates" },
    );
  }
  /** @type {NormalizedBindPatch[]} */
  const items = [];
  /** @type {Set<string>} */
  const seenIds = new Set();

  for (const raw of rawBindAutomates) {
    if (!isPlainObject(raw)) {
      return failPatch("invalid_patch", "invalid_bind_automates", "Each entry in `bind_automates` must be an object.", {
        field: "bind_automates",
      });
    }
    for (const key of Object.keys(raw)) {
      if (!BIND_AUTOMATES_KEYS.has(key)) {
        return failPatch(
          "invalid_patch",
          "unknown_key",
          `Unknown key \`${key}\` in \`bind_automates\`; allowed keys are \`id\`, \`automates\`, \`add\`, \`remove\`.`,
          { field: "bind_automates" },
        );
      }
    }
    if (typeof raw.id !== "string" || !CASE_ID.test(raw.id)) {
      return failPatch(
        "invalid_patch",
        "invalid_case_id",
        `Invalid \`bind_automates[].id\` (\`${String(raw.id ?? "")}\`); expected \`tc_<8>\`.`,
        { field: "bind_automates", ...(typeof raw.id === "string" && { id: raw.id }) },
      );
    }
    const id = raw.id;
    if (seenIds.has(id)) {
      return failPatch("invalid_patch", "duplicate_id", `Duplicate Case ID \`${id}\` in \`bind_automates\`.`, {
        field: "bind_automates",
        id,
      });
    }
    seenIds.add(id);

    const hasAutomates = raw.automates !== undefined;
    const hasAdd = raw.add !== undefined;
    const hasRemove = raw.remove !== undefined;
    if (hasAutomates && (hasAdd || hasRemove)) {
      return failPatch(
        "invalid_patch",
        "mixed_bind_mode",
        `\`${id}\` in \`bind_automates\` cannot mix \`automates\` with \`add\` or \`remove\`.`,
        { field: "bind_automates", id },
      );
    }

    /** @type {NormalizedBindPatch} */
    const normalized = { id };
    if (hasAutomates) {
      const autRes = validateScalarList(raw.automates, "automates", id);
      if (!autRes.ok) return autRes;
      normalized.automates = autRes.items;
    } else {
      if (hasAdd) {
        const addRes = validateScalarList(raw.add, "add", id);
        if (!addRes.ok) return addRes;
        normalized.add = addRes.items;
      }
      if (hasRemove) {
        const remRes = validateScalarList(raw.remove, "remove", id);
        if (!remRes.ok) return remRes;
        normalized.remove = remRes.items;
      }
      if ((normalized.add?.length ?? 0) === 0 && (normalized.remove?.length ?? 0) === 0) {
        return failPatch(
          "invalid_patch",
          "empty_bind_patch",
          `\`${id}\` in \`bind_automates\` must specify \`automates\` or non-empty \`add\`/\`remove\`.`,
          { field: "bind_automates", id },
        );
      }
    }
    items.push(normalized);
  }

  return { ok: true, items };
}

/**
 * Checks per-path and per-feature case-consistency across a set of target `.qa/` paths.
 * @param {readonly string[]} paths
 * @returns {{ ok: true } | { ok: false, error: PatchError }}
 */
function checkBatchCaseConsistency(paths) {
  /** @type {Map<string, string>} */
  const pathByLower = new Map();
  /** @type {Map<string, string>} */
  const featureByLower = new Map();
  for (const p of paths) {
    const lower = p.toLowerCase();
    const prev = pathByLower.get(lower);
    if (prev !== undefined && prev !== p) {
      return failPatch("layout", "path_case_collision", `Mixed casing for path \`${p}\` vs \`${prev}\`.`, {
        path: p,
        paths: [prev, p].sort(byCodeUnit),
      });
    }
    pathByLower.set(lower, p);

    const fk = fileKind(p);
    if (fk) {
      const fLower = fk.feature.toLowerCase();
      const prevF = featureByLower.get(fLower);
      if (prevF !== undefined && prevF !== fk.feature) {
        return failPatch(
          "layout",
          "path_case_collision",
          `Mixed casing for feature folder \`${fk.feature}\` vs \`${prevF}\`.`,
          { path: p, paths: [prevF, fk.feature].sort(byCodeUnit) },
        );
      }
      featureByLower.set(fLower, fk.feature);
    }
  }
  return { ok: true };
}

/**
 * Detects BOM and dominant EOL (`\r\n` vs `\n`) and normalizes existing content.
 * @param {string | null} rawContent
 * @returns {{ exists: boolean, hasBom: boolean, eol: "\r\n" | "\n", normalized: string }}
 */
function unpackBomAndEol(rawContent) {
  if (rawContent === null) {
    return { exists: false, hasBom: false, eol: "\n", normalized: "" };
  }
  const hasBom = rawContent.startsWith("\uFEFF");
  const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
  return { exists: true, hasBom, eol, normalized: normalizeText(rawContent) };
}

/**
 * Restores original EOL and UTF-8 BOM onto normalized text.
 * @param {string} normalizedText
 * @param {{ hasBom: boolean, eol: "\r\n" | "\n" }} meta
 * @returns {string}
 */
function packBomAndEol(normalizedText, meta) {
  const withEol = meta.eol === "\r\n" ? normalizedText.replace(/\n/g, "\r\n") : normalizedText;
  return meta.hasBom ? `\uFEFF${withEol}` : withEol;
}

/**
 * Verifies post-render `parseFile` invariants for one mutated/created `###` block.
 * @param {string} relPath
 * @param {string} renderedBlock
 * @param {string} expectedId
 * @returns {{ ok: true } | { ok: false, error: PatchError }}
 */
function verifyRenderedBlock(relPath, renderedBlock, expectedId) {
  const parsed = parseFile(relPath, renderedBlock);
  const errors = parsed.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0 || parsed.nodes.length !== 1 || parsed.nodes[0].id !== expectedId) {
    return failPatch(
      "render_error",
      errors[0]?.code ?? "post_render_invalid",
      `Rendered block \`${expectedId}\` in \`${relPath}\` failed schema verification.${errors.length > 0 ? ` ${LINT_CODES[errors[0].code].hint}` : ""}`,
      { path: relPath, id: expectedId, diagnostics: errors },
    );
  }
  return { ok: true };
}

/**
 * Renders a brand-new Rule block from a normalized patch item.
 * @param {NormalizedRulePatch} item
 * @returns {{ ok: true, rendered: string } | { ok: false, error: PatchError }}
 */
function renderNewRuleBlock(item) {
  if (item.title === undefined) {
    return failPatch(
      "invalid_patch",
      "missing_title",
      `New Rule \`${item.id}\` in \`${item.path}\` requires \`title\`.`,
      { field: "upsert_rules", path: item.path, id: item.id },
    );
  }
  if (item.statement === undefined) {
    return failPatch(
      "invalid_patch",
      "missing_statement",
      `New Rule \`${item.id}\` in \`${item.path}\` requires \`statement\`.`,
      { field: "upsert_rules", path: item.path, id: item.id },
    );
  }
  /** @type {string[]} */
  const lines = [
    `### ${item.id} ${item.title}`,
    "",
    "```yaml",
    ...(item.depends_on && item.depends_on.length > 0
      ? ["depends_on:", ...item.depends_on.map((id) => `  - ${token(id)}`)]
      : []),
    "```",
    "",
    ...item.statement.split("\n"),
  ];
  if (typeof item.elaboration === "string" && item.elaboration.length > 0) {
    lines.push("", "#### Elaboration", "", ...item.elaboration.split("\n"));
  }
  return { ok: true, rendered: lines.join("\n") };
}

/**
 * Applies a partial `upsert_rules` update onto an existing `### rule_<8>` raw block, preserving
 * omitted fields (heading, YAML fence, statement, elaboration lists/fences) byte-for-byte.
 * @param {string} rawBlock
 * @param {NormalizedRulePatch} item
 * @returns {{ ok: true, rendered: string } | { ok: false, error: PatchError }}
 */
function patchExistingRuleBlock(rawBlock, item) {
  let working = normalizeText(rawBlock).replace(/\n+$/, "");
  if (item.title !== undefined) {
    const lines = working.split("\n");
    lines[0] = `### ${item.id} ${item.title}`;
    working = lines.join("\n");
  }
  if (item.depends_on !== undefined) {
    const updatedYaml = rewriteBlockYamlKeys(working, { depends_on: item.depends_on });
    if (updatedYaml === null) {
      return failPatch(
        "invalid_patch",
        "invalid_yaml_fence",
        `Rule \`${item.id}\` in \`${item.path}\` is missing a closed leading \`yaml\` metadata fence.`,
        { path: item.path, id: item.id },
      );
    }
    working = updatedYaml;
  }

  if (item.statement === undefined && item.elaboration === undefined) {
    return { ok: true, rendered: working };
  }

  const lines = working.split("\n");
  const fence = findLeadingYamlFence(lines);
  if (fence === null) {
    return failPatch(
      "invalid_patch",
      "invalid_yaml_fence",
      `Rule \`${item.id}\` in \`${item.path}\` is missing a closed leading \`yaml\` metadata fence.`,
      { path: item.path, id: item.id },
    );
  }

  const headAndYaml = lines.slice(0, fence.close + 1);
  const bodyLines = lines.slice(fence.close + 1);
  const elabIdx = bodyLines.findIndex((l) => ELABORATION_HEADING.test(l));
  let preElab = elabIdx < 0 ? [...bodyLines] : bodyLines.slice(0, elabIdx);
  /** @type {string[] | null} */
  let elabSection = elabIdx < 0 ? null : bodyLines.slice(elabIdx);

  if (item.statement !== undefined) {
    const stmtStart = preElab.findIndex((l) => l.trim() !== "");
    const nextStmtLines = item.statement.split("\n");
    if (stmtStart < 0) {
      preElab = ["", ...nextStmtLines];
    } else {
      const blankAfter = preElab.slice(stmtStart + 1).findIndex((l) => l.trim() === "");
      const stmtEnd = blankAfter < 0 ? preElab.length : stmtStart + 1 + blankAfter;
      preElab = [...preElab.slice(0, stmtStart), ...nextStmtLines, ...preElab.slice(stmtEnd)];
    }
  }

  if (item.elaboration !== undefined) {
    while (preElab.length > 0 && preElab[preElab.length - 1].trim() === "") {
      preElab.pop();
    }
    if (item.elaboration === null || item.elaboration === "") {
      elabSection = null;
    } else {
      elabSection = ["", "#### Elaboration", "", ...item.elaboration.split("\n")];
    }
  } else if (elabSection !== null && preElab.length > 0 && preElab[preElab.length - 1].trim() !== "") {
    preElab.push("");
  }

  const combined = [...headAndYaml, ...preElab, ...(elabSection ?? [])];
  while (combined.length > 0 && combined[combined.length - 1] === "") {
    combined.pop();
  }
  return { ok: true, rendered: combined.join("\n") };
}

/**
 * Renders a brand-new Case block from a normalized patch item.
 * @param {NormalizedCasePatch} item
 * @returns {{ ok: true, rendered: string } | { ok: false, error: PatchError }}
 */
function renderNewCaseBlock(item) {
  if (item.title === undefined) {
    return failPatch(
      "invalid_patch",
      "missing_title",
      `New Case \`${item.id}\` in \`${item.path}\` requires \`title\`.`,
      { field: "upsert_cases", path: item.path, id: item.id },
    );
  }
  if (item.verifies === undefined || item.verifies.length === 0) {
    return failPatch(
      "invalid_patch",
      "missing_verifies",
      `New Case \`${item.id}\` in \`${item.path}\` requires non-empty \`verifies\`.`,
      { field: "upsert_cases", path: item.path, id: item.id },
    );
  }
  if (item.body === undefined) {
    return failPatch(
      "invalid_patch",
      "missing_body",
      `New Case \`${item.id}\` in \`${item.path}\` requires \`body\`.`,
      { field: "upsert_cases", path: item.path, id: item.id },
    );
  }
  const lines = [
    `### ${item.id} ${item.title}`,
    "",
    "```yaml",
    ...(item.priority !== undefined ? [`priority: ${token(item.priority)}`] : []),
    ...(item.automation ? [`automation: ${token(item.automation)}`] : []),
    "verifies:",
    ...item.verifies.map((id) => `  - ${token(id)}`),
    ...(item.requires && item.requires.length > 0
      ? ["requires:", ...item.requires.map((id) => `  - ${token(id)}`)]
      : []),
    ...(item.observed_via && item.observed_via.length > 0
      ? ["observed_via:", ...item.observed_via.map((id) => `  - ${token(id)}`)]
      : []),
    ...(item.automates && item.automates.length > 0
      ? ["automates:", ...item.automates.map((k) => `  - ${token(k)}`)]
      : []),
    "```",
    "",
    ...item.body.split("\n"),
  ];
  return { ok: true, rendered: lines.join("\n") };
}

/**
 * Applies a partial `upsert_cases` update onto an existing `### tc_<8>` raw block, preserving
 * omitted heading/YAML keys/body verbatim.
 * @param {string} rawBlock
 * @param {NormalizedCasePatch} item
 * @returns {{ ok: true, rendered: string } | { ok: false, error: PatchError }}
 */
function patchExistingCaseBlock(rawBlock, item) {
  let working = normalizeText(rawBlock).replace(/\n+$/, "");
  if (item.title !== undefined) {
    const lines = working.split("\n");
    lines[0] = `### ${item.id} ${item.title}`;
    working = lines.join("\n");
  }

  /** @type {Record<string, string | readonly string[] | null>} */
  const yamlUpdates = {};
  if (item.priority !== undefined) yamlUpdates.priority = item.priority;
  if (item.verifies !== undefined) yamlUpdates.verifies = item.verifies;
  if (item.requires !== undefined) yamlUpdates.requires = item.requires;
  if (item.observed_via !== undefined) yamlUpdates.observed_via = item.observed_via;
  if (item.automates !== undefined) yamlUpdates.automates = item.automates;
  if (item.automation !== undefined) yamlUpdates.automation = item.automation;

  if (Object.keys(yamlUpdates).length > 0) {
    const updatedYaml = rewriteBlockYamlKeys(working, yamlUpdates);
    if (updatedYaml === null) {
      return failPatch(
        "invalid_patch",
        "invalid_yaml_fence",
        `Case \`${item.id}\` in \`${item.path}\` is missing a closed leading \`yaml\` metadata fence.`,
        { path: item.path, id: item.id },
      );
    }
    working = updatedYaml;
  }

  if (item.body !== undefined) {
    const lines = working.split("\n");
    const fence = findLeadingYamlFence(lines);
    if (fence === null) {
      return failPatch(
        "invalid_patch",
        "invalid_yaml_fence",
        `Case \`${item.id}\` in \`${item.path}\` is missing a closed leading \`yaml\` metadata fence.`,
        { path: item.path, id: item.id },
      );
    }
    working = [...lines.slice(0, fence.close + 1), "", ...item.body.split("\n")].join("\n");
  }

  return { ok: true, rendered: working };
}

/**
 * Trims orphaned double blank lines or trailing EOF blank lines left at a post-splice deletion seam.
 * @param {string[]} lines
 * @param {number} seam
 */
function normalizeDeletionSeam(lines, seam) {
  const restAllBlank = seam >= lines.length || lines.slice(seam).every((l) => l.trim() === "");
  if (restAllBlank) {
    lines.splice(seam);
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
      lines.pop();
    }
    if (lines.length > 0) lines.push("");
    return;
  }

  if (seam === 0) {
    while (lines.length > 0 && lines[0].trim() === "") {
      lines.shift();
    }
    return;
  }

  let firstBlank = seam;
  while (firstBlank > 0 && lines[firstBlank - 1].trim() === "") firstBlank--;
  let afterBlank = seam;
  while (afterBlank < lines.length && lines[afterBlank].trim() === "") afterBlank++;
  const blankCount = afterBlank - firstBlank;
  if (blankCount > 1) {
    lines.splice(firstBlank + 1, blankCount - 1);
  }
}

/**
 * Appends newly rendered `###` blocks into `lines`, initializing `# <Humanized Slug>\n\n` if
 * empty/absent, or inserting before any trailing `##` / `#` `stops` boundary following existing
 * `###` blocks.
 * @param {string[]} lines
 * @param {string} slug
 * @param {readonly string[]} newBlocks
 * @returns {string}
 */
function appendRenderedBlocks(lines, slug, newBlocks) {
  if (newBlocks.length === 0) {
    return lines.join("\n");
  }
  const joinedBlocks = newBlocks.join("\n\n").split("\n");
  const curText = lines.join("\n");
  if (curText.trim() === "") {
    return [`# ${humanizeSlug(slug)}`, "", ...joinedBlocks, ""].join("\n");
  }

  const { blocks, stops } = scanBlocks(curText, { alreadyNormalized: true });
  /** @type {number | undefined} */
  let insertBeforeStop;
  if (blocks.length > 0) {
    const lastBlock = blocks[blocks.length - 1];
    insertBeforeStop = stops.find((s) => s > lastBlock.start);
  } else {
    insertBeforeStop = stops.find((s) => /^##(?:\s|$)/.test(lines[s]));
  }

  if (insertBeforeStop !== undefined) {
    let headEnd = insertBeforeStop;
    while (headEnd > 0 && lines[headEnd - 1].trim() === "") headEnd--;
    const nextLines = [
      ...lines.slice(0, headEnd),
      "",
      ...joinedBlocks,
      "",
      ...lines.slice(insertBeforeStop),
    ];
    return nextLines.join("\n");
  }

  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
  return [...trimmed, "", ...joinedBlocks, ""].join("\n");
}

/**
 * Applies a set of block edits, block deletions, and new block creations to one Markdown file while
 * preserving untouched blocks, prose, headings, comments, BOM, and EOL byte-for-byte.
 * @param {{
 *   relPath: string,
 *   slug: string,
 *   rawContent: string | null,
 *   editOps: ReadonlyArray<{ id: string, renderUpdate: (rawBlock: string) => { ok: true, rendered: string } | { ok: false, error: PatchError } }>,
 *   deleteIds: readonly string[],
 *   createOps: ReadonlyArray<{ id: string, renderCreate: () => { ok: true, rendered: string } | { ok: false, error: PatchError } }>,
 *   blockKind: "rule" | "case",
 * }} params
 * @returns {{ ok: true, content: string } | { ok: false, error: PatchError }}
 */
function applyFileBlockOps({ relPath, slug, rawContent, editOps, deleteIds, createOps, blockKind }) {
  const bomEol = unpackBomAndEol(rawContent);
  const scan = scanBlocks(bomEol.normalized, { alreadyNormalized: true });

  /** @type {Map<string, number>} */
  const idCounts = new Map();
  /** @type {Map<string, import("./block-scan.mjs").ScannedBlock>} */
  const blockById = new Map();
  for (const b of scan.blocks) {
    if (!b.isValidId || b.kind !== blockKind) continue;
    idCounts.set(b.id, (idCounts.get(b.id) ?? 0) + 1);
    if (!blockById.has(b.id)) blockById.set(b.id, b);
  }

  for (const id of [...editOps.map((o) => o.id), ...deleteIds, ...createOps.map((o) => o.id)]) {
    if ((idCounts.get(id) ?? 0) > 1) {
      return failPatch(
        "conflict",
        "id_duplicate_in_file",
        `Block ID \`${id}\` appears multiple times in \`${relPath}\`; resolve duplicates before patching.`,
        { path: relPath, id },
      );
    }
  }

  for (const delId of deleteIds) {
    if (!blockById.has(delId)) {
      return failPatch(
        "not_found",
        blockKind === "case" ? "case_not_found" : "rule_not_found",
        `Target ID \`${delId}\` was not found in \`${relPath}\`.`,
        { path: relPath, id: delId, ids: [delId] },
      );
    }
  }

  /** @type {Array<{ kind: "edit", start: number, end: number, replacementLines: string[] } | { kind: "delete", start: number, end: number }>} */
  const splices = [];

  for (const op of editOps) {
    const existing = blockById.get(op.id);
    if (!existing) {
      return failPatch(
        "not_found",
        blockKind === "case" ? "case_not_found" : "rule_not_found",
        `Target ID \`${op.id}\` was not found in \`${relPath}\`.`,
        { path: relPath, id: op.id, ids: [op.id] },
      );
    }
    const updated = op.renderUpdate(existing.rawBlock);
    if (!updated.ok) return updated;
    const verified = verifyRenderedBlock(relPath, updated.rendered, op.id);
    if (!verified.ok) return verified;
    const replacementLines = (updated.rendered + existing.trailingNewlines).split("\n");
    splices.push({
      kind: "edit",
      start: existing.start,
      end: existing.end,
      replacementLines,
    });
  }

  for (const delId of deleteIds) {
    const existing = /** @type {import("./block-scan.mjs").ScannedBlock} */ (blockById.get(delId));
    splices.push({
      kind: "delete",
      start: existing.start,
      end: existing.end,
    });
  }

  /** @type {string[]} */
  const createdBlocks = [];
  for (const op of createOps) {
    const created = op.renderCreate();
    if (!created.ok) return created;
    const verified = verifyRenderedBlock(relPath, created.rendered, op.id);
    if (!verified.ok) return verified;
    createdBlocks.push(created.rendered);
  }

  const lines = bomEol.exists ? [...scan.lines] : [];
  if (splices.length > 0) {
    const ascending = [...splices].sort((a, b) => a.start - b.start);
    /** @type {number[]} */
    const deletionSeams = [];
    let offset = 0;
    for (const s of ascending) {
      const origLen = s.end - s.start;
      const newLen = s.kind === "edit" ? s.replacementLines.length : 0;
      if (s.kind === "delete") {
        deletionSeams.push(s.start + offset);
      }
      offset += newLen - origLen;
    }

    // Splice in descending `start` order without touching indices `< s.start` so earlier blocks'
    // `[start, end)` bounds remain exact throughout the pass.
    for (let i = ascending.length - 1; i >= 0; i--) {
      const s = ascending[i];
      if (s.kind === "edit") {
        lines.splice(s.start, s.end - s.start, ...s.replacementLines);
      } else {
        lines.splice(s.start, s.end - s.start);
      }
    }

    // Normalize blank separators at unique deletion seams in descending post-splice order so
    // normalizing a later seam never invalidates an earlier seam index.
    const uniqueSeamsDesc = [...new Set(deletionSeams)].sort((a, b) => b - a);
    for (const seam of uniqueSeamsDesc) {
      normalizeDeletionSeam(lines, seam);
    }
  }

  const nextNormalized = appendRenderedBlocks(lines, slug, createdBlocks);
  if (blockKind === "case" && deleteIds.length > 0) {
    const postScan = scanBlocks(nextNormalized, { alreadyNormalized: true });
    const remainingCases = postScan.blocks.filter((b) => b.kind === "case" && b.isValidId);
    if (remainingCases.length === 0) {
      return failPatch(
        "invalid_patch",
        "empty_scenario_after_delete",
        `Deleting ${deleteIds.join(", ")} leaves 0 Test Cases in \`${relPath}\`; use whole-file \`deletes\` to remove the entire scenario file.`,
        { path: relPath, ids: [...deleteIds] },
      );
    }
  }

  return { ok: true, content: packBomAndEol(nextNormalized, bomEol) };
}

/**
 * Compiles `upsert_rules` and `retire` operations into whole-file `writes` over `readText`.
 * @param {{
 *   upsertRules?: readonly NormalizedRulePatch[],
 *   retireIds?: readonly string[],
 *   graph: Graph,
 *   readText: ReadQaText,
 *   wholeFilePaths?: readonly string[],
 * }} input
 * @returns {CompileRulePatchesResult}
 */
export function compileRulePatches({ upsertRules = [], retireIds = [], graph, readText, wholeFilePaths = [] }) {
  /** @type {Map<string, NormalizedRulePatch[]>} */
  const upsertsByPath = new Map();
  /** @type {Map<string, string[]>} */
  const retiresByPath = new Map();
  /** @type {string[]} */
  const allPatchPaths = [];

  for (const item of upsertRules) {
    allPatchPaths.push(item.path);
    const list = upsertsByPath.get(item.path) ?? [];
    list.push(item);
    upsertsByPath.set(item.path, list);
  }

  /** @type {string[]} */
  const missingRetires = [];
  for (const id of retireIds) {
    const node = lookup(graph, id);
    if (!node || node.kind !== "rule") {
      missingRetires.push(id);
      continue;
    }
    allPatchPaths.push(node.path);
    const list = retiresByPath.get(node.path) ?? [];
    list.push(id);
    retiresByPath.set(node.path, list);
  }
  if (missingRetires.length > 0) {
    const sorted = [...missingRetires].sort(byCodeUnit);
    return failPatch(
      "not_found",
      "rule_not_found",
      `Rule ID(s) not found in the working graph for \`retire\`: ${sorted.join(", ")}.`,
      { field: "retire", ids: sorted },
    );
  }

  const caseCheck = checkBatchCaseConsistency(allPatchPaths);
  if (!caseCheck.ok) return caseCheck;
  const dualCheck = checkDualWriteConflicts(allPatchPaths, wholeFilePaths);
  if (!dualCheck.ok) return dualCheck;

  const touchedPaths = [...new Set(allPatchPaths)].sort(byCodeUnit);
  /** @type {CompiledPatchWrite[]} */
  const writes = [];

  for (const relPath of touchedPaths) {
    const fk = fileKind(relPath);
    if (!fk || fk.kind !== "rule") {
      return failPatch("layout", "path_not_allowed", `Path \`${relPath}\` is not a valid Rules file.`, { path: relPath });
    }
    const rawContent = readText(relPath);
    /** @type {Set<string>} */
    const existingIds = new Set();
    if (rawContent !== null) {
      const preScan = scanBlocks(rawContent);
      for (const b of preScan.blocks) {
        if (b.kind === "rule" && b.isValidId) existingIds.add(b.id);
      }
    }

    const fileUpserts = upsertsByPath.get(relPath) ?? [];
    const fileRetires = retiresByPath.get(relPath) ?? [];
    /** @type {Array<{ id: string, renderUpdate: (rawBlock: string) => { ok: true, rendered: string } | { ok: false, error: PatchError } }>} */
    const editOps = [];
    /** @type {Array<{ id: string, renderCreate: () => { ok: true, rendered: string } | { ok: false, error: PatchError } }>} */
    const createOps = [];

    for (const item of fileUpserts) {
      if (existingIds.has(item.id)) {
        editOps.push({ id: item.id, renderUpdate: (rawBlock) => patchExistingRuleBlock(rawBlock, item) });
      } else {
        createOps.push({ id: item.id, renderCreate: () => renderNewRuleBlock(item) });
      }
    }

    const applied = applyFileBlockOps({
      relPath,
      slug: fk.feature,
      rawContent,
      editOps,
      deleteIds: fileRetires,
      createOps,
      blockKind: "rule",
    });
    if (!applied.ok) return applied;
    writes.push({ path: relPath, content: applied.content });
  }

  return { ok: true, writes, touchedPaths, retiredIds: [...retireIds] };
}

/**
 * Compiles `upsert_cases` and block-level `delete` operations into whole-file `writes` over `readText`.
 * Dual-mode `delete`: any `deleteId` whose target file is in `wholeFileWritePaths` is skipped here
 * (recorded in `omittedDeleteIds`) so `design write` can apply omission-declaration checks.
 * @param {{
 *   upsertCases?: readonly NormalizedCasePatch[],
 *   deleteIds?: readonly string[],
 *   graph: Graph,
 *   readText: ReadQaText,
 *   wholeFileWritePaths?: readonly string[],
 *   wholeFileDeletePaths?: readonly string[],
 * }} input
 * @returns {CompileCasePatchesResult}
 */
export function compileCasePatches({
  upsertCases = [],
  deleteIds = [],
  graph,
  readText,
  wholeFileWritePaths = [],
  wholeFileDeletePaths = [],
}) {
  const wholeWriteLower = new Set(wholeFileWritePaths.map((p) => toPosix(p).toLowerCase()));
  const wholeDeleteLower = new Set(wholeFileDeletePaths.map((p) => toPosix(p).toLowerCase()));

  /** @type {Map<string, NormalizedCasePatch[]>} */
  const upsertsByPath = new Map();
  /** @type {Map<string, string[]>} */
  const deletesByPath = new Map();
  /** @type {Map<string, string[]>} */
  const upsertedIdsByPath = new Map();
  /** @type {Map<string, string[]>} */
  const deletedIdsByPath = new Map();
  /** @type {string[]} */
  const omittedDeleteIds = [];
  /** @type {string[]} */
  const directPatchPaths = [];

  for (const item of upsertCases) {
    directPatchPaths.push(item.path);
    const list = upsertsByPath.get(item.path) ?? [];
    list.push(item);
    upsertsByPath.set(item.path, list);
    upsertedIdsByPath.set(item.path, [...(upsertedIdsByPath.get(item.path) ?? []), item.id]);
  }

  /** @type {string[]} */
  const missingDeletes = [];
  for (const id of deleteIds) {
    const node = lookup(graph, id);
    if (!node || node.kind !== "case") {
      missingDeletes.push(id);
      continue;
    }
    const lowerPath = node.path.toLowerCase();
    if (wholeWriteLower.has(lowerPath)) {
      omittedDeleteIds.push(id);
      continue;
    }
    if (wholeDeleteLower.has(lowerPath)) {
      return failPatch(
        "dual_write",
        "dual_write_conflict",
        `Path \`${node.path}\` cannot appear in both whole-file \`deletes\` and block-level \`delete\`.`,
        { path: node.path, id },
      );
    }
    // Reject overlap between `upsert_cases` and `delete` only when targeting the same `(path, id)`.
    const sameFileUpsert = upsertCases.find((u) => u.id === id && u.path.toLowerCase() === lowerPath);
    if (sameFileUpsert) {
      return failPatch(
        "invalid_patch",
        "overlapping_case_id",
        `Case ID \`${id}\` cannot appear in both \`upsert_cases\` and \`delete\` for the same file \`${node.path}\`.`,
        { field: "delete", path: node.path, id },
      );
    }
    directPatchPaths.push(node.path);
    deletesByPath.set(node.path, [...(deletesByPath.get(node.path) ?? []), id]);
    deletedIdsByPath.set(node.path, [...(deletedIdsByPath.get(node.path) ?? []), id]);
  }

  if (missingDeletes.length > 0) {
    const sorted = [...missingDeletes].sort(byCodeUnit);
    return failPatch(
      "not_found",
      "case_not_found",
      `Test Case ID(s) not found in the working graph for \`delete\`: ${sorted.join(", ")}.`,
      { field: "delete", ids: sorted },
    );
  }

  const caseCheck = checkBatchCaseConsistency(directPatchPaths);
  if (!caseCheck.ok) return caseCheck;
  const dualCheck = checkDualWriteConflicts(directPatchPaths, [...wholeFileWritePaths, ...wholeFileDeletePaths]);
  if (!dualCheck.ok) return dualCheck;

  const touchedPaths = [...new Set(directPatchPaths)].sort(byCodeUnit);
  /** @type {CompiledPatchWrite[]} */
  const writes = [];

  for (const relPath of touchedPaths) {
    const fk = fileKind(relPath);
    if (!fk || fk.kind !== "case") {
      return failPatch("layout", "path_not_allowed", `Path \`${relPath}\` is not a valid scenario file.`, {
        path: relPath,
      });
    }
    const slug = relPath.split("/")[2].slice(0, -".md".length);
    const rawContent = readText(relPath);
    /** @type {Set<string>} */
    const existingIds = new Set();
    if (rawContent !== null) {
      const preScan = scanBlocks(rawContent);
      for (const b of preScan.blocks) {
        if (b.kind === "case" && b.isValidId) existingIds.add(b.id);
      }
    }

    const fileUpserts = upsertsByPath.get(relPath) ?? [];
    const fileDeletes = deletesByPath.get(relPath) ?? [];
    /** @type {Array<{ id: string, renderUpdate: (rawBlock: string) => { ok: true, rendered: string } | { ok: false, error: PatchError } }>} */
    const editOps = [];
    /** @type {Array<{ id: string, renderCreate: () => { ok: true, rendered: string } | { ok: false, error: PatchError } }>} */
    const createOps = [];

    for (const item of fileUpserts) {
      if (existingIds.has(item.id)) {
        editOps.push({ id: item.id, renderUpdate: (rawBlock) => patchExistingCaseBlock(rawBlock, item) });
      } else {
        createOps.push({ id: item.id, renderCreate: () => renderNewCaseBlock(item) });
      }
    }

    const applied = applyFileBlockOps({
      relPath,
      slug,
      rawContent,
      editOps,
      deleteIds: fileDeletes,
      createOps,
      blockKind: "case",
    });
    if (!applied.ok) return applied;
    writes.push({ path: relPath, content: applied.content });
  }

  return {
    ok: true,
    writes,
    touchedPaths,
    upsertedIdsByPath,
    deletedIdsByPath,
    omittedDeleteIds,
  };
}

/**
 * Compiles `bind_automates` operations (`automates` or `add`/`remove`) into whole-file `writes`
 * over `readText`, preserving untouched YAML keys, order, headings, prose, BOM, and EOL.
 * @param {{
 *   bindAutomates?: readonly NormalizedBindPatch[],
 *   graph: Graph,
 *   readText: ReadQaText,
 *   wholeFilePaths?: readonly string[],
 * }} input
 * @returns {CompileBindPatchesResult}
 */
export function compileBindAutomatesPatches({ bindAutomates = [], graph, readText, wholeFilePaths = [] }) {
  /** @type {Map<string, NormalizedBindPatch[]>} */
  const bindsByPath = new Map();
  /** @type {string[]} */
  const allPaths = [];
  /** @type {string[]} */
  const missingIds = [];

  for (const item of bindAutomates) {
    const node = lookup(graph, item.id);
    if (!node || node.kind !== "case") {
      missingIds.push(item.id);
      continue;
    }
    allPaths.push(node.path);
    bindsByPath.set(node.path, [...(bindsByPath.get(node.path) ?? []), item]);
  }
  if (missingIds.length > 0) {
    const sorted = [...missingIds].sort(byCodeUnit);
    return failPatch(
      "not_found",
      "case_not_found",
      `Test Case ID(s) not found in the working graph for \`bind_automates\`: ${sorted.join(", ")}.`,
      { field: "bind_automates", ids: sorted },
    );
  }

  const caseCheck = checkBatchCaseConsistency(allPaths);
  if (!caseCheck.ok) return caseCheck;
  const dualCheck = checkDualWriteConflicts(allPaths, wholeFilePaths);
  if (!dualCheck.ok) return dualCheck;

  const touchedPaths = [...new Set(allPaths)].sort(byCodeUnit);
  /** @type {CompiledPatchWrite[]} */
  const writes = [];

  for (const relPath of touchedPaths) {
    const fk = fileKind(relPath);
    if (!fk || fk.kind !== "case") {
      return failPatch("layout", "path_not_allowed", `Path \`${relPath}\` is not a valid scenario file.`, {
        path: relPath,
      });
    }
    const slug = relPath.split("/")[2].slice(0, -".md".length);
    const rawContent = readText(relPath);
    if (rawContent === null) {
      const ids = (bindsByPath.get(relPath) ?? []).map((b) => b.id);
      return failPatch(
        "not_found",
        "case_not_found",
        `Scenario file \`${relPath}\` does not exist on disk for \`bind_automates\`.`,
        { path: relPath, ids },
      );
    }

    const fileBinds = bindsByPath.get(relPath) ?? [];
    /** @type {Array<{ id: string, renderUpdate: (rawBlock: string) => { ok: true, rendered: string } | { ok: false, error: PatchError } }>} */
    const editOps = fileBinds.map((item) => ({
      id: item.id,
      renderUpdate: (rawBlock) => {
        /** @type {string[]} */
        let nextAutomates;
        if (item.automates !== undefined) {
          nextAutomates = [...item.automates];
        } else {
          const parsedBlock = parseFile(relPath, rawBlock);
          const blockNode = parsedBlock.nodes.find((n) => n.kind === "case" && n.id === item.id);
          const existing = blockNode?.kind === "case" ? blockNode.automates : [];
          const removeSet = new Set(item.remove ?? []);
          const kept = existing.filter((k) => !removeSet.has(k));
          const seen = new Set(kept);
          const added = (item.add ?? []).filter((k) => !seen.has(k) && (seen.add(k), true));
          nextAutomates = [...kept, ...added];
        }
        const updated = rewriteBlockYamlKeys(rawBlock, { automates: nextAutomates });
        if (updated === null) {
          return failPatch(
            "invalid_patch",
            "invalid_yaml_fence",
            `Case \`${item.id}\` in \`${relPath}\` is missing a closed leading \`yaml\` metadata fence.`,
            { path: relPath, id: item.id },
          );
        }
        return { ok: true, rendered: updated };
      },
    }));

    const applied = applyFileBlockOps({
      relPath,
      slug,
      rawContent,
      editOps,
      deleteIds: [],
      createOps: [],
      blockKind: "case",
    });
    if (!applied.ok) return applied;
    writes.push({ path: relPath, content: applied.content });
  }

  return { ok: true, writes, touchedPaths };
}
