// @ts-check
// Pure leaf parser and structural/secret validator for `.qa/conventions.md` (Schema 7).
// Imports ONLY `./credentials.mjs` so `check-file.mjs` can import this module without
// creating a cycle into `knowledge-file.mjs`, `qa-index.mjs`, or `conventions.mjs`.

import { credentialIn, tokenIn } from "./credentials.mjs";

/** @import { KnownSecretInput } from "./credentials.mjs" */

/**
 * Canonical section IDs routed from `.qa/conventions.md` into skill briefs.
 * @typedef {"general" | "test-design" | "test-code" | "test-data" | "bug-reports" | "requirements" | "audit"} ConventionsTopic
 */

/**
 * A parsed canonical section from `.qa/conventions.md`.
 * @typedef {{
 *   id: ConventionsTopic,
 *   heading: string,
 *   line: number,
 *   text: string,
 *   bytes: number,
 * }} ConventionsSection
 */

/**
 * An unrecognised `##` section heading encountered in `.qa/conventions.md`.
 * @typedef {{
 *   heading: string,
 *   title: string,
 *   line: number,
 * }} ConventionsUnknownSection
 */

/**
 * A repeated canonical `##` section heading encountered in `.qa/conventions.md`.
 * @typedef {{
 *   id: ConventionsTopic,
 *   heading: string,
 *   line: number,
 * }} ConventionsDuplicateSection
 */

/**
 * One raw line of `.qa/conventions.md` with its 1-based line number, section context, and fence state.
 * @typedef {{
 *   line: number,
 *   text: string,
 *   section: string,
 *   fenced: boolean,
 * }} ConventionsLine
 */

/**
 * Parsed structure of `.qa/conventions.md`.
 * Owner: `plugin/scripts/lib/conventions-parse.mjs`.
 * @typedef {{
 *   text: string,
 *   bytes: number,
 *   hasFrontmatter: boolean,
 *   frontmatterLine: number | null,
 *   preamble: string,
 *   sections: Partial<Record<ConventionsTopic, ConventionsSection>>,
 *   unknownSections: ConventionsUnknownSection[],
 *   duplicateSections: ConventionsDuplicateSection[],
 *   lines: ConventionsLine[],
 * }} ConventionsParsed
 */

/**
 * Value-free secret refusal descriptor for `.qa/conventions.md`.
 * Owner: `plugin/scripts/lib/conventions-parse.mjs`.
 * @typedef {{
 *   file: "conventions.md",
 *   section: string,
 *   line: number,
 *   detector: string,
 *   rule: string,
 * }} ConventionsSecretRefusal
 */

/**
 * A validation error or warning produced by `validateConventions`.
 * @typedef {{
 *   code: string,
 *   field?: string,
 *   line?: number,
 *   bytes?: number,
 *   message: string,
 * }} ConventionsProblem
 */

/**
 * Map of canonical section IDs to their canonical `##` Markdown headings.
 * @type {Readonly<Record<ConventionsTopic, string>>}
 */
export const CANONICAL_SECTIONS = Object.freeze({
  general: "## General",
  "test-design": "## Test Design",
  "test-code": "## Test Code",
  "test-data": "## Test Data & Execution",
  "bug-reports": "## Bug Reports",
  requirements: "## Requirements & Deep Dive",
  audit: "## Audit",
});

/**
 * Ordered list of canonical section IDs.
 * @type {readonly ConventionsTopic[]}
 */
export const CANONICAL_TOPICS = /** @type {readonly ConventionsTopic[]} */ (Object.keys(CANONICAL_SECTIONS));

// The threshold is held loose on purpose. Conventions number in the tens and `## General` + `## Test Design`
// form the cached prefix of every `/qa-design` call, so 32 KiB (about 8K tokens) is already large.
/** @type {number} */
export const SIZE_WARNING_BYTES = 32 * 1024;

// A three-digit number followed by a unit (`120 characters`, `250 ms`) is a limit, never a status. A
// counted noun must be plural and whole, so `404 File Not Found` and `504 Timeout` stay statuses.
/** @type {RegExp} */
export const STATUS_CODE = /(?<![\w.])[1-5][0-9]{2}(?![\w.])(?!\s*(?:%|(?:ms|s|secs?|mins?|kb|mb|px|chars|characters|seconds|minutes|hours|days|lines|items|rows|words|bytes|pixels|records|files|cases|steps|times)\b))/gi;

