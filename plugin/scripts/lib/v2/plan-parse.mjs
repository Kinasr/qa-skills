// @ts-check
// Pure `.qa/plans/<release-id>.md` and `.qa/audits/archive/<release-id>/plan.md` parser and
// canonical serializer (Wave 3b). Reuses `dialect.mjs:parseYaml`, `render.mjs:quote`,
// `markdown.mjs:splitFile`, `markdown.mjs:table`, and `parse.mjs:normalizeText`. No I/O.
import { LINE_BREAK, parseYaml } from "../dialect.mjs";
import { splitFile, table } from "../markdown.mjs";
import { quote } from "../render.mjs";
import { isValidHardenedId } from "./id-rules.mjs";
import { CASE_ID } from "./keys.mjs";
import { normalizeText } from "./parse.mjs";
import {
  ARCHIVED_PLAN_FRONTMATTER_KEYS,
  BASELINE_MODES,
  OPEN_PLAN_FRONTMATTER_KEYS,
  OPTIONAL_PLAN_FRONTMATTER_KEYS,
  isValidBaselineMode,
  isValidPlanStatus,
  isValidReleaseId,
  sortAndCountPlanCases,
} from "./plan-schema.mjs";

/** @import { CasePriority } from "./schema.mjs" */
/** @import { ArchivedPlanDoc, BaselineMode, Disposition, InclusionSource, OpenPlanDoc, PlanCounts, PlanRefusal, PlanStatus, RiskTier } from "./plan-schema.mjs" */

/**
 * Input shape accepted by `renderOpenPlan`.
 * @typedef {{
 *   release_id: string,
 *   status?: "open",
 *   base_ref: string | null,
 *   baseline?: BaselineMode,
 *   tasks: readonly string[],
 *   include_cases: readonly string[],
 *   include_features: readonly string[],
 *   notes?: readonly string[],
 * }} OpenPlanInput
 */

/**
 * Input shape accepted by `renderArchivedPlan`.
 * @typedef {{
 *   release_id: string,
 *   status?: "archived",
 *   closed_at: string,
 *   head_sha: string | null,
 *   base_ref: string | null,
 *   base_commit: string | null,
 *   baseline: BaselineMode,
 *   shipped_tasks: readonly string[],
 *   rolled_over_tasks: readonly string[],
 *   include_cases: readonly string[],
 *   include_features: readonly string[],
 *   proof_commit_sha: string | null,
 *   risk_acceptance_reason: string | null,
 * }} ArchivedPlanInput
 */

/**
 * One synthesized case row rendered into the archived release plan tables.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   priority: CasePriority | null,
 *   risk_tier: RiskTier,
 *   disposition: Disposition,
 *   inclusion_sources?: readonly InclusionSource[],
 *   actions: readonly string[],
 *   min_hop: number | null,
 *   collision_reasons?: readonly string[],
 *   source_tasks: readonly string[],
 *   automates: readonly string[],
 *   proof_rejection_reasons?: readonly string[],
 * }} ArchivedPlanCaseRow
 */

/**
 * Orthogonal risk, priority, and disposition counts for `## Release Summary`.
 * @typedef {PlanCounts} ArchivedPlanCounts
 */

/**
 * Structured sections materialized by `renderArchivedPlan`.
 * @typedef {{
 *   counts?: ArchivedPlanCounts,
 *   cases?: readonly ArchivedPlanCaseRow[],
 *   base_check_status?: string,
 *   warnings?: readonly string[],
 *   uncovered_affected_rules?: readonly string[],
 *   unscoped_feature_risks?: readonly { task_id: string, feature: string, hint: string }[],
 *   file_overlaps?: readonly { path: string, tasks: readonly string[] }[],
 *   unaudited_files?: readonly string[],
 *   unaudited_rules?: readonly { id: string, change_class: string, feature: string }[],
 *   test_hints?: readonly { task_id: string, finding_id: string, features: readonly string[], text: string }[],
 *   notes?: readonly string[],
 * }} ArchivedPlanSections
 */

/**
 * Result of `parsePlan`.
 * @typedef {{ ok: true, doc: OpenPlanDoc | (ArchivedPlanDoc & { body: string }), warnings?: string[] } | { ok: false, refusal: PlanRefusal }} ParsePlanResult
 */

/**
 * Result of `renderOpenPlan` and `renderArchivedPlan`.
 * @typedef {{ ok: true, text: string } | { ok: false, refusal: PlanRefusal }} RenderPlanResult
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const CASE_TABLE_HEADERS = Object.freeze([
  "Case",
  "Feature",
  "Risk Tier",
  "Priority",
  "Disposition",
  "Inclusion Sources",
  "Actions",
  "Min Hop",
  "Collision Reasons",
  "Source Tasks",
  "Automates",
  "Proof Rejection Reasons",
]);
/** @type {Readonly<Record<InclusionSource, number>>} */
const INCLUSION_ORDER = Object.freeze({
  impact: 0,
  audit_impact: 1,
  explicit_include: 2,
  baseline_p0: 3,
});

