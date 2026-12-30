// @ts-check
// Argument parsing for qa.mjs (Technical Plan §5, "The MODES table"): `node:util` `parseArgs` over
// a mode's option spec, with every parse problem turned into a `usage_error` refusal (exit 2).
import { parseArgs } from "node:util";

/** @import { V2Action, V2Mode, V2Registry } from "./modes.mjs" */

/**
 * A usage problem: always exit 2 with a `usage_error` refusal naming the synopsis to follow.
 * @typedef {{ code: "usage_error", hint: string, [fact: string]: unknown }} UsageRefusal
 * @typedef {Error & { refusal: UsageRefusal }} UsageError
 */

/**
 * @param {string} hint
 * @param {Record<string, unknown>} [facts]
 * @returns {UsageError}
 */
export function usageError(hint, facts = {}) {
  const error = /** @type {UsageError} */ (new Error(hint));
  error.refusal = { code: "usage_error", ...facts, hint };
  return error;
}

/**
 * @param {unknown} error
 * @returns {error is UsageError}
 */
export const isUsageError = (error) => error instanceof Error && "refusal" in error;

/**
 * Parses a positive whole-number CLI option (`1..max`), returning `defaultValue` when omitted.
 * @overload
 * @param {unknown} raw
 * @param {{ mode: string, action: string | null, option?: string, defaultValue: number, max?: number }} opts
 * @returns {number}
 */
/**
 * @overload
 * @param {unknown} raw
 * @param {{ mode: string, action: string | null, option?: string, defaultValue?: undefined, max?: number }} opts
 * @returns {number | undefined}
 */
/**
 * @param {unknown} raw
 * @param {{ mode: string, action: string | null, option?: string, defaultValue?: number, max?: number }} opts
 * @returns {number | undefined}
 */
export function parsePositiveIntOption(raw, { mode, action, option = "limit", defaultValue, max }) {
  if (raw === undefined) return defaultValue;
  const str = String(raw).trim();
  const message =
    max !== undefined
      ? `\`--${option}\` must be a whole number from 1 to ${max}.`
      : `\`--${option}\` must be a positive whole number.`;
  if (!/^[1-9]\d*$/.test(str)) {
    throw usageError(message, { mode, action, [option]: raw });
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 1 || (max !== undefined && n > max)) {
    throw usageError(message, { mode, action, [option]: raw });
  }
  return n;
}

/**
 * Parses a non-negative whole-number CLI option (`0..`), returning `defaultValue` (default `0`) when omitted.
 * @overload
 * @param {unknown} raw
 * @param {{ mode: string, action: string | null, option?: string, defaultValue: undefined }} opts
 * @returns {number | undefined}
 */
/**
 * @overload
 * @param {unknown} raw
 * @param {{ mode: string, action: string | null, option?: string, defaultValue?: number }} opts
 * @returns {number}
 */
/**
 * @param {unknown} raw
 * @param {{ mode: string, action: string | null, option?: string, defaultValue?: number | undefined }} opts
 * @returns {number | undefined}
 */
export function parseNonNegativeIntOption(raw, opts) {
  const { mode, action, option = "offset" } = opts;
  const fallback = Object.hasOwn(opts, "defaultValue") ? opts.defaultValue : 0;
  if (raw === undefined) return fallback;
  const str = String(raw).trim();
  const message = `\`--${option}\` must be a non-negative whole number.`;
  if (!/^\d+$/.test(str)) {
    throw usageError(message, { mode, action, [option]: raw });
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw usageError(message, { mode, action, [option]: raw });
  }
  return n;
}

/**
 * One parsed call: the mode, the action (`null` for a mode without actions), the action entry,
 * its positionals and options, and `--root` when given.
 * @typedef {{
 *   mode: string,
 *   action: string | null,
 *   entry: V2Action,
 *   positionals: string[],
 *   options: Record<string, string | string[] | boolean | undefined>,
 *   root: string | undefined,
 * }} ParsedCall
 */

/**
 * Every synopsis in the registry, for an unknown mode or action.
 * @param {V2Registry} registry
 * @returns {string}
 */
export function usageOf(registry) {
  return Object.values(registry).flatMap((m) => (m.actions ? Object.values(m.actions).map((a) => a.usage) : [m.usage])).join(" | ");
}

/**
 * Parses `argv` against the registry. `--root <dir>` is read here for every action and is in no
 * action's spec.
 * @param {readonly string[]} argv
 * @param {V2Registry} registry
 * @returns {ParsedCall}
 */
