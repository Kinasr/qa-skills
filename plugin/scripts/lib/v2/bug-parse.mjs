// @ts-check
// Pure `.qa/bugs/<bg_8>.md` Markdown/YAML parser and canonical serializer (Wave 4 PR 3).
// Reuses `dialect.mjs:parseYaml`, `render.mjs:quote`, `markdown.mjs:splitFile`, and
// `parse.mjs:normalizeText`. Pure: no I/O.
import { LINE_BREAK, parseYaml } from "../dialect.mjs";
import { splitFile } from "../markdown.mjs";
import { quote } from "../render.mjs";
import { validateAndNormalizeSourceCommits } from "./audit-parse.mjs";
import { byCodeUnit } from "./graph.mjs";
import { normalizeText } from "./parse.mjs";
import {
  BUG_COMMIT_REPOS,
  BUG_FRONTMATTER_KEYS,
  BUG_REQUIRED_KEYS,
  BUG_SECTIONS,
  isValidBugCaseId,
  isValidBugCommitRepo,
  isValidBugFeature,
  isValidBugId,
  isValidBugStatus,
} from "./bug-schema.mjs";

/**
 * @import { BugCommitRepo, BugDoc, BugRefusal, BugSection, BugStatus } from "./bug-schema.mjs"
 */

/**
 * Input shape accepted by `renderBug`.
 * @typedef {{
 *   id: string,
 *   status: BugStatus,
 *   provenance: string,
 *   case: string | null,
 *   features?: readonly string[],
 *   commit_sha: string | null,
 *   commit_repo?: BugCommitRepo | null,
 *   source_commits?: readonly string[],
 *   tracker_key: string | null,
 *   summary: string,
 *   steps_context?: string,
 *   expected_vs_actual?: string,
 *   observed_facts?: readonly string[],
 * }} BugDocInput
 */

/**
 * Result of `parseBug`.
 * @typedef {{ ok: true, doc: BugDoc } | { ok: false, refusal: BugRefusal }} ParseBugResult
 */

/**
 * Result of `renderBug`.
 * @typedef {{ ok: true, text: string } | { ok: false, refusal: BugRefusal }} RenderBugResult
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;

/**
 * Parses and validates a `.qa/bugs/<bg_8>.md` document.
 * @param {string} text
 * @returns {ParseBugResult}
 */
export function parseBug(text) {
  if (typeof text !== "string") {
    return fail("bug_invalid_payload", "Bug file contents must be a string.");
  }
  const normalized = normalizeText(text);
  const lines = normalized.split("\n");
  const split = splitFile(normalized);

  if (split.errors.some((e) => e.code === "conflict_marker")) {
    return fail("bug_invalid_payload", "Resolve git conflict markers before reading the bug file.");
  }
  if (!split.frontmatter) {
    return fail("bug_invalid_payload", "Bug file must start with a closed `---` YAML frontmatter block.", { line: 1 });
  }
  if (split.errors.length > 0) {
    const err = split.errors[0];
    return fail("bug_invalid_payload", `Invalid bug markdown: ${err.message}`, { line: err.line });
  }

  const parsedYaml = parseYaml(split.frontmatter.text, split.frontmatter.firstLine);
  if (parsedYaml.errors.length > 0) {
    const err = parsedYaml.errors[0];
    return fail("bug_invalid_payload", `Invalid bug frontmatter: ${err.message}`, { line: err.line });
  }

  const fm = validateFrontmatter(parsedYaml.data, parsedYaml.keyLines);
  if ("refusal" in fm) return { ok: false, refusal: fm.refusal };

  const bodyRes = parseBody(lines, split.frontmatter.endLine, split.elements);
  if ("refusal" in bodyRes) return { ok: false, refusal: bodyRes.refusal };

  return {
    ok: true,
    doc: {
      ...fm.frontmatter,
      ...bodyRes,
    },
  };
}

/**
 * Validates and renders a `.qa/bugs/<bg_8>.md` document into canonical YAML frontmatter and
 * fixed Markdown sections (`## Summary`, `## Steps / Context`, `## Expected vs. Actual`,
 * `## Observed Facts`).
 * @param {BugDocInput} doc
 * @returns {RenderBugResult}
 */
