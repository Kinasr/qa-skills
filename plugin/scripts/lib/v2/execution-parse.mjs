// @ts-check
// Pure `.qa/executions/<run-id>.md` Markdown/YAML parser and canonical serializer (Wave 4 PR 3).
// Reuses `dialect.mjs:parseYaml`, `render.mjs:quote`, `markdown.mjs:splitFile`, and
// `parse.mjs:normalizeText`. Escapes fence/heading injection inside `## Automations` and
// `## Cases` blocks and validates every field fail-closed. Pure: no I/O.
import { isMap, parseYaml } from "../dialect.mjs";
import { splitFile } from "../markdown.mjs";
import { quote, stripAnsi } from "../render.mjs";
import { isValidTaskId } from "./audit-schema.mjs";
import { isCaseDigest } from "./case-digest.mjs";
import { instanceFrontmatter, readInstanceFrontmatter } from "./execution-instance.mjs";
import { byCodeUnit } from "./graph.mjs";
import { normalizeText } from "./parse.mjs";
import {
  ALL_EXECUTION_FRONTMATTER_KEYS,
  EXECUTION_AUTOMATION_KEYS,
  EXECUTION_AUTOMATION_ROW_KEYS,
  EXECUTION_CASE_KEYS,
  EXECUTION_CASE_ROW_KEYS,
  EXECUTION_MOCK_KEYS,
  EXECUTION_SECTIONS,
  REQUIRED_EXECUTION_FRONTMATTER_KEYS,
  isFullCommitSha,
  isAutomationResultStatus,
  isValidAutomationExecutionStatus,
  isValidCaseExecutionStatus,
  isValidExecutionCaseId,
  isValidExecutionMode,
  isValidRunId,
} from "./execution-schema.mjs";

/** @import { ExecutionInstance } from "./execution-instance.mjs" */
/**
 * @import {
 *   AutomationExecutionStatus,
 *   AutomationResultStatus,
 *   CaseExecutionStatus,
 *   ExecutionAutomationEntry,
 *   ExecutionAutomationRow,
 *   ExecutionCaseEntry,
 *   ExecutionCaseRow,
 *   ExecutionDoc,
 *   ExecutionMock,
 *   ExecutionMode,
 *   ExecutionRefusal,
 *   ExecutionSection,
 * } from "./execution-schema.mjs"
 */

/**
 * Input shape accepted by `renderExecution`.
 * @typedef {{
 *   run_id: string,
 *   commit_sha: string,
 *   finished_at: string,
 *   target: string,
 *   mode: ExecutionMode,
 *   dirty: boolean,
 *   plan_id?: string | null,
 *   task_id?: string | null,
 *   local_override?: boolean,
 *   instance?: ExecutionInstance | null,
 *   automations?: readonly {
 *     key: string,
 *     status: AutomationExecutionStatus,
 *     finished_at: string,
 *     diagnostics?: readonly string[],
 *     rows?: readonly { name: string, status: AutomationResultStatus, diagnostics?: readonly string[] }[],
 *     rows_not_reported?: boolean,
 *   }[],
 *   cases?: readonly {
 *     id: string,
 *     status: CaseExecutionStatus,
 *     finished_at: string,
 *     case_digest?: string,
 *     actions?: number,
 *     note_key?: string | null,
 *     expected?: string | null,
 *     seen?: string | null,
 *     actual?: string | null,
 *     evidence?: string | null,
 *     routes?: readonly ExecutionMock[],
 *     rows?: readonly { name: string, status: CaseExecutionStatus, note_key?: string | null, expected?: string | null, seen?: string | null, actual?: string | null }[],
 *   }[],
 * }} ExecutionDocInput
 */

/**
 * Result of `parseExecution`.
 * @typedef {{ ok: true, doc: ExecutionDoc } | { ok: false, refusal: ExecutionRefusal }} ParseExecutionResult
 */

/**
 * Result of `renderExecution`.
 * @typedef {{ ok: true, text: string } | { ok: false, refusal: ExecutionRefusal }} RenderExecutionResult
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;

/**
 * Parses and validates an `.qa/executions/<run-id>.md` record.
 * @param {string} text
 * @returns {ParseExecutionResult}
 */
export function parseExecution(text) {
  if (typeof text !== "string") {
    return fail("execution_invalid_frontmatter", "Execution file contents must be a string.");
  }
  const normalized = normalizeText(text);
  const lines = normalized.split("\n");
  const split = splitFile(normalized);

  if (split.errors.some((e) => e.code === "conflict_marker")) {
    return fail("execution_invalid_frontmatter", "Resolve git conflict markers before reading the execution file.");
  }
  if (!split.frontmatter) {
    return fail("execution_invalid_frontmatter", "Execution file must start with a closed `---` YAML frontmatter block.", { line: 1 });
  }
  if (split.errors.length > 0) {
    const err = split.errors[0];
    return fail("execution_invalid_body", `Invalid execution markdown: ${err.message}`, { line: err.line });
  }

  const parsedYaml = parseYaml(split.frontmatter.text, split.frontmatter.firstLine);
  if (parsedYaml.errors.length > 0) {
    const err = parsedYaml.errors[0];
    return fail("execution_invalid_frontmatter", `Invalid execution frontmatter: ${err.message}`, { line: err.line });
  }

  const fm = validateFrontmatter(parsedYaml.data, parsedYaml.keyLines);
  if ("refusal" in fm) return { ok: false, refusal: fm.refusal };

  const bodyRes = parseBody(lines, split.frontmatter.endLine, split.elements);
  if ("refusal" in bodyRes) return { ok: false, refusal: bodyRes.refusal };

  return {
    ok: true,
    doc: {
      ...fm.frontmatter,
      automations: bodyRes.automations,
      cases: bodyRes.cases,
    },
  };
}

