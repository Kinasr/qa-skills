#!/usr/bin/env node
// @ts-check
// The v2 entry point (D7, ADR-0077). Zero dependencies; every call prints one compact
// single-line JSON object by default (`QA_PRETTY=1` prints 2-space formatted JSON), `mode`
// first, and exits 0 (ok), 1 (refused) or 2 (usage error).
//
//   node qa.mjs <mode> [<action>] [<argument>...] [--<option> [<value>]]... [--root <dir>]
//
// `--root` names the `.qa/` folder; by default it is the nearest `.qa/` above the current folder.
// project.md is read with readProject before any action runs, so a v1 or malformed tree is
// refused up front. Before that, a `.qa/` write that an earlier command left unfinished is repaired
// and reported, whatever this command does (ADR-0094). It does not use v1 cli.mjs `runCommand`,
// which attaches v1 migration status and the v1 schema guard.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isUsageError, parseCall, usageError } from "./lib/v2/args.mjs";
import { resolveDefaultQaRoot } from "./lib/v2/init.mjs";
import { emptyOverlayState, gateAccessOverlay, loadProjectOverlay } from "./lib/v2/local-overlay.mjs";
import { MODES } from "./lib/v2/modes.mjs";
import { normalizeText } from "./lib/v2/parse.mjs";
import { readProject } from "./lib/v2/schema-guard.mjs";
import { scrubHint } from "./lib/v2/scrub.mjs";
import { recoverQaV2 } from "./lib/v2/write-qa.mjs";

/** @import { V2OptionalProjectAction, V2Result } from "./lib/v2/modes.mjs" */
/** @import { QaRecoveryNotes } from "./lib/v2/write-qa.mjs" */

const cwd = process.cwd();

/**
 * The nearest `.qa/` folder at or above `from`, or `null`.
 * @param {string} from
 * @returns {string | null}
 */
function findRoot(from) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const candidate = join(dir, ".qa");
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * @param {string} path
 * @returns {string | null}
 */
function readOrNull(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// What the repair of an interrupted `.qa/` write found: printed with any result, a refusal included.
/** @type {QaRecoveryNotes} */
let recoveryNotes = {};

/**
 * @param {readonly string[]} argv
 * @returns {Promise<V2Result>}
 */
async function main(argv) {
  /** @type {string | null} */
  let mode = null;
  /** @type {string | null} */
  let action = null;
  /** @type {string | null} */
  let root = null;
  try {
    const call = parseCall(argv, MODES);
    ({ mode, action } = call);
    const modeDef = MODES[mode];
    const projectPolicy = call.entry.projectPolicy ?? ("actions" in modeDef && modeDef.actions ? modeDef.projectPolicy : undefined) ?? "required";
    const localOverlayPolicy = call.entry.localOverlayPolicy ?? ("actions" in modeDef && modeDef.actions ? modeDef.localOverlayPolicy : undefined) ?? "required";
    root = call.root === undefined
      ? (findRoot(cwd) ?? (projectPolicy === "optional" ? resolveDefaultQaRoot(cwd) : null))
      : resolve(cwd, call.root);
    if (root !== null) {
      // The commands that skip the overlay run inside a Run or a probe: a Tester has no use for leftovers.
      const recovered = recoverQaV2(root, { listLeftovers: localOverlayPolicy !== "skip" });
      if (!recovered.ok) return { exit: 1, json: { mode, ...(action && { action }), ok: false, refusals: [recovered.refusal] } };
      recoveryNotes = recovered.notes;
    }
    const read = readProject(root === null ? null : readOrNull(join(root, "project.md")));
    if ("refusal" in read && !(projectPolicy === "optional" && read.refusal.code === "qa_missing")) {
      return { exit: 1, json: { mode, ...(action && { action }), ok: false, refusals: [read.refusal] } };
    }
    const sharedProject = "refusal" in read ? null : read.project;
    let project = sharedProject;
    let overlay = emptyOverlayState(sharedProject);

    if (localOverlayPolicy === "required") {
      if (sharedProject !== null) {
        const overlayRes = loadProjectOverlay(root, sharedProject);
        if (overlayRes.refusal !== null) {
          return { exit: 1, json: { mode, ...(action && { action }), ok: false, refusals: [overlayRes.refusal] } };
        }
        project = overlayRes.project;
        overlay = overlayRes.overlay;
      }
      if (root !== null) {
        const accessSet = gateAccessOverlay(root);
        if (accessSet.refusal !== null) {
          return { exit: 1, json: { mode, ...(action && { action }), ok: false, refusals: [accessSet.refusal] } };
        }
        overlay = { ...overlay, access_local: accessSet.local !== null };
      }
    } else if (localOverlayPolicy === "report" && root !== null) {
      const overlayRes = loadProjectOverlay(root, sharedProject);
      if (overlayRes.refusal !== null) {
        project = sharedProject;
        overlay = overlayRes.overlay;
      } else {
        project = overlayRes.project;
        overlay = overlayRes.overlay;
      }
      const accessSet = gateAccessOverlay(root);
      overlay = {
        ...overlay,
        access_local: accessSet.local !== null || accessSet.refusal?.code === "access_local_invalid" || accessSet.refusal?.code === "access_local_requires_access_md" || accessSet.refusal?.path === "access.local.md",
        access_local_refusal: accessSet.refusal,
      };
    }

    const input = call.options.input;
    const baseCtx = {
      root: /** @type {string} */ (root),
      sharedProject,
      overlay,
      options: call.options,
      cwd,
      env: process.env,
      readInput: () => {
        if (typeof input !== "string") return normalizeText(readFileSync(0, "utf8"));
        try {
          return normalizeText(readFileSync(resolve(cwd, input), "utf8"));
        } catch {
          throw usageError("The `--input` file cannot be read.", { mode, input });
        }
      },
    };
    const result = project !== null
      ? await call.entry.run(call.positionals, { ...baseCtx, project })
      : call.entry.projectPolicy === "optional"
        ? await call.entry.run(call.positionals, { ...baseCtx, project: null })
        : // Mode-level `projectPolicy: "optional"` applies to child actions omitting `projectPolicy`.
          await (/** @type {V2OptionalProjectAction} */ (/** @type {unknown} */ (call.entry))).run(call.positionals, {
            ...baseCtx,
            project: null,
          });
    const { mode: resultMode, ...fields } = result.json;
    return action ? { exit: result.exit, json: { mode: resultMode, action, ...fields } } : result;
  } catch (error) {
    if (isUsageError(error)) {
      const failedAction = action ?? (typeof error.refusal.action === "string" ? error.refusal.action : null);
      return { exit: 2, json: { mode: mode ?? /** @type {string | null} */ (error.refusal.mode ?? null), ...(failedAction && { action: failedAction }), ok: false, refusals: [error.refusal] } };
    }
    const raw = error instanceof Error ? (error.message || error.name) : String(error ?? "");
    const hint = scrubHint(raw, root);
    return { exit: 1, json: { mode, ...(action && { action }), ok: false, refusals: [{ code: "internal_error", hint }] } };
  }
}

const { exit, json } = await main(process.argv.slice(2));
const { mode, action, ...fields } = json;
const output = { mode, ...(action !== undefined && { action }), ...recoveryNotes, ...fields };
const indent = process.env.QA_PRETTY === "1" ? 2 : undefined;
process.stdout.write(`${JSON.stringify(output, null, indent)}\n`);
process.exitCode = exit;
