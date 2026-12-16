// @ts-check
// v2 IDs (D1, ADR-0078): `rule_`, `tc_`, and `bg_` plus Crockford base32 characters from v1
// `keys.mjs`, plus `mint automation` key generation across default `aut_<6>`, `automation_key_mint`
// recipes, and fixed-prefix `automation_key_pattern` specs.
import { randomBytes } from "node:crypto";
import { ALPHABET, MINTED, PATTERN, drawKey, mintedToken, prefixFits, recipeKey, recipeToken } from "../keys.mjs";

/** @import { AutomationKeyMode } from "../keys.mjs" */

/** @type {RegExp} */
export const RULE_ID = new RegExp(`^rule_[${ALPHABET}]{8}$`);
/** @type {RegExp} */
export const CASE_ID = new RegExp(`^tc_[${ALPHABET}]{8}$`);
/** @type {RegExp} */
export const BUG_ID = new RegExp(`^${MINTED.bg.prefix}[${ALPHABET}]{${MINTED.bg.length}}$`);

/** @type {readonly string[]} */
export const MINT_REFUSAL_CODES = Object.freeze([
  "automation_key_invalid",
  "automation_key_not_mintable",
]);

/** @type {Readonly<{ rule: string, case: string, bug: string }>} */
const PREFIX = Object.freeze({ rule: "rule_", case: "tc_", bug: MINTED.bg.prefix });

/** @type {Readonly<{ rule: number, case: number, bug: number }>} */
const LENGTH = Object.freeze({ rule: 8, case: 8, bug: MINTED.bg.length });

const SMALL_KEYSPACE_ENUM_LIMIT = 4096n;
const MODERATE_SPARSE_ENUM_LIMIT = 65536n;
const MAX_SEGMENT_LENGTH = 64;

/**
 * @typedef {{ kind: "literal", value: string } | { kind: "chars", chars: string, classSource: string, length: number }} FixedPatternSegment
 * @typedef {{ segments: FixedPatternSegment[], totalCapacity: bigint, tokenRegex: RegExp }} FixedAutomationPatternSpec
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} MintRefusal
 * @typedef {{ ok: true, ids: string[] } | { ok: false, refusal: MintRefusal }} DrawAutomationKeysResult
 */

/**
 * Draws an ID of `kind` that is not in `taken`. `draw` is passed to v1 `drawKey`, so a test or the
 * bench generator can use a seeded source.
 * @param {"rule" | "case" | "bug"} kind
 * @param {ReadonlySet<string>} taken
 * @param {(size: number) => Buffer} [draw]
 * @returns {string}
 */
export function drawId(kind, taken, draw = randomBytes) {
  for (;;) {
    const id = PREFIX[kind] + drawKey(LENGTH[kind], draw);
    if (!taken.has(id)) return id;
  }
}

/**
 * Returns `true` if `id` collides with any reserved framework entity ID syntax.
 * @param {string} id
 * @returns {boolean}
 */
export function isFrameworkKeyId(id) {
  return (
    RULE_ID.test(id) ||
    CASE_ID.test(id) ||
    BUG_ID.test(id) ||
    PATTERN.rule.test(id) ||
    PATTERN.case.test(id) ||
    PATTERN.scenario.test(id) ||
    PATTERN.suite.test(id) ||
    PATTERN.boundary.test(id) ||
    PATTERN.bug.test(id)
  );
}

/**
 * Escapes characters for literal placement inside a `RegExp`.
 * @param {string} s
 * @returns {string}
 */
