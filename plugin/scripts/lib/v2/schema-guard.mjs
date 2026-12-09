// @ts-check
// The one v2 reader of `.qa/project.md` and the schema check (ADR-0077). v2 keeps v1's `---` front
// matter, reads only `schema_version`, `automation_key_pattern` and `automation_key_mint`, and
// ignores every other key. Pure: the caller reads the file.
import { isMap, parseYaml } from "../dialect.mjs";
import { automationKeyPattern, compileKeyPattern } from "../keys.mjs";
import { MIN_V2_SCHEMA_VERSION, SCHEMA_VERSION } from "./schema.mjs";
import { diagnostic, normalizeText } from "./parse.mjs";

/** @import { Diagnostic } from "./parse.mjs" */

// The v1 line a v1 tree belongs to; the refusal names it so the user knows which release to use.
/** @type {string} */
export const LAST_V1_RELEASE = "0.15";

// The last release that reads `schema_version: 8` trees.
/** @type {string} */
export const LAST_V8_RELEASE = "0.16";

/**
 * A refusal of the tree as a whole: its code, facts and hint.
 * @typedef {{ code: string, hint: string, [fact: string]: unknown }} SchemaRefusal
 */

/**
 * What v2 reads from `project.md`. `automationKey` is `null` when `automation_key_pattern` is set
 * but does not compile; the `automates` check is then skipped.
 * @typedef {{
 *   version: number,
 *   automationKey: RegExp | null,
 *   targets: Record<string, string>,
 *   invalidTargets: Array<{ key: string, reason: string }>,
 *   diagnostics: Diagnostic[],
 * }} Project
 */

/**
 * Reads `project.md` (`null` when the file does not exist).
 * @param {string | null} projectText
 * @returns {{ project: Project } | { refusal: SchemaRefusal }}
 */
export function readProject(projectText) {
  if (projectText === null) {
    return { refusal: { code: "qa_missing", hint: "Run inside a v2 `.qa/` folder, or pass `--root <dir>`; no project.md was found." } };
  }
  const lines = normalizeText(projectText).split("\n");
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (close < 0) return { refusal: malformed(null, "project.md must start with a `---` front-matter block.") };
  const { data, errors } = parseYaml(lines.slice(1, close).join("\n"), 2);
  if (errors.length) return { refusal: malformed(null, "The project.md front matter is not valid yaml.") };
  const declared = data.schema_version;
  if (declared === undefined || declared === null) return { refusal: v1(null) };
  if (typeof declared !== "number" || !Number.isInteger(declared) || declared < 1) {
    return { refusal: malformed(declared, "`schema_version` must be a whole number.") };
  }
  if (declared < 8) return { refusal: v1(declared) };
  if (declared < MIN_V2_SCHEMA_VERSION) return { refusal: upgradeRequired(declared) };
  if (declared > SCHEMA_VERSION) {
    return { refusal: { code: "schema_newer", declared, supported: SCHEMA_VERSION, hint: `This .qa/ needs a newer qa-skills; this one supports schema_version ${SCHEMA_VERSION}.` } };
  }
  /** @type {Diagnostic[]} */
  const diagnostics = [];
  /** @type {RegExp | null} */
  let automationKey = automationKeyPattern(data.automation_key_pattern, data.automation_key_mint);
  if (data.automation_key_pattern !== undefined && !compileKeyPattern(data.automation_key_pattern)) {
    automationKey = null;
    diagnostics.push(diagnostic("automation_key_pattern_invalid", "project.md", 1));
  }
  const { targets, invalidTargets } = parseTargets(data.targets);
  return { project: { version: declared, automationKey, targets, invalidTargets, diagnostics } };
}

/**
 * Parses optional `targets` map from `project.md` or `project.local.md` without emitting unregistered `LINT_CODES`.
 * @param {unknown} raw
 * @returns {{ targets: Record<string, string>, invalidTargets: Array<{ key: string, reason: string }> }}
 */
