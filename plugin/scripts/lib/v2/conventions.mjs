// @ts-check
// Read-only `conventions` mode and shared secret-scrubbed `.qa/conventions.md` loader for `qa.mjs`.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CANONICAL_TOPICS,
  extractPriorityRubricOverrides,
  parseConventions,
} from "../conventions-parse.mjs";
import { URL_QUERY_CREDENTIAL } from "../access-validate.mjs";
import { credentialIn, scrubText, stripUrlQueries } from "../credentials.mjs";
import { withTrimmedSecrets } from "../execution-guard.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { usageError } from "./args.mjs";
import { normalizeText } from "./parse.mjs";
import { DEFAULT_PRIORITY_RUBRIC } from "./schema.mjs";

/** @import { ConventionsSection, ConventionsTopic } from "../conventions-parse.mjs" */
/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { V2Context, V2Mode, V2Result } from "./modes.mjs" */
/** @import { CasePriority } from "./schema.mjs" */

/**
 * Refusal codes owned by `conventions` mode.
 * @type {readonly string[]}
 */
export const CONVENTIONS_REFUSAL_CODES = Object.freeze([]);

/**
 * Secret loading and text scrubbing dependencies for conventions loading.
 * @typedef {{
 *   loadKnownSecrets: (root: string) => { entries: KnownSecretInput[], headerNames: string[] },
 *   scrubText: (text: unknown, entries?: readonly KnownSecretInput[], headerNames?: readonly string[]) => string,
 * }} ConventionsScrubDeps
 */

/**
 * Minimal file-system and optional scrub dependencies accepted by conventions readers.
 * @typedef {{
 *   fs: {
 *     exists: (path: string) => boolean,
 *     readFile: (path: string, encoding: "utf8") => string,
 *   },
 *   scrub?: Partial<ConventionsScrubDeps>,
 *   loadKnownSecrets?: ConventionsScrubDeps["loadKnownSecrets"],
 *   scrubText?: ConventionsScrubDeps["scrubText"],
 * }} ConventionsReadDeps
 */

/**
 * Dependency shapes accepted by `createConventionsScrubber`: `{ scrub }`, top-level
 * `{ loadKnownSecrets, scrubText }`, or partial/omitted defaults.
 * @typedef {Partial<ConventionsScrubDeps> & {
 *   scrub?: Partial<ConventionsScrubDeps>,
 * }} ConventionsScrubberInputDeps
 */

/**
 * Injectable dependencies for `conventionsMode`.
 * @typedef {{
 *   fs: {
 *     exists: (path: string) => boolean,
 *     readFile: (path: string, encoding: "utf8") => string,
 *   },
 *   scrub: ConventionsScrubDeps,
 * }} ConventionsDeps
 */

/**
 * Resolved scrubber bundle returned by `createConventionsScrubber`.
 * @typedef {{
 *   entries: KnownSecretInput[],
 *   headerNames: string[],
 *   scrub: (text: unknown) => string,
 *   scrubConventions: (text: unknown) => string,
 * }} ConventionsScrubber
 */

const CANONICAL_TOPIC_SET = new Set(/** @type {readonly string[]} */ (CANONICAL_TOPICS));

/** @type {ConventionsDeps} */
export const CONVENTIONS_DEFAULT_DEPS = {
  fs: {
    exists: existsSync,
    readFile: readFileSync,
  },
  scrub: {
    loadKnownSecrets: (root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }),
    scrubText,
  },
};