/**
 * Parses and validates an open `.qa/plans/<release-id>.md` or archived
 * `.qa/audits/archive/<release-id>/plan.md` document.
 * @param {string} text
 * @param {{ expectedStatus?: PlanStatus }} [options]
 * @returns {ParsePlanResult}
 */
export function parsePlan(text, options = {}) {
  if (typeof text !== "string") {
    return fail("plan_invalid_frontmatter", "Plan file contents must be a string.");
  }
  if (options.expectedStatus !== undefined && !isValidPlanStatus(options.expectedStatus)) {
    return fail("invalid_input", `Invalid \`expectedStatus\`: \`${String(options.expectedStatus)}\`.`);
  }

  const normalized = normalizeText(text);
  const lines = normalized.split("\n");
  const split = splitFile(normalized);

  if (split.errors.some((e) => e.code === "conflict_marker")) {
    return fail("plan_invalid_frontmatter", "Resolve git conflict markers before reading the plan file.");
  }
  if (!split.frontmatter) {
    return fail("plan_invalid_frontmatter", "Plan file must start with a closed `---` YAML frontmatter block.", { line: 1 });
  }

  const parsedYaml = parseYaml(split.frontmatter.text, split.frontmatter.firstLine);
  if (parsedYaml.errors.length > 0) {
    const err = parsedYaml.errors[0];
    return fail("plan_invalid_frontmatter", `Invalid plan frontmatter: ${err.message}`, { line: err.line });
  }

  const data = parsedYaml.data;
  const keyLines = parsedYaml.keyLines;
  const status = data.status;
  if (!isValidPlanStatus(status)) {
    return fail("plan_invalid_frontmatter", "`status` must be `open` or `archived`.", {
      field: "status",
      value: status,
      line: keyLines.status ?? 2,
    });
  }
  if (options.expectedStatus !== undefined && status !== options.expectedStatus) {
    return fail(
      "plan_invalid_frontmatter",
      `Expected plan \`status\` to be \`${options.expectedStatus}\`, got \`${status}\`.`,
      {
        field: "status",
        expected: options.expectedStatus,
        actual: status,
        line: keyLines.status ?? 2,
      },
    );
  }

  if (status === "open") {
    const fm = validateOpenFrontmatter(data, keyLines);
    if ("refusal" in fm) return { ok: false, refusal: fm.refusal };
    const body = parseOpenBody(lines, split.frontmatter.endLine, split.elements);
    if ("refusal" in body) return { ok: false, refusal: body.refusal };
    return {
      ok: true,
      doc: {
        ...fm.frontmatter,
        notes: body.notes,
        ...(fm.warnings.length > 0 && { warnings: fm.warnings }),
      },
      ...(fm.warnings.length > 0 && { warnings: fm.warnings }),
    };
  }

  const fm = validateArchivedFrontmatter(data, keyLines);
  if ("refusal" in fm) return { ok: false, refusal: fm.refusal };
  if (split.elements.some((el) => el.kind === "heading" && el.level === 1)) {
    const h1 = split.elements.find((el) => el.kind === "heading" && el.level === 1);
    return fail("plan_invalid_body", "Level-1 `#` headings are not allowed in archived plan files.", {
      line: h1?.line,
    });
  }
  const body = lines.slice(split.frontmatter.endLine).join("\n").trim();
  if (body.length === 0) {
    return fail("plan_invalid_body", "Archived plan file must have a non-empty Markdown body.");
  }
  return {
    ok: true,
    doc: {
      ...fm.frontmatter,
      body,
    },
  };
}

/**
 * Extracts orthogonal `PlanCounts` (`total`, `by_disposition`, `by_risk_tier`, `by_priority`,
 * `unautomated_baseline_p0`) from an archived plan's `## Release Summary` section, or returns
 * `null` gracefully for legacy archived plans that omit those summary lines.
 * @param {string} body
 * @returns {PlanCounts | null}
 */
export function parseArchivedPlanSummary(body) {
  if (typeof body !== "string" || body.trim() === "") return null;
  const normalized = normalizeText(body);
  const headingMatch = /^## Release Summary[ \t]*$/m.exec(normalized);
  if (!headingMatch) return null;

  const afterHeading = normalized.slice(headingMatch.index + headingMatch[0].length);
  const nextSectionMatch = /^## /m.exec(afterHeading);
  const sectionText = nextSectionMatch ? afterHeading.slice(0, nextSectionMatch.index) : afterHeading;

  const totalMatch = /^- Total Cases:\s*(\d+)\s*$/m.exec(sectionText);
  const riskMatch = /^- Risk Tiers:\s*high=(\d+),\s*medium=(\d+),\s*baseline=(\d+)\s*$/m.exec(sectionText);
  const dispMatch =
    /^- Dispositions:\s*manual_required=(\d+),\s*automated_conditional=(\d+),\s*verified_skip=(\d+)\s*$/m.exec(
      sectionText,
    );
  const prioMatch =
    /^- Case Priorities:\s*P0=(\d+),\s*P1=(\d+),\s*P2=(\d+),\s*P3=(\d+),\s*unclassified=(\d+)\s*$/m.exec(
      sectionText,
    );
  const unautoMatch = /^- Unautomated Baseline P0:\s*(\d+)\s*$/m.exec(sectionText);

  if (!totalMatch || !riskMatch || !dispMatch || !prioMatch || !unautoMatch) {
    return null;
  }

  return {
    total: Number.parseInt(totalMatch[1], 10),
    by_disposition: {
      manual_required: Number.parseInt(dispMatch[1], 10),
      automated_conditional: Number.parseInt(dispMatch[2], 10),
      verified_skip: Number.parseInt(dispMatch[3], 10),
    },
    by_risk_tier: {
      high: Number.parseInt(riskMatch[1], 10),
      medium: Number.parseInt(riskMatch[2], 10),
      baseline: Number.parseInt(riskMatch[3], 10),
    },
    by_priority: {
      P0: Number.parseInt(prioMatch[1], 10),
      P1: Number.parseInt(prioMatch[2], 10),
      P2: Number.parseInt(prioMatch[3], 10),
      P3: Number.parseInt(prioMatch[4], 10),
      unclassified: Number.parseInt(prioMatch[5], 10),
    },
    unautomated_baseline_p0: Number.parseInt(unautoMatch[1], 10),
  };
}