export function renderBug(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return fail("bug_invalid_payload", "Bug document must be an object.");
  }
  if (!isValidBugId(doc.id)) {
    return fail("bug_invalid_payload", `Invalid bug \`id\` \`${String(doc.id)}\`; expected \`bg_<8>\`.`, {
      field: "id",
      value: doc.id,
    });
  }
  if (!isValidBugStatus(doc.status)) {
    return fail("bug_invalid_payload", "Bug `status` must be `draft` or `published`.", {
      field: "status",
      value: doc.status,
    });
  }
  if (!isNonEmptySingleLine(doc.provenance)) {
    return fail("bug_invalid_payload", "Bug `provenance` must be a non-empty single-line string.", {
      field: "provenance",
    });
  }
  const provenance = doc.provenance.trim();

  if (!isValidBugCaseId(doc.case)) {
    return fail("bug_invalid_payload", "Bug `case` must be `null` or match `tc_<8>`.", {
      field: "case",
      value: doc.case,
    });
  }

  const rawFeatures = doc.features ?? [];
  if (!Array.isArray(rawFeatures) || !rawFeatures.every((f) => isValidBugFeature(f))) {
    return fail("bug_invalid_payload", "Bug `features` must be an array of valid feature slugs.", {
      field: "features",
    });
  }
  const features = [...new Set(rawFeatures)].sort(byCodeUnit);

  if (doc.commit_sha !== null && !isNonEmptySingleLine(doc.commit_sha)) {
    return fail("bug_invalid_payload", "Bug `commit_sha` must be a non-empty single-line string or `null`.", {
      field: "commit_sha",
    });
  }
  const commitSha = doc.commit_sha === null ? null : doc.commit_sha.trim();

  const commitRepo = doc.commit_repo ?? null;
  if (commitRepo !== null && !isValidBugCommitRepo(commitRepo)) {
    return fail("bug_invalid_payload", `Bug \`commit_repo\` must be one of ${BUG_COMMIT_REPOS.join(", ")} or \`null\`.`, {
      field: "commit_repo",
      value: commitRepo,
    });
  }

  const sourceCommitsRes = validateAndNormalizeSourceCommits(doc.source_commits ?? [], undefined, "bug_invalid_payload");
  if ("refusal" in sourceCommitsRes) return { ok: false, refusal: sourceCommitsRes.refusal };
  const sourceCommits = sourceCommitsRes.items;

  if (doc.tracker_key !== null && !isNonEmptySingleLine(doc.tracker_key)) {
    return fail("bug_invalid_payload", "Bug `tracker_key` must be a non-empty single-line string or `null`.", {
      field: "tracker_key",
    });
  }
  const trackerKey = doc.tracker_key === null ? null : doc.tracker_key.trim();

  /** @type {Record<string, string | null | string[]>} */
  const expectedFm = {
    id: doc.id,
    status: doc.status,
    provenance,
    case: doc.case,
    features,
    commit_sha: commitSha,
    ...(commitRepo !== null && { commit_repo: commitRepo }),
    ...(sourceCommits.length > 0 && { source_commits: sourceCommits }),
    tracker_key: trackerKey,
  };

  /** @type {string[]} */
  const fmLines = [
    scalarYamlLine("id", doc.id),
    scalarYamlLine("status", doc.status),
    scalarYamlLine("provenance", provenance),
    scalarYamlLine("case", doc.case),
    ...listYamlLines("features", features),
    scalarYamlLine("commit_sha", commitSha),
    ...(commitRepo !== null ? [scalarYamlLine("commit_repo", commitRepo)] : []),
    ...(sourceCommits.length > 0 ? listYamlLines("source_commits", sourceCommits) : []),
    scalarYamlLine("tracker_key", trackerKey),
  ];
  const fmYaml = renderAndVerifyYaml(fmLines, expectedFm);
  if ("refusal" in fmYaml) return { ok: false, refusal: fmYaml.refusal };

  if (typeof doc.summary !== "string" || normalizeText(doc.summary).trim().length === 0) {
    return fail("bug_invalid_payload", "Bug `summary` must be a non-empty string.", { field: "summary" });
  }
  const summary = normalizeText(doc.summary).trim();

  if (doc.steps_context !== undefined && typeof doc.steps_context !== "string") {
    return fail("bug_invalid_payload", "Bug `steps_context` must be a string.", { field: "steps_context" });
  }
  const stepsContext = normalizeText(doc.steps_context ?? "").trim();

  if (doc.expected_vs_actual !== undefined && typeof doc.expected_vs_actual !== "string") {
    return fail("bug_invalid_payload", "Bug `expected_vs_actual` must be a string.", { field: "expected_vs_actual" });
  }
  const expectedVsActual = normalizeText(doc.expected_vs_actual ?? "").trim();

  const factsRes = normalizeFactList(doc.observed_facts ?? []);
  if ("refusal" in factsRes) return { ok: false, refusal: factsRes.refusal };

  /** @type {string[]} */
  const parts = [fmYaml.text, "", "## Summary", "", summary, "", "## Steps / Context"];
  if (stepsContext.length > 0) {
    parts.push("", stepsContext);
  }
  parts.push("", "## Expected vs. Actual");
  if (expectedVsActual.length > 0) {
    parts.push("", expectedVsActual);
  }
  parts.push("", "## Observed Facts");
  if (factsRes.items.length > 0) {
    parts.push("");
    for (const fact of factsRes.items) {
      parts.push(`- ${fact}`);
    }
  }

  const text = `${parts.join("\n")}\n`;
  const check = parseBug(text);
  if (!check.ok) {
    return fail("bug_invalid_payload", `Rendered bug document failed validation: ${check.refusal.hint}`);
  }
  return { ok: true, text };
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @returns {{
 *   frontmatter: {
 *     id: string,
 *     status: BugStatus,
 *     provenance: string,
 *     case: string | null,
 *     features: string[],
 *     commit_sha: string | null,
 *     commit_repo: BugCommitRepo | null,
 *     source_commits: string[],
 *     tracker_key: string | null,
 *   },
 * } | { refusal: BugRefusal }}
 */
