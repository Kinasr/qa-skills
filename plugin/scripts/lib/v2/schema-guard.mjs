// @ts-check
// The one v2 reader of `.qa/project.md` and the schema check (ADR-0077). v2 keeps v1's `---` front
// matter, reads only the settings in the `Project` type below, and ignores every other key. Pure:
// the caller reads the file.
import { LINE_BREAK, isMap, parseYaml } from "../dialect.mjs";
import { automationKeyPattern, compileKeyPattern } from "../keys.mjs";
import { RUNNER_DESCRIPTORS, commandProblem, timeoutProblem } from "../runners/descriptors.mjs";
import { FIELD_MIN_VERSIONS, MIGRATE_COMMAND, MIN_V2_SCHEMA_VERSION, SCHEMA_VERSION } from "./schema.mjs";
import { repeatSection } from "./repeat-table.mjs";
import { diagnostic, normalizeText } from "./parse.mjs";
import { overlayTargetPorts } from "./target-instance.mjs";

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
 * Valid `source_repos` slug pattern: lowercase ASCII alphanumeric with hyphens, max 40 chars,
 * colon-free so `<slug>:<path>` remains unambiguous.
 * @type {RegExp}
 */
export const SOURCE_REPO_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * Reserved slugs excluded from `source_repos` so repo-qualified keys never collide with legacy
 * digest scopes (`code:repo`, `code:committed`, `code:range:...`, `code:<slug>:external`, etc.).
 * @type {ReadonlySet<string>}
 */
export const RESERVED_SOURCE_REPO_SLUGS = new Set(["qa", "default", "repo", "committed", "range", "external"]);

/**
 * Refusal codes emitted by `.qa/project.md` `source_repos` schema validation and lazy
 * `source-repo.mjs` checkout/worktree resolution.
 * @type {readonly string[]}
 */
export const SOURCE_REPO_REFUSAL_CODES = Object.freeze([
  "source_repo_unavailable",
  "source_repos_invalid",
  "source_repo_local_path_forbidden",
  "source_repo_slug_invalid",
  "source_repo_slug_duplicate",
  "source_repo_same_repo_duplicate",
  "source_repo_remote_invalid",
  "source_repo_default_branch_invalid",
]);

/** @type {ReadonlySet<string>} */
const ALLOWED_SOURCE_REPO_KEYS = new Set(["slug", "same_repo", "remote", "default_branch"]);

/** @type {ReadonlySet<string>} */
const FORBIDDEN_LOCAL_PATH_KEYS = new Set(["path", "local_path", "root"]);

/**
 * A declared SUT source repository entry from `.qa/project.md`.
 * @typedef {{
 *   slug: string,
 *   same_repo: boolean,
 *   remote: string | null,
 *   default_branch: string | null,
 * }} SourceRepoDecl
 */

/**
 * A validation failure recorded while parsing `.qa/project.md` `source_repos`.
 * @typedef {{
 *   key: string,
 *   code: string,
 *   reason: string,
 * }} InvalidSourceRepo
 */

