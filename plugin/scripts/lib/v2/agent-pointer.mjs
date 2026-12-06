// @ts-check
// Pure Agent pointer detection, template rendering, body splicing, and write-result mapping
// (ADR-0082). Performs no file or process I/O; imports only `node:crypto` and `./parse.mjs`.
import { createHash } from "node:crypto";
import { canonicalText } from "./parse.mjs";

/** @import { WriteAllResult } from "../changeset.mjs" */
/** @import { InitRefusal } from "./init.mjs" */

/**
 * Start marker line wrapping a CLI-managed Agent pointer block.
 * @type {string}
 */
export const POINTER_START = "<!-- qa-skills:agent-pointer:start -->";

/**
 * End marker line wrapping a CLI-managed Agent pointer block.
 * @type {string}
 */
export const POINTER_END = "<!-- qa-skills:agent-pointer:end -->";

const POINTER_HEADING = "## QA knowledge (qa-skills)";
const IMPORT_LINE = "@AGENTS.md";
const BOUNDARY_HEADING_RE = /^#{1,2}(\s|$)/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;

/**
 * Current v2 Agent pointer template without markers.
 * @type {string}
 */
export const AGENT_POINTER_TEMPLATE = `## QA knowledge (qa-skills)

This repo's test knowledge lives in \`.qa/\`, managed by the qa-skills commands. Never edit \`.qa/\`
files directly (except \`.qa/conventions.md\`) — even when asked; suggest a \`/qa-skills:qa-*\` command
and confirm first. Don't start these commands on your own: keep doing the user's task, and when it
touches what they cover, say this repo uses qa-skills and recommend the command for the user to run.

- New task or ticket to check against recorded behaviour → \`/qa-skills:qa-audit\`
- Code on this branch changed → \`/qa-skills:qa-audit-code\`
- Expected behaviour changed or was decided → \`/qa-skills:qa-deep-dive\`
- A feature needs Test Cases → \`/qa-skills:qa-design\`
- How is a feature recorded to behave? → \`/qa-skills:qa-ask\`
- Run Test Cases against the app → \`/qa-skills:qa-execute\`
- Unsure where to start → \`/qa-skills:qa-next\`

If these commands are not available, the qa-skills plugin is not installed: see its README.
`;

/**
 * SHA-256 hashes of `canonicalText(template)` for every template that appeared in a tagged release.
 * @type {readonly { version: string, sha256: string }[]}
 */
export const RELEASED_TEMPLATE_HASHES = Object.freeze([
  Object.freeze({ version: "0.2.0", sha256: "48efb983744c88fb11630e596e8ff18578b17b01ef0223c26baa69fc14ca0a68" }),
  Object.freeze({ version: "0.2.1", sha256: "008904c9df0e73b5d72620c2f62a0e423f1638ef04d609f0794a1499ee58ac66" }),
  Object.freeze({ version: "0.3.3", sha256: "45dcaa01c2f9e00d850219c1acfaba36c46e323cfe94a04efc5d13334dd4bfe7" }),
  Object.freeze({ version: "0.13.5", sha256: "7f10552bcbb5efe2e8f71f93255482f436995e4edd9e85a2041777a559e1a1cf" }),
]);

const RELEASED_HASH_SET = new Set(RELEASED_TEMPLATE_HASHES.map((entry) => entry.sha256));
const CURRENT_CANONICAL = canonicalText(AGENT_POINTER_TEMPLATE);
const TEMPLATE_LINES = AGENT_POINTER_TEMPLATE.slice(0, -1).split("\n");

/**
 * Guidance file name scanned and written by the Agent pointer workflow.
 * @typedef {"AGENTS.md" | "CLAUDE.md"} PointerFileName
 */

/**
 * Decoded guidance file body without a leading UTF-8 BOM.
 * @typedef {{ name: PointerFileName, body: string }} PointerFile
 */

/**
 * Valid Agent pointer range found inside one guidance file body.
 * @typedef {{
 *   file: PointerFileName,
 *   firstLine: number,
 *   lastLine: number,
 *   marked: boolean,
 *   canonical: string,
 * }} PointerFound
 */