function validateFrontmatter(data, keyLines) {
  for (const key of Object.keys(data)) {
    if (!BUG_FRONTMATTER_KEYS.includes(key)) {
      return {
        refusal: makeRefusal("bug_invalid_payload", `Unexpected frontmatter key \`${key}\`.`, {
          field: key,
          line: keyLines[key] ?? 2,
        }),
      };
    }
  }
  for (const key of BUG_REQUIRED_KEYS) {
    if (!Object.hasOwn(data, key)) {
      return {
        refusal: makeRefusal("bug_invalid_payload", `Missing required frontmatter key \`${key}\`.`, {
          field: key,
        }),
      };
    }
  }

  if (!isValidBugId(data.id)) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "`id` must be a valid `bg_<8>` identifier.", {
        field: "id",
        value: data.id,
        line: keyLines.id ?? 2,
      }),
    };
  }
  if (!isValidBugStatus(data.status)) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "`status` must be `draft` or `published`.", {
        field: "status",
        value: data.status,
        line: keyLines.status ?? 2,
      }),
    };
  }
  if (!isNonEmptySingleLine(data.provenance)) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "`provenance` must be a non-empty single-line string.", {
        field: "provenance",
        line: keyLines.provenance ?? 2,
      }),
    };
  }
  if (!isValidBugCaseId(data.case)) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "`case` must be `null` or match `tc_<8>`.", {
        field: "case",
        value: data.case,
        line: keyLines.case ?? 2,
      }),
    };
  }
  if (!Array.isArray(data.features) || !data.features.every((f) => isValidBugFeature(f))) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "`features` must be a list of valid feature slugs.", {
        field: "features",
        line: keyLines.features ?? 2,
      }),
    };
  }
  if (data.commit_sha !== null && !isNonEmptySingleLine(data.commit_sha)) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "`commit_sha` must be a non-empty single-line string or `null`.", {
        field: "commit_sha",
        line: keyLines.commit_sha ?? 2,
      }),
    };
  }
  const commitRepo = Object.hasOwn(data, "commit_repo") ? data.commit_repo : null;
  if (commitRepo !== null && !isValidBugCommitRepo(commitRepo)) {
    return {
      refusal: makeRefusal(
        "bug_invalid_payload",
        `\`commit_repo\` must be one of ${BUG_COMMIT_REPOS.join(", ")} or \`null\`.`,
        {
          field: "commit_repo",
          value: commitRepo,
          line: keyLines.commit_repo ?? 2,
        },
      ),
    };
  }
  const sourceCommitsRes = Object.hasOwn(data, "source_commits")
    ? validateAndNormalizeSourceCommits(data.source_commits, keyLines.source_commits, "bug_invalid_payload")
    : { items: /** @type {string[]} */ ([]) };
  if ("refusal" in sourceCommitsRes) return sourceCommitsRes;
  if (data.tracker_key !== null && !isNonEmptySingleLine(data.tracker_key)) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "`tracker_key` must be a non-empty single-line string or `null`.", {
        field: "tracker_key",
        line: keyLines.tracker_key ?? 2,
      }),
    };
  }

  return {
    frontmatter: {
      id: data.id,
      status: data.status,
      provenance: data.provenance.trim(),
      case: data.case,
      features: [...data.features],
      commit_sha: data.commit_sha === null ? null : data.commit_sha.trim(),
      commit_repo: commitRepo,
      source_commits: sourceCommitsRes.items,
      tracker_key: data.tracker_key === null ? null : data.tracker_key.trim(),
    },
  };
}

