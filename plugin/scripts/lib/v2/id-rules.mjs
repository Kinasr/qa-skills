// @ts-check
// Shared strict cross-platform identifier grammar for `<TASK-ID>`, `<release-id>`, and `<feature>`. Pure: no I/O.
import { PATTERN } from "../keys.mjs";

/** @typedef {"format" | "double_dot" | "windows_reserved" | "reserved_name"} InvalidIdReason */

/**
 * 1-64 ASCII characters from `[A-Za-z0-9._-]`, starting with alphanumeric and never ending with `.`.
 * @type {RegExp}
 */
export const HARDENED_ID_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-])?$/;

/**
 * Case-insensitive Windows reserved device-name stems (`CON`, `PRN`, `AUX`, `NUL`, `COM0`-`COM9`,
 * `LPT0`-`LPT9`), bare or before the first dot.
 * @type {RegExp}
 */
export const WINDOWS_RESERVED_STEM_REGEX = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/**
 * Lowercase identifier names reserved across `<TASK-ID>` and `<release-id>` to prevent archive
 * layout collisions (such as `.qa/audits/archive/<release-id>/plan.md`).
 * @type {ReadonlySet<string>}
 */
export const RESERVED_NAMES = new Set(["archive", "index", "log", "plan"]);

/**
 * Explains why `value` is not a valid hardened identifier, or returns `null` when valid.
 * Empty or non-string values return `"format"`.
 * @param {unknown} value
 * @returns {InvalidIdReason | null}
 */
export function explainInvalidId(value) {
  if (typeof value !== "string" || !HARDENED_ID_REGEX.test(value)) return "format";
  if (value.includes("..")) return "double_dot";
  if (WINDOWS_RESERVED_STEM_REGEX.test(value)) return "windows_reserved";
  if (RESERVED_NAMES.has(value.toLowerCase())) return "reserved_name";
  return null;
}

/**
 * Whether `value` satisfies all hardened identifier checks.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidHardenedId(value) {
  return explainInvalidId(value) === null;
}

/**
 * Whether `slug` is a valid v2 Feature slug (`PATTERN.slug`) and not a Windows reserved
 * device stem (allowing `plan`, `index`, `log`, `archive`).
 * @param {unknown} slug
 * @returns {slug is string}
 */
export function isValidFeatureSlug(slug) {
  return typeof slug === "string" && PATTERN.slug.test(slug) && !WINDOWS_RESERVED_STEM_REGEX.test(slug);
}

/**
 * Whether `names` contains `target` under case-insensitive comparison.
 * @param {readonly string[] | ReadonlySet<string>} names
 * @param {string} target
 * @returns {boolean}
 */
export function hasCaseInsensitiveMatch(names, target) {
  if (typeof target !== "string") return false;
  const needle = target.toLowerCase();
  for (const name of names) {
    if (typeof name === "string" && name.toLowerCase() === needle) return true;
  }
  return false;
}