/**
 * What v2 reads from `project.md`. `automationKey` is `null` when `automation_key_pattern` is set
 * but does not compile; the `automates` check is then skipped. `qaDefaultBranch`,
 * `qaDefaultBranchPattern` and `ticketKeyPattern` are the optional `drift` branch settings (ADR-0087);
 * the two patterns are kept as written, since one matches a whole branch name and the other part of one.
 * `targetPorts` comes from `.qa/project.local.md` alone; read it through `target-instance.mjs`.
 * @typedef {{
 *   version: number,
 *   automationKey: RegExp | null,
 *   targets: Record<string, string>,
 *   targetPorts?: Record<string, number[]>,
 *   invalidTargets: Array<{ key: string, reason: string }>,
 *   sourceRepos: SourceRepoDecl[],
 *   sourceRepoPaths: Record<string, string>,
 *   invalidSourceRepos: InvalidSourceRepo[],
 *   p0InflationMaxCount?: number | null,
 *   qaDefaultBranch?: string | null,
 *   qaDefaultBranchPattern?: string | null,
 *   ticketKeyPattern?: string | null,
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
    return { refusal: { code: "qa_missing", hint: "No project.md was found, so `.qa/` is not set up here. `/qa-init` sets it up; if you ran this in the wrong folder, pass `--root <dir>`." } };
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
  const rawMaxCount = data.p0_inflation_max_count;
  if (rawMaxCount !== undefined && (typeof rawMaxCount !== "number" || !Number.isSafeInteger(rawMaxCount) || rawMaxCount < 1)) {
    return { refusal: malformed(rawMaxCount, "`p0_inflation_max_count` must be a positive whole number.") };
  }
  const branchSettings = readBranchSettings(data);
  if ("refusal" in branchSettings) return branchSettings;
  const { targets, invalidTargets } = parseTargets(data.targets);
  if (data.target_ports !== undefined) {
    invalidTargets.push({ key: "target_ports", reason: "Ports are each engineer's own: declare `target_ports` in the git-ignored `.qa/project.local.md`." });
  }
  const { sourceRepos, invalidSourceRepos } = parseSourceRepos(data.source_repos);
  return {
    project: {
      version: declared,
      automationKey,
      targets,
      invalidTargets,
      sourceRepos,
      sourceRepoPaths: {},
      invalidSourceRepos,
      p0InflationMaxCount: rawMaxCount ?? null,
      ...branchSettings,
      diagnostics,
    },
  };
}

/**
 * Reads the optional `drift` branch settings, refusing an invalid branch name or a pattern that
 * does not compile.
 * @param {Record<string, unknown>} data
 * @returns {{ qaDefaultBranch: string | null, qaDefaultBranchPattern: string | null, ticketKeyPattern: string | null } | { refusal: SchemaRefusal }}
 */