const HTTP_URL_TAIL = /(https?:\/\/[^\s?#<>`"']+)([?#][^\s<>`"']*?)(?=[.,;:!)\]]*(?:[\s<>`"']|$))/gi;
const OTHER_SCHEME_URL_TAIL = /([a-z][a-z0-9+.-]*:\/\/[^\s<>"'`?#]*)([?#][^\s<>"'`]*)/gi;
const EXTRA_CONVENTION_QUERY_CRED = /(?:^|[?&#])(?:(?:[a-z0-9_.-]*[_-])?(?:token|secret|passwd|password|pwd|signature|credential|jwt|bearer|api[_-]?key|api[_-]?token|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?token|private[_-]?key|client[_-]?secret|session[_-]?id|signing[_-]?key|secret[_-]?key|access[_-]?key|app[_-]?key|master[_-]?key|subscription[_-]?key|security[_-]?token|x-goog-(?:signature|credential|algorithm|date|signedheaders)|x-amz-(?:signature|security-token|credential))|(?:api|auth|access|refresh|id|oauth|private|session|client|csrf|xsrf|security)token|(?:api|private|secret|access|client|signing|app|master)key|(?:client|app|api|webhook|signing)secret|key|sig|code|pass|authorization)=[^\s&#<>"'`]/i;

/**
 * Checks whether a URL's query/fragment tail carries a credential parameter name or known/patterned
 * secret. (`URL_QUERY_CREDENTIAL` backtracks across `?` and `#` to catch fragment secrets too.)
 * @param {string} base
 * @param {string} tail
 * @param {readonly KnownSecretInput[]} entries
 * @returns {boolean}
 */
function hasCredentialInUrlTail(base, tail, entries) {
  return (
    credentialIn(tail, entries) !== null ||
    URL_QUERY_CREDENTIAL.test(`${base}${tail}`) ||
    EXTRA_CONVENTION_QUERY_CRED.test(tail)
  );
}

/**
 * Strips query strings and fragments from URLs in `.qa/conventions.md` only when they carry
 * credential parameter names or recognized/known secrets, preserving benign documentation query
 * strings such as OpenAPI URLs (`?api-docs.json`).
 * @param {string} text
 * @param {readonly KnownSecretInput[]} entries
 * @returns {string}
 */
function scrubConventionUrlQueries(text, entries) {
  const afterHttp = text.replace(HTTP_URL_TAIL, (match, base, tail) =>
    (hasCredentialInUrlTail(base, tail, entries) ? base : match));
  return afterHttp.replace(OTHER_SCHEME_URL_TAIL, (match, base, tail) => {
    if (/^https?:\/\//i.test(base)) return match;
    return hasCredentialInUrlTail(base, tail, entries) ? base : match;
  });
}

/**
 * Safely creates a text scrubber backed by `loadKnownSecrets` + `scrubText` + URL query stripping,
 * expanding whitespace-trimmed secret variants via `withTrimmedSecrets`. Defaults to full
 * `stripUrlQueries` on `.scrub` for runtime/committed execution scrubbing (or pass
 * `{ preserveSafeQueries: true }`) while exposing `.scrubConventions` so `.qa/conventions.md`
 * prose always preserves benign documentation queries.
 * @param {ConventionsScrubberInputDeps | undefined} deps
 * @param {string} qaRoot
 * @param {{ preserveSafeQueries?: boolean }} [options]
 * @returns {ConventionsScrubber}
 */
export function createConventionsScrubber(deps, qaRoot, options = {}) {
  const loadKnownSecretsFn = deps?.scrub?.loadKnownSecrets
    ?? deps?.loadKnownSecrets
    ?? ((root) => loadKnownSecrets(root, undefined, { verifyIgnored: false }));
  const scrubTextFn = deps?.scrub?.scrubText
    ?? deps?.scrubText
    ?? scrubText;
  const preserveSafeQueries = options.preserveSafeQueries === true;
  /** @type {{ entries: KnownSecretInput[], headerNames: string[] }} */
  let bundle = { entries: [], headerNames: [] };
  try {
    bundle = loadKnownSecretsFn(qaRoot);
  } catch {
    // Fall back to baseline 7-pattern and auth-header scrubbing when `.qa/auth` is absent.
  }
  const entries = withTrimmedSecrets(Array.isArray(bundle?.entries) ? bundle.entries : []);
  const headerNames = Array.isArray(bundle?.headerNames) ? [...bundle.headerNames] : [];
  return {
    entries,
    headerNames,
    scrub: (text) => {
      const raw = String(text ?? "");
      const urlScrubbed = preserveSafeQueries
        ? scrubConventionUrlQueries(raw, entries)
        : stripUrlQueries(raw);
      return scrubTextFn(urlScrubbed, entries, headerNames);
    },
    scrubConventions: (text) => {
      const raw = String(text ?? "");
      return scrubTextFn(scrubConventionUrlQueries(raw, entries), entries, headerNames);
    },
  };
}

/**
 * Reads selected topic sections from `.qa/conventions.md`, scrubbed of known secrets and
 * credential-bearing URL query strings, deduplicated in first-seen topic order.
 * @param {ConventionsReadDeps} deps
 * @param {string} qaRoot
 * @param {readonly ConventionsTopic[]} topics
 * @param {(text: unknown) => string} [scrub]
 * @returns {ConventionsSection[]}
 */
export function readConventionsTopics(deps, qaRoot, topics, scrub) {
  const conventionsPath = join(qaRoot, "conventions.md");
  if (!deps.fs.exists(conventionsPath)) return [];
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(conventionsPath, "utf8");
  } catch {
    return [];
  }
  const parsed = parseConventions(normalizeText(rawText));
  /** @type {((text: unknown) => string) | null} */
  let scrubFn = scrub ?? null;
  /** @type {Set<ConventionsTopic>} */
  const seen = new Set();
  /** @type {ConventionsSection[]} */
  const out = [];
  for (const topic of topics) {
    if (seen.has(topic)) continue;
    seen.add(topic);
    const section = parsed.sections[topic];
    if (!section || section.text.trim().length === 0) continue;
    if (scrubFn === null) {
      scrubFn = createConventionsScrubber(deps, qaRoot, { preserveSafeQueries: true }).scrub;
    }
    const text = scrubFn(section.text);
    if (text.trim().length === 0) continue;
    out.push({
      id: section.id,
      heading: section.heading,
      line: section.line,
      text,
      bytes: Buffer.byteLength(text, "utf8"),
    });
  }
  return out;
}

/**
 * Resolves the effective priority rubric by merging any scrubbed team tier overrides under
 * `## Test Design` -> `### Priority` / `### Priority Rubric` in `.qa/conventions.md` over
 * `DEFAULT_PRIORITY_RUBRIC`.
 * @param {ConventionsReadDeps} deps
 * @param {string} qaRoot
 * @param {(text: unknown) => string} [scrub]
 * @returns {Readonly<Record<CasePriority, string>>}
 */
export function readPriorityRubric(deps, qaRoot, scrub) {
  const conventionsPath = join(qaRoot, "conventions.md");
  if (!deps.fs.exists(conventionsPath)) return DEFAULT_PRIORITY_RUBRIC;
  /** @type {string} */
  let rawText;
  try {
    rawText = deps.fs.readFile(conventionsPath, "utf8");
  } catch {
    return DEFAULT_PRIORITY_RUBRIC;
  }
  const overrides = extractPriorityRubricOverrides(parseConventions(normalizeText(rawText)));
  const entries = Object.entries(overrides);
  if (entries.length === 0) return DEFAULT_PRIORITY_RUBRIC;
  const scrubFn = scrub ?? createConventionsScrubber(deps, qaRoot, { preserveSafeQueries: true }).scrub;
  /** @type {Partial<Record<CasePriority, string>>} */
  const scrubbedOverrides = {};
  for (const [tier, value] of entries) {
    if (typeof value !== "string") continue;
    const cleaned = scrubFn(value).trim();
    if (cleaned.length > 0) {
      scrubbedOverrides[/** @type {CasePriority} */ (tier)] = cleaned;
    }
  }
  if (Object.keys(scrubbedOverrides).length === 0) return DEFAULT_PRIORITY_RUBRIC;
  return Object.freeze({ ...DEFAULT_PRIORITY_RUBRIC, ...scrubbedOverrides });
}

/**
 * Parses and validates repeatable or comma-separated `--topic <id>` options.
 * @param {V2Context} ctx
 * @returns {ConventionsTopic[]}
 */
function parseTopicOptions(ctx) {
  const raw = ctx.options.topic;
  if (raw === undefined) {
    throw usageError(
      `\`--topic <id>\` is required; expected one of ${CANONICAL_TOPICS.join(", ")}.`,
      { mode: "conventions", option: "topic" },
    );
  }
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.length === 0) {
    throw usageError(
      `\`--topic <id>\` is required; expected one of ${CANONICAL_TOPICS.join(", ")}.`,
      { mode: "conventions", option: "topic" },
    );
  }
  /** @type {Set<ConventionsTopic>} */
  const seen = new Set();
  /** @type {ConventionsTopic[]} */
  const topics = [];
  for (const item of values) {
    if (typeof item !== "string" || item.trim() === "") {
      throw usageError("`--topic <id>` requires a non-empty topic id.", {
        mode: "conventions",
        option: "topic",
        value: item,
      });
    }
    for (const part of item.split(",")) {
      const id = part.trim();
      if (id === "") {
        throw usageError("`--topic <id>` cannot contain empty topic segments.", {
          mode: "conventions",
          option: "topic",
          value: item,
        });
      }
      if (!CANONICAL_TOPIC_SET.has(id)) {
        throw usageError(
          `Unknown conventions topic \`${id}\`; expected one of ${CANONICAL_TOPICS.join(", ")}.`,
          { mode: "conventions", option: "topic", topic: id },
        );
      }
      const topic = /** @type {ConventionsTopic} */ (id);
      if (!seen.has(topic)) {
        seen.add(topic);
        topics.push(topic);
      }
    }
  }
  return topics;
}

/**
 * The read-only `conventions` mode for `qa.mjs` (`conventions --topic <id>...`).
 * @param {ConventionsDeps} [deps]
 * @returns {V2Mode}
 */
export function conventionsMode(deps = CONVENTIONS_DEFAULT_DEPS) {
  return {
    usage: "conventions --topic <id>...",
    options: { topic: "values" },
    positionals: { min: 0, max: 0 },
    run(_args, ctx) {
      const topics = parseTopicOptions(ctx);
      const conventions = readConventionsTopics(deps, ctx.root, topics);
      return {
        exit: 0,
        json: {
          mode: "conventions",
          ok: true,
          topics,
          conventions,
        },
      };
    },
  };
}
