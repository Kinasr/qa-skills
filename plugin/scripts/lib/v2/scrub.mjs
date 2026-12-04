// @ts-check
// v2 secret-scrubbing facade (Wave 3a): wraps credentials.mjs and index-free header-credential.mjs
// so qa.mjs keeps all imports strictly inside ./lib/v2/*.mjs.
import { scrubText } from "../credentials.mjs";
import { loadKnownSecrets } from "../header-credential.mjs";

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