/**
 * Validates and renders an open `.qa/plans/<release-id>.md` manifest into canonical YAML
 * frontmatter and `## Notes`.
 * @param {OpenPlanInput} doc
 * @returns {RenderPlanResult}
 */
export function renderOpenPlan(doc) {
  if (!doc || typeof doc !== "object") {
    return fail("plan_invalid_frontmatter", "Open plan document must be an object.");
  }
  if (!isValidReleaseId(doc.release_id)) {
    return fail("invalid_release_id", "Invalid `release_id`.", { release_id: doc.release_id });
  }
  if (doc.status !== undefined && doc.status !== "open") {
    return fail("plan_invalid_frontmatter", "Open plan `status` must be `open`.", { field: "status", value: doc.status });
  }

  const baseRefCheck = validateNullableScalar(doc.base_ref, "base_ref");
  if ("refusal" in baseRefCheck) return { ok: false, refusal: baseRefCheck.refusal };

  const baseline = doc.baseline === undefined ? "all" : doc.baseline;
  if (!isValidBaselineMode(baseline)) {
    return fail("plan_invalid_frontmatter", `\`baseline\` must be one of ${BASELINE_MODES.join(", ")}.`, {
      field: "baseline",
      value: doc.baseline,
    });
  }

  const tasksCheck = validateHardenedIdList(doc.tasks, "tasks");
  if ("refusal" in tasksCheck) return { ok: false, refusal: tasksCheck.refusal };

  const casesCheck = validateCaseIdList(doc.include_cases, "include_cases");
  if ("refusal" in casesCheck) return { ok: false, refusal: casesCheck.refusal };

  const featuresCheck = validateFeatureSlugList(doc.include_features, "include_features");
  if ("refusal" in featuresCheck) return { ok: false, refusal: featuresCheck.refusal };

  const notesCheck = normalizeNotes(doc.notes ?? []);
  if ("refusal" in notesCheck) return { ok: false, refusal: notesCheck.refusal };

  /** @type {Record<string, string | null | string[]>} */
  const expected = {
    release_id: doc.release_id,
    status: "open",
    base_ref: baseRefCheck.value,
    baseline,
    tasks: tasksCheck.items,
    include_cases: casesCheck.items,
    include_features: featuresCheck.items,
  };

  const yamlRes = renderAndVerifyYaml(
    [
      scalarYamlLine("release_id", doc.release_id),
      scalarYamlLine("status", "open"),
      scalarYamlLine("base_ref", baseRefCheck.value),
      scalarYamlLine("baseline", baseline),
      ...listYamlLines("tasks", tasksCheck.items),
      ...listYamlLines("include_cases", casesCheck.items),
      ...listYamlLines("include_features", featuresCheck.items),
    ],
    expected,
  );
  if ("refusal" in yamlRes) return { ok: false, refusal: yamlRes.refusal };

  /** @type {string[]} */
  const parts = [yamlRes.text, "", "## Notes"];
  if (notesCheck.items.length > 0) {
    parts.push("");
    for (const note of notesCheck.items) {
      parts.push(`- ${note}`);
    }
  }
  return { ok: true, text: `${parts.join("\n")}\n` };
}

/**
 * Validates and renders an archived `.qa/audits/archive/<release-id>/plan.md` snapshot with
 * canonical YAML frontmatter and the 10 fixed release report sections.
 * @param {ArchivedPlanInput} doc
 * @param {ArchivedPlanSections} [sections]
 * @returns {RenderPlanResult}
 */