/**
 * Validates and renders an `.qa/executions/<run-id>.md` document into canonical YAML
 * frontmatter, `## Automations`, and `## Cases` with escaped fence/heading blocks.
 * @param {ExecutionDocInput} doc
 * @returns {RenderExecutionResult}
 */
export function renderExecution(doc) {
  if (!doc || typeof doc !== "object") {
    return fail("execution_invalid_frontmatter", "Execution document must be an object.");
  }
  if (!isValidRunId(doc.run_id)) {
    return fail("invalid_run_id", "Invalid `run_id`.", { run_id: doc.run_id });
  }
  if (!isFullCommitSha(doc.commit_sha)) {
    return fail("execution_invalid_frontmatter", "`commit_sha` must be a full 40- or 64-character hex commit SHA.", {
      field: "commit_sha",
    });
  }
  const commitSha = doc.commit_sha.toLowerCase();

  const finishedAtRes = validateIsoTimestamp(doc.finished_at, "finished_at", "execution_invalid_frontmatter");
  if ("refusal" in finishedAtRes) return { ok: false, refusal: finishedAtRes.refusal };

  if (typeof doc.target !== "string" || doc.target.trim().length === 0 || CONTROL_CHARS.test(doc.target)) {
    return fail("execution_invalid_frontmatter", "`target` must be a non-empty single-line string.", { field: "target" });
  }
  const target = doc.target.trim();

  if (!isValidExecutionMode(doc.mode)) {
    return fail("execution_invalid_frontmatter", "`mode` must be `auto`, `browser`, or `api`.", { field: "mode", value: doc.mode });
  }
  if (typeof doc.dirty !== "boolean") {
    return fail("execution_invalid_frontmatter", "`dirty` must be a boolean.", { field: "dirty", value: doc.dirty });
  }

  /** @type {string | null} */
  let planId = null;
  if (doc.plan_id !== undefined && doc.plan_id !== null) {
    if (!isValidRunId(doc.plan_id)) {
      return fail("execution_invalid_frontmatter", "`plan_id` must be a valid hardened ID or `null`.", {
        field: "plan_id",
        value: doc.plan_id,
      });
    }
    planId = doc.plan_id;
  }

  /** @type {string | null} */
  let taskId = null;
  if (doc.task_id !== undefined && doc.task_id !== null) {
    if (!isValidTaskId(doc.task_id)) {
      return fail("execution_invalid_frontmatter", "`task_id` must be a valid task ID or `null`.", {
        field: "task_id",
        value: doc.task_id,
      });
    }
    taskId = doc.task_id;
  }

  if (planId !== null && taskId !== null) {
    return fail("execution_invalid_frontmatter", "Execution record cannot set both `plan_id` and `task_id`.", {
      field: "task_id",
      plan_id: planId,
      task_id: taskId,
    });
  }

  if (doc.local_override !== undefined && typeof doc.local_override !== "boolean") {
    return fail("execution_invalid_frontmatter", "`local_override` must be a boolean.", {
      field: "local_override",
      value: doc.local_override,
    });
  }
  const localOverride = doc.local_override === true;
  const instanceFields = instanceFrontmatter(doc.instance);
  const instance = readInstanceFrontmatter({ ...instanceFields, ...(localOverride && { local_override: true }) });
  if (!instance.ok) return fail("execution_invalid_frontmatter", instance.hint, { field: instance.field });

  /** @type {Record<string, unknown>} */
  const expectedFm = {
    run_id: doc.run_id,
    commit_sha: commitSha,
    finished_at: finishedAtRes.value,
    target,
    mode: doc.mode,
    dirty: doc.dirty,
    ...(planId !== null && { plan_id: planId }),
    ...(taskId !== null && { task_id: taskId }),
    ...(localOverride && { local_override: true }),
    ...instanceFields,
  };

  const fmLines = [
    scalarYamlLine("run_id", doc.run_id),
    scalarYamlLine("commit_sha", commitSha),
    scalarYamlLine("finished_at", finishedAtRes.value),
    scalarYamlLine("target", target),
    scalarYamlLine("mode", doc.mode),
    `dirty: ${doc.dirty}`,
    ...(planId !== null ? [scalarYamlLine("plan_id", planId)] : []),
    ...(taskId !== null ? [scalarYamlLine("task_id", taskId)] : []),
    ...(localOverride ? ["local_override: true"] : []),
    ...Object.entries(instanceFields).flatMap(([key, value]) =>
      Array.isArray(value) ? listYamlLines(key, value) : [typeof value === "number" ? `${key}: ${value}` : scalarYamlLine(key, value)]),
  ];
  const fmYaml = renderAndVerifyYaml(fmLines, expectedFm, "execution_invalid_frontmatter");
  if ("refusal" in fmYaml) return { ok: false, refusal: fmYaml.refusal };

  const automationsRes = normalizeAndRenderAutomations(doc.automations ?? []);
  if ("refusal" in automationsRes) return { ok: false, refusal: automationsRes.refusal };

  const casesRes = normalizeAndRenderCases(doc.cases ?? []);
  if ("refusal" in casesRes) return { ok: false, refusal: casesRes.refusal };

  /** @type {string[]} */
  const parts = [fmYaml.text, "", "## Automations"];
  for (const block of automationsRes.blocks) {
    parts.push("", block);
  }
  parts.push("", "## Cases");
  for (const block of casesRes.blocks) {
    parts.push("", block);
  }

  return { ok: true, text: `${parts.join("\n")}\n` };
}

/**
 * @param {readonly NonNullable<ExecutionDocInput["automations"]>[number][]} entries
 * @returns {{ blocks: string[] } | { refusal: ExecutionRefusal }}
 */