function escapeRegExpLiteral(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {string} ch
 * @returns {number}
 */
function asciiCategory(ch) {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return 1; // 0-9
  if (code >= 65 && code <= 90) return 2; // A-Z
  if (code >= 97 && code <= 122) return 3; // a-z
  return 0;
}

/**
 * Expands a safe ASCII character-class interior (no leading `^` or backslashes) into sorted unique
 * characters, returning `null` if any unsupported construct is encountered.
 * @param {string} inside
 * @returns {string | null}
 */
function expandSafeCharClass(inside) {
  if (inside.length === 0 || inside.startsWith("^") || inside.includes("\\")) return null;
  /** @type {Set<string>} */
  const chars = new Set();
  for (let i = 0; i < inside.length; ) {
    if (i + 2 < inside.length && inside[i + 1] === "-") {
      const start = inside[i];
      const end = inside[i + 2];
      const startCat = asciiCategory(start);
      const endCat = asciiCategory(end);
      if (startCat === 0 || startCat !== endCat || start.charCodeAt(0) > end.charCodeAt(0)) {
        return null;
      }
      for (let c = start.charCodeAt(0); c <= end.charCodeAt(0); c++) {
        chars.add(String.fromCharCode(c));
      }
      i += 3;
      continue;
    }
    const ch = inside[i];
    if (!/^[A-Za-z0-9_]$/.test(ch)) return null;
    chars.add(ch);
    i += 1;
  }
  if (chars.size === 0) return null;
  return [...chars].sort((a, b) => a.charCodeAt(0) - b.charCodeAt(0)).join("");
}

/**
 * Strictly parses a fixed-prefix `automation_key_pattern` consisting of literal `[A-Za-z0-9_-]`
 * segments and fixed-length `[charset]{N}` or `\d{N}` random segments (allowing optional `^`/`$`
 * anchors). Rejects variable prefixes, alternations, lookarounds, and arbitrary regexes as `null`.
 * @param {unknown} rawPattern
 * @returns {FixedAutomationPatternSpec | null}
 */
export function parseFixedAutomationPattern(rawPattern) {
  if (typeof rawPattern !== "string" || rawPattern.length === 0) return null;
  let body = rawPattern;
  if (body.startsWith("^")) body = body.slice(1);
  if (body.endsWith("$")) body = body.slice(0, -1);
  if (body.length === 0) return null;

  /** @type {FixedPatternSegment[]} */
  const segments = [];
  let i = 0;
  while (i < body.length) {
    const litMatch = /^[A-Za-z0-9_-]+/.exec(body.slice(i));
    if (litMatch) {
      // Ensure the literal is not immediately followed by a quantifier (`{`, `?`, `*`, `+`).
      const endIdx = i + litMatch[0].length;
      const nextCh = body[endIdx];
      if (nextCh === "{" || nextCh === "?" || nextCh === "*" || nextCh === "+") return null;
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === "literal") prev.value += litMatch[0];
      else segments.push({ kind: "literal", value: litMatch[0] });
      i = endIdx;
      continue;
    }

    const dMatch = /^\\d\{(\d+)\}/.exec(body.slice(i));
    if (dMatch) {
      const length = Number(dMatch[1]);
      if (!Number.isInteger(length) || length < 1 || length > MAX_SEGMENT_LENGTH) return null;
      segments.push({ kind: "chars", chars: "0123456789", classSource: "[0-9]", length });
      i += dMatch[0].length;
      continue;
    }

    const classMatch = /^\[([^\]]+)\]\{(\d+)\}/.exec(body.slice(i));
    if (classMatch) {
      const chars = expandSafeCharClass(classMatch[1]);
      const length = Number(classMatch[2]);
      if (!chars || !Number.isInteger(length) || length < 1 || length > MAX_SEGMENT_LENGTH) return null;
      segments.push({ kind: "chars", chars, classSource: `[${classMatch[1]}]`, length });
      i += classMatch[0].length;
      continue;
    }

    return null;
  }

  if (segments.length < 2 || segments[0].kind !== "literal" || segments[0].value.length === 0) {
    return null;
  }
  const hasRandom = segments.some((s) => s.kind === "chars");
  if (!hasRandom) return null;

  let totalCapacity = 1n;
  let totalLen = 0;
  let sweepBody = "";
  for (const seg of segments) {
    if (seg.kind === "literal") {
      totalLen += seg.value.length;
      sweepBody += escapeRegExpLiteral(seg.value);
    } else {
      totalLen += seg.length;
      totalCapacity *= BigInt(seg.chars.length) ** BigInt(seg.length);
      sweepBody += `${seg.classSource}{${seg.length}}`;
    }
  }
  if (totalCapacity <= 0n || totalLen > 128) return null;

  const tokenRegex = new RegExp(`(?<![0-9A-Za-z_])(?:${sweepBody})(?![0-9A-Za-z_])`, "g");
  return { segments, totalCapacity, tokenRegex };
}

/**
 * Returns the unanchored global token `RegExp` used by `automationKeysInCode` to sweep test source
 * files for existing Automation keys under the active key mode, or `null` if the mode is invalid or
 * non-mintable.
 * @param {AutomationKeyMode} mode
 * @returns {RegExp | null}
 */