export function renderArchivedPlan(doc, sections = {}) {
  if (!doc || typeof doc !== "object") {
    return fail("plan_invalid_frontmatter", "Archived plan document must be an object.");
  }
  if (!isValidReleaseId(doc.release_id)) {
    return fail("invalid_release_id", "Invalid `release_id`.", { release_id: doc.release_id });
  }
  if (doc.status !== undefined && doc.status !== "archived") {
    return fail("plan_invalid_frontmatter", "Archived plan `status` must be `archived`.", {
      field: "status",
      value: doc.status,
    });
  }

  const closedAtCheck = validateIsoTimestamp(doc.closed_at, "closed_at");
  if ("refusal" in closedAtCheck) return { ok: false, refusal: closedAtCheck.refusal };

  const headShaCheck = validateNullableScalar(doc.head_sha, "head_sha");
  if ("refusal" in headShaCheck) return { ok: false, refusal: headShaCheck.refusal };

  const baseRefCheck = validateNullableScalar(doc.base_ref, "base_ref");
  if ("refusal" in baseRefCheck) return { ok: false, refusal: baseRefCheck.refusal };

  const baseCommitCheck = validateNullableScalar(doc.base_commit, "base_commit");
  if ("refusal" in baseCommitCheck) return { ok: false, refusal: baseCommitCheck.refusal };

  if (!isValidBaselineMode(doc.baseline)) {
    return fail("plan_invalid_frontmatter", `Archived plan \`baseline\` must be one of ${BASELINE_MODES.join(", ")}.`, {
      field: "baseline",
      value: doc.baseline,
    });
  }

  const shippedCheck = validateHardenedIdList(doc.shipped_tasks, "shipped_tasks");
  if ("refusal" in shippedCheck) return { ok: false, refusal: shippedCheck.refusal };

  const rolledOverCheck = validateHardenedIdList(doc.rolled_over_tasks, "rolled_over_tasks");
  if ("refusal" in rolledOverCheck) return { ok: false, refusal: rolledOverCheck.refusal };

  const casesCheck = validateCaseIdList(doc.include_cases, "include_cases");
  if ("refusal" in casesCheck) return { ok: false, refusal: casesCheck.refusal };

  const featuresCheck = validateFeatureSlugList(doc.include_features, "include_features");
  if ("refusal" in featuresCheck) return { ok: false, refusal: featuresCheck.refusal };

  const proofShaCheck = validateNullableScalar(doc.proof_commit_sha, "proof_commit_sha");
  if ("refusal" in proofShaCheck) return { ok: false, refusal: proofShaCheck.refusal };

  const riskAcceptCheck = validateNullableScalar(doc.risk_acceptance_reason, "risk_acceptance_reason");
  if ("refusal" in riskAcceptCheck) return { ok: false, refusal: riskAcceptCheck.refusal };

  const notesCheck = normalizeNotes(sections.notes ?? []);
  if ("refusal" in notesCheck) return { ok: false, refusal: notesCheck.refusal };

  /** @type {Record<string, string | null | string[]>} */
  const expected = {
    release_id: doc.release_id,
    status: "archived",
    closed_at: closedAtCheck.value,
    head_sha: headShaCheck.value,
    base_ref: baseRefCheck.value,
    base_commit: baseCommitCheck.value,
    baseline: doc.baseline,
    shipped_tasks: shippedCheck.items,
    rolled_over_tasks: rolledOverCheck.items,
    include_cases: casesCheck.items,
    include_features: featuresCheck.items,
    proof_commit_sha: proofShaCheck.value,
    risk_acceptance_reason: riskAcceptCheck.value,
  };

  const yamlRes = renderAndVerifyYaml(
    [
      scalarYamlLine("release_id", doc.release_id),
      scalarYamlLine("status", "archived"),
      scalarYamlLine("closed_at", closedAtCheck.value),
      scalarYamlLine("head_sha", headShaCheck.value),
      scalarYamlLine("base_ref", baseRefCheck.value),
      scalarYamlLine("base_commit", baseCommitCheck.value),
      scalarYamlLine("baseline", doc.baseline),
      ...listYamlLines("shipped_tasks", shippedCheck.items),
      ...listYamlLines("rolled_over_tasks", rolledOverCheck.items),
      ...listYamlLines("include_cases", casesCheck.items),
      ...listYamlLines("include_features", featuresCheck.items),
      scalarYamlLine("proof_commit_sha", proofShaCheck.value),
      scalarYamlLine("risk_acceptance_reason", riskAcceptCheck.value),
    ],
    expected,
  );
  if ("refusal" in yamlRes) return { ok: false, refusal: yamlRes.refusal };

  const sorted = sortAndCountPlanCases(sections.cases ?? []);
  const allCases = sorted.cases;
  const counts = sections.counts ?? sorted.counts;
  const manualCases = allCases.filter((c) => c.disposition === "manual_required");
  const autoCases = allCases.filter((c) => c.disposition === "automated_conditional");
  const skipCases = allCases.filter((c) => c.disposition === "verified_skip");
  const baseCheckStatus = sections.base_check_status ?? (baseCommitCheck.value !== null ? "checked" : "unchecked");
  const warnings = [...(sections.warnings ?? [])].sort(compareCodeUnits);

  /** @type {string[]} */
  const parts = [
    yamlRes.text,
    "",
    "## Release Summary",
    "",
    `- Total Cases: ${counts.total}`,
    `- Risk Tiers: high=${counts.by_risk_tier.high}, medium=${counts.by_risk_tier.medium}, baseline=${counts.by_risk_tier.baseline}`,
    `- Dispositions: manual_required=${counts.by_disposition.manual_required}, automated_conditional=${counts.by_disposition.automated_conditional}, verified_skip=${counts.by_disposition.verified_skip}`,
    `- Case Priorities: P0=${counts.by_priority.P0}, P1=${counts.by_priority.P1}, P2=${counts.by_priority.P2}, P3=${counts.by_priority.P3}, unclassified=${counts.by_priority.unclassified}`,
    `- Baseline Mode: ${doc.baseline}`,
    `- Unautomated Baseline P0: ${counts.unautomated_baseline_p0}`,
    `- Shipped Tasks: ${shippedCheck.items.length > 0 ? shippedCheck.items.join(", ") : "none"}`,
    `- Rolled-Over Tasks: ${rolledOverCheck.items.length > 0 ? rolledOverCheck.items.join(", ") : "none"}`,
    `- Base Check Status: ${singleLine(baseCheckStatus)}`,
    `- Archive Warnings: ${warnings.length > 0 ? warnings.map(singleLine).join(", ") : "none"}`,
  ];
  if (riskAcceptCheck.value !== null) {
    parts.push(`- Risk Acceptance: ${riskAcceptCheck.value}`);
  }

  parts.push("", "## Manual Required", "", renderCaseTableOrNone(manualCases));
  parts.push("", "## Automated Conditional", "", renderCaseTableOrNone(autoCases));
  parts.push("", "## Verified Skip", "", renderCaseTableOrNone(skipCases));

  const uncovered = [...(sections.uncovered_affected_rules ?? [])].sort(compareCodeUnits);
  parts.push(
    "",
    "## Uncovered Affected Rules",
    "",
    uncovered.length > 0 ? uncovered.map((r) => `- ${singleLine(r)}`).join("\n") : "- None.",
  );

  const unscoped = [...(sections.unscoped_feature_risks ?? [])].sort(
    (a, b) => compareCodeUnits(a.task_id, b.task_id) || compareCodeUnits(a.feature, b.feature),
  );
  parts.push(
    "",
    "## Unscoped Feature Risks",
    "",
    unscoped.length > 0
      ? unscoped.map((u) => `- ${singleLine(u.task_id)}: ${singleLine(u.feature)} — ${singleLine(u.hint)}`).join("\n")
      : "- None.",
  );

  const overlaps = [...(sections.file_overlaps ?? [])].sort((a, b) => compareCodeUnits(a.path, b.path));
  parts.push(
    "",
    "## File Overlaps (Advisory)",
    "",
    overlaps.length > 0
      ? overlaps.map((o) => `- ${singleLine(o.path)} (${[...o.tasks].sort(compareCodeUnits).map(singleLine).join(", ")})`).join("\n")
      : "- None.",
  );

  const unauditedFiles = [...(sections.unaudited_files ?? [])].sort(compareCodeUnits);
  const unauditedRules = [...(sections.unaudited_rules ?? [])].sort((a, b) => compareCodeUnits(a.id, b.id));
  parts.push("", "## Unaudited Changes", "");
  if (unauditedFiles.length === 0 && unauditedRules.length === 0) {
    parts.push("- None.");
  } else {
    parts.push("### Unaudited Files", "");
    parts.push(unauditedFiles.length > 0 ? unauditedFiles.map((f) => `- ${singleLine(f)}`).join("\n") : "- None.");
    parts.push("", "### Unaudited Rules", "");
    parts.push(
      unauditedRules.length > 0
        ? unauditedRules.map((r) => `- ${singleLine(r.id)} (${singleLine(r.change_class)}, ${singleLine(r.feature)})`).join("\n")
        : "- None.",
    );
  }

  const testHints = [...(sections.test_hints ?? [])].sort(
    (a, b) => compareCodeUnits(a.task_id, b.task_id) || compareCodeUnits(a.finding_id, b.finding_id),
  );
  parts.push(
    "",
    "## White-Box Test Hints",
    "",
    testHints.length > 0
      ? testHints
          .map(
            (h) =>
              `- ${singleLine(h.task_id)} ${singleLine(h.finding_id)} [${[...h.features].sort(compareCodeUnits).map(singleLine).join(", ")}]: ${singleLine(h.text)}`,
          )
          .join("\n")
      : "- None.",
  );

  parts.push(
    "",
    "## Notes",
    "",
    notesCheck.items.length > 0 ? notesCheck.items.map((n) => `- ${n}`).join("\n") : "- None.",
  );

  return { ok: true, text: `${parts.join("\n")}\n` };
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @returns {{ frontmatter: Omit<OpenPlanDoc, "notes" | "warnings">, warnings: string[] } | { refusal: PlanRefusal }}
 */
function validateOpenFrontmatter(data, keyLines) {
  const keyCheck = validateFrontmatterKeySet(
    data,
    keyLines,
    OPEN_PLAN_FRONTMATTER_KEYS,
    OPTIONAL_PLAN_FRONTMATTER_KEYS,
  );
  if (keyCheck) return { refusal: keyCheck };

  const releaseId = data.release_id;
  if (typeof releaseId !== "string" || !isValidReleaseId(releaseId)) {
    return {
      refusal: makeRefusal("plan_invalid_frontmatter", "`release_id` must be a quoted string matching hardened release ID rules.", {
        field: "release_id",
        value: releaseId,
        line: keyLines.release_id ?? 2,
      }),
    };
  }

  const baseRef = validateNullableScalar(data.base_ref, "base_ref", keyLines.base_ref);
  if ("refusal" in baseRef) return baseRef;

  /** @type {BaselineMode} */
  let baseline = "none";
  /** @type {string[]} */
  const warnings = [];
  if (Object.hasOwn(data, "baseline")) {
    if (!isValidBaselineMode(data.baseline)) {
      return {
        refusal: makeRefusal("plan_invalid_frontmatter", `\`baseline\` must be one of ${BASELINE_MODES.join(", ")}.`, {
          field: "baseline",
          value: data.baseline,
          line: keyLines.baseline ?? 2,
        }),
      };
    }
    baseline = data.baseline;
  } else {
    warnings.push("legacy_baseline_defaulted_none");
  }

  const tasks = validateHardenedIdList(data.tasks, "tasks", keyLines.tasks);
  if ("refusal" in tasks) return tasks;

  const includeCases = validateCaseIdList(data.include_cases, "include_cases", keyLines.include_cases);
  if ("refusal" in includeCases) return includeCases;

  const includeFeatures = validateFeatureSlugList(data.include_features, "include_features", keyLines.include_features);
  if ("refusal" in includeFeatures) return includeFeatures;

  return {
    frontmatter: {
      release_id: releaseId,
      status: "open",
      base_ref: baseRef.value,
      baseline,
      tasks: tasks.items,
      include_cases: includeCases.items,
      include_features: includeFeatures.items,
    },
    warnings,
  };
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @returns {{ frontmatter: Omit<ArchivedPlanDoc, "body"> } | { refusal: PlanRefusal }}
 */
function validateArchivedFrontmatter(data, keyLines) {
  const keyCheck = validateFrontmatterKeySet(
    data,
    keyLines,
    ARCHIVED_PLAN_FRONTMATTER_KEYS,
    OPTIONAL_PLAN_FRONTMATTER_KEYS,
  );
  if (keyCheck) return { refusal: keyCheck };

  const releaseId = data.release_id;
  if (typeof releaseId !== "string" || !isValidReleaseId(releaseId)) {
    return {
      refusal: makeRefusal("plan_invalid_frontmatter", "`release_id` must be a quoted string matching hardened release ID rules.", {
        field: "release_id",
        value: releaseId,
        line: keyLines.release_id ?? 2,
      }),
    };
  }

  const closedAt = validateIsoTimestamp(data.closed_at, "closed_at", keyLines.closed_at);
  if ("refusal" in closedAt) return closedAt;

  const headSha = validateNullableScalar(data.head_sha, "head_sha", keyLines.head_sha);
  if ("refusal" in headSha) return headSha;

  const baseRef = validateNullableScalar(data.base_ref, "base_ref", keyLines.base_ref);
  if ("refusal" in baseRef) return baseRef;

  const baseCommit = validateNullableScalar(data.base_commit, "base_commit", keyLines.base_commit);
  if ("refusal" in baseCommit) return baseCommit;

  /** @type {BaselineMode | null} */
  let baseline = null;
  if (Object.hasOwn(data, "baseline") && data.baseline !== null) {
    if (!isValidBaselineMode(data.baseline)) {
      return {
        refusal: makeRefusal(
          "plan_invalid_frontmatter",
          `\`baseline\` must be one of ${BASELINE_MODES.join(", ")} or \`null\`.`,
          {
            field: "baseline",
            value: data.baseline,
            line: keyLines.baseline ?? 2,
          },
        ),
      };
    }
    baseline = data.baseline;
  }

  const shippedTasks = validateHardenedIdList(data.shipped_tasks, "shipped_tasks", keyLines.shipped_tasks);
  if ("refusal" in shippedTasks) return shippedTasks;

  const rolledOverTasks = validateHardenedIdList(data.rolled_over_tasks, "rolled_over_tasks", keyLines.rolled_over_tasks);
  if ("refusal" in rolledOverTasks) return rolledOverTasks;

  const includeCases = validateCaseIdList(data.include_cases, "include_cases", keyLines.include_cases);
  if ("refusal" in includeCases) return includeCases;

  const includeFeatures = validateFeatureSlugList(data.include_features, "include_features", keyLines.include_features);
  if ("refusal" in includeFeatures) return includeFeatures;

  const proofCommitSha = validateNullableScalar(data.proof_commit_sha, "proof_commit_sha", keyLines.proof_commit_sha);
  if ("refusal" in proofCommitSha) return proofCommitSha;

  const riskAcceptance = validateNullableScalar(data.risk_acceptance_reason, "risk_acceptance_reason", keyLines.risk_acceptance_reason);
  if ("refusal" in riskAcceptance) return riskAcceptance;

  return {
    frontmatter: {
      release_id: releaseId,
      status: "archived",
      closed_at: closedAt.value,
      head_sha: headSha.value,
      base_ref: baseRef.value,
      base_commit: baseCommit.value,
      baseline,
      shipped_tasks: shippedTasks.items,
      rolled_over_tasks: rolledOverTasks.items,
      include_cases: includeCases.items,
      include_features: includeFeatures.items,
      proof_commit_sha: proofCommitSha.value,
      risk_acceptance_reason: riskAcceptance.value,
    },
  };
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @param {readonly string[]} requiredKeys
 * @param {readonly string[]} [optionalKeys]
 * @returns {PlanRefusal | null}
 */
function validateFrontmatterKeySet(data, keyLines, requiredKeys, optionalKeys = []) {
  for (const key of Object.keys(data)) {
    if (!requiredKeys.includes(key) && !optionalKeys.includes(key)) {
      return makeRefusal("plan_invalid_frontmatter", `Unexpected frontmatter key \`${key}\`.`, {
        field: key,
        line: keyLines[key] ?? 2,
      });
    }
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(data, key)) {
      return makeRefusal("plan_invalid_frontmatter", `Missing required frontmatter key \`${key}\`.`, {
        field: key,
      });
    }
  }
  return null;
}

/**
 * @param {readonly string[]} lines
 * @param {number} bodyStartLine 1-based line of closing `---`
 * @param {readonly import("../markdown.mjs").MarkdownElement[]} elements
 * @returns {{ notes: string[] } | { refusal: PlanRefusal }}
 */
function parseOpenBody(lines, bodyStartLine, elements) {
  for (const el of elements) {
    if (el.kind === "fence") {
      return {
        refusal: makeRefusal("plan_invalid_body", "Fenced code blocks are not allowed in open release plans.", {
          line: el.line,
        }),
      };
    }
    if (el.kind === "item") {
      return {
        refusal: makeRefusal("plan_invalid_body", "Ordered lists are not allowed in open release plans.", {
          line: el.line,
        }),
      };
    }
  }

  const headings = elements.filter(
    /** @returns {el is import("../markdown.mjs").MarkdownHeadingElement} */
    (el) => el.kind === "heading",
  );

  for (const h of headings) {
    if (h.level !== 2 || h.text !== "Notes") {
      return {
        refusal: makeRefusal(
          "plan_invalid_body",
          `Heading \`${"#".repeat(h.level)} ${h.text}\` is not allowed in open release plans; only \`## Notes\` is permitted.`,
          { line: h.line },
        ),
      };
    }
  }

  if (headings.length > 1) {
    return {
      refusal: makeRefusal("plan_invalid_body", "Duplicate `## Notes` section in open release plan.", {
        line: headings[1].line,
      }),
    };
  }

  const preambleEnd = headings.length === 1 ? headings[0].line - 1 : lines.length;
  for (let i = bodyStartLine; i < preambleEnd; i++) {
    if (lines[i].trim() !== "") {
      return {
        refusal: makeRefusal("plan_invalid_body", "Body content outside `## Notes` is not allowed in open release plans.", {
          line: i + 1,
        }),
      };
    }
  }

  /** @type {string[]} */
  const notes = [];
  if (headings.length === 1) {
    for (let i = headings[0].line; i < lines.length; i++) {
      const raw = lines[i];
      if (raw.trim() === "") continue;
      if (!raw.startsWith("- ")) {
        return {
          refusal: makeRefusal(
            "plan_invalid_body",
            "`## Notes` only accepts single-line `- <text>` bullets; multi-line prose or indented lists are not allowed.",
            { line: i + 1 },
          ),
        };
      }
      const noteText = raw.slice(2).trim();
      if (noteText.length === 0) {
        return {
          refusal: makeRefusal("plan_invalid_body", "Blank bullet lines are not allowed in `## Notes`.", {
            line: i + 1,
          }),
        };
      }
      if (CONTROL_CHARS.test(noteText)) {
        return {
          refusal: makeRefusal("plan_invalid_body", "Control characters are not allowed in `## Notes`.", {
            line: i + 1,
          }),
        };
      }
      notes.push(noteText);
    }
  }

  return { notes };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} [line]
 * @returns {{ value: string | null } | { refusal: PlanRefusal }}
 */
function validateNullableScalar(value, field, line) {
  if (value === null) return { value: null };
  if (typeof value !== "string" || value.trim().length === 0 || hasControlOrBreak(value)) {
    return {
      refusal: makeRefusal(
        "plan_invalid_frontmatter",
        `\`${field}\` must be a non-empty single-line string or \`null\`.`,
        { field, ...(line !== undefined && { line }) },
      ),
    };
  }
  return { value };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} [line]
 * @returns {{ value: string } | { refusal: PlanRefusal }}
 */
function validateIsoTimestamp(value, field, line) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    hasControlOrBreak(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    return {
      refusal: makeRefusal(
        "plan_invalid_frontmatter",
        `\`${field}\` must be a non-empty ISO-8601 timestamp string.`,
        { field, ...(line !== undefined && { line }) },
      ),
    };
  }
  return { value };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} [line]
 * @returns {{ items: string[] } | { refusal: PlanRefusal }}
 */
function validateHardenedIdList(value, field, line) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && isValidHardenedId(item))) {
    return {
      refusal: makeRefusal(
        "plan_invalid_frontmatter",
        `\`${field}\` must be a list of valid hardened IDs.`,
        { field, ...(line !== undefined && { line }) },
      ),
    };
  }
  return { items: [...value] };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} [line]
 * @returns {{ items: string[] } | { refusal: PlanRefusal }}
 */
