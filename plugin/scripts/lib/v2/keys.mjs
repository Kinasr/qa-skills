// @ts-check
// v2 IDs (D1, ADR-0078): `rule_`, `tc_`, and `bg_` plus 8 characters from the v1 alphabet, opaque,
// global, never reused. The alphabet, MINTED shapes, and draw come from v1 keys.mjs, so both
// lines mint the same way.
import { randomBytes } from "node:crypto";
import { ALPHABET, MINTED, drawKey } from "../keys.mjs";

/** @type {RegExp} */
export const RULE_ID = new RegExp(`^rule_[${ALPHABET}]{8}$`);
/** @type {RegExp} */
export const CASE_ID = new RegExp(`^tc_[${ALPHABET}]{8}$`);
/** @type {RegExp} */
export const BUG_ID = new RegExp(`^${MINTED.bg.prefix}[${ALPHABET}]{${MINTED.bg.length}}$`);

/** @type {Readonly<{ rule: string, case: string, bug: string }>} */
const PREFIX = Object.freeze({ rule: "rule_", case: "tc_", bug: MINTED.bg.prefix });

/** @type {Readonly<{ rule: number, case: number, bug: number }>} */
const LENGTH = Object.freeze({ rule: 8, case: 8, bug: MINTED.bg.length });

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
