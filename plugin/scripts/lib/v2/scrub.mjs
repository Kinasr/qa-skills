// @ts-check
// v2 secret-scrubbing facade (Wave 3a): wraps credentials.mjs and index-free header-credential.mjs
// so qa.mjs keeps all imports strictly inside ./lib/v2/*.mjs.
import { URL_QUERY_CREDENTIAL } from "../access-validate.mjs";
import { scrubText, scrubTextCounted, stripUrlQueries } from "../credentials.mjs";
import { isMap, parseYaml } from "../dialect.mjs";
import { GUARD_STOPS } from "../execution-guard.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";
import { normalizeText } from "../markdown.mjs";
import { typedSecrets } from "../typed-secret.mjs";

/** @import { KnownSecretInput } from "../credentials.mjs" */
/** @import { ExecutionGuard, ExecutionGuardStop } from "../execution-guard.mjs" */

// A report's own labels, which stay whatever the password is.
const REPORT_LABEL = /^(\*\*(?:Expected|Seen|Why|Evidence)\.\*\*)/m;

/**
 * Scrub credentials, known secrets, and auth headers from an internal-error hint, returning its
 * first line only. Falls back to the baseline `scrubText` patterns when `root` is null or unreadable.
 * @param {unknown} text
 * @param {string | null} [root]
 * @returns {string}
 */
export function scrubHint(text, root = null) {
  /** @type {import("../header-credential.mjs").KnownSecretsBundle} */
  let bundle = { entries: [], headerNames: [] };
  if (typeof root === "string" && root !== "") {
    try {
      bundle = loadKnownSecrets(root);
    } catch {
      // Fall back to baseline 7-pattern and header scrubbing when `.qa/` is missing or unreadable.
    }
  }
  const scrubbed = scrubText(text ?? "", bundle.entries, bundle.headerNames);
  const firstLine = scrubbed.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine || "Internal error.";
}

/**
 * Masks the passwords a Tester typed in one Execution in the text recorded about it. `missing` is the
 * Access note of one that can't be read any more. An Execution with none leaves text as it is.
 * @param {ExecutionGuard | null} guard
 * @returns {{ mask: (text: string) => string, entries: KnownSecretInput[], missing: string | null }}
 */
export function typedMask(guard) {
  const { entries, missing } = guard === null ? { entries: [], missing: null } : typedSecrets(guard);
  return { mask: (text) => (entries.length === 0 ? text : scrubText(text, entries)), entries, missing };
}

/**
 * A Tester report as it may be saved, once its format is checked: URL queries cut, and every credential
 * masked as `<redacted>`. A header that needs masking is written again from its parsed fields, so it
 * still parses and keeps `reached`, `result` and each row's name and result as reported.
 * @param {string} raw A report that `readTesterReport` accepts.
 * @param {readonly KnownSecretInput[]} [knownSecrets]
 * @param {readonly string[]} [headerNames]
 * @returns {{ text: string, notice: {} | { redacted: true, redacted_count: number, message: string } }} `notice` is what the
 *   command's answer says about it, empty when nothing was masked.
 */
export function maskReport(raw, knownSecrets = [], headerNames = []) {
  const lines = normalizeText(raw).split("\n");
  const open = lines.findIndex((line) => line.trim() !== "");
  const close = lines.findIndex((line, i) => i > open && line.trim() === "```");
  let masked = 0;
  const mask = (/** @type {string} */ text) => {
    // A query is cut whole, so a credential in it is counted here or nowhere.
    const queries = text.match(new RegExp(URL_QUERY_CREDENTIAL.source, "gi"))?.length ?? 0;
    const done = scrubTextCounted(stripUrlQueries(text), knownSecrets, headerNames);
    masked += queries + done.masked;
    return done.text;
  };

  let header = lines.slice(open + 1, close).join("\n");
  // Only its texts are masked and counted: a password may also be one of its own words.
  if (scrubText(stripUrlQueries(header), knownSecrets, headerNames) !== header) {
    const { result, reached, rows, ...rest } = parseYaml(header, open + 2).data;
    const quoted = (/** @type {unknown} */ value) => (typeof value === "string" ? `"${value.replace(/[\\"]/g, "\\$&")}"` : String(value));
    const texts = (/** @type {Record<string, unknown>} */ of) => Object.entries(of).flatMap(([key, value]) =>
      (typeof value === "string" ? [`${key}: ${quoted(key === "reason" && GUARD_STOPS.includes(/** @type {ExecutionGuardStop} */ (value)) ? value : mask(value))}`] : []));
    header = [
      `reached: ${reached}`,
      `result: ${result}`,
      ...texts(rest),
      ...(Array.isArray(rows)
        ? ["rows:", ...rows.filter(isMap).flatMap(({ name, result: own, ...said }) => [`  - name: ${quoted(name)}`, `    result: ${own}`, ...texts(said).map((line) => `    ${line}`)])]
        : []),
    ].join("\n");
  }

  const body = lines.slice(close + 1).join("\n").split(REPORT_LABEL).map((part, i) => (i % 2 === 1 ? part : mask(part))).join("");
  return {
    text: [...lines.slice(0, open + 1), header, ...lines.slice(close, close + 1), body].join("\n"),
    notice: masked === 0 ? {} : {
      redacted: true,
      redacted_count: masked,
      message: `${masked === 1 ? "1 credential was" : `${masked} credentials were`} masked as \`<redacted>\` in the saved report. Its result is unchanged.`,
    },
  };
}