function readBranchSettings(data) {
  const branch = data.qa_default_branch;
  if (branch !== undefined && !isValidBranchName(branch)) {
    return { refusal: malformed(branch, "`qa_default_branch` must be a git branch name without a remote prefix, for example `qa_default_branch: main`.") };
  }
  for (const [key, example] of [["qa_default_branch_pattern", "release/[0-9]+[.][0-9]+"], ["ticket_key_pattern", "[A-Z]+-[0-9]+"]]) {
    if (data[key] !== undefined && !compileKeyPattern(data[key])) {
      return { refusal: malformed(data[key], `\`${key}\` must be a regular expression that compiles, for example \`${key}: "${example}"\`.`) };
    }
  }
  return {
    qaDefaultBranch: branch ?? null,
    qaDefaultBranchPattern: /** @type {string | undefined} */ (data.qa_default_branch_pattern) ?? null,
    ticketKeyPattern: /** @type {string | undefined} */ (data.ticket_key_pattern) ?? null,
  };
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
 * Validates whether `value` is an acceptable shared `source_repos[].remote` identifier:
 * an HTTPS/HTTP/SSH/git URL without embedded credentials, an SCP-style `git@host:org/repo` ref,
 * or an `owner/repo` identifier.
 * @param {unknown} value
 * @returns {value is string}
 */
function isValidSourceRepoRemote(value) {
  if (typeof value !== "string" || value.length === 0 || /[\s\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }
  if (/:\/\/[^\s/:@]+:[^\s/@]+@/.test(value) || /^[^\s/:@]+:[^\s/@]+@/.test(value)) {
    return false;
  }
  if (value.includes("://")) {
    try {
      const parsed = new URL(value);
      return (
        (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "ssh:" || parsed.protocol === "git:") &&
        Boolean(parsed.hostname) &&
        parsed.pathname.length > 1 &&
        parsed.password === ""
      );
    } catch {
      return false;
    }
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/.test(value)) {
    const colonIdx = value.indexOf(":");
    const repoPath = value.slice(colonIdx + 1);
    return repoPath.length > 0 && !repoPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
  }
  return (
    /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/.test(value) &&
    !value.split("/").some((seg) => seg === "." || seg === "..")
  );
}

/**
 * Validates whether `value` is a safe single-line git branch name (`default_branch`,
 * `qa_default_branch` and `drift --source-branch`).
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidBranchName(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/") || value.endsWith(".lock")) return false;
  if (value.includes("..") || value.includes("@{") || /[~^:?*[\\]/.test(value)) return false;
  return true;
}

/**
 * Parses optional `source_repos` block list of flat maps from `.qa/project.md`.
 * @param {unknown} raw
 * @returns {{ sourceRepos: SourceRepoDecl[], invalidSourceRepos: InvalidSourceRepo[] }}
 */
export function parseSourceRepos(raw) {
  /** @type {SourceRepoDecl[]} */
  const sourceRepos = [];
  /** @type {InvalidSourceRepo[]} */
  const invalidSourceRepos = [];
  if (raw === undefined) return { sourceRepos, invalidSourceRepos };
  if (!Array.isArray(raw)) {
    invalidSourceRepos.push({
      key: "source_repos",
      code: "source_repos_invalid",
      reason: "`source_repos` must be a YAML block list of source repository maps.",
    });
    return { sourceRepos, invalidSourceRepos };
  }

  /** @type {Set<string>} */
  const seenSlugs = new Set();
  let sameRepoSeen = false;

  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index];
    if (!isMap(entry)) {
      invalidSourceRepos.push({
        key: `source_repos[${index}]`,
        code: "source_repos_invalid",
        reason: "Each `source_repos` entry must be a flat YAML map.",
      });
      continue;
    }

    const rawSlug = typeof entry.slug === "string" && entry.slug ? entry.slug : `source_repos[${index}]`;
    let entryValid = true;

    for (const k of Object.keys(entry)) {
      if (FORBIDDEN_LOCAL_PATH_KEYS.has(k)) {
        invalidSourceRepos.push({
          key: `${rawSlug}.${k}`,
          code: "source_repo_local_path_forbidden",
          reason: "Machine-local source paths belong in git-ignored `.qa/project.local.md`, not committed `.qa/project.md`.",
        });
        entryValid = false;
      } else if (!ALLOWED_SOURCE_REPO_KEYS.has(k)) {
        invalidSourceRepos.push({
          key: `${rawSlug}.${k}`,
          code: "source_repos_invalid",
          reason: `Unknown key \`${k}\` in \`source_repos\` entry; allowed keys are \`slug\`, \`same_repo\`, \`remote\`, \`default_branch\`.`,
        });
        entryValid = false;
      }
    }

    if (
      typeof entry.slug !== "string" ||
      !SOURCE_REPO_SLUG_RE.test(entry.slug) ||
      RESERVED_SOURCE_REPO_SLUGS.has(entry.slug)
    ) {
      invalidSourceRepos.push({
        key: typeof entry.slug === "string" && entry.slug ? entry.slug : `source_repos[${index}].slug`,
        code: "source_repo_slug_invalid",
        reason: "`slug` must match `/^[a-z0-9][a-z0-9-]{0,39}$/` and cannot be a reserved slug (`qa`, `default`, `repo`, `committed`, `range`, `external`).",
      });
      entryValid = false;
    } else if (seenSlugs.has(entry.slug)) {
      invalidSourceRepos.push({
        key: entry.slug,
        code: "source_repo_slug_duplicate",
        reason: `Duplicate \`source_repos\` slug \`${entry.slug}\`.`,
      });
      entryValid = false;
    } else {
      seenSlugs.add(entry.slug);
    }

    if (entry.same_repo !== undefined) {
      if (typeof entry.same_repo !== "boolean") {
        invalidSourceRepos.push({
          key: `${rawSlug}.same_repo`,
          code: "source_repos_invalid",
          reason: "`same_repo` must be a boolean (`true` or `false`).",
        });
        entryValid = false;
      } else if (entry.same_repo === true) {
        if (sameRepoSeen) {
          invalidSourceRepos.push({
            key: rawSlug,
            code: "source_repo_same_repo_duplicate",
            reason: "At most one `source_repos` entry may set `same_repo: true`.",
          });
          entryValid = false;
        } else {
          sameRepoSeen = true;
        }
      }
    }

    if (entry.remote !== undefined && !isValidSourceRepoRemote(entry.remote)) {
      invalidSourceRepos.push({
        key: `${rawSlug}.remote`,
        code: "source_repo_remote_invalid",
        reason: "`remote` must be a non-empty single-line remote URL, SCP ref (`git@host:org/repo`), or `owner/repo` identifier without whitespace or `user:pass@` credentials.",
      });
      entryValid = false;
    }

    if (entry.default_branch !== undefined && !isValidBranchName(entry.default_branch)) {
      invalidSourceRepos.push({
        key: `${rawSlug}.default_branch`,
        code: "source_repo_default_branch_invalid",
        reason: "`default_branch` must be a non-empty single-line git branch name without whitespace, leading `-`, `..`, or control characters.",
      });
      entryValid = false;
    }

    if (entryValid) {
      sourceRepos.push({
        slug: /** @type {string} */ (entry.slug),
        same_repo: entry.same_repo === true,
        remote: typeof entry.remote === "string" ? entry.remote : null,
        default_branch: typeof entry.default_branch === "string" ? entry.default_branch : null,
      });
    }
  }

  return { sourceRepos, invalidSourceRepos };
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
 * The case fields and tables that depend on the project's version (layer `project`): below
 * schema_version 11, `automation: never` is refused and a "Repeat for" table stays plain text;
 * from 11, each broken table rule is reported.
 * @param {readonly import("./parse.mjs").GraphNode[]} nodes
 * @param {Project} project
 * @returns {Diagnostic[]}
 */
export function checkCaseFields(nodes, project) {
  return nodes.flatMap((node) => {
    if (node.kind !== "case") return [];
    const automation = node.automation && project.version < FIELD_MIN_VERSIONS.automation
      ? [diagnostic("case_automation_unsupported", node.path, node.line, [node.id])]
      : [];
    const tables = project.version < FIELD_MIN_VERSIONS.repeat_table
      ? []
      : (repeatSection(node)?.problems ?? []).map((p) => diagnostic(p.code, node.path, p.line, [node.id, p.detail]));
    return [...automation, ...tables];
  });
}

/** What a refused write of each versioned field calls itself. */
const VERSIONED_WRITES = Object.freeze({
  priority: "Test Case `priority` writes",
  automation: "`automation:` writes",
  repeat_table: "\"Repeat for\" table checks",
  row_results: "Row results",
});

/**
 * Enforces that the project's version holds `field` before an operation writes it: a write needs
 * the version of its field, not the newest one. Never auto-edits `.qa/project.md`.
 * @param {Project} project
 * @param {import("./schema.mjs").VersionedField} [field]
 * @returns {{ ok: true } | { ok: false, refusal: SchemaRefusal }}
 */
export function requireWriteSchemaVersion(project, field = "priority") {
  const needed = FIELD_MIN_VERSIONS[field];
  if (project.version >= needed) return { ok: true };
  const upgrade = needed === SCHEMA_VERSION
    ? `Run \`${MIGRATE_COMMAND}\` (or \`/qa-init\`) to move the project.`
    : `Set \`schema_version: ${needed}\` in \`.qa/project.md\` and run \`node plugin/scripts/qa.mjs graph lint\` to upgrade, or move to ${SCHEMA_VERSION} with \`${MIGRATE_COMMAND}\`.`;
  return {
    ok: false,
    refusal: {
      code: "schema_upgrade_required",
      declared: project.version,
      supported: needed,
      hint: `This .qa/ uses schema_version ${project.version}; ${VERSIONED_WRITES[field]} require schema_version ${needed}. ${upgrade}`,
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
    `Set \`schema_version: ${FIELD_MIN_VERSIONS.priority}\` in \`.qa/project.md\`.`,
    "Run `node plugin/scripts/qa.mjs graph lint` to verify.",
    `Optionally run \`${MIGRATE_COMMAND}\` to move on to schema_version ${SCHEMA_VERSION}.`,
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
 * The maps `.qa/project.local.md` may hold, unvalidated.
 * @typedef {{ targets: Record<string, unknown>, target_ports: Record<string, unknown>, source_repos: Record<string, unknown> }} LocalProject
 */

/** What each key of `.qa/project.local.md` maps. */
const LOCAL_PROJECT_KEYS = Object.freeze({
  targets: "Target slug to HTTP(S) URL",
  target_ports: "Target slug to a port, a list of ports or a range like `4200-4210`",
  source_repos: "source repo slug to local checkout path",
});

/**
 * Parses `.qa/project.local.md` front matter. Accepts only the keys of `LOCAL_PROJECT_KEYS`
 * (at least one present; no `schema_version` or other keys). Missing keys default to `{}`.
 * @param {string} text
 * @returns {LocalProject | { refusal: SchemaRefusal }}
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
  const keys = Object.keys(data);
  const forbidden = keys.filter((k) => !Object.hasOwn(LOCAL_PROJECT_KEYS, k));
  if (forbidden.length > 0) {
    return {
      refusal: {
        code: "project_local_key_forbidden",
        path: "project.local.md",
        keys: forbidden,
        hint: `\`.qa/project.local.md\` may declare only \`targets\`, \`target_ports\` and \`source_repos\`; disallowed key(s): ${forbidden.join(", ")}.`,
      },
    };
  }
  if (keys.length === 0) {
    return {
      refusal: {
        code: "project_local_invalid",
        path: "project.local.md",
        hint: "`.qa/project.local.md` must define `targets`, `target_ports` or `source_repos`.",
      },
    };
  }
  for (const [field, holds] of Object.entries(LOCAL_PROJECT_KEYS)) {
    if (Object.hasOwn(data, field) && !isMap(data[field])) {
      return {
        refusal: {
          code: "project_local_invalid",
          path: "project.local.md",
          field,
          hint: `\`.qa/project.local.md\` \`${field}\` must be a map of ${holds}.`,
        },
      };
    }
  }
  /** @param {keyof LocalProject} field */
  const mapOf = (field) => (Object.hasOwn(data, field) ? /** @type {Record<string, unknown>} */ (data[field]) : {});
  return { targets: mapOf("targets"), target_ports: mapOf("target_ports"), source_repos: mapOf("source_repos") };
}

/**
 * Validates everything `.qa/project.local.md` holds and merges it into the shared project.
 * @param {Project} sharedProject
 * @param {LocalProject} local
 * @returns {{ project: Project, targetSources: Record<string, "shared" | "local">, sourceRepoSources: Record<string, "shared-same-repo" | "local" | "unmapped"> } | { refusal: SchemaRefusal }}
 */
export function overlayLocalProject(sharedProject, local) {
  const targets = overlayTargets(sharedProject, local.targets);
  if ("refusal" in targets) return targets;
  const ports = overlayTargetPorts(targets.project, local.target_ports);
  if ("refusal" in ports) return ports;
  const repos = overlaySourceRepos(ports.project, local.source_repos);
  if ("refusal" in repos) return repos;
  return { project: repos.project, targetSources: targets.sources, sourceRepoSources: repos.sources };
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

/**
 * Validates `localSourceRepos` against `sharedProject.sourceRepos` and overlays machine-local
 * checkout paths onto `sourceRepoPaths`. Refuses unknown slugs (`project_local_source_repo_unknown`),
 * static overrides for `same_repo: true` slugs (`project_local_source_repo_same_repo_conflict`), and
 * malformed paths (`project_local_invalid`).
 * @param {Project} sharedProject
 * @param {Record<string, unknown>} localSourceRepos
 * @returns {{ project: Project, sources: Record<string, "shared-same-repo" | "local" | "unmapped"> } | { refusal: SchemaRefusal }}
 */
export function overlaySourceRepos(sharedProject, localSourceRepos) {
  /** @type {Map<string, SourceRepoDecl>} */
  const declBySlug = new Map();
  for (const decl of sharedProject.sourceRepos) {
    declBySlug.set(decl.slug, decl);
  }
  const knownSlugs = [...declBySlug.keys()];

  for (const [slug, value] of Object.entries(localSourceRepos)) {
    const decl = declBySlug.get(slug);
    if (!decl) {
      return {
        refusal: {
          code: "project_local_source_repo_unknown",
          path: "project.local.md",
          source_repo: slug,
          known_source_repos: knownSlugs,
          hint: `Local source repo \`${slug}\` in \`.qa/project.local.md\` is not a declared \`source_repos\` slug in \`.qa/project.md\` (${knownSlugs.length ? knownSlugs.join(", ") : "none"}).`,
        },
      };
    }
    if (decl.same_repo) {
      return {
        refusal: {
          code: "project_local_source_repo_same_repo_conflict",
          path: "project.local.md",
          source_repo: slug,
          hint: `Local path mapping for \`${slug}\` in \`.qa/project.local.md\` conflicts with \`same_repo: true\` in \`.qa/project.md\`; pass \`--source ${slug}=<path>\` at runtime for a worktree instead.`,
        },
      };
    }
    if (typeof value !== "string" || value.trim() === "" || LINE_BREAK.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
      return {
        refusal: {
          code: "project_local_invalid",
          path: "project.local.md",
          source_repo: slug,
          hint: `Invalid local path for source repo \`${slug}\` in \`.qa/project.local.md\`: path must be a non-empty single-line string without control characters.`,
        },
      };
    }
  }

  /** @type {Record<string, string>} */
  const sourceRepoPaths = {};
  /** @type {Record<string, "shared-same-repo" | "local" | "unmapped">} */
  const sources = {};
  for (const decl of sharedProject.sourceRepos) {
    if (decl.same_repo) {
      sources[decl.slug] = "shared-same-repo";
    } else if (Object.hasOwn(localSourceRepos, decl.slug)) {
      sourceRepoPaths[decl.slug] = /** @type {string} */ (localSourceRepos[decl.slug]);
      sources[decl.slug] = "local";
    } else {
      sources[decl.slug] = "unmapped";
    }
  }

  return {
    project: { ...sharedProject, sourceRepoPaths },
    sources,
  };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isNonEmptyText = (value) => typeof value === "string" && value.trim().length > 0;

/**
 * Validates optional `stack`, `test_runner`, and `annotation_map` frontmatter shapes in
 * `.qa/project.md` so scalar shorthands or malformed fields fail closed on write (`init apply`
 * and `writeQaV2`) rather than silently disabling downstream `codegen`, `codefix`, `sync`, and `execute`.
 * @param {Record<string, unknown>} fmData
 * @returns {{ code: string, path: string, field: "stack" | "test_runner" | "annotation_map", hint: string } | null}
 */
export function validateAutomationFrontmatter(fmData) {
  if (fmData.stack !== undefined) {
    const s = fmData.stack;
    const validStack = isPlainMap(s)
      && isNonEmptyText(s.language)
      && isNonEmptyText(s.framework)
      && (s.root === undefined || isNonEmptyText(s.root));
    if (!validStack) {
      return {
        code: "schema_malformed",
        path: "project.md",
        field: "stack",
        hint: "Invalid `stack` in `project.md`: expected a map with non-empty `language` and `framework` strings (for example `stack: {language: typescript, framework: playwright, root: .}`).",
      };
    }
  }
  if (fmData.test_runner !== undefined) {
    const r = fmData.test_runner;
    const validRunner = isPlainMap(r)
      && isNonEmptyText(r.tool)
      && (r.dir === undefined || isNonEmptyText(r.dir))
      && (r.task === undefined || isNonEmptyText(r.task))
      && (r.launcher === undefined || (Array.isArray(r.launcher) && r.launcher.length > 0 && r.launcher.every(isNonEmptyText)))
      && (r.args === undefined || (Array.isArray(r.args) && r.args.every((v) => typeof v === "string")))
      && (r.target_env === undefined || (Array.isArray(r.target_env) && r.target_env.every(isNonEmptyText)));
    if (!validRunner) {
      return {
        code: "schema_malformed",
        path: "project.md",
        field: "test_runner",
        hint: "Invalid `test_runner` in `project.md`: expected a map with a non-empty `tool` string and array fields (`launcher`, `args`, `target_env`) where declared (for example `test_runner: {tool: playwright, dir: ., target_env: []}`).",
      };
    }
    const problem = commandProblem(r) ?? timeoutProblem(r);
    if (problem !== null) {
      return { code: "schema_malformed", path: "project.md", field: "test_runner", hint: `Invalid \`test_runner\` in \`project.md\`: ${problem}` };
    }
  }
  if (fmData.annotation_map !== undefined) {
    const am = fmData.annotation_map;
    const validAnnotationMap = isPlainMap(am)
      && Object.values(am).every((v) => Array.isArray(v) && v.every(isNonEmptyText));
    if (!validAnnotationMap) {
      return {
        code: "schema_malformed",
        path: "project.md",
        field: "annotation_map",
        hint: "Invalid `annotation_map` in `project.md`: expected a map whose values are lists of non-empty carrier strings (for example `annotation_map: { automation_key: [tag] }`).",
      };
    }
  }
  return null;
}

/**
 * One setting `execute` reads from `.qa/project.md`: its dotted name, what it may hold in words, and
 * the check. `entries` is for a map: the check of one entry, whose own name is then the one refused.
 * @typedef {{
 *   name: string,
 *   allowed: string,
 *   valid: (value: unknown) => boolean,
 *   entries?: (key: string, value: unknown, targets: readonly string[]) => boolean,
 * }} ExecutionSetting
 */

/** @type {(name: string, least: number) => ExecutionSetting} */
const wholeNumber = (name, least) => ({
  name,
  allowed: `a whole number, ${least} or more`,
  valid: (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= least,
});

/** @type {(name: string) => ExecutionSetting} */
const defaultTarget = (name) => ({ name, allowed: "the name of one of `targets`", valid: isNonEmptyText });

/** @type {(name: string) => ExecutionSetting} */
const targetModes = (name) => ({
  name,
  allowed: "a map from the name of one of `targets` to `browser` or `api`",
  valid: isPlainMap,
  entries: (key, value, targets) => (value === "browser" || value === "api") && targets.includes(key),
});

/** @type {(name: string) => ExecutionSetting} */
const featureTargets = (name) => ({
  name,
  allowed: "a map from a Feature to the name of one of `targets`",
  valid: isPlainMap,
  entries: (_key, value) => isNonEmptyText(value),
});

// A map inside `execute` is outside the yaml dialect, so the two maps are written beside it.
/** @type {(name: string) => ExecutionSetting} */
const besideExecute = (name) => ({ name: `execute.${name}`, allowed: `written outside \`execute\`, as \`${name}\``, valid: () => false });

/**
 * How many Testers a Run has at work at once when `concurrency_cap` is left out.
 * @type {number}
 */
export const DEFAULT_CONCURRENCY_CAP = 1;

/**
 * The execution settings, in the order they are checked: a map comes before what it holds. A new
 * setting is one entry here. `stack`, `test_runner` and `annotation_map` are first checked by
 * `validateAutomationFrontmatter`, and that a named target exists by the target's resolution.
 * @type {readonly ExecutionSetting[]}
 */
const EXECUTION_SETTINGS = Object.freeze([
  wholeNumber("concurrency_cap", 1),
  defaultTarget("default_target"),
  targetModes("target_modes"),
  targetModes("execute_target_modes"),
  featureTargets("feature_targets"),
  featureTargets("execute_feature_targets"),
  { name: "execute", allowed: "a map of execution settings", valid: isPlainMap },
  wholeNumber("execute.automation_retries", 0),
  defaultTarget("execute.default_target"),
  besideExecute("target_modes"),
  besideExecute("feature_targets"),
  { name: "module_paths", allowed: "a list of non-empty paths", valid: (value) => Array.isArray(value) && value.every(isNonEmptyText) },
  {
    name: "test_runner.tool",
    allowed: `one of ${Object.keys(RUNNER_DESCRIPTORS).map((tool) => `\`${tool}\``).join(", ")}`,
    valid: (value) => typeof value === "string" && Object.hasOwn(RUNNER_DESCRIPTORS, value),
  },
]);

/**
 * The first setting in `.qa/project.md` that `execute` can't use, or `null`. Checked by
 * `execute plan`, `init apply`, and `writeQaV2` (covering `init migrate`). A setting left out, or
 * set to `null`, is not a problem: it has its default.
 * @param {Record<string, unknown>} fmData
 * @returns {{ code: string, path: string, field: string, hint: string } | null}
 */
export function validateExecutionSettings(fmData) {
  const given = Object.fromEntries(Object.entries(fmData).filter(([, value]) => value !== null));
  const malformedAutomation = validateAutomationFrontmatter(given);
  if (malformedAutomation !== null) return malformedAutomation;
  const targets = isPlainMap(given.targets) ? Object.keys(given.targets) : [];
  /** @param {string} field @param {string} rule */
  const refusal = (field, rule) => ({
    code: "schema_malformed",
    path: "project.md",
    field,
    hint: `Invalid \`${field}\` in \`project.md\`: ${rule}. Correct it or remove it.`,
  });
  for (const { name, allowed, valid, entries } of EXECUTION_SETTINGS) {
    const value = name.split(".").reduce((/** @type {unknown} */ at, key) => (isPlainMap(at) && Object.hasOwn(at, key) ? at[key] : undefined), given);
    if (value === undefined || value === null) continue;
    const rule = `\`${name}\` must be ${allowed}`;
    if (!valid(value)) return refusal(name, rule);
    const wrong = entries && Object.entries(/** @type {Record<string, unknown>} */ (value)).find(([key, entry]) => entry !== null && !entries(key, entry, targets));
    if (wrong) return refusal(`${name}.${wrong[0]}`, `${rule} (\`targets\` has: ${targets.join(", ") || "none"})`);
  }
  return null;
}