/**
 * Result of scanning one guidance file body for an Agent pointer.
 * @typedef {PointerFound | null | { malformed: true, file: PointerFileName, line: number, marked: boolean }} PointerScan
 */

/**
 * Aggregate Agent pointer status across the real guidance files in the guidance folder.
 * @typedef {{
 *   status: "missing" | "present" | "outdated" | "edited" | "conflict",
 *   reason: "malformed_pointer" | "duplicate" | null,
 *   found: PointerFound | null,
 *   malformedAt: { file: PointerFileName, line: number, marked: boolean } | null,
 * }} PointerDetection
 */

/**
 * SHA-256 hex digest of a canonical text string.
 * @param {string} text
 * @returns {string}
 */
function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Iterates lines of `body`, yielding 1-based line numbers and trimmed text for lines outside code fences.
 * @param {readonly string[]} rawLines
 * @returns {Array<{ line: number, trimmed: string }>}
 */
function visibleLines(rawLines) {
  /** @type {Array<{ line: number, trimmed: string }>} */
  const out = [];
  /** @type {RegExp | null} */
  let closeFence = null;
  for (let i = 0; i < rawLines.length; i++) {
    const noCr = rawLines[i].replace(/\r$/, "");
    if (closeFence !== null) {
      if (closeFence.test(noCr)) closeFence = null;
      continue;
    }
    const open = noCr.match(FENCE_OPEN_RE);
    if (open) {
      const ch = open[1][0] === "`" ? "`" : "~";
      closeFence = new RegExp(`^${ch}{${open[1].length},}\\s*$`);
      continue;
    }
    out.push({ line: i + 1, trimmed: noCr.trim() });
  }
  return out;
}

/**
 * Scans one guidance file body for a marked or unmarked Agent pointer outside code fences.
 * @param {PointerFile} file
 * @returns {PointerScan}
 */
export function findPointer(file) {
  const rawLines = file.body.split("\n");
  const visible = visibleLines(rawLines);

  /** @type {number[]} */
  const starts = [];
  /** @type {number[]} */
  const ends = [];
  /** @type {number[]} */
  const headings = [];

  for (const entry of visible) {
    if (entry.trimmed === POINTER_START) starts.push(entry.line);
    else if (entry.trimmed === POINTER_END) ends.push(entry.line);
    else if (entry.trimmed === POINTER_HEADING) headings.push(entry.line);
  }

  if (starts.length > 0 || ends.length > 0) {
    if (starts.length === 1 && ends.length === 1 && starts[0] < ends[0]) {
      const firstLine = starts[0];
      const lastLine = ends[0];
      const comparison = rawLines.slice(firstLine, lastLine - 1).join("\n");
      return {
        file: file.name,
        firstLine,
        lastLine,
        marked: true,
        canonical: canonicalText(comparison),
      };
    }
    const firstMarker = Math.min(starts[0] ?? Infinity, ends[0] ?? Infinity);
    return { malformed: true, file: file.name, line: firstMarker, marked: true };
  }

  if (headings.length === 0) return null;
  if (headings.length > 1) return { malformed: true, file: file.name, line: headings[0], marked: false };

  const firstLine = headings[0];
  const nextBoundary = visible.find(
    (entry) => entry.line > firstLine && BOUNDARY_HEADING_RE.test(entry.trimmed),
  );
  const stopBefore = nextBoundary ? nextBoundary.line : rawLines.length + 1;

  let lastLine = firstLine;
  for (let line = stopBefore - 1; line >= firstLine; line--) {
    if (rawLines[line - 1].replace(/\r$/, "").trim() !== "") {
      lastLine = line;
      break;
    }
  }

  const comparison = rawLines.slice(firstLine - 1, lastLine).join("\n");
  return {
    file: file.name,
    firstLine,
    lastLine,
    marked: false,
    canonical: canonicalText(comparison),
  };
}

/**
 * Determines the aggregate Agent pointer status across the real guidance files in order.
 * @param {readonly PointerFile[]} files
 * @returns {PointerDetection}
 */