export function parseTargets(raw) {
  /** @type {Record<string, string>} */
  const targets = {};
  /** @type {Array<{ key: string, reason: string }>} */
  const invalidTargets = [];
  if (raw === undefined) return { targets, invalidTargets };
  if (!isMap(raw)) {
    invalidTargets.push({ key: "targets", reason: "`targets` must be a map of target names to HTTP(S) URLs." });
    return { targets, invalidTargets };
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string" || value.trim() === "" || /\s/.test(value)) {
      invalidTargets.push({ key, reason: "Target URL must be a non-empty HTTP(S) URL string." });
      continue;
    }
    /** @type {URL} */
    let parsedUrl;
    try {
      parsedUrl = new URL(value);
    } catch {
      invalidTargets.push({ key, reason: "Target URL is not a valid URL." });
      continue;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      invalidTargets.push({ key, reason: "Target URL must use http: or https:." });
      continue;
    }
    if (parsedUrl.username || parsedUrl.password) {
      invalidTargets.push({ key, reason: "Target URL must not contain credentials." });
      continue;
    }
    targets[key] = value;
  }
  return { targets, invalidTargets };
}

/**
 * The `automates` check (layer `project`): every value must match the project's automation-key
 * pattern. Skipped when the pattern did not compile (`automationKey: null`).
 * @param {readonly import("./parse.mjs").GraphNode[]} nodes
 * @param {Project} project
 * @returns {Diagnostic[]}
 */
export function checkAutomationKeys(nodes, project) {
  const pattern = project.automationKey;
  if (!pattern) return [];
  return nodes.flatMap((node) => (node.kind === "case" ? node.automates.filter((key) => !pattern.test(key)).map((key) => diagnostic("automation_key_malformed", node.path, node.line, [node.id, key])) : []));
}

/**
 * Enforces `project.version === SCHEMA_VERSION` for operations that author or mutate
 * `schema_version: 10` fields (such as Test Case `priority`). Never auto-edits `.qa/project.md`.
 * @param {Project} project
 * @returns {{ ok: true } | { ok: false, refusal: SchemaRefusal }}
 */
export function requireWriteSchemaVersion(project) {
  if (project.version >= SCHEMA_VERSION) return { ok: true };
  return {
    ok: false,
    refusal: {
      code: "schema_upgrade_required",
      declared: project.version,
      supported: SCHEMA_VERSION,
      hint: `This .qa/ uses schema_version ${project.version}; Test Case \`priority\` writes require schema_version ${SCHEMA_VERSION}. Set \`schema_version: ${SCHEMA_VERSION}\` in \`.qa/project.md\` and run \`node plugin/scripts/qa.mjs graph lint\` to upgrade.`,
    },
  };
}

/**
 * The schema check alone: `null`, or the refusal `readProject` gives.
 * @param {string | null} projectText
 * @returns {SchemaRefusal | null}
 */
export function checkSchema(projectText) {
  const read = readProject(projectText);
  return "refusal" in read ? read.refusal : null;
}

/**
 * @param {number | null} declared
 * @returns {SchemaRefusal}
 */
function v1(declared) {
  return { code: "schema_v1_unsupported", declared, hint: `This .qa/ uses the v1 schema. Use a v1 qa-skills release (${LAST_V1_RELEASE}.x) with it.` };
}

/**
 * @param {number} declared
 * @returns {SchemaRefusal}
 */
function upgradeRequired(declared) {
  const steps = [
    "Rename any existing `.qa/features/<slug>/rules.md` (any case) that is a Test Scenario file, so the next step does not overwrite it.",
    "For each Feature run `mkdir -p .qa/features/<slug>` and `git mv .qa/features/<slug>.md .qa/features/<slug>/rules.md`.",
    `Set \`schema_version: ${SCHEMA_VERSION}\` in \`.qa/project.md\`.`,
    "Run `node plugin/scripts/qa.mjs graph lint` to verify.",
    `Commit the cutover before running \`impact\` or \`plan\`, or stay on qa-skills ${LAST_V8_RELEASE}.x with schema_version 8.`,
  ];
  return {
    code: "schema_upgrade_required",
    declared,
    supported: SCHEMA_VERSION,
    hint: `This .qa/ uses schema_version ${declared}; this qa-skills supports ${SCHEMA_VERSION}. Upgrade by hand: ${steps.map((s, i) => `${i + 1}. ${s}`).join(" ")}`,
  };
}