function validateCaseIdList(value, field, line) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && CASE_ID.test(item))) {
    return {
      refusal: makeRefusal(
        "plan_invalid_frontmatter",
        `\`${field}\` must be a list of \`tc_<8>\` case IDs.`,
        { field, ...(line !== undefined && { line }) },
      ),
    };
  }
  return { items: [...value] };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} [line]
 * @returns {{ items: string[] } | { refusal: PlanRefusal }}
 */
function validateFeatureSlugList(value, field, line) {
  if (
    !Array.isArray(value) ||
    !value.every(
      (item) =>
        typeof item === "string" &&
        item.trim().length > 0 &&
        !item.includes("/") &&
        !item.includes("\\") &&
        !hasControlOrBreak(item),
    )
  ) {
    return {
      refusal: makeRefusal(
        "plan_invalid_frontmatter",
        `\`${field}\` must be a list of non-empty feature slugs.`,
        { field, ...(line !== undefined && { line }) },
      ),
    };
  }
  return { items: [...value] };
}

/**
 * @param {readonly string[]} rawNotes
 * @returns {{ items: string[] } | { refusal: PlanRefusal }}
 */
function normalizeNotes(rawNotes) {
  if (!Array.isArray(rawNotes)) {
    return { refusal: makeRefusal("plan_invalid_body", "`notes` must be an array of strings.", { field: "notes" }) };
  }
  /** @type {string[]} */
  const items = [];
  for (const item of rawNotes) {
    if (typeof item !== "string" || item.trim().length === 0 || hasControlOrBreak(item)) {
      return {
        refusal: makeRefusal("plan_invalid_body", "Each note must be a non-empty single-line string.", {
          field: "notes",
        }),
      };
    }
    items.push(item.trim());
  }
  return { items };
}