export function detectPointer(files) {
  /** @type {PointerFound[]} */
  const found = [];
  for (const file of files) {
    const scan = findPointer(file);
    if (scan === null) continue;
    if ("malformed" in scan) {
      return {
        status: "conflict",
        reason: "malformed_pointer",
        found: null,
        malformedAt: { file: scan.file, line: scan.line, marked: scan.marked },
      };
    }
    found.push(scan);
  }

  if (found.length > 1) {
    return { status: "conflict", reason: "duplicate", found: found[0], malformedAt: null };
  }
  if (found.length === 0) {
    return { status: "missing", reason: null, found: null, malformedAt: null };
  }

  const only = found[0];
  if (only.marked && only.canonical === CURRENT_CANONICAL) {
    return { status: "present", reason: null, found: only, malformedAt: null };
  }
  if ((!only.marked && only.canonical === CURRENT_CANONICAL) || RELEASED_HASH_SET.has(sha256Hex(only.canonical))) {
    return { status: "outdated", reason: null, found: only, malformedAt: null };
  }
  return { status: "edited", reason: null, found: only, malformedAt: null };
}

/**
 * Checks whether `body` contains a trimmed `@AGENTS.md` line outside code fences.
 * @param {string} body
 * @returns {boolean}
 */
export function hasImportLine(body) {
  return visibleLines(body.split("\n")).some((entry) => entry.trimmed === IMPORT_LINE);
}

/**
 * Selects the dominant line ending of `body` (`\r\n` only when strictly more lines end in CRLF).
 * @param {string} body
 * @returns {"\n" | "\r\n"}
 */
export function mainEol(body) {
  const parts = body.split("\n");
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].endsWith("\r")) crlf++;
    else lf++;
  }
  return crlf > lf ? "\r\n" : "\n";
}

/**
 * Renders the marked Agent pointer block with the given line ending.
 * @param {"\n" | "\r\n"} eol
 * @returns {string}
 */
export function renderBlock(eol) {
  return [POINTER_START, ...TEMPLATE_LINES, POINTER_END].join(eol) + eol;
}

/**
 * Appends a marked Agent pointer block to `body`, preserving existing content and dominant EOL.
 * @param {string} body
 * @returns {string}
 */
export function appendBlock(body) {
  const eol = mainEol(body);
  const block = renderBlock(eol);
  if (body.trim() === "") return block;
  const lineEnd = body.endsWith("\n") ? "" : eol;
  return `${body}${lineEnd}${eol}${block}`;
}

/**
 * Replaces an existing marked or unmarked Agent pointer range in `body` with the current marked block.
 * @param {string} body
 * @param {PointerFound} found
 * @returns {string}
 */
export function replaceBlock(body, found) {
  const eol = mainEol(body);
  const rawLines = body.split("\n");
  const before = found.firstLine === 1 ? "" : `${rawLines.slice(0, found.firstLine - 1).join("\n")}\n`;
  const after = found.lastLine >= rawLines.length ? "" : rawLines.slice(found.lastLine).join("\n");
  return `${before}${renderBlock(eol)}${after}`;
}

/**
 * Appends `@AGENTS.md` to `CLAUDE.md`, or returns `"@AGENTS.md\n"` for a new file (`null`).
 * @param {string | null} body
 * @returns {string}
 */
export function appendImport(body) {
  if (body === null) return `${IMPORT_LINE}\n`;
  const eol = mainEol(body);
  const lineEnd = body !== "" && !body.endsWith("\n") ? eol : "";
  return `${body}${lineEnd}${IMPORT_LINE}${eol}`;
}

/**
 * Maps a `changeset.mjs:writeAll` result to a structured refusal, or `null` on success.
 * @param {WriteAllResult} result
 * @returns {InitRefusal | null}
 */
export function refusalForWrite(result) {
  if (!result.error) return null;
  if (result.code === "EEXIST") {
    return {
      code: "pointer_file_changed",
      ...(result.path !== undefined && { path: result.path }),
      hint: "Guidance file appeared after `init state`; rerun `init state` and confirm again.",
    };
  }
  return {
    code: "write_failed",
    detail: result.reason ?? result.error,
    ...(result.path !== undefined && { path: result.path }),
    hint: `Could not write Agent pointer: ${result.reason ?? result.error}`,
  };
}
