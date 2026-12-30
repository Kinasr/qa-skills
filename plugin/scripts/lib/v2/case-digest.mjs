// @ts-check
// The digest of a Test Case's text: what a manual result was run with, compared at release proof with
// the same Case at the released commit (ADR-0096). Both sides use this module and nothing else. Pure: no I/O.
import { createHash } from "node:crypto";
import { stripCaseYamlKeys } from "./schema.mjs";

/** How a digest is written: a SHA-256 in lowercase hex. */
const CASE_DIGEST = /^[0-9a-f]{64}$/;

/** Fields that say how a Case is planned and never what its Tester does. */
const PLANNING_KEYS = Object.freeze(["priority", "automation"]);

/**
 * The digest of a raw `### tc_<8>` block, before any masking. It ignores the `priority` and
 * `automation` fields, blank lines at the edges of the `yaml` block and runs of them inside it, blank
 * lines after the Case, a byte order mark, and the kind of line ending. Everything else counts: the
 * title, the other fields and their order, trailing spaces, and a "Repeat for" table. It covers no
 * text outside the block, so not the Case's file or Feature, its Rules, or the team's Conventions.
 * @param {string} rawBlock
 * @returns {string}
 */
export const caseDigest = (rawBlock) => createHash("sha256").update(stripCaseYamlKeys(rawBlock, PLANNING_KEYS), "utf8").digest("hex");

/**
 * Whether `value` is written as a digest of `caseDigest`.
 * @param {unknown} value
 * @returns {value is string}
 */
export const isCaseDigest = (value) => typeof value === "string" && CASE_DIGEST.test(value);