/**
 * @param {string} key
 * @param {string | null} value
 * @returns {string}
 */
function scalarYamlLine(key, value) {
  return value === null ? `${key}: null` : `${key}: ${quote(value)}`;
}

/**
 * @param {string} key
 * @param {readonly string[]} list
 * @returns {string[]}
 */
function listYamlLines(key, list) {
  if (list.length === 0) return [`${key}: []`];
  return [`${key}:`, ...list.map((item) => `  - ${quote(item)}`)];
}

/**
 * @param {readonly string[]} yamlLines
 * @param {Record<string, string | null | string[]>} expected
 * @returns {{ text: string } | { refusal: PlanRefusal }}
 */
function renderAndVerifyYaml(yamlLines, expected) {
  const yamlText = yamlLines.join("\n");
  const back = parseYaml(yamlText, 2);
  if (back.errors.length > 0 || !frontmatterEquals(back.data, expected)) {
    return {
      refusal: makeRefusal("plan_invalid_frontmatter", "Plan frontmatter failed canonical YAML round-trip check."),
    };
  }
  return { text: `---\n${yamlText}\n---` };
}

/**
 * @param {readonly ArchivedPlanCaseRow[]} rows
 * @returns {string}
 */
function renderCaseTableOrNone(rows) {
  if (rows.length === 0) return "- None.";
  const tableRows = rows.map((c) => [
    c.id,
    c.feature,
    c.risk_tier,
    c.priority ?? "unclassified",
    c.disposition,
    [...(c.inclusion_sources ?? [])].sort(
      (a, b) => (INCLUSION_ORDER[a] ?? 99) - (INCLUSION_ORDER[b] ?? 99),
    ),
    [...c.actions].sort(compareCodeUnits),
    c.min_hop,
    [...(c.collision_reasons ?? [])].sort(compareCodeUnits),
    [...c.source_tasks].sort(compareCodeUnits),
    [...c.automates].sort(compareCodeUnits),
    [...(c.proof_rejection_reasons ?? [])].sort(compareCodeUnits),
  ]);
  return table(CASE_TABLE_HEADERS, tableRows, { empty: "none" }) ?? "- None.";
}

/**
 * @param {string} value
 * @returns {string}
 */
function singleLine(value) {
  return normalizeText(String(value)).replace(/[\r\n]+/g, " ").trim();
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {string} s
 * @returns {boolean}
 */
function hasControlOrBreak(s) {
  return LINE_BREAK.test(s) || CONTROL_CHARS.test(s);
}

/**
 * @param {Record<string, unknown>} actual
 * @param {Record<string, string | null | string[]>} expected
 * @returns {boolean}
 */
function frontmatterEquals(actual, expected) {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.hasOwn(actual, key)) return false;
    const a = actual[key];
    const e = expected[key];
    if (Array.isArray(e)) {
      if (!Array.isArray(a) || a.length !== e.length) return false;
      for (let i = 0; i < e.length; i++) {
        if (a[i] !== e[i]) return false;
      }
    } else if (a !== e) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {PlanRefusal}
 */
function makeRefusal(code, hint, extra = {}) {
  return { code, ...extra, hint };
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: PlanRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: makeRefusal(code, hint, extra) };
}