function normalizeAndRenderAutomations(entries) {
  if (!Array.isArray(entries)) {
    return { refusal: makeRefusal("execution_invalid_entry", "`automations` must be an array.") };
  }
  /** @type {ExecutionAutomationEntry[]} */
  const normalized = [];
  /** @type {Set<string>} */
  const seenKeys = new Set();
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") {
      return { refusal: makeRefusal("execution_invalid_entry", `Automation entry at index ${i} must be an object.`) };
    }
    const key = typeof raw.key === "string" ? sanitizeSingleLine(raw.key).replace(/^@+/, "") : "";
    if (!key) {
      return { refusal: makeRefusal("execution_invalid_entry", `Automation entry at index ${i} must have a non-empty \`key\`.`) };
    }
    if (seenKeys.has(key)) {
      return { refusal: makeRefusal("execution_invalid_entry", `Duplicate automation key \`${key}\` in execution record.`, { key }) };
    }
    seenKeys.add(key);

    if (!isValidAutomationExecutionStatus(raw.status)) {
      return {
        refusal: makeRefusal("execution_invalid_entry", `Invalid status \`${String(raw.status)}\` on automation \`${key}\`.`, { key }),
      };
    }
    const ts = validateIsoTimestamp(raw.finished_at, "finished_at", "execution_invalid_entry");
    if ("refusal" in ts) return ts;

    if (raw.diagnostics !== undefined && !Array.isArray(raw.diagnostics)) {
      return { refusal: makeRefusal("execution_invalid_entry", `\`diagnostics\` on automation \`${key}\` must be an array.`, { key }) };
    }
    /** @type {string[]} */
    const diagnostics = [];
    /** @type {Set<string>} */
    const seenDiag = new Set();
    for (const d of raw.diagnostics ?? []) {
      if (typeof d !== "string") {
        return { refusal: makeRefusal("execution_invalid_entry", `Diagnostics on automation \`${key}\` must be strings.`, { key }) };
      }
      const line = sanitizeSingleLine(d);
      if (line.length > 0 && !seenDiag.has(line)) {
        seenDiag.add(line);
        diagnostics.push(line);
      }
    }
    const rows = raw.rows === undefined ? undefined : normalizeAutomationRows(raw.rows, `automation \`${key}\``);
    if (rows && "refusal" in rows) return rows;
    normalized.push({
      key,
      status: raw.status,
      finished_at: ts.value,
      diagnostics,
      ...(rows && { rows: rows.rows }),
      ...(raw.rows_not_reported === true && !rows && { rows_not_reported: true }),
    });
  }

  normalized.sort((a, b) => byCodeUnit(a.key, b.key));
  /** @type {string[]} */
  const blocks = [];
  for (const item of normalized) {
    const rows = item.rows?.map(({ name, status, diagnostics }) => ({ name, status, ...(diagnostics.length > 0 && { diagnostics }) }));
    const expected = {
      status: item.status,
      finished_at: item.finished_at,
      diagnostics: item.diagnostics,
      ...(rows && { rows }),
      ...(item.rows_not_reported && { rows_not_reported: true }),
    };
    const yamlRes = renderAndVerifyYaml(
      [
        scalarYamlLine("status", item.status),
        scalarYamlLine("finished_at", item.finished_at),
        ...listYamlLines("diagnostics", item.diagnostics),
        ...mapListYamlLines("rows", rows),
        ...(item.rows_not_reported ? ["rows_not_reported: true"] : []),
      ],
      expected,
      "execution_invalid_entry",
    );
    if ("refusal" in yamlRes) return yamlRes;
    const fence = safeFence(yamlRes.inner);
    blocks.push([`### @${item.key}`, `${fence}yaml`, yamlRes.inner, fence].join("\n"));
  }
  return { blocks };
}

/**
 * @param {readonly NonNullable<ExecutionDocInput["cases"]>[number][]} entries
 * @returns {{ blocks: string[] } | { refusal: ExecutionRefusal }}
 */
function normalizeAndRenderCases(entries) {
  if (!Array.isArray(entries)) {
    return { refusal: makeRefusal("execution_invalid_entry", "`cases` must be an array.") };
  }
  /** @type {ExecutionCaseEntry[]} */
  const normalized = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") {
      return { refusal: makeRefusal("execution_invalid_entry", `Case entry at index ${i} must be an object.`) };
    }
    if (!isValidExecutionCaseId(raw.id)) {
      return { refusal: makeRefusal("execution_invalid_entry", `Case entry at index ${i} has invalid ID \`${String(raw.id)}\`.`) };
    }
    if (seenIds.has(raw.id)) {
      return { refusal: makeRefusal("execution_invalid_entry", `Duplicate case ID \`${raw.id}\` in execution record.`, { id: raw.id }) };
    }
    seenIds.add(raw.id);

    if (!isValidCaseExecutionStatus(raw.status)) {
      return {
        refusal: makeRefusal("execution_invalid_entry", `Invalid status \`${String(raw.status)}\` on case \`${raw.id}\`.`, { id: raw.id }),
      };
    }
    const ts = validateIsoTimestamp(raw.finished_at, "finished_at", "execution_invalid_entry");
    if ("refusal" in ts) return ts;

    const noteKey = normalizeNullableSingleLine(raw.note_key, "note_key", raw.id);
    if ("refusal" in noteKey) return noteKey;
    const seen = normalizeNullableSingleLine(raw.seen, "seen", raw.id);
    if ("refusal" in seen) return seen;
    const actual = normalizeNullableSingleLine(raw.actual, "actual", raw.id);
    if ("refusal" in actual) return actual;

    const digest = readCaseDigest(raw.case_digest, raw.id);
    if ("refusal" in digest) return digest;
    const actions = readActions(raw.actions, raw.id);
    if ("refusal" in actions) return actions;
    const expectedText = normalizeNullableSingleLine(raw.expected, "expected", raw.id);
    if ("refusal" in expectedText) return expectedText;
    const evidence = normalizeNullableSingleLine(raw.evidence, "evidence", raw.id);
    if ("refusal" in evidence) return evidence;
    const routes = readRoutes(raw.routes, raw.id);
    if ("refusal" in routes) return routes;

    const rows = raw.rows === undefined ? undefined : normalizeCaseRows(raw.rows, `case \`${raw.id}\``);
    if (rows && "refusal" in rows) return rows;

    // A field left out stays out: a record never claims what nobody said.
    normalized.push({
      id: raw.id,
      status: raw.status,
      finished_at: ts.value,
      ...digest,
      ...actions,
      note_key: noteKey.value,
      ...(raw.expected !== undefined && { expected: expectedText.value }),
      seen: seen.value,
      actual: actual.value,
      ...(raw.evidence !== undefined && { evidence: evidence.value }),
      ...routes,
      ...(rows && { rows: rows.rows }),
    });
  }

  normalized.sort((a, b) => byCodeUnit(a.id, b.id));
  /** @type {string[]} */
  const blocks = [];
  for (const item of normalized) {
    // A row writes only the text it has.
    const rows = item.rows?.map((row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)));
    const { id: _id, rows: _rows, routes, ...fields } = item;
    const yamlRes = renderAndVerifyYaml(
      [
        ...Object.entries(fields).map(([key, value]) => (typeof value === "number" ? `${key}: ${value}` : scalarYamlLine(key, value))),
        ...mapListYamlLines("routes", routes),
        ...mapListYamlLines("rows", rows),
      ],
      { ...fields, ...(routes && { routes }), ...(rows && { rows }) },
      "execution_invalid_entry",
    );
    if ("refusal" in yamlRes) return yamlRes;
    const fence = safeFence(yamlRes.inner);
    blocks.push([`### ${item.id}`, `${fence}yaml`, yamlRes.inner, fence].join("\n"));
  }
  return { blocks };
}