export function automationKeySweepRegex(mode) {
  if (mode.error !== null) return null;
  if (mode.kind === "default") return mintedToken(MINTED.aut);
  if (mode.kind === "recipe") return mode.recipe ? recipeToken(mode.recipe) : null;
  const spec = parseFixedAutomationPattern(mode.raw);
  return spec ? spec.tokenRegex : null;
}

/**
 * Unbiased uniform index in `[0, bound - 1]` using rejection sampling over CSPRNG bytes.
 * Bounded fallback ensures deterministic mock `draw` stubs cannot trigger an infinite loop.
 * @param {number} bound
 * @param {(size: number) => Buffer} draw
 * @returns {number}
 */
function sampleUniformIndex(bound, draw) {
  if (bound <= 1) return 0;
  if (bound <= 256) {
    const limit = Math.floor(256 / bound) * bound;
    for (let attempt = 0; attempt < 64; attempt++) {
      const b = draw(1)[0];
      if (b < limit) return b % bound;
    }
    for (;;) {
      const b = randomBytes(1)[0];
      if (b < limit) return b % bound;
    }
  }
  const limit = Math.floor(65536 / bound) * bound;
  for (let attempt = 0; attempt < 64; attempt++) {
    const buf = draw(2);
    const v = (buf[0] << 8) | buf[1];
    if (v < limit) return v % bound;
  }
  for (;;) {
    const buf = randomBytes(2);
    const v = (buf[0] << 8) | buf[1];
    if (v < limit) return v % bound;
  }
}

/**
 * Synthesizes one candidate key from a parsed `FixedAutomationPatternSpec`.
 * @param {FixedAutomationPatternSpec} spec
 * @param {(size: number) => Buffer} draw
 * @returns {string}
 */
function drawFromSpec(spec, draw) {
  let out = "";
  for (const seg of spec.segments) {
    if (seg.kind === "literal") {
      out += seg.value;
    } else {
      for (let i = 0; i < seg.length; i++) {
        out += seg.chars[sampleUniformIndex(seg.chars.length, draw)];
      }
    }
  }
  return out;
}

/**
 * Enumerates every candidate string produced by `spec` when total keyspace fits within `limit`.
 * @param {FixedAutomationPatternSpec} spec
 * @returns {string[]}
 */
function enumerateSpec(spec) {
  /** @type {string[]} */
  let acc = [""];
  for (const seg of spec.segments) {
    if (seg.kind === "literal") {
      acc = acc.map((prefix) => prefix + seg.value);
    } else {
      for (let pos = 0; pos < seg.length; pos++) {
        /** @type {string[]} */
        const next = [];
        for (const prefix of acc) {
          for (let c = 0; c < seg.chars.length; c++) {
            next.push(prefix + seg.chars[c]);
          }
        }
        acc = next;
      }
    }
  }
  return acc;
}

/**
 * Draws `count` distinct, collision-free Automation keys matching the active `.qa/project.md` mode
 * (`default` `aut_<6>`, `recipe` with `prefix`, or fixed-prefix `automation_key_pattern`).
 * @param {{
 *   count: number,
 *   mode: AutomationKeyMode,
 *   prefix?: string,
 *   taken: ReadonlySet<string>,
 *   draw?: (size: number) => Buffer,
 * }} input
 * @returns {DrawAutomationKeysResult}
 */