/**
 * Escape a string for safe literal embedding inside a `RegExp`.
 * @param {string} s
 * @returns {string}
 */
export const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Human-readable labels for heuristic SUT-naming detections.
 * @type {Record<string, string>}
 */
export const WHAT = {
  tracker_key: "a tracker key",
  status_code: "a status-code literal",
  role_name: "a role name",
};

// Heuristic detector for behavioral outcome claims that belong in Feature Rules rather than conventions.
/** @type {RegExp} */
export const OUTCOME = /\b(?:returns?|responds?(?: with)?|status(?: code)?(?: is|:)?)\s+[1-5][0-9]{2}\b|\b(?:can['’]t|cannot|must not|may not|is (?:denied|rejected)|is not allowed to)\b/i;

/**
 * Heuristic check for terms in `text` that probably name the system under test: a tracker key,
 * an HTTP status-code literal, or a `project.roles` name.
 * @param {string} text
 * @param {{ trackerPattern: RegExp | null, roles: ReadonlySet<string> | Set<string> }} options
 * @returns {Array<{ code: string, matches: string[] }>}
 */
export function namesOfTheSystem(text, { trackerPattern, roles }) {
  const tokens = text.split(/[^A-Za-z0-9_-]+/).filter(Boolean);
  /** @type {Array<[string, string[]]>} */
  const hits = [
    ["tracker_key", trackerPattern ? tokens.filter((t) => trackerPattern.test(t)) : []],
    ["status_code", [...text.matchAll(STATUS_CODE)].map((m) => m[0])],
    ["role_name", [...roles].filter((r) => new RegExp(`(?<![\\w])${escape(r)}(?![\\w])`).test(text))],
  ];
  return hits.filter(([, matches]) => matches.length).map(([code, matches]) => ({ code, matches }));
}

/** @type {Map<string, ConventionsTopic>} */
const HEADING_TO_ID = new Map(
  /** @type {Array<[ConventionsTopic, string]>} */ (Object.entries(CANONICAL_SECTIONS)).map(([id, heading]) => [
    heading.slice(3).trim(),
    id,
  ]),
);

/** @type {ReadonlySet<string>} */
const RULE_HINT_SECTIONS = new Set(["general", "test-design", "requirements"]);

/**
 * Detect whether a file starting with `---` has accidental YAML frontmatter (vs. a standalone
 * leading thematic break). Returns the 0-based closing `---` line index, or -1 if none.
 * @param {readonly string[]} rawLines
 * @returns {number}
 */
function detectAccidentalFrontmatter(rawLines) {
  if (rawLines.length < 3 || rawLines[0].trim() !== "---") return -1;
  let hasKey = false;
  for (let i = 1; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (trimmed === "---") return hasKey ? i : -1;
    if (/^#{1,6}(?:\s|$)/.test(trimmed) || /^\s*(?:`{3,}|~{3,})/.test(rawLines[i])) return -1;
    if (trimmed === "") continue;
    if (/^\s*[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(rawLines[i])) {
      hasKey = true;
      continue;
    }
    if (/^\s*(?:-\s|#)/.test(rawLines[i])) continue;
    return -1;
  }
  return -1;
}

/**
 * Parse `.qa/conventions.md` with a direct fence-aware `##` line scanner (without `splitFile()`).
 * Leading `---` thematic breaks stay prose; accidental leading YAML frontmatter is recorded in
 * `hasFrontmatter`. `preamble` (excluding an optional `#` title) is concatenated before `## General`
 * separated by `\n\n`.
 * @param {string} text
 * @returns {ConventionsParsed}
 */
export function parseConventions(text) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const bytes = Buffer.byteLength(String(text ?? ""), "utf8");
  const fmEndIdx = detectAccidentalFrontmatter(rawLines);
  const hasFrontmatter = fmEndIdx !== -1;
  const frontmatterLine = hasFrontmatter ? 1 : null;

  /** @type {ConventionsLine[]} */
  const lines = [];
  for (let i = 0; i <= fmEndIdx; i++) {
    lines.push({ line: i + 1, text: rawLines[i], section: "frontmatter", fenced: false });
  }

  /** @type {{ char: string, len: number } | null} */
  let fence = null;
  /** @type {string[]} */
  const preambleLines = [];
  let preambleStartLine = 0;
  let skippedH1 = false;
  /** @type {string} */
  let currentSectionName = "general";
  /** @type {ConventionsTopic | null} */
  let activeCanonicalId = null;
  let inUnknownSection = false;
  /** @type {Map<ConventionsTopic, { line: number, chunks: string[][], current: string[] }>} */
  const canonicalChunks = new Map();
  /** @type {ConventionsUnknownSection[]} */
  const unknownSections = [];
  /** @type {ConventionsDuplicateSection[]} */
  const duplicateSections = [];

  const flushCurrentChunk = () => {
    if (activeCanonicalId === null) return;
    const entry = canonicalChunks.get(activeCanonicalId);
    if (entry && entry.current.length) {
      entry.chunks.push(entry.current);
      entry.current = [];
    }
  };

  for (let i = fmEndIdx + 1; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const lineNum = i + 1;

    if (fence !== null) {
      lines.push({ line: lineNum, text: rawLine, section: currentSectionName, fenced: true });
      const closeMatch = /^\s*(`+|~+)\s*$/.exec(rawLine);
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
        fence = null;
      } else if (activeCanonicalId !== null) {
        canonicalChunks.get(activeCanonicalId)?.current.push(rawLine);
      } else if (!inUnknownSection) {
        preambleLines.push(rawLine);
      }
      if (closeMatch && fence === null) {
        if (activeCanonicalId !== null) canonicalChunks.get(activeCanonicalId)?.current.push(rawLine);
        else if (!inUnknownSection) preambleLines.push(rawLine);
      }
      continue;
    }

    const openMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (openMatch && !(openMatch[1][0] === "`" && openMatch[2].includes("`"))) {
      fence = { char: openMatch[1][0], len: openMatch[1].length };
      lines.push({ line: lineNum, text: rawLine, section: currentSectionName, fenced: true });
      if (activeCanonicalId !== null) canonicalChunks.get(activeCanonicalId)?.current.push(rawLine);
      else if (!inUnknownSection) {
        if (!preambleStartLine) preambleStartLine = lineNum;
        preambleLines.push(rawLine);
      }
      continue;
    }

    const h2Match = /^##\s+(.+?)\s*$/.exec(rawLine);
    if (h2Match) {
      const title = h2Match[1].replace(/\s+#+\s*$/, "").trim();
      const canonicalId = HEADING_TO_ID.get(title) ?? null;
      if (canonicalId !== null) {
        flushCurrentChunk();
        inUnknownSection = false;
        activeCanonicalId = canonicalId;
        currentSectionName = canonicalId;
        const existing = canonicalChunks.get(canonicalId);
        if (existing) {
          duplicateSections.push({
            id: canonicalId,
            heading: CANONICAL_SECTIONS[canonicalId],
            line: lineNum,
          });
        } else {
          canonicalChunks.set(canonicalId, { line: lineNum, chunks: [], current: [] });
        }
      } else {
        flushCurrentChunk();
        activeCanonicalId = null;
        inUnknownSection = true;
        const heading = `## ${title}`;
        currentSectionName = heading;
        unknownSections.push({ heading, title, line: lineNum });
      }
      lines.push({ line: lineNum, text: rawLine, section: currentSectionName, fenced: false });
      continue;
    }

    lines.push({ line: lineNum, text: rawLine, section: currentSectionName, fenced: false });

    if (activeCanonicalId !== null) {
      canonicalChunks.get(activeCanonicalId)?.current.push(rawLine);
    } else if (!inUnknownSection) {
      if (!skippedH1 && /^#(?:\s|$)/.test(rawLine)) {
        skippedH1 = true;
        continue;
      }
      if (!preambleStartLine && rawLine.trim() !== "") preambleStartLine = lineNum;
      preambleLines.push(rawLine);
    }
  }
  flushCurrentChunk();

  const preamble = preambleLines.join("\n").trim();
  /** @type {Partial<Record<ConventionsTopic, ConventionsSection>>} */
  const sections = {};

  for (const id of CANONICAL_TOPICS) {
    const entry = canonicalChunks.get(id);
    const bodyParts = entry ? entry.chunks.map((c) => c.join("\n").trim()).filter(Boolean) : [];
    const bodyText = bodyParts.join("\n\n");
    if (id === "general") {
      const combined = [preamble, bodyText].filter(Boolean).join("\n\n");
      if (entry || combined) {
        sections.general = {
          id: "general",
          heading: CANONICAL_SECTIONS.general,
          line: entry?.line ?? (preambleStartLine || 1),
          text: combined,
          bytes: Buffer.byteLength(combined, "utf8"),
        };
      }
    } else if (entry) {
      sections[id] = {
        id,
        heading: CANONICAL_SECTIONS[id],
        line: entry.line,
        text: bodyText,
        bytes: Buffer.byteLength(bodyText, "utf8"),
      };
    }
  }

  return {
    text: normalized,
    bytes,
    hasFrontmatter,
    frontmatterLine,
    preamble,
    sections,
    unknownSections,
    duplicateSections,
    lines,
  };
}

/**
 * Validate a parsed `.qa/conventions.md` document for raw-line secrets (hard refusals on the
 * 7-pattern floor via `tokenIn` with `code: "token"` and on loaded `knownSecrets` with
 * `code: "secret"`), size warnings, accidental frontmatter, unknown or duplicate canonical headings,
 * and scoped `conventions_rule_hint` checks on `general`, `test-design`, and `requirements`.
 * @param {ConventionsParsed} parsed
 * @param {{ trackerPattern?: RegExp | null, roles?: ReadonlySet<string> | Set<string>, knownSecrets?: readonly KnownSecretInput[] }} [options]
 * @returns {{ errors: ConventionsProblem[], warnings: ConventionsProblem[], secrets: ConventionsSecretRefusal[] }}
 */
export function validateConventions(parsed, options = {}) {
  const trackerPattern = options.trackerPattern ?? null;
  const roles = options.roles ?? new Set();
  const knownSecrets = options.knownSecrets ?? [];
  /** @type {ConventionsProblem[]} */
  const errors = [];
  /** @type {ConventionsProblem[]} */
  const warnings = [];
  /** @type {ConventionsSecretRefusal[]} */
  const secrets = [];

  for (const entry of parsed.lines) {
    const tok = tokenIn(entry.text);
    if (tok) {
      secrets.push({
        file: "conventions.md",
        section: entry.section,
        line: entry.line,
        detector: "tokenIn",
        rule: tok,
      });
      errors.push({
        code: "token",
        field: entry.section,
        line: entry.line,
        message: `line ${entry.line} holds text in the format of ${tok}: conventions never hold credentials; remove it, and revoke it if it is real`,
      });
      continue;
    }
    if (knownSecrets.length > 0) {
      const cred = credentialIn(entry.text, knownSecrets);
      if (cred) {
        secrets.push({
          file: "conventions.md",
          section: entry.section,
          line: entry.line,
          detector: "knownSecrets",
          rule: cred,
        });
        errors.push({
          code: "secret",
          field: entry.section,
          line: entry.line,
          message: `line ${entry.line} holds ${cred}: conventions never hold credentials; remove it, and revoke it if it is real`,
        });
      }
    }
  }

  if (parsed.hasFrontmatter) {
    warnings.push({
      code: "conventions_frontmatter",
      field: "frontmatter",
      line: parsed.frontmatterLine ?? 1,
      message: "`.qa/conventions.md` is plain Markdown and takes no YAML frontmatter; remove the leading `---` block",
    });
  }

  for (const u of parsed.unknownSections) {
    warnings.push({
      code: "unknown_conventions_section",
      field: u.heading,
      line: u.line,
      message: `unknown section \`${u.heading}\` is not routed to any skill brief; move it under a canonical heading (${CANONICAL_TOPICS.map((t) => `\`${CANONICAL_SECTIONS[t]}\``).join(", ")})`,
    });
  }

  for (const d of parsed.duplicateSections) {
    warnings.push({
      code: "duplicate_conventions_section",
      field: d.id,
      line: d.line,
      message: `duplicate section \`${d.heading}\` at line ${d.line}; merge it into the first \`${d.heading}\` section`,
    });
  }

  if (parsed.bytes > SIZE_WARNING_BYTES) {
    warnings.push({
      code: "conventions_size",
      field: "conventions.md",
      line: 1,
      bytes: parsed.bytes,
      message: `conventions file is ${parsed.bytes} bytes, past ${SIZE_WARNING_BYTES}: keep product behavior in Feature Rules and only durable team conventions here`,
    });
  }

  let inPriorityRubricSubsection = false;
  for (const entry of parsed.lines) {
    if (entry.fenced) continue;
    if (entry.section !== "test-design") {
      inPriorityRubricSubsection = false;
    } else if (/^##\s+/.test(entry.text)) {
      inPriorityRubricSubsection = false;
    } else if (/^###\s+priority(?:\s+rubric)?\s*$/i.test(entry.text)) {
      inPriorityRubricSubsection = true;
      continue;
    } else if (/^###(?:\s|$)/.test(entry.text)) {
      inPriorityRubricSubsection = false;
    }
    if (!RULE_HINT_SECTIONS.has(entry.section)) continue;
    if (/^##\s+/.test(entry.text) || entry.section === "frontmatter") continue;
    if (entry.section === "test-design" && inPriorityRubricSubsection) continue;
    const sutHits = namesOfTheSystem(entry.text, { trackerPattern, roles });
    const hasOutcome = OUTCOME.test(entry.text);
    if (!sutHits.length && !hasOutcome) continue;
    const reasons = [
      ...sutHits.map((h) => `${WHAT[h.code]} (${h.matches.join(", ")})`),
      ...(hasOutcome ? ["an outcome assertion"] : []),
    ];
    warnings.push({
      code: "conventions_rule_hint",
      field: entry.section,
      line: entry.line,
      message: `line ${entry.line} in \`${entry.section}\` carries ${reasons.join(" and ")}; if it states system behavior rather than a team convention, move it to a Feature Rule via \`/qa-deep-dive\``,
    });
  }

  return { errors, warnings, secrets };
}

/**
 * Extracts per-tier priority rubric overrides (`P0`–`P3`) from non-fenced lines inside a
 * `### Priority` or `### Priority Rubric` subsection under `## Test Design`.
 * @param {ConventionsParsed} parsed
 * @returns {Partial<Record<"P0" | "P1" | "P2" | "P3", string>>}
 */
export function extractPriorityRubricOverrides(parsed) {
  /** @type {Partial<Record<"P0" | "P1" | "P2" | "P3", string>>} */
  const overrides = {};
  let inSubsection = false;
  /** @type {"P0" | "P1" | "P2" | "P3" | null} */
  let activeTier = null;
  /** @type {string[]} */
  let activeLines = [];

  const flush = () => {
    if (activeTier !== null) {
      const text = activeLines.join(" ").replace(/\s+/g, " ").trim();
      if (text) overrides[activeTier] = text;
    }
    activeTier = null;
    activeLines = [];
  };

  for (const entry of parsed.lines) {
    if (entry.fenced) continue;
    if (entry.section !== "test-design") {
      flush();
      inSubsection = false;
      continue;
    }
    if (/^##\s+/.test(entry.text)) {
      flush();
      inSubsection = false;
      continue;
    }
    if (/^###\s+priority(?:\s+rubric)?\s*$/i.test(entry.text)) {
      flush();
      inSubsection = true;
      continue;
    }
    if (/^###(?:\s|$)/.test(entry.text)) {
      flush();
      inSubsection = false;
      continue;
    }
    if (!inSubsection) continue;

    const trimmed = entry.text.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    const tierMatch = /^(?:[-*+]\s+|\d+\.\s+)?(?:\*\*|`)?(P[0-3])(?:\*\*|`)*(?:\s*[:—–](?:\*\*|`)*\s+|\s+-(?:\*\*|`)*\s+)(.+)$/i.exec(trimmed);
    if (tierMatch) {
      flush();
      activeTier = /** @type {"P0" | "P1" | "P2" | "P3"} */ (tierMatch[1].toUpperCase());
      activeLines.push(tierMatch[2].trim());
      continue;
    }
    if (activeTier !== null && /^\s+\S/.test(entry.text)) {
      activeLines.push(trimmed);
    } else {
      flush();
    }
  }
  flush();
  return overrides;
}