/**
 * @param {readonly string[]} lines
 * @param {number} bodyStartLine 1-based line of closing `---`
 * @param {readonly import("../markdown.mjs").MarkdownElement[]} elements
 * @returns {{ summary: string, steps_context: string, expected_vs_actual: string, observed_facts: string[] } | { refusal: BugRefusal }}
 */
function parseBody(lines, bodyStartLine, elements) {
  /** @type {Set<BugSection>} */
  const seenSections = new Set();
  /** @type {Array<{ section: BugSection, headingLine: number, contentStartIdx: number, endIdx: number }>} */
  const sections = [];

  for (const el of elements) {
    if (el.kind !== "heading") continue;
    if (el.level === 1) {
      return {
        refusal: makeRefusal("bug_invalid_payload", "Level-1 `#` headings are not allowed in bug files.", { line: el.line }),
      };
    }
    if (el.level === 2) {
      if (!isBugSection(el.text)) {
        return {
          refusal: makeRefusal("bug_invalid_payload", `Section \`## ${el.text}\` is not allowed in bug files.`, {
            section: el.text,
            line: el.line,
          }),
        };
      }
      if (seenSections.has(el.text)) {
        return {
          refusal: makeRefusal("bug_invalid_payload", `Duplicate section \`## ${el.text}\`.`, {
            section: el.text,
            line: el.line,
          }),
        };
      }
      seenSections.add(el.text);
      if (sections.length > 0) sections[sections.length - 1].endIdx = el.line - 1;
      sections.push({ section: el.text, headingLine: el.line, contentStartIdx: el.line, endIdx: lines.length });
    }
  }

  for (const required of BUG_SECTIONS) {
    if (!seenSections.has(required)) {
      return {
        refusal: makeRefusal("bug_invalid_payload", `Missing required section \`## ${required}\`.`, {
          section: required,
        }),
      };
    }
  }

  const preambleEnd = sections[0].headingLine - 1;
  for (let i = bodyStartLine; i < preambleEnd; i++) {
    if (lines[i].trim() !== "") {
      return {
        refusal: makeRefusal("bug_invalid_payload", "Body content before the first `##` section is not allowed.", {
          line: i + 1,
        }),
      };
    }
  }

  let summary = "";
  let stepsContext = "";
  let expectedVsActual = "";
  /** @type {string[]} */
  let observedFacts = [];

  for (const sec of sections) {
    const raw = lines.slice(sec.contentStartIdx, sec.endIdx).join("\n").trim();
    if (sec.section === "Summary") {
      if (raw.length === 0) {
        return {
          refusal: makeRefusal("bug_invalid_payload", "Section `## Summary` must not be empty.", {
            section: "Summary",
            line: sec.headingLine,
          }),
        };
      }
      summary = raw;
    } else if (sec.section === "Steps / Context") {
      stepsContext = raw;
    } else if (sec.section === "Expected vs. Actual") {
      expectedVsActual = raw;
    } else if (sec.section === "Observed Facts") {
      observedFacts = parseBulletLines(lines, sec.contentStartIdx, sec.endIdx);
    }
  }

  return {
    summary,
    steps_context: stepsContext,
    expected_vs_actual: expectedVsActual,
    observed_facts: observedFacts,
  };
}