export function parseCall(argv, registry) {
  const mode = argv[0];
  const def = mode === undefined ? undefined : registry[mode];
  if (!mode || !def) throw usageError(`Usage: ${usageOf(registry)}`, { mode: mode ?? null });
  const { action, entry, rest } = pickAction(def, argv);
  const { values: rawValues, positionals } = entry.tailOptions
    ? parseTailOptions(rest, mode, action, entry)
    : parseStandardOptions(rest, mode, action, entry);
  const { min, max } = entry.positionals;
  if (positionals.length < min || positionals.length > max) {
    throw usageError(`Usage: ${entry.usage}`, { mode, action, positionals: positionals.length });
  }
  const { root, ...values } = rawValues;
  return { mode, action, entry, positionals, options: values, root: typeof root === "string" ? root : undefined };
}

/**
 * @param {readonly string[]} rest
 * @param {string} mode
 * @param {string | null} action
 * @param {V2Action} entry
 * @returns {{ values: Record<string, string | string[] | boolean | undefined>, positionals: string[] }}
 */
function parseStandardOptions(rest, mode, action, entry) {
  /** @type {Record<string, { type: "string" | "boolean", multiple?: boolean }>} */
  const options = { root: { type: "string" } };
  for (const [name, kind] of Object.entries(entry.options)) {
    options[name] = kind === "values" ? { type: "string", multiple: true } : { type: kind === "value" ? "string" : "boolean" };
  }
  /** @type {{ values: Record<string, string | string[] | boolean | undefined>, positionals: string[], tokens: Array<{ kind: string, name?: string }> }} */
  let parsed;
  try {
    parsed = /** @type {typeof parsed} */ (parseArgs({ args: [...rest], options, strict: true, allowPositionals: true, tokens: true }));
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "ERR_PARSE_ARGS";
    throw usageError(`Usage: ${entry.usage}`, { mode, action, error: code });
  }
  for (const name of Object.keys(options)) {
    if (name !== "root" && entry.options[name] === "values") continue;
    const count = parsed.tokens.filter((t) => t.kind === "option" && t.name === name).length;
    if (count > 1) throw usageError(`Give \`--${name}\` once. Usage: ${entry.usage}`, { mode, action, option: name });
  }
  return { values: parsed.values, positionals: parsed.positionals };
}

/**
 * @param {readonly string[]} rest
 * @param {string} mode
 * @param {string | null} action
 * @param {V2Action} entry
 * @returns {{ values: Record<string, string | string[] | boolean | undefined>, positionals: string[] }}
 */
function parseTailOptions(rest, mode, action, entry) {
  const allowed = new Set(entry.tailOptions);
  /** @type {Record<string, string | string[] | boolean | undefined>} */
  const values = {};
  /** @type {Map<string, number>} */
  const counts = new Map();
  /** @type {string[]} */
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq < 0 ? token.slice(2) : token.slice(2, eq);
      if (allowed.has(name)) {
        const count = (counts.get(name) ?? 0) + 1;
        counts.set(name, count);
        if (count > 1) throw usageError(`Give \`--${name}\` once. Usage: ${entry.usage}`, { mode, action, option: name });
        if (eq >= 0) {
          values[name] = token.slice(eq + 1);
        } else if (i + 1 < rest.length) {
          values[name] = rest[++i];
        } else {
          throw usageError(`Usage: ${entry.usage}`, { mode, action, error: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE", option: name });
        }
        continue;
      }
    }
    positionals.push(token);
  }
  return { values, positionals };
}

/**
 * @param {V2Mode} def
 * @param {readonly string[]} argv
 * @returns {{ action: string | null, entry: V2Action, rest: readonly string[] }}
 */
function pickAction(def, argv) {
  if (!def.actions) return { action: null, entry: /** @type {V2Action} */ (def), rest: argv.slice(1) };
  const action = argv[1];
  if (def.defaultAction !== undefined && (action === undefined || action.startsWith("--"))) {
    const defaultEntry = def.actions[def.defaultAction];
    if (defaultEntry) return { action: def.defaultAction, entry: defaultEntry, rest: argv.slice(1) };
  }
  const entry = action === undefined ? undefined : def.actions[action];
  if (!action || !entry) throw usageError(`Usage: ${Object.values(def.actions).map((a) => a.usage).join(" | ")}`, { mode: argv[0], action: action ?? null });
  return { action, entry, rest: argv.slice(2) };
}