/**
 * @param {unknown} declared
 * @param {string} hint
 * @returns {SchemaRefusal}
 */
function malformed(declared, hint) {
  return { code: "schema_malformed", declared, hint };
}

/**
 * Parses `.qa/project.local.md` front matter. Accepts only `targets` (no `schema_version` or
 * other keys); an empty `targets: {}` map is valid.
 * @param {string} text
 * @returns {{ targets: Record<string, unknown> } | { refusal: SchemaRefusal }}
 */
export function parseLocalProject(text) {
  const lines = normalizeText(text).split("\n");
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (close < 0) {
    return {
      refusal: {
        code: "project_local_invalid",
        path: "project.local.md",
        hint: "`.qa/project.local.md` must start with a closed `---` YAML front-matter block.",
      },
    };
  }
  const { data, errors } = parseYaml(lines.slice(1, close).join("\n"), 2);
  if (errors.length > 0) {
    return {
      refusal: {
        code: "project_local_invalid",
        path: "project.local.md",
        line: errors[0].line,
        hint: `The \`.qa/project.local.md\` front matter is not valid YAML: ${errors[0].message}`,
      },
    };
  }
  const forbidden = Object.keys(data).filter((k) => k !== "targets");
  if (forbidden.length > 0) {
    return {
      refusal: {
        code: "project_local_key_forbidden",
        path: "project.local.md",
        keys: forbidden,
        hint: `\`.qa/project.local.md\` may declare only \`targets\`; disallowed key(s): ${forbidden.join(", ")}.`,
      },
    };
  }
  if (!Object.hasOwn(data, "targets") || !isMap(data.targets)) {
    return {
      refusal: {
        code: "project_local_invalid",
        path: "project.local.md",
        field: "targets",
        hint: "`.qa/project.local.md` must define `targets` as a map of Target slug to HTTP(S) URL.",
      },
    };
  }
  return { targets: data.targets };
}

/**
 * Validates `localTargets` against `sharedProject.targets` and merges overrides while preserving
 * shared key order. Refuses unknown slugs (`project_local_target_unknown`) and malformed URLs
 * (`project_local_invalid`) before merging.
 * @param {Project} sharedProject
 * @param {Record<string, unknown>} localTargets
 * @returns {{ project: Project, sources: Record<string, "shared" | "local"> } | { refusal: SchemaRefusal }}
 */
export function overlayTargets(sharedProject, localTargets) {
  const knownTargets = Object.keys(sharedProject.targets);
  for (const slug of Object.keys(localTargets)) {
    if (!Object.hasOwn(sharedProject.targets, slug)) {
      return {
        refusal: {
          code: "project_local_target_unknown",
          path: "project.local.md",
          target: slug,
          known_targets: knownTargets,
          hint: `Local Target \`${slug}\` in \`.qa/project.local.md\` is not a valid shared Target in \`.qa/project.md\` (${knownTargets.length ? knownTargets.join(", ") : "none"}).`,
        },
      };
    }
  }
  const parsed = parseTargets(localTargets);
  if (parsed.invalidTargets.length > 0) {
    const first = parsed.invalidTargets[0];
    return {
      refusal: {
        code: "project_local_invalid",
        path: "project.local.md",
        target: first.key,
        invalid_targets: parsed.invalidTargets,
        hint: `Invalid local Target \`${first.key}\` in \`.qa/project.local.md\`: ${first.reason}`,
      },
    };
  }

  /** @type {Record<string, string>} */
  const targets = {};
  /** @type {Record<string, "shared" | "local">} */
  const sources = {};
  for (const [slug, url] of Object.entries(sharedProject.targets)) {
    if (Object.hasOwn(parsed.targets, slug)) {
      targets[slug] = parsed.targets[slug];
      sources[slug] = "local";
    } else {
      targets[slug] = url;
      sources[slug] = "shared";
    }
  }
  return {
    project: { ...sharedProject, targets },
    sources,
  };
}