/**
 * Checks one entry's row list, for reading and writing alike: a non-empty list of maps with a
 * unique `name`, a status of the entry's kind and only the keys given.
 * @param {unknown} raw
 * @param {string} owner The entry the rows belong to, for the hint.
 * @param {readonly string[]} keys
 * @param {(status: unknown) => boolean} isStatus
 * @returns {{ rows: Array<Record<string, unknown>> } | { refusal: ExecutionRefusal }}
 */
function normalizeRows(raw, owner, keys, isStatus) {
  const no = (/** @type {string} */ what) => ({ refusal: makeRefusal("execution_invalid_entry", `${what} on ${owner}.`) });
  if (!Array.isArray(raw) || raw.length === 0) return no("`rows` must be a non-empty list");
  /** @type {Array<Record<string, unknown>>} */
  const rows = [];
  /** @type {Set<string>} */
  const names = new Set();
  for (const entry of raw) {
    if (!isMap(entry)) return no("Each of `rows` must be a map");
    const extra = Object.keys(entry).find((key) => !keys.includes(key));
    if (extra !== undefined) return no(`Unexpected key \`${extra}\` in a row`);
    const name = typeof entry.name === "string" ? sanitizeSingleLine(entry.name) : "";
    if (name === "") return no("Each row needs a non-empty `name`");
    if (names.has(name)) return no(`Row \`${name}\` is listed twice`);
    names.add(name);
    if (!isStatus(entry.status)) return no(`Invalid status on row \`${name}\``);
    rows.push({ ...entry, name });
  }
  return { rows };
}

/**
 * @param {unknown} raw
 * @param {string} owner
 * @returns {{ rows: ExecutionCaseRow[] } | { refusal: ExecutionRefusal }}
 */
function normalizeCaseRows(raw, owner) {
  const checked = normalizeRows(raw, owner, EXECUTION_CASE_ROW_KEYS, isValidCaseExecutionStatus);
  if ("refusal" in checked) return checked;
  /** @type {ExecutionCaseRow[]} */
  const rows = [];
  for (const row of checked.rows) {
    /** @type {Array<string | null>} */
    const texts = [];
    for (const field of ["note_key", "expected", "seen", "actual"]) {
      const value = row[field] ?? null;
      if (value !== null && typeof value !== "string") {
        return { refusal: makeRefusal("execution_invalid_entry", `\`${field}\` of row \`${row.name}\` must be a string or \`null\` on ${owner}.`) };
      }
      texts.push(value === null ? null : sanitizeSingleLine(value) || null);
    }
    const [note_key, expected, seen, actual] = texts;
    rows.push({ name: /** @type {string} */ (row.name), status: /** @type {CaseExecutionStatus} */ (row.status), note_key, expected, seen, actual });
  }
  return { rows };
}

/**
 * @param {unknown} raw
 * @param {string} owner
 * @returns {{ rows: ExecutionAutomationRow[] } | { refusal: ExecutionRefusal }}
 */
function normalizeAutomationRows(raw, owner) {
  const checked = normalizeRows(raw, owner, EXECUTION_AUTOMATION_ROW_KEYS, isAutomationResultStatus);
  if ("refusal" in checked) return checked;
  /** @type {ExecutionAutomationRow[]} */
  const rows = [];
  for (const row of checked.rows) {
    const diagnostics = row.diagnostics ?? [];
    if (!Array.isArray(diagnostics) || !diagnostics.every((d) => typeof d === "string")) {
      return { refusal: makeRefusal("execution_invalid_entry", `\`diagnostics\` of a row must be a list of strings on ${owner}.`) };
    }
    rows.push({
      name: /** @type {string} */ (row.name),
      status: /** @type {AutomationResultStatus} */ (row.status),
      diagnostics: [...new Set(diagnostics.map(sanitizeSingleLine).filter((line) => line !== ""))],
    });
  }
  return { rows };
}

/**
 * One entry's list of maps, such as its `rows`, or nothing when it has no such field.
 * @param {string} field
 * @param {ReadonlyArray<Record<string, unknown>> | undefined} maps
 * @returns {string[]}
 */