export function drawAutomationKeys({ count, mode, prefix, taken, draw = randomBytes }) {
  if (mode.error !== null || mode.pattern === null) {
    return {
      ok: false,
      refusal: {
        code: "automation_key_invalid",
        hint: mode.error ?? "Automation key configuration in `.qa/project.md` is invalid.",
      },
    };
  }

  /** @type {RegExp} */
  const compiledPattern = mode.pattern;
  /** @type {bigint} */
  let totalCapacity;
  /** @type {() => string} */
  let generateOne;
  /** @type {FixedAutomationPatternSpec | null} */
  let fixedSpec = null;

  if (mode.kind === "default") {
    totalCapacity = BigInt(ALPHABET.length) ** BigInt(MINTED.aut.length);
    generateOne = () => MINTED.aut.prefix + drawKey(MINTED.aut.length, draw);
  } else if (mode.kind === "recipe") {
    if (!mode.recipe || typeof prefix !== "string" || !prefixFits(prefix, mode.recipe)) {
      return {
        ok: false,
        refusal: {
          code: "automation_key_invalid",
          hint: "A valid `--prefix` matching the configured `automation_key_mint` recipe is required.",
        },
      };
    }
    const recipe = mode.recipe;
    totalCapacity = BigInt(ALPHABET.length) ** BigInt(recipe.length);
    const recipeChars = recipe.upper ? ALPHABET.toUpperCase() : ALPHABET;
    fixedSpec = {
      segments: [
        { kind: "literal", value: `${prefix}${recipe.separator}` },
        { kind: "chars", chars: recipeChars, classSource: `[${recipeChars}]`, length: recipe.length },
      ],
      totalCapacity,
      tokenRegex: recipeToken(recipe),
    };
    generateOne = () => recipeKey(recipe, prefix, drawKey(recipe.length, draw));
  } else {
    fixedSpec = parseFixedAutomationPattern(mode.raw);
    if (!fixedSpec) {
      return {
        ok: false,
        refusal: {
          code: "automation_key_not_mintable",
          pattern: mode.raw,
          hint: "Configured `automation_key_pattern` cannot be minted automatically; supply keys from your project's minting tool or use `automation_key_mint` / a fixed-prefix pattern such as `aut_[0-9a-z]{8}`.",
        },
      };
    }
    totalCapacity = fixedSpec.totalCapacity;
    const spec = fixedSpec;
    generateOne = () => drawFromSpec(spec, draw);
  }

  /**
   * @param {string} id
   * @returns {boolean}
   */
  const isAvailable = (id) =>
    !taken.has(id) && !isFrameworkKeyId(id) && compiledPattern.test(id);

  /** @type {RegExp | null} */
  const exactRecipePrefixRe = mode.kind === "recipe" && typeof prefix === "string" && mode.recipe
    ? new RegExp(
      `^${escapeRegExpLiteral(`${prefix}${mode.recipe.separator}`)}[${mode.recipe.upper ? ALPHABET.toUpperCase() : ALPHABET}]{${mode.recipe.length}}$`,
    )
    : null;
  let takenMatching = 0;
  for (const key of taken) {
    if (compiledPattern.test(key) && !isFrameworkKeyId(key)) {
      if (exactRecipePrefixRe) {
        if (exactRecipePrefixRe.test(key)) takenMatching += 1;
      } else {
        takenMatching += 1;
      }
    }
  }
  const freeApprox = totalCapacity - BigInt(takenMatching);
  if (freeApprox < BigInt(count)) {
    return {
      ok: false,
      refusal: {
        code: "automation_key_not_mintable",
        reason: "keyspace_exhausted",
        available: Number(freeApprox < 0n ? 0n : freeApprox),
        requested: count,
        hint: `Fewer than ${count} unused key(s) remain in the configured keyspace.`,
      },
    };
  }

  if (
    fixedSpec &&
    (totalCapacity <= SMALL_KEYSPACE_ENUM_LIMIT ||
      (totalCapacity <= MODERATE_SPARSE_ENUM_LIMIT && freeApprox <= SMALL_KEYSPACE_ENUM_LIMIT))
  ) {
    const pool = enumerateSpec(fixedSpec).filter(isAvailable);
    if (pool.length < count) {
      return {
        ok: false,
        refusal: {
          code: "automation_key_not_mintable",
          reason: "keyspace_exhausted",
          available: pool.length,
          requested: count,
          hint: `Only ${pool.length} unused key(s) remain in the configured keyspace, fewer than requested (${count}).`,
        },
      };
    }
    /** @type {string[]} */
    const ids = [];
    const remaining = [...pool];
    for (let i = 0; i < count; i++) {
      const idx = sampleUniformIndex(remaining.length, draw);
      ids.push(remaining[idx]);
      remaining.splice(idx, 1);
    }
    return { ok: true, ids };
  }

  /** @type {Set<string>} */
  const chosen = new Set();
  const maxAttempts = Math.max(10_000, count * 200);
  for (let attempts = 0; chosen.size < count && attempts < maxAttempts; attempts++) {
    const id = generateOne();
    if (!chosen.has(id) && isAvailable(id)) {
      chosen.add(id);
    }
  }
  if (chosen.size < count) {
    return {
      ok: false,
      refusal: {
        code: "automation_key_not_mintable",
        reason: "keyspace_exhausted",
        requested: count,
        hint: "Unable to draw enough distinct unused keys from the configured Automation keyspace.",
      },
    };
  }
  return { ok: true, ids: [...chosen] };
}