/**
 * @param {readonly string[]} lines
 * @param {number} fromIdx
 * @param {number} endIdx
 * @returns {string[]}
 */
function parseBulletLines(lines, fromIdx, endIdx) {
  /** @type {string[]} */
  const items = [];
  for (let i = fromIdx; i < endIdx; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    items.push(trimmed.startsWith("- ") ? trimmed.slice(2).trim() : trimmed);
  }
  return items;
}

/**
 * @param {readonly string[]} rawFacts
 * @returns {{ items: string[] } | { refusal: BugRefusal }}
 */
function normalizeFactList(rawFacts) {
  if (!Array.isArray(rawFacts)) {
    return { refusal: makeRefusal("bug_invalid_payload", "`observed_facts` must be an array of strings.", { field: "observed_facts" }) };
  }
  /** @type {string[]} */
  const items = [];
  for (const raw of rawFacts) {
    if (typeof raw !== "string") {
      return { refusal: makeRefusal("bug_invalid_payload", "Each `observed_facts` entry must be a string.", { field: "observed_facts" }) };
    }
    const clean = normalizeText(raw).replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (clean.length > 0) items.push(clean);
  }
  return { items };
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptySingleLine(value) {
  return typeof value === "string" && value.trim().length > 0 && !LINE_BREAK.test(value) && !CONTROL_CHARS.test(value);
}

/**
 * @param {string} key
 * @param {string | null} value
 * @returns {string}
 */
function scalarYamlLine(key, value) {
  return value === null ? `${key}: null` : `${key}: ${quote(value)}`;
}

/**
 * @param {string} key
 * @param {readonly string[]} items
 * @returns {string[]}
 */
function listYamlLines(key, items) {
  if (items.length === 0) return [`${key}: []`];
  return [`${key}:`, ...items.map((item) => `  - ${quote(item)}`)];
}

/**
 * @param {readonly string[]} yamlLines
 * @param {Record<string, unknown>} expected
 * @returns {{ text: string } | { refusal: BugRefusal }}
 */
function renderAndVerifyYaml(yamlLines, expected) {
  const inner = yamlLines.join("\n");
  const back = parseYaml(inner, 2);
  if (back.errors.length > 0 || !deepRecordEqual(back.data, expected)) {
    return {
      refusal: makeRefusal("bug_invalid_payload", "Bug frontmatter failed canonical YAML round-trip check."),
    };
  }
  return { text: `---\n${inner}\n---` };
}

/**
 * @param {Record<string, unknown>} actual
 * @param {Record<string, unknown>} expected
 * @returns {boolean}
 */
function deepRecordEqual(actual, expected) {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.hasOwn(actual, key)) return false;
    const a = actual[key];
    const e = expected[key];
    if (Array.isArray(e)) {
      if (!Array.isArray(a) || a.length !== e.length || a.some((v, i) => v !== e[i])) return false;
    } else if (a !== e) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} headingText
 * @returns {headingText is BugSection}
 */
function isBugSection(headingText) {
  return /** @type {readonly string[]} */ (BUG_SECTIONS).includes(headingText);
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {BugRefusal}
 */
function makeRefusal(code, hint, extra = {}) {
  return { code, ...extra, hint };
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: BugRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: makeRefusal(code, hint, extra) };
}