function mapListYamlLines(field, maps) {
  if (!maps) return [];
  if (maps.length === 0) return [`${field}: []`];
  return [`${field}:`, ...maps.flatMap((map) => Object.entries(map).map(([key, value], i) => {
    const text = Array.isArray(value) ? `[${value.map((v) => quote(String(v))).join(", ")}]`
      : typeof value === "string" ? quote(value) : String(value);
    return `${i === 0 ? "  - " : "    "}${key}: ${text}`;
  }))];
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @returns {{ frontmatter: Omit<ExecutionDoc, "automations" | "cases"> } | { refusal: ExecutionRefusal }}
 */
function validateFrontmatter(data, keyLines) {
  for (const key of Object.keys(data)) {
    if (!ALL_EXECUTION_FRONTMATTER_KEYS.includes(key)) {
      return {
        refusal: makeRefusal("execution_invalid_frontmatter", `Unexpected frontmatter key \`${key}\`.`, {
          field: key,
          line: keyLines[key] ?? 2,
        }),
      };
    }
  }
  for (const key of REQUIRED_EXECUTION_FRONTMATTER_KEYS) {
    if (!Object.hasOwn(data, key)) {
      return {
        refusal: makeRefusal("execution_invalid_frontmatter", `Missing required frontmatter key \`${key}\`.`, {
          field: key,
        }),
      };
    }
  }

  if (!isValidRunId(data.run_id)) {
    return {
      refusal: makeRefusal("invalid_run_id", "`run_id` must satisfy hardened ID rules.", {
        field: "run_id",
        value: data.run_id,
        line: keyLines.run_id ?? 2,
      }),
    };
  }
  if (!isFullCommitSha(data.commit_sha)) {
    return {
      refusal: makeRefusal("execution_invalid_frontmatter", "`commit_sha` must be a full 40- or 64-character hex commit SHA.", {
        field: "commit_sha",
        line: keyLines.commit_sha ?? 2,
      }),
    };
  }
  const finishedAt = validateIsoTimestamp(data.finished_at, "finished_at", "execution_invalid_frontmatter", keyLines.finished_at);
  if ("refusal" in finishedAt) return finishedAt;

  if (typeof data.target !== "string" || data.target.trim().length === 0 || CONTROL_CHARS.test(data.target)) {
    return {
      refusal: makeRefusal("execution_invalid_frontmatter", "`target` must be a non-empty single-line string.", {
        field: "target",
        line: keyLines.target ?? 2,
      }),
    };
  }
  if (!isValidExecutionMode(data.mode)) {
    return {
      refusal: makeRefusal("execution_invalid_frontmatter", "`mode` must be `auto`, `browser`, or `api`.", {
        field: "mode",
        value: data.mode,
        line: keyLines.mode ?? 2,
      }),
    };
  }
  if (typeof data.dirty !== "boolean") {
    return {
      refusal: makeRefusal("execution_invalid_frontmatter", "`dirty` must be a boolean.", {
        field: "dirty",
        value: data.dirty,
        line: keyLines.dirty ?? 2,
      }),
    };
  }

  /** @type {string | null} */
  let planId = null;
  if (Object.hasOwn(data, "plan_id") && data.plan_id !== null) {
    if (!isValidRunId(data.plan_id)) {
      return {
        refusal: makeRefusal("execution_invalid_frontmatter", "`plan_id` must be a valid hardened ID or `null`.", {
          field: "plan_id",
          value: data.plan_id,
          line: keyLines.plan_id ?? 2,
        }),
      };
    }
    planId = data.plan_id;
  }

  /** @type {string | null} */
  let taskId = null;
  if (Object.hasOwn(data, "task_id") && data.task_id !== null) {
    if (!isValidTaskId(data.task_id)) {
      return {
        refusal: makeRefusal("execution_invalid_frontmatter", "`task_id` must be a valid task ID or `null`.", {
          field: "task_id",
          value: data.task_id,
          line: keyLines.task_id ?? 2,
        }),
      };
    }
    taskId = data.task_id;
  }

  if (planId !== null && taskId !== null) {
    return {
      refusal: makeRefusal("execution_invalid_frontmatter", "Execution record cannot set both `plan_id` and `task_id`.", {
        field: "task_id",
        plan_id: planId,
        task_id: taskId,
        line: keyLines.task_id ?? 2,
      }),
    };
  }

  if (Object.hasOwn(data, "local_override") && data.local_override !== true) {
    return {
      refusal: makeRefusal("execution_invalid_frontmatter", "`local_override` must be `true` when present.", {
        field: "local_override",
        value: data.local_override,
        line: keyLines.local_override ?? 2,
      }),
    };
  }
  const instance = readInstanceFrontmatter(data);
  if (!instance.ok) {
    return { refusal: makeRefusal("execution_invalid_frontmatter", instance.hint, { field: instance.field, line: keyLines[instance.field] ?? 2 }) };
  }

  return {
    frontmatter: {
      run_id: data.run_id,
      commit_sha: data.commit_sha.toLowerCase(),
      finished_at: finishedAt.value,
      target: data.target.trim(),
      mode: data.mode,
      dirty: data.dirty,
      plan_id: planId,
      ...(taskId !== null && { task_id: taskId }),
      ...(data.local_override === true && { local_override: true }),
      ...(instance.instance !== null && { instance: instance.instance }),
    },
  };
}

/**
 * @param {readonly string[]} lines
 * @param {number} bodyStartLine 1-based line of closing `---`
 * @param {readonly import("../markdown.mjs").MarkdownElement[]} elements
 * @returns {{ automations: ExecutionAutomationEntry[], cases: ExecutionCaseEntry[] } | { refusal: ExecutionRefusal }}
 */
function parseBody(lines, bodyStartLine, elements) {
  /** @type {Set<ExecutionSection>} */
  const seenSections = new Set();
  /** @type {Array<{ section: ExecutionSection, headingLine: number, endLine: number }>} */
  const sections = [];

  for (const el of elements) {
    if (el.kind === "heading") {
      if (el.level === 1) {
        return { refusal: makeRefusal("execution_invalid_body", "Level-1 `#` headings are not allowed in execution files.", { line: el.line }) };
      }
      if (el.level === 2) {
        if (!/** @type {readonly string[]} */ (EXECUTION_SECTIONS).includes(el.text)) {
          return {
            refusal: makeRefusal("execution_invalid_body", `Section \`## ${el.text}\` is not allowed in execution files.`, { line: el.line }),
          };
        }
        const section = /** @type {ExecutionSection} */ (el.text);
        if (seenSections.has(section)) {
          return { refusal: makeRefusal("execution_invalid_body", `Duplicate section \`## ${section}\`.`, { line: el.line }) };
        }
        seenSections.add(section);
        sections.push({ section, headingLine: el.line, endLine: lines.length });
      } else if (el.level !== 3) {
        return {
          refusal: makeRefusal("execution_invalid_body", `Heading level ${el.level} is not allowed in execution files.`, { line: el.line }),
        };
      }
    }
  }

  for (const required of EXECUTION_SECTIONS) {
    if (!seenSections.has(required)) {
      return { refusal: makeRefusal("execution_invalid_body", `Missing required section \`## ${required}\`.`) };
    }
  }

  for (let i = 0; i < sections.length - 1; i++) {
    sections[i].endLine = sections[i + 1].headingLine - 1;
  }

  // Reject any non-blank lines before the first `##` section.
  for (let i = bodyStartLine; i < sections[0].headingLine - 1; i++) {
    if (lines[i].trim() !== "") {
      return { refusal: makeRefusal("execution_invalid_body", "Content outside `## Automations` and `## Cases` is not allowed.", { line: i + 1 }) };
    }
  }

  /** @type {ExecutionAutomationEntry[]} */
  const automations = [];
  /** @type {ExecutionCaseEntry[]} */
  const cases = [];

  for (const sec of sections) {
    const subHeadings = elements.filter(
      /** @returns {el is import("../markdown.mjs").MarkdownHeadingElement} */
      (el) => el.kind === "heading" && el.level === 3 && el.line > sec.headingLine && el.line <= sec.endLine,
    );
    const firstSubLine = subHeadings.length > 0 ? subHeadings[0].line - 1 : sec.endLine;
    for (let i = sec.headingLine; i < firstSubLine; i++) {
      if (lines[i].trim() !== "") {
        return {
          refusal: makeRefusal("execution_invalid_body", `Unexpected content inside \`## ${sec.section}\` outside entry blocks.`, { line: i + 1 }),
        };
      }
    }

    for (let i = 0; i < subHeadings.length; i++) {
      const h = subHeadings[i];
      const blockEndLine = i + 1 < subHeadings.length ? subHeadings[i + 1].line - 1 : sec.endLine;
      const blockFences = elements.filter(
        /** @returns {el is import("../markdown.mjs").MarkdownFenceElement} */
        (el) => el.kind === "fence" && el.line > h.line && el.endLine <= blockEndLine,
      );
      if (blockFences.length !== 1 || blockFences[0].lang !== "yaml") {
        return {
          refusal: makeRefusal("execution_invalid_entry", `Entry \`### ${h.text}\` must contain exactly one \`yaml\` fenced block.`, { line: h.line }),
        };
      }
      const fence = blockFences[0];
      for (let lineIdx = h.line; lineIdx < fence.line - 1; lineIdx++) {
        if (lines[lineIdx].trim() !== "") {
          return {
            refusal: makeRefusal("execution_invalid_entry", `Unexpected text before YAML block in \`### ${h.text}\`.`, { line: lineIdx + 1 }),
          };
        }
      }
      for (let lineIdx = fence.endLine; lineIdx < blockEndLine; lineIdx++) {
        if (lines[lineIdx].trim() !== "") {
          return {
            refusal: makeRefusal("execution_invalid_entry", `Unexpected text after YAML block in \`### ${h.text}\`.`, { line: lineIdx + 1 }),
          };
        }
      }

      const parsedBlock = parseYaml(fence.text, fence.firstLine);
      if (parsedBlock.errors.length > 0) {
        const err = parsedBlock.errors[0];
        return {
          refusal: makeRefusal("execution_invalid_entry", `Invalid YAML in \`### ${h.text}\`: ${err.message}`, { line: err.line }),
        };
      }

      if (sec.section === "Automations") {
        const parsedAuto = parseAutomationEntry(h.text, parsedBlock.data, parsedBlock.keyLines, h.line, automations);
        if ("refusal" in parsedAuto) return parsedAuto;
        automations.push(parsedAuto.entry);
      } else {
        const parsedCase = parseCaseEntry(h.text, parsedBlock.data, parsedBlock.keyLines, h.line, cases);
        if ("refusal" in parsedCase) return parsedCase;
        cases.push(parsedCase.entry);
      }
    }
  }

  return { automations, cases };
}

/**
 * @param {string} headingText
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @param {number} line
 * @param {readonly ExecutionAutomationEntry[]} existing
 * @returns {{ entry: ExecutionAutomationEntry } | { refusal: ExecutionRefusal }}
 */
function parseAutomationEntry(headingText, data, keyLines, line, existing) {
  if (!headingText.startsWith("@") || headingText.length < 2) {
    return {
      refusal: makeRefusal("execution_invalid_entry", `Automation heading \`### ${headingText}\` must match \`### @<AutomationKey>\`.`, { line }),
    };
  }
  const key = headingText.slice(1).trim();
  if (!key || CONTROL_CHARS.test(key)) {
    return { refusal: makeRefusal("execution_invalid_entry", `Invalid automation key in heading \`### ${headingText}\`.`, { line }) };
  }
  if (existing.some((e) => e.key === key)) {
    return { refusal: makeRefusal("execution_invalid_entry", `Duplicate automation key \`${key}\` in execution record.`, { key, line }) };
  }
  for (const field of Object.keys(data)) {
    if (!EXECUTION_AUTOMATION_KEYS.includes(field)) {
      return {
        refusal: makeRefusal("execution_invalid_entry", `Unexpected key \`${field}\` on automation \`${key}\`.`, {
          key,
          field,
          line: keyLines[field] ?? line,
        }),
      };
    }
  }
  if (!isValidAutomationExecutionStatus(data.status)) {
    return {
      refusal: makeRefusal("execution_invalid_entry", `Invalid \`status\` on automation \`${key}\`.`, {
        key,
        field: "status",
        value: data.status,
        line: keyLines.status ?? line,
      }),
    };
  }
  const ts = validateIsoTimestamp(data.finished_at, "finished_at", "execution_invalid_entry", keyLines.finished_at ?? line);
  if ("refusal" in ts) return ts;

  /** @type {string[]} */
  let diagnostics = [];
  if (Object.hasOwn(data, "diagnostics") && data.diagnostics !== null) {
    if (!Array.isArray(data.diagnostics) || !data.diagnostics.every((d) => typeof d === "string")) {
      return {
        refusal: makeRefusal("execution_invalid_entry", `\`diagnostics\` on automation \`${key}\` must be a list of strings.`, {
          key,
          field: "diagnostics",
          line: keyLines.diagnostics ?? line,
        }),
      };
    }
    diagnostics = [...data.diagnostics];
  }

  const rows = data.rows === undefined ? undefined : normalizeAutomationRows(data.rows, `automation \`${key}\``);
  if (rows && "refusal" in rows) return rows;
  if (data.rows_not_reported !== undefined && (data.rows_not_reported !== true || rows)) {
    return {
      refusal: makeRefusal("execution_invalid_entry", `\`rows_not_reported\` on automation \`${key}\` is \`true\` or absent, and never with \`rows\`.`, {
        key,
        field: "rows_not_reported",
        line: keyLines.rows_not_reported ?? line,
      }),
    };
  }

  return {
    entry: {
      key,
      status: data.status,
      finished_at: ts.value,
      diagnostics,
      ...(rows && { rows: rows.rows }),
      ...(data.rows_not_reported === true && { rows_not_reported: true }),
    },
  };
}

/**
 * @param {string} headingText
 * @param {Record<string, unknown>} data
 * @param {Record<string, number>} keyLines
 * @param {number} line
 * @param {readonly ExecutionCaseEntry[]} existing
 * @returns {{ entry: ExecutionCaseEntry } | { refusal: ExecutionRefusal }}
 */
function parseCaseEntry(headingText, data, keyLines, line, existing) {
  const id = headingText.trim();
  if (!isValidExecutionCaseId(id)) {
    return {
      refusal: makeRefusal("execution_invalid_entry", `Case heading \`### ${headingText}\` must match \`### tc_<8>\`.`, { line }),
    };
  }
  if (existing.some((e) => e.id === id)) {
    return { refusal: makeRefusal("execution_invalid_entry", `Duplicate case ID \`${id}\` in execution record.`, { id, line }) };
  }
  for (const field of Object.keys(data)) {
    if (!EXECUTION_CASE_KEYS.includes(field)) {
      return {
        refusal: makeRefusal("execution_invalid_entry", `Unexpected key \`${field}\` on case \`${id}\`.`, {
          id,
          field,
          line: keyLines[field] ?? line,
        }),
      };
    }
  }
  if (!isValidCaseExecutionStatus(data.status)) {
    return {
      refusal: makeRefusal("execution_invalid_entry", `Invalid \`status\` on case \`${id}\`.`, {
        id,
        field: "status",
        value: data.status,
        line: keyLines.status ?? line,
      }),
    };
  }
  const ts = validateIsoTimestamp(data.finished_at, "finished_at", "execution_invalid_entry", keyLines.finished_at ?? line);
  if ("refusal" in ts) return ts;

  const noteKey = validateOptionalNullableString(data.note_key, "note_key", id, keyLines.note_key ?? line);
  if ("refusal" in noteKey) return noteKey;
  const seen = validateOptionalNullableString(data.seen, "seen", id, keyLines.seen ?? line);
  if ("refusal" in seen) return seen;
  const actual = validateOptionalNullableString(data.actual, "actual", id, keyLines.actual ?? line);
  if ("refusal" in actual) return actual;
  const digest = readCaseDigest(data.case_digest, id, keyLines.case_digest ?? line);
  if ("refusal" in digest) return digest;
  const actions = readActions(data.actions, id, keyLines.actions ?? line);
  if ("refusal" in actions) return actions;
  const expected = validateOptionalNullableString(data.expected, "expected", id, keyLines.expected ?? line);
  if ("refusal" in expected) return expected;
  const evidence = validateOptionalNullableString(data.evidence, "evidence", id, keyLines.evidence ?? line);
  if ("refusal" in evidence) return evidence;
  const routes = readRoutes(data.routes, id, keyLines.routes ?? line);
  if ("refusal" in routes) return routes;

  const rows = data.rows === undefined ? undefined : normalizeCaseRows(data.rows, `case \`${id}\``);
  if (rows && "refusal" in rows) return rows;

  return {
    entry: {
      id,
      status: data.status,
      finished_at: ts.value,
      ...digest,
      ...actions,
      note_key: noteKey.value,
      ...(data.expected !== undefined && { expected: expected.value }),
      seen: seen.value,
      actual: actual.value,
      ...(data.evidence !== undefined && { evidence: evidence.value }),
      ...routes,
      ...(rows && { rows: rows.rows }),
    },
  };
}

/**
 * The `case_digest` of a case, or nothing in an older record.
 * @param {unknown} value
 * @param {string} id
 * @param {number} [line]
 * @returns {{ case_digest?: string } | { refusal: ExecutionRefusal }}
 */
function readCaseDigest(value, id, line) {
  if (value === undefined) return {};
  if (isCaseDigest(value)) return { case_digest: value };
  return { refusal: makeRefusal("execution_invalid_entry", `\`case_digest\` on case \`${id}\` must be 64 lowercase hex characters.`, { id, field: "case_digest", ...(line !== undefined && { line }) }) };
}

/**
 * The `actions` of a case: how many of its Tester's commands worked, or nothing in an older record.
 * @param {unknown} value
 * @param {string} id
 * @param {number} [line]
 * @returns {{ actions?: number } | { refusal: ExecutionRefusal }}
 */
function readActions(value, id, line) {
  if (value === undefined) return {};
  if (Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0) return { actions: /** @type {number} */ (value) };
  return { refusal: makeRefusal("execution_invalid_entry", `\`actions\` on case \`${id}\` must be a whole number, 0 or more.`, { id, field: "actions", ...(line !== undefined && { line }) }) };
}

/**
 * The `routes` of a case: the responses its Tester mocked, or nothing in an older record.
 * @param {unknown} value
 * @param {string} id
 * @param {number} [line]
 * @returns {{ routes?: ExecutionMock[] } | { refusal: ExecutionRefusal }}
 */
function readRoutes(value, id, line) {
  if (value === undefined) return {};
  /** @type {ExecutionMock[]} */
  const routes = [];
  for (const entry of Array.isArray(value) ? value : [null]) {
    const mock = isMap(entry) ? entry : {};
    const { status, named } = mock;
    const pattern = typeof mock.pattern === "string" ? sanitizeSingleLine(mock.pattern) : "";
    const isStatus = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
    if (pattern === "" || !isStatus || typeof named !== "boolean" || !Object.keys(mock).every((key) => EXECUTION_MOCK_KEYS.includes(key))) {
      return { refusal: makeRefusal("execution_invalid_entry", `\`routes\` on case \`${id}\` must be a list, each with a \`pattern\`, a \`status\` from 100 to 599, and \`named\` as \`true\` or \`false\`.`, { id, field: "routes", ...(line !== undefined && { line }) }) };
    }
    routes.push({ pattern, status, named });
  }
  return { routes };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {string} id
 * @param {number} line
 * @returns {{ value: string | null } | { refusal: ExecutionRefusal }}
 */
function validateOptionalNullableString(value, field, id, line) {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== "string") {
    return {
      refusal: makeRefusal("execution_invalid_entry", `\`${field}\` on case \`${id}\` must be a string or \`null\`.`, {
        id,
        field,
        line,
      }),
    };
  }
  return { value };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {string} id
 * @returns {{ value: string | null } | { refusal: ExecutionRefusal }}
 */
function normalizeNullableSingleLine(value, field, id) {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== "string") {
    return {
      refusal: makeRefusal("execution_invalid_entry", `\`${field}\` on case \`${id}\` must be a string or \`null\`.`, {
        id,
        field,
      }),
    };
  }
  const sanitized = sanitizeSingleLine(value);
  return { value: sanitized.length > 0 ? sanitized : null };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {string} code
 * @param {number} [line]
 * @returns {{ value: string } | { refusal: ExecutionRefusal }}
 */
function validateIsoTimestamp(value, field, code, line) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    CONTROL_CHARS.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    return {
      refusal: makeRefusal(code, `\`${field}\` must be a non-empty ISO-8601 timestamp string.`, {
        field,
        ...(line !== undefined && { line }),
      }),
    };
  }
  return { value: value.trim() };
}

/**
 * Sanitizes free-form text for single-line YAML dialect fields by replacing line breaks and
 * control characters with single spaces.
 * @param {string} text
 * @returns {string}
 */
function sanitizeSingleLine(text) {
  return stripAnsi(normalizeText(text))
    .replace(LINE_BREAKS, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
}

/**
 * Computes a backtick fence strictly longer than any backtick run in `inner` (minimum 3).
 * @param {string} inner
 * @returns {string}
 */
function safeFence(inner) {
  let max = 2;
  for (const m of inner.matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return "`".repeat(max + 1);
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
 * @param {readonly string[]} items
 * @returns {string[]}
 */
function listYamlLines(key, items) {
  if (items.length === 0) return [`${key}: []`];
  return [`${key}:`, ...items.map((item) => `  - ${quote(item)}`)];
}

/**
 * Pure equality check for flat dialect YAML maps (scalars and string arrays).
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function yamlValuesEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => yamlValuesEqual(v, b[i]));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    const recA = /** @type {Record<string, unknown>} */ (a);
    const recB = /** @type {Record<string, unknown>} */ (b);
    return keysA.every((k) => Object.hasOwn(recB, k) && yamlValuesEqual(recA[k], recB[k]));
  }
  return false;
}

/**
 * @param {readonly string[]} yamlLines
 * @param {Record<string, unknown>} expected
 * @param {string} code
 * @returns {{ text: string, inner: string } | { refusal: ExecutionRefusal }}
 */
function renderAndVerifyYaml(yamlLines, expected, code) {
  const inner = yamlLines.join("\n");
  const back = parseYaml(inner, 1);
  if (back.errors.length > 0 || !yamlValuesEqual(back.data, expected)) {
    return {
      refusal: makeRefusal(code, "Rendered execution YAML failed dialect round-trip verification.", {
        errors: back.errors.map((e) => e.message),
      }),
    };
  }
  return { text: `---\n${inner}\n---`, inner };
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {ExecutionRefusal}
 */
function makeRefusal(code, hint, extra = {}) {
  return { code, ...extra, hint };
}

/**
 * @param {string} code
 * @param {string} hint
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, refusal: ExecutionRefusal }}
 */
function fail(code, hint, extra = {}) {
  return { ok: false, refusal: makeRefusal(code, hint, extra) };
}
