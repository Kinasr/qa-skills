// @ts-check
// Pure zero-JS ADR-0032 HTML view renderer for `qa.mjs` (`audit`, `plan`, `show`, `next`).
// Callers must run `scrubText` on all untrusted strings before passing models/metadata here.
// Zero I/O, zero credential-loader imports, zero `<script>`, strict CSP.
import { AUDIT_STATUSES, AUDIT_TIERS, compareFindingsForDisplay, FINDING_LABELS, FINDING_PRIORITIES, IMPACT_TIERS } from "./audit-schema.mjs";
import { DISPOSITIONS, RISK_TIERS, sortAndCountPlanCases } from "./plan-schema.mjs";
import { EDGE_ACTION } from "./schema.mjs";

/** @import { CasePriority } from "./schema.mjs" */
/** @import { AuditCodeStatus, AuditStatus, AuditTier, FindingPrefix, FindingPriority, ImpactSummary, ImpactTier, PendingSettlementItem } from "./audit-schema.mjs" */
/** @import { Disposition, InclusionSource, PlanCounts, RiskTier, BaselineMode } from "./plan-schema.mjs" */

/**
 * ADR-0032 provenance metadata stamped into the header banner of every HTML snapshot.
 * All string fields must be pre-scrubbed by the caller via `scrubText`.
 * @typedef {{
 *   generatedAt: string,
 *   headSha: string,
 *   qaDirty: boolean,
 *   qaRoot: string,
 *   archived: boolean,
 *   releaseId?: string | null,
 *   refreshCommand: string,
 * }} ViewMeta
 */

/**
 * Pre-scrubbed finding entry rendered in `renderAuditHtml`.
 * @typedef {{
 *   id: string,
 *   prefix?: string,
 *   label?: string,
 *   priority?: FindingPriority | null,
 *   status: string,
 *   summary: string,
 *   implicates?: readonly string[],
 *   body?: string,
 * }} AuditViewFinding
 */

/**
 * Pre-scrubbed `V-xx` Verified Behavior entry rendered in `renderAuditHtml`.
 * @typedef {{
 *   id: string,
 *   status: string,
 *   summary: string,
 *   body?: string,
 * }} AuditViewVerified
 */

/**
 * Pre-scrubbed `I-xx` Audit Impact entry rendered in `renderAuditHtml`.
 * @typedef {{
 *   id: string,
 *   tier: ImpactTier,
 *   dismissed?: boolean,
 *   affects?: readonly string[],
 *   summary: string,
 *   body?: string,
 * }} AuditViewImpact
 */

/**
 * Pre-scrubbed audit view model consumed by `renderAuditHtml`.
 * @typedef {{
 *   task_id: string,
 *   status: AuditStatus,
 *   head_sha: string | null,
 *   ticket_updated_at?: string | null,
 *   code_status?: AuditCodeStatus | null,
 *   source_commits?: readonly string[],
 *   tiers_audited?: readonly AuditTier[],
 *   source_statuses?: readonly string[],
 *   features_touched: readonly string[],
 *   rules_touched: readonly string[],
 *   code_touched: readonly string[],
 *   input_digests: readonly string[],
 *   open_risks: { total: number, C: number, G: number, W: number, Q: number },
 *   findings: readonly AuditViewFinding[],
 *   verified?: readonly AuditViewVerified[],
 *   impacts?: readonly AuditViewImpact[],
 *   impact_summary?: ImpactSummary,
 *   pending_settlements?: readonly PendingSettlementItem[],
 *   observed_facts: readonly string[],
 *   decisions: readonly string[],
 *   path?: string,
 *   release_id?: string | null,
 * }} AuditViewModel
 */

/**
 * Pre-scrubbed case row rendered in `renderPlanHtml`.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   path?: string,
 *   title?: string,
 *   priority: CasePriority | null,
 *   risk_tier: RiskTier,
 *   disposition: Disposition,
 *   inclusion_sources?: readonly InclusionSource[],
 *   actions?: readonly string[],
 *   min_hop?: number | null,
 *   collision?: boolean,
 *   collision_reasons?: readonly string[],
 *   automates?: readonly string[],
 *   source_tasks?: readonly string[],
 *   proof_rejection_reasons?: readonly string[],
 * }} PlanViewCaseRow
 */

/**
 * Orthogonal risk, priority, and disposition counts for `renderPlanHtml`.
 * @typedef {PlanCounts} PlanViewCounts
 */

/**
 * Pre-scrubbed live plan view model consumed by `renderPlanHtml`.
 * @typedef {{
 *   release_id: string,
 *   status?: "open",
 *   base_ref?: string | null,
 *   baseline?: BaselineMode | null,
 *   tasks?: readonly string[],
 *   include_cases?: readonly string[],
 *   include_features?: readonly string[],
 *   notes?: readonly string[],
 *   proof_pinned?: boolean,
 *   proof_commit_sha?: string | null,
 *   proof_rejection_reasons?: readonly string[],
 *   counts?: PlanViewCounts,
 *   cases?: readonly PlanViewCaseRow[],
 *   test_hints?: readonly { task_id: string, finding_id: string, features: readonly string[], text: string, finding_priority?: FindingPriority | null }[],
 *   audit_findings?: readonly { task_id: string, id: string, prefix: FindingPrefix | "V", priority: FindingPriority | null, status: string, summary: string, pending_settlement: boolean }[],
 *   uncovered_affected_rules?: readonly (string | { id: string, feature?: string, title?: string })[],
 *   unscoped_feature_risks?: readonly { task_id: string, feature: string, hint: string }[],
 *   file_overlaps?: readonly { path: string, tasks: readonly string[] }[],
 *   unaudited_files?: readonly string[],
 *   unaudited_rules?: readonly { id: string, change_class: string, feature: string, title?: string }[],
 *   task_staleness?: readonly { task_id: string, status: string, drifted_files?: readonly string[], unavailable_repos?: readonly string[], repo_staleness?: readonly { slug: string, status: string, drifted_files?: readonly string[] }[] }[],
 *   dismissed_impact_cases?: readonly { id: string, feature: string, path: string, trigger_rules: readonly string[], reason: string }[],
 *   warnings?: readonly (string | { code: string, [k: string]: unknown })[],
 * }} PlanViewModel
 */

/**
 * Pre-scrubbed archived plan document consumed by `renderArchivedPlanHtml`.
 * @typedef {{
 *   release_id: string,
 *   status: "archived",
 *   closed_at: string,
 *   head_sha: string | null,
 *   base_ref: string | null,
 *   base_commit: string | null,
 *   baseline?: BaselineMode | null,
 *   shipped_tasks: readonly string[],
 *   rolled_over_tasks: readonly string[],
 *   include_cases: readonly string[],
 *   include_features: readonly string[],
 *   proof_commit_sha: string | null,
 *   risk_acceptance_reason: string | null,
 *   body?: string,
 *   path?: string,
 * }} ArchivedPlanViewDoc
 */

/**
 * Pre-scrubbed Rule entry rendered in `renderShowHtml`.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   title?: string,
 *   statement?: string,
 *   path?: string,
 *   depends_on?: readonly string[],
 *   covered?: boolean,
 * }} ShowViewRule
 */

/**
 * Pre-scrubbed Test Case entry rendered in `renderShowHtml`.
 * @typedef {{
 *   id: string,
 *   feature: string,
 *   title?: string,
 *   path?: string,
 *   priority?: CasePriority | null,
 *   verifies?: readonly string[],
 *   requires?: readonly string[],
 *   observed_via?: readonly string[],
 *   automates?: readonly string[],
 * }} ShowViewCase
 */

/**
 * Pre-scrubbed graph lint diagnostic rendered in `renderShowHtml`.
 * @typedef {{
 *   code: string,
 *   severity: string,
 *   path?: string,
 *   line?: number,
 *   ids?: readonly string[],
 *   message?: string,
 * }} ShowViewDiagnostic
 */

/**
 * Summary counts for `renderShowHtml`.
 * @typedef {{
 *   features?: number,
 *   rules: number,
 *   cases: number,
 *   uncovered_rules?: number,
 *   automated_cases?: number,
 *   by_priority?: { P0: number, P1: number, P2: number, P3: number, unclassified: number },
 *   errors?: number,
 *   warnings?: number,
 * }} ShowViewSummary
 */

/**
 * Pre-scrubbed feature or whole-repo knowledge view model consumed by `renderShowHtml`.
 * @typedef {{
 *   feature: string | null,
 *   summary?: ShowViewSummary,
 *   rules?: readonly ShowViewRule[],
 *   cases?: readonly ShowViewCase[],
 *   uncovered_rules?: readonly string[],
 *   lint_diagnostics?: readonly ShowViewDiagnostic[],
 * }} ShowViewModel
 */

/**
 * Pre-scrubbed uncovered Rule entry rendered in `renderNextHtml`.
 * @typedef {{
 *   id: string,
 *   feature?: string,
 *   title?: string,
 *   path?: string,
 * }} NextViewUncoveredRule
 */

/**
 * Pre-scrubbed open audit entry rendered in `renderNextHtml`.
 * @typedef {{
 *   task_id: string,
 *   status: string,
 *   tiers_audited?: readonly AuditTier[],
 *   code_status?: AuditCodeStatus | null,
 *   source_commits_count?: number,
 *   stale_rules?: boolean,
 *   legacy_same_repo_audit?: boolean,
 *   open_risks?: { total?: number, C?: number, G?: number, W?: number, Q?: number },
 *   pending_settlements?: number,
 *   path?: string,
 * }} NextViewOpenAudit
 */

/**
 * Pre-scrubbed open release plan entry rendered in `renderNextHtml`.
 * @typedef {{
 *   release_id: string,
 *   status?: string,
 *   tasks?: readonly string[],
 *   path?: string,
 * }} NextViewOpenPlan
 */

/**
 * Pre-scrubbed execution entry rendered in `renderNextHtml`.
 * @typedef {{
 *   run_id: string,
 *   finished_at?: string,
 *   target?: string,
 *   mode?: string,
 *   dirty?: boolean,
 *   failed?: number,
 *   blocked?: number,
 *   passed?: number,
 *   incomplete?: number,
 *   skipped?: number,
 *   flaky?: number,
 *   total?: number,
 *   results?: readonly string[],
 *   tested_build?: string,
 *   path?: string,
 * }} NextViewExecution
 */

/**
 * Pre-scrubbed unpublished bug draft entry rendered in `renderNextHtml`.
 * @typedef {{
 *   id: string,
 *   status?: string,
 *   provenance?: string,
 *   case?: string | null,
 *   features?: readonly string[],
 *   path?: string,
 * }} NextViewBug
 */

/**
 * Pre-scrubbed ecosystem summary model consumed by `renderNextHtml`.
 * @typedef {{
 *   no_rules?: boolean,
 *   uncovered_rules?: readonly (string | NextViewUncoveredRule)[],
 *   open_audits?: readonly NextViewOpenAudit[],
 *   pending_code_audits?: readonly NextViewOpenAudit[],
 *   stale_rule_audits?: readonly NextViewOpenAudit[],
 *   notices?: readonly string[],
 *   open_plans?: readonly NextViewOpenPlan[],
 *   latest_executions?: readonly NextViewExecution[],
 *   unpublished_bugs?: readonly NextViewBug[],
 *   unautomated_cases?: number,
 *   never_automated_cases?: number,
 *   unkeyed_tests?: number | null,
 *   by_priority?: { P0: number, P1: number, P2: number, P3: number, unclassified: number },
 *   unclassified_cases?: number,
 * }} NextViewModel
 */

const CSP_CONTENT = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none';";

const KNOWN_DISPOSITIONS = new Set(DISPOSITIONS);
const KNOWN_RISK_TIERS = new Set(RISK_TIERS);
const KNOWN_AUDIT_STATUSES = new Set(AUDIT_STATUSES);
const KNOWN_IMPACT_TIERS = new Set(IMPACT_TIERS);
const KNOWN_EDGE_ACTIONS = new Set(Object.values(EDGE_ACTION));
/** @type {Readonly<Record<InclusionSource, number>>} */
const INCLUSION_ORDER = Object.freeze({
  impact: 0,
  audit_impact: 1,
  explicit_include: 2,
  baseline_p0: 3,
});

/**
 * Code-unit comparator (deterministic across locales and platforms).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Escapes HTML special characters (`&`, `<`, `>`, `"`, `'`) for safe text and attribute output.
 * @param {unknown} text
 * @returns {string}
 */
export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

/**
 * Returns a sorted copy of strings in code-unit order.
 * @param {readonly string[] | undefined} items
 * @returns {string[]}
 */
function sortedStrings(items) {
  return [...(items ?? [])].sort(byCodeUnit);
}

/**
 * Renders an inline `<style>` block with print rules (`@media print`).
 * @returns {string}
 */
function renderStyles() {
  return `<style>
:root {
  color-scheme: light dark;
  --bg: #f8fafc;
  --surface: #ffffff;
  --border: #cbd5e1;
  --text: #0f172a;
  --muted: #475569;
  --accent: #1d4ed8;
  --p0: #b91c1c;
  --p0-bg: #fee2e2;
  --p1: #b45309;
  --p1-bg: #fef3c7;
  --p2: #15803d;
  --p2-bg: #dcfce7;
  --warn-bg: #fff7ed;
  --warn-border: #fdba74;
  --arch-bg: #e2e8f0;
  --code-bg: #f1f5f9;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 20px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  background: var(--bg);
  color: var(--text);
}
main { max-width: 1200px; margin: 0 auto; }
h1, h2, h3 { margin: 0 0 8px 0; line-height: 1.25; }
h1 { font-size: 20px; }
h2 { font-size: 16px; display: inline; }
h3 { font-size: 14px; margin-top: 12px; }
code, pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  background: var(--code-bg);
  padding: 1px 4px;
  border-radius: 3px;
}
pre { padding: 10px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
.banner {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 14px 16px;
  margin-bottom: 16px;
}
.banner-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  border: 1px solid var(--border);
  background: var(--arch-bg);
}
.badge-p0, .badge-open { background: var(--p0-bg); color: var(--p0); border-color: #fca5a5; }
.badge-p1, .badge-dirty { background: var(--p1-bg); color: var(--p1); border-color: #fcd34d; }
.badge-p2, .badge-clean, .badge-settled { background: var(--p2-bg); color: var(--p2); border-color: #86efac; }
.badge-p3 { background: var(--arch-bg); color: var(--muted); border-color: var(--border); }
.badge-archived { background: var(--arch-bg); color: var(--text); }
.badge-finding-p0 { background: var(--p0-bg); color: var(--p0); border-color: #fca5a5; }
.badge-finding-p1 { background: var(--p1-bg); color: var(--p1); border-color: #fcd34d; }
.badge-finding-p2 { background: var(--p2-bg); color: var(--p2); border-color: #86efac; }
.badge-finding-p3 { background: var(--arch-bg); color: var(--muted); border-color: var(--border); }
.badge-finding-unprioritized { background: transparent; color: var(--muted); border-style: dashed; }
.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 6px 16px;
  font-size: 12px;
  color: var(--muted);
}
.meta-grid strong { color: var(--text); }
.summary-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 16px;
}
.stat {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 12px;
  min-width: 110px;
}
.stat-label { font-size: 11px; color: var(--muted); text-transform: uppercase; }
.stat-value { font-size: 18px; font-weight: 700; }
details {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  margin-bottom: 12px;
  padding: 10px 14px;
}
summary {
  cursor: pointer;
  font-weight: 600;
  list-style-position: outside;
}
.section-body { margin-top: 10px; }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  margin-top: 6px;
}
th, td {
  border: 1px solid var(--border);
  padding: 6px 8px;
  text-align: left;
  vertical-align: top;
}
th { background: var(--code-bg); font-weight: 600; }
ul { margin: 6px 0; padding-left: 20px; }
li { margin-bottom: 4px; }
.card {
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 10px 12px;
  margin-bottom: 8px;
}
.card-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 4px;
}
.muted { color: var(--muted); }
.warning-box {
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  border-radius: 6px;
  padding: 10px 14px;
  margin-bottom: 12px;
}
@media print {
  body { background: #ffffff; color: #000000; padding: 0; }
  details { break-inside: avoid; border-color: #999999; }
  tr, .card { break-inside: avoid; }
  .banner, .stat { border-color: #999999; }
}
</style>`;
}

/**
 * Wraps body markup into a complete zero-JS, strict-CSP HTML5 document with `\n` line endings.
 * @param {string} title
 * @param {string} bodyHtml
 * @returns {string}
 */
function wrapDocument(title, bodyHtml) {
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP_CONTENT}">`,
    `<title>${escapeHtml(title)}</title>`,
    renderStyles(),
    "</head>",
    "<body>",
    "<main>",
    bodyHtml,
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n").replace(/\r\n?/g, "\n");
}

/**
 * Renders the ADR-0032 provenance banner shared by all audit and plan views.
 * @param {string} heading
 * @param {string} statusLabel
 * @param {string} statusClass
 * @param {ViewMeta} meta
 * @returns {string}
 */
function renderProvenanceBanner(heading, statusLabel, statusClass, meta) {
  const archiveBadge = meta.archived
    ? `<span class="badge badge-archived">${meta.releaseId ? `ARCHIVED (${escapeHtml(meta.releaseId)})` : "ARCHIVED"}</span>`
    : '<span class="badge">ACTIVE</span>';
  const dirtyBadge = meta.qaDirty
    ? '<span class="badge badge-dirty">.qa/ dirty</span>'
    : '<span class="badge badge-clean">.qa/ clean</span>';

  return [
    '<header class="banner">',
    '  <div class="banner-top">',
    `    <h1>${escapeHtml(heading)}</h1>`,
    `    <span class="badge ${escapeHtml(statusClass)}">${escapeHtml(statusLabel)}</span>`,
    `    ${archiveBadge}`,
    `    ${dirtyBadge}`,
    "  </div>",
    '  <div class="meta-grid">',
    `    <div><strong>Generated:</strong> <code>${escapeHtml(meta.generatedAt)}</code></div>`,
    `    <div><strong>Git HEAD:</strong> <code>${escapeHtml(meta.headSha || "none")}</code></div>`,
    `    <div><strong>.qa/ Uncommitted Edits:</strong> ${meta.qaDirty ? "yes" : "no"}</div>`,
    `    <div><strong>.qa/ Root:</strong> <code>${escapeHtml(meta.qaRoot)}</code></div>`,
    `    <div><strong>Refresh:</strong> <code>${escapeHtml(meta.refreshCommand)}</code></div>`,
    "  </div>",
    "</header>",
  ].join("\n");
}

/**
 * Renders a `<ul>` list or a muted empty placeholder.
 * @param {readonly string[]} items
 * @param {string} emptyLabel
 * @param {{ code?: boolean }} [opts]
 * @returns {string}
 */
function renderListOrEmpty(items, emptyLabel, opts = {}) {
  if (items.length === 0) {
    return `<p class="muted">${escapeHtml(emptyLabel)}</p>`;
  }
  const rows = items.map((item) => (opts.code ? `<li><code>${escapeHtml(item)}</code></li>` : `<li>${escapeHtml(item)}</li>`));
  return `<ul>\n${rows.join("\n")}\n</ul>`;
}

/**
 * Renders a collapsible `<details>` section.
 * @param {string} title
 * @param {string} innerHtml
 * @param {boolean} [open]
 * @returns {string}
 */
function renderSection(title, innerHtml, open = true) {
  return [
    `<details${open ? " open" : ""}>`,
    `  <summary><h2>${escapeHtml(title)}</h2></summary>`,
    `  <div class="section-body">${innerHtml}</div>`,
    "</details>",
  ].join("\n");
}

/**
 * Maps an audit lifecycle status to a CSS badge class.
 * @param {string} status
 * @returns {string}
 */
function auditStatusBadgeClass(status) {
  if (!KNOWN_AUDIT_STATUSES.has(/** @type {AuditStatus} */ (status))) return "";
  if (status === "open") return "badge-open";
  if (status === "clean" || status === "settled") return "badge-settled";
  return "badge-archived";
}

/**
 * @param {FindingPriority | null | undefined} priority
 * @returns {number}
 */
function findingPriorityRank(priority) {
  const idx = priority == null ? -1 : FINDING_PRIORITIES.indexOf(priority);
  return idx === -1 ? FINDING_PRIORITIES.length : idx;
}

/**
 * Formats a finding priority badge (`P0`..`P3`) or `Unprioritized`, using dedicated `.badge-finding-*` classes.
 * @param {FindingPriority | null | undefined} priority
 * @returns {string}
 */
function formatFindingPriorityBadge(priority) {
  if (priority === null || priority === undefined || !FINDING_PRIORITIES.includes(priority)) {
    return '<span class="badge badge-finding-unprioritized">Unprioritized</span>';
  }
  return `<span class="badge badge-finding-${priority.toLowerCase()}">${escapeHtml(priority)}</span>`;
}

/**
 * Renders a zero-JS, strict-CSP HTML view for an active or archived task audit.
 * Callers must pass pre-scrubbed model and metadata strings (`scrubText` before calling).
 * @param {AuditViewModel} preScrubbedModel
 * @param {ViewMeta} meta
 * @returns {string}
 */
export function renderAuditHtml(preScrubbedModel, meta) {
  const archived = Boolean(meta.archived || preScrubbedModel.status === "archived");
  const releaseId = meta.releaseId ?? preScrubbedModel.release_id ?? null;
  const viewMeta = { ...meta, archived, releaseId };

  const findings = [...(preScrubbedModel.findings ?? [])].sort(compareFindingsForDisplay);
  const verified = [...(preScrubbedModel.verified ?? [])].sort(
    (a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)) || byCodeUnit(a.id, b.id),
  );
  const impacts = [...(preScrubbedModel.impacts ?? [])].sort(
    (a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)) || byCodeUnit(a.id, b.id),
  );
  const activeImpactCount = preScrubbedModel.impact_summary?.total_active ?? impacts.filter((item) => !item.dismissed).length;
  const pendingSettlements = preScrubbedModel.pending_settlements ?? [];
  /** @type {Record<string, number>} */
  const priorityCounts = { P0: 0, P1: 0, P2: 0, P3: 0, Unprioritized: 0 };
  for (const f of findings) {
    const key = f.priority != null && FINDING_PRIORITIES.includes(f.priority) ? f.priority : "Unprioritized";
    priorityCounts[key] += 1;
  }
  const features = sortedStrings(preScrubbedModel.features_touched);
  const rules = sortedStrings(preScrubbedModel.rules_touched);
  const codeTouched = sortedStrings(preScrubbedModel.code_touched);
  const digests = sortedStrings(preScrubbedModel.input_digests);
  const codeStatus = preScrubbedModel.code_status ?? null;
  const sourceCommits = sortedStrings(preScrubbedModel.source_commits);
  const sourceStatuses = sortedStrings(preScrubbedModel.source_statuses);
  const tierSet = new Set(preScrubbedModel.tiers_audited ?? []);
  const tiersAudited = AUDIT_TIERS.filter((tier) => tierSet.has(tier));
  const observedFacts = [...(preScrubbedModel.observed_facts ?? [])];
  const decisions = [...(preScrubbedModel.decisions ?? [])];
  const risks = preScrubbedModel.open_risks ?? { total: 0, C: 0, G: 0, W: 0, Q: 0 };

  const banner = renderProvenanceBanner(
    `Audit: ${preScrubbedModel.task_id}`,
    preScrubbedModel.status,
    auditStatusBadgeClass(preScrubbedModel.status),
    viewMeta,
  );

  const summaryStats = [
    '<section class="summary-grid" aria-label="Audit Summary">',
    `  <div class="stat"><div class="stat-label">Open Risks</div><div class="stat-value">${escapeHtml(risks.total)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Conflicts (C)</div><div class="stat-value">${escapeHtml(risks.C)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Gaps (G)</div><div class="stat-value">${escapeHtml(risks.G)}</div></div>`,
    `  <div class="stat"><div class="stat-label">White-Box (W)</div><div class="stat-value">${escapeHtml(risks.W)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Questions (Q)</div><div class="stat-value">${escapeHtml(risks.Q)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Pending Settlements</div><div class="stat-value">${escapeHtml(pendingSettlements.length)}</div></div>`,
    ...(impacts.length > 0
      ? [`  <div class="stat"><div class="stat-label">Active Impacts</div><div class="stat-value">${escapeHtml(activeImpactCount)}</div></div>`]
      : []),
    `  <div class="stat"><div class="stat-label">Total Findings</div><div class="stat-value">${escapeHtml(findings.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Finding Priorities</div><div class="stat-value">P0:${escapeHtml(priorityCounts.P0)} / P1:${escapeHtml(priorityCounts.P1)} / P2:${escapeHtml(priorityCounts.P2)} / P3:${escapeHtml(priorityCounts.P3)} / Unprioritized:${escapeHtml(priorityCounts.Unprioritized)}</div></div>`,
    "</section>",
  ].join("\n");

  const metaTable = [
    "<table><tbody>",
    `<tr><th>Task ID</th><td><code>${escapeHtml(preScrubbedModel.task_id)}</code></td></tr>`,
    `<tr><th>Audit Status</th><td><code>${escapeHtml(preScrubbedModel.status)}</code></td></tr>`,
    `<tr><th>Code Status</th><td><code>${escapeHtml(codeStatus ?? "none")}</code></td></tr>`,
    `<tr><th>Tiers Audited</th><td>${tiersAudited.length > 0 ? tiersAudited.map((t) => `<code>${escapeHtml(t)}</code>`).join(", ") : "<code>none</code>"}</td></tr>`,
    ...(preScrubbedModel.path ? [`<tr><th>Audit Path</th><td><code>${escapeHtml(preScrubbedModel.path)}</code></td></tr>`] : []),
    ...(releaseId ? [`<tr><th>Archive Release</th><td><code>${escapeHtml(releaseId)}</code></td></tr>`] : []),
    `<tr><th>Audit Head SHA</th><td><code>${escapeHtml(preScrubbedModel.head_sha ?? "none")}</code></td></tr>`,
    `<tr><th>Ticket Updated At</th><td><code>${escapeHtml(preScrubbedModel.ticket_updated_at ?? "none")}</code></td></tr>`,
    "</tbody></table>",
  ].join("\n");

  const findingsHtml = findings.length === 0
    ? '<p class="muted">No findings recorded.</p>'
    : findings.map((f) => {
      const prefixKey = /** @type {keyof typeof FINDING_LABELS} */ (f.prefix ?? f.id.slice(0, 1));
      const label = f.label ?? FINDING_LABELS[prefixKey] ?? "Finding";
      const implicates = sortedStrings(f.implicates);
      const badgeClass = f.status === "open" ? "badge-p0" : f.status === "resolved:defect" ? "badge-p1" : "badge-p2";
      return [
        '<article class="card">',
        '  <div class="card-head">',
        `    <strong><code>${escapeHtml(f.id)}</code></strong>`,
        `    <span class="muted">(${escapeHtml(label)})</span>`,
        `    ${formatFindingPriorityBadge(f.priority)}`,
        `    <span class="badge ${badgeClass}">${escapeHtml(f.status)}</span>`,
        `    <span>${escapeHtml(f.summary)}</span>`,
        "  </div>",
        ...(implicates.length > 0
          ? [`  <div><strong>Implicates:</strong> ${implicates.map((t) => `<code>${escapeHtml(t)}</code>`).join(", ")}</div>`]
          : []),
        ...(f.body && f.body.trim().length > 0 ? [`  <pre>${escapeHtml(f.body)}</pre>`] : []),
        "</article>",
      ].join("\n");
    }).join("\n");

  const verifiedHtml = verified.length === 0
    ? '<p class="muted">No verified behaviors recorded.</p>'
    : verified.map((v) => {
      const badgeClass = v.status === "pending-rule" ? "badge-p1" : v.status === "invalidated" ? "badge-p0" : "badge-p2";
      return [
        '<article class="card">',
        '  <div class="card-head">',
        `    <strong><code>${escapeHtml(v.id)}</code></strong>`,
        '    <span class="muted">(Verified)</span>',
        `    <span class="badge ${badgeClass}">${escapeHtml(v.status)}</span>`,
        `    <span>${escapeHtml(v.summary)}</span>`,
        "  </div>",
        ...(v.body && v.body.trim().length > 0 ? [`  <pre>${escapeHtml(v.body)}</pre>`] : []),
        "</article>",
      ].join("\n");
    }).join("\n");

  const impactsHtml = impacts.map((item) => {
    const affects = sortedStrings(item.affects);
    const tierClass = !KNOWN_IMPACT_TIERS.has(item.tier)
      ? ""
      : item.tier === "direct_change"
        ? "badge-p0"
        : item.tier === "cross_feature_regression"
          ? "badge-p1"
          : "badge-p3";
    return [
      '<article class="card">',
      '  <div class="card-head">',
      `    <strong><code>${escapeHtml(item.id)}</code></strong>`,
      '    <span class="muted">(Impact)</span>',
      `    <span class="badge ${tierClass}">${escapeHtml(item.tier)}</span>`,
      ...(item.dismissed ? ['    <span class="badge badge-archived">dismissed</span>'] : []),
      `    <span>${escapeHtml(item.summary)}</span>`,
      "  </div>",
      ...(affects.length > 0
        ? [`  <div><strong>Affects:</strong> ${affects.map((t) => `<code>${escapeHtml(t)}</code>`).join(", ")}</div>`]
        : []),
      ...(item.body && item.body.trim().length > 0 ? [`  <pre>${escapeHtml(item.body)}</pre>`] : []),
      "</article>",
    ].join("\n");
  }).join("\n");

  const scopeHtml = [
    "<h3>Source Commits</h3>",
    renderListOrEmpty(sourceCommits, "None.", { code: true }),
    "<h3>Source Statuses</h3>",
    renderListOrEmpty(sourceStatuses, "None.", { code: true }),
    "<h3>Features Touched</h3>",
    renderListOrEmpty(features, "None.", { code: true }),
    "<h3>Rules Touched</h3>",
    renderListOrEmpty(rules, "None.", { code: true }),
    "<h3>Code Touched</h3>",
    renderListOrEmpty(codeTouched, "None.", { code: true }),
    "<h3>Input Digests</h3>",
    renderListOrEmpty(digests, "None.", { code: true }),
  ].join("\n");

  const sections = [
    banner,
    summaryStats,
    renderSection("Audit Metadata", metaTable, true),
    renderSection(`Verified Behaviors (${verified.length})`, verifiedHtml, true),
    renderSection(`Findings (${findings.length})`, findingsHtml, true),
    ...(impacts.length > 0 ? [renderSection(`Audit Impact (${activeImpactCount})`, impactsHtml, true)] : []),
    renderSection("Touched Scope & Digests", scopeHtml, true),
    renderSection(`Observed Facts (${observedFacts.length})`, renderListOrEmpty(observedFacts, "None."), true),
    renderSection(`Decisions (${decisions.length})`, renderListOrEmpty(decisions, "None."), true),
  ].join("\n");

  return wrapDocument(`Audit ${preScrubbedModel.task_id}`, sections);
}

/**
 * Formats a disposition string safely with known-disposition normalization.
 * @param {string} disposition
 * @returns {string}
 */
function formatDispositionBadge(disposition) {
  const cls = !KNOWN_DISPOSITIONS.has(/** @type {Disposition} */ (disposition))
    ? ""
    : disposition === "manual_required"
      ? "badge-p0"
      : disposition === "automated_conditional"
        ? "badge-p1"
        : "badge-p2";
  return `<span class="badge ${cls}">${escapeHtml(disposition)}</span>`;
}

/**
 * Formats a risk tier string safely with known-tier normalization.
 * @param {string} riskTier
 * @returns {string}
 */
function formatRiskTierBadge(riskTier) {
  const cls = !KNOWN_RISK_TIERS.has(/** @type {RiskTier} */ (riskTier))
    ? ""
    : riskTier === "high"
      ? "badge-p0"
      : riskTier === "medium"
        ? "badge-p1"
        : "badge-p3";
  return `<span class="badge ${cls}">${escapeHtml(riskTier)}</span>`;
}

/**
 * Formats a static Test Case priority badge (`P0`..`P3`) or muted `unclassified`.
 * @param {CasePriority | null | undefined} priority
 * @returns {string}
 */
function formatCasePriorityBadge(priority) {
  if (priority === null || priority === undefined) {
    return '<span class="muted">unclassified</span>';
  }
  const cls = priority === "P0"
    ? "badge-p0"
    : priority === "P1"
      ? "badge-p1"
      : priority === "P2"
        ? "badge-p2"
        : priority === "P3"
          ? "badge-p3"
          : "";
  return `<span class="badge ${cls}">${escapeHtml(priority)}</span>`;
}

/**
 * Renders a table of synthesized plan cases.
 * @param {readonly PlanViewCaseRow[]} cases
 * @returns {string}
 */
function renderPlanCasesTable(cases) {
  if (cases.length === 0) {
    return '<p class="muted">None.</p>';
  }
  const rows = cases.map((c) => {
    const actions = sortedStrings(c.actions).map((a) => (KNOWN_EDGE_ACTIONS.has(/** @type {import("./schema.mjs").ImpactAction} */ (a)) ? a : a));
    const inclusionSources = [...(c.inclusion_sources ?? [])].sort(
      (a, b) => (INCLUSION_ORDER[a] ?? 99) - (INCLUSION_ORDER[b] ?? 99),
    );
    const collisions = sortedStrings(c.collision_reasons);
    const sources = sortedStrings(c.source_tasks);
    const automates = sortedStrings(c.automates);
    const rejections = sortedStrings(c.proof_rejection_reasons);
    const idCell = c.title
      ? `<code>${escapeHtml(c.id)}</code><div>${escapeHtml(c.title)}</div>`
      : `<code>${escapeHtml(c.id)}</code>`;
    const featureCell = c.path
      ? `<code>${escapeHtml(c.feature)}</code><div class="muted"><code>${escapeHtml(c.path)}</code></div>`
      : `<code>${escapeHtml(c.feature)}</code>`;
    return [
      "<tr>",
      `  <td>${idCell}</td>`,
      `  <td>${featureCell}</td>`,
      `  <td>${formatRiskTierBadge(c.risk_tier)}</td>`,
      `  <td>${formatCasePriorityBadge(c.priority)}</td>`,
      `  <td>${formatDispositionBadge(c.disposition)}</td>`,
      `  <td>${inclusionSources.length ? inclusionSources.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ") : '<span class="muted">none</span>'}</td>`,
      `  <td>${actions.length ? actions.map((a) => `<code>${escapeHtml(a)}</code>`).join(", ") : '<span class="muted">none</span>'}</td>`,
      `  <td>${c.min_hop === null || c.min_hop === undefined ? '<span class="muted">unscoped</span>' : escapeHtml(c.min_hop)}</td>`,
      `  <td>${collisions.length ? collisions.map((r) => `<code>${escapeHtml(r)}</code>`).join(", ") : '<span class="muted">none</span>'}</td>`,
      `  <td>${sources.length ? sources.map((t) => `<code>${escapeHtml(t)}</code>`).join(", ") : '<span class="muted">none</span>'}</td>`,
      `  <td>${automates.length ? automates.map((k) => `<code>${escapeHtml(k)}</code>`).join(", ") : '<span class="muted">none</span>'}</td>`,
      `  <td>${rejections.length ? rejections.map((r) => `<code>${escapeHtml(r)}</code>`).join(", ") : '<span class="muted">none</span>'}</td>`,
      "</tr>",
    ].join("\n");
  });

  return [
    "<table>",
    "<thead><tr><th>Case</th><th>Feature / Path</th><th>Risk Tier</th><th>Test Case Priority</th><th>Disposition</th><th>Inclusion Sources</th><th>Actions</th><th>Min Hop</th><th>Collisions</th><th>Source Tasks</th><th>Automates</th><th>Proof Rejections</th></tr></thead>",
    `<tbody>\n${rows.join("\n")}\n</tbody>`,
    "</table>",
  ].join("\n");
}

/**
 * Formats a warning item into a display string.
 * @param {string | { code: string, [k: string]: unknown }} w
 * @returns {string}
 */
function formatWarningText(w) {
  if (typeof w === "string") return w;
  const parts = Object.entries(w)
    .filter(([k]) => k !== "code")
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : String(v)}`);
  return parts.length > 0 ? `${w.code} (${parts.join("; ")})` : w.code;
}

/**
 * Renders a zero-JS, strict-CSP HTML view for a live open release plan.
 * Callers must pass pre-scrubbed model and metadata strings (`scrubText` before calling).
 * @param {PlanViewModel} preScrubbedModel
 * @param {ViewMeta} meta
 * @returns {string}
 */
export function renderPlanHtml(preScrubbedModel, meta) {
  const sorted = sortAndCountPlanCases(preScrubbedModel.cases ?? []);
  const cases = sorted.cases;
  const counts = preScrubbedModel.counts ?? sorted.counts;
  const tasks = sortedStrings(preScrubbedModel.tasks);
  const includeCases = sortedStrings(preScrubbedModel.include_cases);
  const includeFeatures = sortedStrings(preScrubbedModel.include_features);
  const notes = [...(preScrubbedModel.notes ?? [])];
  const proofRejections = sortedStrings(preScrubbedModel.proof_rejection_reasons);
  const uncoveredRules = [...(preScrubbedModel.uncovered_affected_rules ?? [])].sort((a, b) => {
    const idA = typeof a === "string" ? a : a.id;
    const idB = typeof b === "string" ? b : b.id;
    return byCodeUnit(idA, idB);
  });
  const unscopedRisks = [...(preScrubbedModel.unscoped_feature_risks ?? [])].sort(
    (a, b) => byCodeUnit(a.task_id, b.task_id) || byCodeUnit(a.feature, b.feature),
  );
  const fileOverlaps = [...(preScrubbedModel.file_overlaps ?? [])].sort((a, b) => byCodeUnit(a.path, b.path));
  const unauditedFiles = sortedStrings(preScrubbedModel.unaudited_files);
  const unauditedRules = [...(preScrubbedModel.unaudited_rules ?? [])].sort((a, b) => byCodeUnit(a.id, b.id));
  const staleness = [...(preScrubbedModel.task_staleness ?? [])].sort((a, b) => byCodeUnit(a.task_id, b.task_id));
  const testHints = [...(preScrubbedModel.test_hints ?? [])].sort(
    (a, b) =>
      findingPriorityRank(a.finding_priority) - findingPriorityRank(b.finding_priority) ||
      byCodeUnit(a.task_id, b.task_id) ||
      byCodeUnit(a.finding_id, b.finding_id),
  );
  const auditFindings = [...(preScrubbedModel.audit_findings ?? [])].sort(compareFindingsForDisplay);
  const warnings = (preScrubbedModel.warnings ?? []).map(formatWarningText).sort(byCodeUnit);

  const banner = renderProvenanceBanner(
    `Release Plan: ${preScrubbedModel.release_id}`,
    preScrubbedModel.status ?? "open",
    "badge-open",
    { ...meta, archived: false },
  );

  const summaryStats = [
    '<section class="summary-grid" aria-label="Plan Summary">',
    `  <div class="stat"><div class="stat-label">Total Cases</div><div class="stat-value">${escapeHtml(counts.total)}</div></div>`,
    `  <div class="stat"><div class="stat-label">High Risk</div><div class="stat-value">${escapeHtml(counts.by_risk_tier.high)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Medium Risk</div><div class="stat-value">${escapeHtml(counts.by_risk_tier.medium)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Baseline</div><div class="stat-value">${escapeHtml(counts.by_risk_tier.baseline)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Manual Required</div><div class="stat-value">${escapeHtml(counts.by_disposition.manual_required)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Auto Conditional</div><div class="stat-value">${escapeHtml(counts.by_disposition.automated_conditional)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Verified Skip</div><div class="stat-value">${escapeHtml(counts.by_disposition.verified_skip)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Unautomated Baseline P0</div><div class="stat-value">${escapeHtml(counts.unautomated_baseline_p0)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Case Priorities</div><div class="stat-value">P0:${escapeHtml(counts.by_priority.P0)} / P1:${escapeHtml(counts.by_priority.P1)} / P2:${escapeHtml(counts.by_priority.P2)} / P3:${escapeHtml(counts.by_priority.P3)} / Unclassified:${escapeHtml(counts.by_priority.unclassified)}</div></div>`,
    "</section>",
  ].join("\n");

  const warningsHtml = warnings.length > 0 || proofRejections.length > 0
    ? [
      '<div class="warning-box">',
      ...(proofRejections.length > 0
        ? [`  <div><strong>Global Proof Rejections:</strong> ${proofRejections.map((r) => `<code>${escapeHtml(r)}</code>`).join(", ")}</div>`]
        : []),
      ...(warnings.length > 0
        ? [`  <div><strong>Warnings:</strong></div>\n  ${renderListOrEmpty(warnings, "None.")}`]
        : []),
      "</div>",
    ].join("\n")
    : "";

  const scopeHtml = [
    "<table><tbody>",
    `<tr><th>Release ID</th><td><code>${escapeHtml(preScrubbedModel.release_id)}</code></td></tr>`,
    `<tr><th>Base Ref</th><td><code>${escapeHtml(preScrubbedModel.base_ref ?? "none")}</code></td></tr>`,
    `<tr><th>Baseline Mode</th><td><code>${escapeHtml(preScrubbedModel.baseline ?? "none")}</code></td></tr>`,
    `<tr><th>Proof Pinned</th><td>${preScrubbedModel.proof_pinned ? "yes" : "no"}${preScrubbedModel.proof_commit_sha ? ` (<code>${escapeHtml(preScrubbedModel.proof_commit_sha)}</code>)` : ""}</td></tr>`,
    `<tr><th>Tasks (${tasks.length})</th><td>${tasks.length ? tasks.map((t) => `<code>${escapeHtml(t)}</code>`).join(", ") : '<span class="muted">none</span>'}</td></tr>`,
    `<tr><th>Include Cases</th><td>${includeCases.length ? includeCases.map((c) => `<code>${escapeHtml(c)}</code>`).join(", ") : '<span class="muted">none</span>'}</td></tr>`,
    `<tr><th>Include Features</th><td>${includeFeatures.length ? includeFeatures.map((f) => `<code>${escapeHtml(f)}</code>`).join(", ") : '<span class="muted">none</span>'}</td></tr>`,
    "</tbody></table>",
  ].join("\n");

  const manualCases = cases.filter((c) => c.disposition === "manual_required");
  const autoCases = cases.filter((c) => c.disposition === "automated_conditional");
  const skipCases = cases.filter((c) => c.disposition === "verified_skip");

  const uncoveredHtml = uncoveredRules.length === 0
    ? '<p class="muted">None.</p>'
    : `<ul>\n${uncoveredRules.map((r) => (typeof r === "string"
      ? `<li><code>${escapeHtml(r)}</code></li>`
      : `<li><code>${escapeHtml(r.id)}</code>${r.feature ? ` (${escapeHtml(r.feature)})` : ""}${r.title ? `: ${escapeHtml(r.title)}` : ""}</li>`)).join("\n")}\n</ul>`;

  const unscopedHtml = unscopedRisks.length === 0
    ? '<p class="muted">None.</p>'
    : `<table><thead><tr><th>Task</th><th>Feature</th><th>Hint</th></tr></thead><tbody>\n${unscopedRisks.map((u) => `<tr><td><code>${escapeHtml(u.task_id)}</code></td><td><code>${escapeHtml(u.feature)}</code></td><td>${escapeHtml(u.hint)}</td></tr>`).join("\n")}\n</tbody></table>`;

  const overlapsHtml = fileOverlaps.length === 0
    ? '<p class="muted">None.</p>'
    : `<table><thead><tr><th>Path</th><th>Tasks</th></tr></thead><tbody>\n${fileOverlaps.map((o) => `<tr><td><code>${escapeHtml(o.path)}</code></td><td>${sortedStrings(o.tasks).map((t) => `<code>${escapeHtml(t)}</code>`).join(", ")}</td></tr>`).join("\n")}\n</tbody></table>`;

  const unauditedHtml = [
    "<h3>Unaudited Files</h3>",
    renderListOrEmpty(unauditedFiles, "None.", { code: true }),
    "<h3>Unaudited Rules</h3>",
    unauditedRules.length === 0
      ? '<p class="muted">None.</p>'
      : `<table><thead><tr><th>Rule ID</th><th>Change Class</th><th>Feature</th><th>Title</th></tr></thead><tbody>\n${unauditedRules.map((r) => `<tr><td><code>${escapeHtml(r.id)}</code></td><td><code>${escapeHtml(r.change_class)}</code></td><td><code>${escapeHtml(r.feature)}</code></td><td>${escapeHtml(r.title ?? "")}</td></tr>`).join("\n")}\n</tbody></table>`,
  ].join("\n");

  const stalenessHtml = staleness.length === 0
    ? '<p class="muted">None.</p>'
    : `<table><thead><tr><th>Task</th><th>Status</th><th>Drifted Files</th><th>Repo Breakdown</th></tr></thead><tbody>\n${staleness.map((s) => {
      /** @type {string[]} */
      const breakdownParts = [];
      const repoList = [...(s.repo_staleness ?? [])].sort((a, b) => byCodeUnit(a.slug, b.slug));
      for (const rs of repoList) {
        const rsDrifted = sortedStrings(rs.drifted_files);
        breakdownParts.push(
          `<code>${escapeHtml(rs.slug)}</code>: <code>${escapeHtml(rs.status)}</code>${rsDrifted.length ? ` (${rsDrifted.map((f) => `<code>${escapeHtml(f)}</code>`).join(", ")})` : ""}`,
        );
      }
      const unavailable = sortedStrings(s.unavailable_repos);
      if (unavailable.length > 0) {
        breakdownParts.push(`unavailable: ${unavailable.map((u) => `<code>${escapeHtml(u)}</code>`).join(", ")}`);
      }
      const breakdownCell = breakdownParts.length > 0 ? breakdownParts.join("; ") : '<span class="muted">none</span>';
      return `<tr><td><code>${escapeHtml(s.task_id)}</code></td><td><code>${escapeHtml(s.status)}</code></td><td>${sortedStrings(s.drifted_files).length ? sortedStrings(s.drifted_files).map((f) => `<code>${escapeHtml(f)}</code>`).join(", ") : '<span class="muted">none</span>'}</td><td>${breakdownCell}</td></tr>`;
    }).join("\n")}\n</tbody></table>`;

  const hintsHtml = testHints.length === 0
    ? '<p class="muted">None.</p>'
    : `<table><thead><tr><th>Task</th><th>Finding</th><th>Finding Priority</th><th>Features</th><th>Hint</th></tr></thead><tbody>\n${testHints.map((h) => `<tr><td><code>${escapeHtml(h.task_id)}</code></td><td><code>${escapeHtml(h.finding_id)}</code></td><td>${formatFindingPriorityBadge(h.finding_priority)}</td><td>${sortedStrings(h.features).map((f) => `<code>${escapeHtml(f)}</code>`).join(", ")}</td><td>${escapeHtml(h.text)}</td></tr>`).join("\n")}\n</tbody></table>`;

  const dismissedImpactCases = [...(preScrubbedModel.dismissed_impact_cases ?? [])].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const dismissedImpactHtml = dismissedImpactCases.length === 0
    ? ""
    : `<table><thead><tr><th>Case</th><th>Feature</th><th>Path</th><th>Trigger Rules</th><th>Reason</th></tr></thead><tbody>\n${dismissedImpactCases.map((d) => `<tr><td><code>${escapeHtml(d.id)}</code></td><td><code>${escapeHtml(d.feature)}</code></td><td><code>${escapeHtml(d.path)}</code></td><td>${sortedStrings(d.trigger_rules).map((r) => `<code>${escapeHtml(r)}</code>`).join(", ")}</td><td>${escapeHtml(d.reason)}</td></tr>`).join("\n")}\n</tbody></table>`;

  const auditFindingsHtml = auditFindings.length === 0
    ? ""
    : `<table><thead><tr><th>Task</th><th>ID</th><th>Finding Priority</th><th>Status</th><th>Summary</th></tr></thead><tbody>\n${auditFindings.map((f) => `<tr><td><code>${escapeHtml(f.task_id)}</code></td><td><code>${escapeHtml(f.id)}</code></td><td>${formatFindingPriorityBadge(f.priority)}</td><td><code>${escapeHtml(f.status)}</code>${f.pending_settlement ? ' <span class="muted">(pending settlement)</span>' : ""}</td><td>${escapeHtml(f.summary)}</td></tr>`).join("\n")}\n</tbody></table>`;

  const sections = [
    banner,
    summaryStats,
    warningsHtml,
    ...(auditFindings.length > 0
      ? [renderSection("Audit Findings & Pending Settlements", auditFindingsHtml, true)]
      : []),
    renderSection("Release Scope", scopeHtml, true),
    renderSection(`Manual Required (${manualCases.length})`, renderPlanCasesTable(manualCases), true),
    renderSection(`Automated Conditional (${autoCases.length})`, renderPlanCasesTable(autoCases), true),
    renderSection(`Verified Skip (${skipCases.length})`, renderPlanCasesTable(skipCases), true),
    ...(dismissedImpactCases.length > 0
      ? [renderSection(`Dismissed Impact Cases (${dismissedImpactCases.length})`, dismissedImpactHtml, false)]
      : []),
    renderSection(`Uncovered Affected Rules (${uncoveredRules.length})`, uncoveredHtml, true),
    renderSection(`Unscoped Feature Risks (${unscopedRisks.length})`, unscopedHtml, true),
    renderSection(`File Overlaps (Advisory) (${fileOverlaps.length})`, overlapsHtml, false),
    renderSection("Unaudited Changes", unauditedHtml, true),
    renderSection(`Task Staleness (${staleness.length})`, stalenessHtml, false),
    renderSection(`White-Box Test Hints (${testHints.length})`, hintsHtml, true),
    renderSection(`Notes (${notes.length})`, renderListOrEmpty(notes, "None."), false),
  ].filter(Boolean).join("\n");

  return wrapDocument(`Plan ${preScrubbedModel.release_id}`, sections);
}

/**
 * Splits a Markdown pipe table row into trimmed cell strings.
 * @param {string} line
 * @returns {string[]}
 */
function parsePipeCells(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

/**
 * Whether `line` is a Markdown table separator row (`| --- | :---: |`).
 * @param {string} line
 * @returns {boolean}
 */
function isTableSeparator(line) {
  const cells = parsePipeCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

/**
 * Converts a pre-scrubbed Markdown section body into safe escaped HTML blocks.
 * Never passes raw HTML through; every cell, bullet, heading, and paragraph is `escapeHtml`'d.
 * @param {string} bodyText
 * @returns {string}
 */
function renderSafeMarkdownBlocks(bodyText) {
  const lines = bodyText.replace(/\r\n?/g, "\n").split("\n");
  /** @type {string[]} */
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "") {
      i++;
      continue;
    }
    if (trimmed.startsWith("### ")) {
      out.push(`<h3>${escapeHtml(trimmed.slice(4).trim())}</h3>`);
      i++;
      continue;
    }
    if (trimmed.startsWith("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parsePipeCells(trimmed);
      i += 2;
      /** @type {string[][]} */
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        bodyRows.push(parsePipeCells(lines[i]));
        i++;
      }
      out.push("<table>");
      out.push(`<thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>`);
      out.push("<tbody>");
      for (const row of bodyRows) {
        out.push(`<tr>${headers.map((_, idx) => `<td>${escapeHtml(row[idx] ?? "")}</td>`).join("")}</tr>`);
      }
      out.push("</tbody>");
      out.push("</table>");
      continue;
    }
    if (trimmed.startsWith("- ")) {
      /** @type {string[]} */
      const items = [];
      while (i < lines.length && lines[i].trim().startsWith("- ")) {
        items.push(`<li>${escapeHtml(lines[i].trim().slice(2).trim())}</li>`);
        i++;
      }
      out.push(`<ul>\n${items.join("\n")}\n</ul>`);
      continue;
    }
    out.push(`<p>${escapeHtml(trimmed)}</p>`);
    i++;
  }

  return out.length > 0 ? out.join("\n") : '<p class="muted">None.</p>';
}

/**
 * Renders a zero-JS, strict-CSP HTML view directly from an archived `plan.md` record.
 * Callers must pass pre-scrubbed document and metadata strings (`scrubText` before calling).
 * @param {ArchivedPlanViewDoc} preScrubbedArchivedDoc
 * @param {ViewMeta} meta
 * @returns {string}
 */
export function renderArchivedPlanHtml(preScrubbedArchivedDoc, meta) {
  const viewMeta = { ...meta, archived: true, releaseId: meta.releaseId ?? preScrubbedArchivedDoc.release_id };
  const banner = renderProvenanceBanner(
    `Archived Release Plan: ${preScrubbedArchivedDoc.release_id}`,
    preScrubbedArchivedDoc.status,
    "badge-archived",
    viewMeta,
  );

  const shipped = sortedStrings(preScrubbedArchivedDoc.shipped_tasks);
  const rolledOver = sortedStrings(preScrubbedArchivedDoc.rolled_over_tasks);
  const includeCases = sortedStrings(preScrubbedArchivedDoc.include_cases);
  const includeFeatures = sortedStrings(preScrubbedArchivedDoc.include_features);

  const frontmatterHtml = [
    "<table><tbody>",
    `<tr><th>Release ID</th><td><code>${escapeHtml(preScrubbedArchivedDoc.release_id)}</code></td></tr>`,
    `<tr><th>Status</th><td><code>${escapeHtml(preScrubbedArchivedDoc.status)}</code></td></tr>`,
    ...(preScrubbedArchivedDoc.path ? [`<tr><th>Archive Path</th><td><code>${escapeHtml(preScrubbedArchivedDoc.path)}</code></td></tr>`] : []),
    `<tr><th>Closed At</th><td><code>${escapeHtml(preScrubbedArchivedDoc.closed_at)}</code></td></tr>`,
    `<tr><th>Head SHA</th><td><code>${escapeHtml(preScrubbedArchivedDoc.head_sha ?? "none")}</code></td></tr>`,
    `<tr><th>Base Ref</th><td><code>${escapeHtml(preScrubbedArchivedDoc.base_ref ?? "none")}</code></td></tr>`,
    `<tr><th>Base Commit</th><td><code>${escapeHtml(preScrubbedArchivedDoc.base_commit ?? "none")}</code></td></tr>`,
    `<tr><th>Baseline Mode</th><td><code>${escapeHtml(preScrubbedArchivedDoc.baseline ?? "none (legacy)")}</code></td></tr>`,
    `<tr><th>Proof Commit SHA</th><td><code>${escapeHtml(preScrubbedArchivedDoc.proof_commit_sha ?? "none")}</code></td></tr>`,
    `<tr><th>Risk Acceptance</th><td>${preScrubbedArchivedDoc.risk_acceptance_reason ? escapeHtml(preScrubbedArchivedDoc.risk_acceptance_reason) : '<span class="muted">none</span>'}</td></tr>`,
    `<tr><th>Shipped Tasks (${shipped.length})</th><td>${shipped.length ? shipped.map((t) => `<code>${escapeHtml(t)}</code>`).join(", ") : '<span class="muted">none</span>'}</td></tr>`,
    `<tr><th>Rolled-Over Tasks (${rolledOver.length})</th><td>${rolledOver.length ? rolledOver.map((t) => `<code>${escapeHtml(t)}</code>`).join(", ") : '<span class="muted">none</span>'}</td></tr>`,
    `<tr><th>Include Cases</th><td>${includeCases.length ? includeCases.map((c) => `<code>${escapeHtml(c)}</code>`).join(", ") : '<span class="muted">none</span>'}</td></tr>`,
    `<tr><th>Include Features</th><td>${includeFeatures.length ? includeFeatures.map((f) => `<code>${escapeHtml(f)}</code>`).join(", ") : '<span class="muted">none</span>'}</td></tr>`,
    "</tbody></table>",
  ].join("\n");

  /** @type {string[]} */
  const bodySections = [];
  const rawBody = (preScrubbedArchivedDoc.body ?? "").replace(/\r\n?/g, "\n").trim();
  if (rawBody.length > 0) {
    const lines = rawBody.split("\n");
    /** @type {Array<{ title: string, lines: string[] }>} */
    const parsedSections = [];
    /** @type {string[]} */
    const preamble = [];

    for (const line of lines) {
      if (line.startsWith("## ")) {
        parsedSections.push({ title: line.slice(3).trim(), lines: [] });
      } else if (parsedSections.length > 0) {
        parsedSections[parsedSections.length - 1].lines.push(line);
      } else {
        preamble.push(line);
      }
    }

    if (preamble.some((l) => l.trim() !== "")) {
      bodySections.push(renderSection("Overview", renderSafeMarkdownBlocks(preamble.join("\n")), true));
    }
    for (const sec of parsedSections) {
      bodySections.push(renderSection(sec.title, renderSafeMarkdownBlocks(sec.lines.join("\n")), true));
    }
  } else {
    bodySections.push(renderSection("Archived Record", '<p class="muted">No archived report body.</p>', true));
  }

  const content = [
    banner,
    renderSection("Archive Manifest", frontmatterHtml, true),
    ...bodySections,
  ].join("\n");

  return wrapDocument(`Archived Plan ${preScrubbedArchivedDoc.release_id}`, content);
}

/**
 * Formats a code list inline or a muted `none` placeholder.
 * @param {readonly string[] | undefined} items
 * @returns {string}
 */
function formatCodeListOrNone(items) {
  const sorted = sortedStrings(items);
  return sorted.length > 0
    ? sorted.map((item) => `<code>${escapeHtml(item)}</code>`).join(", ")
    : '<span class="muted">none</span>';
}

/**
 * Renders a zero-JS, strict-CSP HTML view for `/qa-show` (single feature or whole repo).
 * Callers must pass pre-scrubbed model and metadata strings (`scrubText` before calling).
 * @param {ShowViewModel} preScrubbedModel
 * @param {ViewMeta} meta
 * @returns {string}
 */
export function renderShowHtml(preScrubbedModel, meta) {
  const feature = preScrubbedModel.feature ?? null;
  const rules = [...(preScrubbedModel.rules ?? [])].sort(
    (a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id),
  );
  const cases = [...(preScrubbedModel.cases ?? [])].sort(
    (a, b) => byCodeUnit(a.feature, b.feature) || byCodeUnit(a.id, b.id),
  );
  const uncoveredRules = sortedStrings(preScrubbedModel.uncovered_rules);
  const uncoveredSet = new Set(uncoveredRules);
  const diagnostics = [...(preScrubbedModel.lint_diagnostics ?? [])].sort(
    (a, b) =>
      byCodeUnit(a.severity, b.severity) ||
      byCodeUnit(a.code, b.code) ||
      byCodeUnit(a.path ?? "", b.path ?? "") ||
      (a.line ?? 0) - (b.line ?? 0),
  );

  const errorCount = preScrubbedModel.summary?.errors ?? diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = preScrubbedModel.summary?.warnings ?? diagnostics.filter((d) => d.severity === "warning").length;
  const featureCount = preScrubbedModel.summary?.features ?? new Set([
    ...rules.map((r) => r.feature),
    ...cases.map((c) => c.feature),
    ...(feature ? [feature] : []),
  ]).size;
  const ruleCount = preScrubbedModel.summary?.rules ?? rules.length;
  const caseCount = preScrubbedModel.summary?.cases ?? cases.length;
  const uncoveredCount = preScrubbedModel.summary?.uncovered_rules ?? uncoveredRules.length;
  const automatedCount = preScrubbedModel.summary?.automated_cases ?? cases.filter((c) => (c.automates?.length ?? 0) > 0).length;
  const unclassifiedCount = preScrubbedModel.summary?.by_priority?.unclassified ?? cases.filter((c) => c.priority == null).length;

  const statusLabel = errorCount > 0 ? "errors" : uncoveredCount > 0 ? "uncovered" : "clean";
  const statusClass = errorCount > 0 ? "badge-p0" : uncoveredCount > 0 ? "badge-p1" : "badge-clean";
  const heading = feature ? `Feature: ${feature}` : "Knowledge Base: All Features";
  const banner = renderProvenanceBanner(heading, statusLabel, statusClass, { ...meta, archived: false });

  const stats = [
    '<section class="summary-grid" aria-label="Show Summary">',
    ...(feature === null ? [`  <div class="stat"><div class="stat-label">Features</div><div class="stat-value">${escapeHtml(featureCount)}</div></div>`] : []),
    `  <div class="stat"><div class="stat-label">Rules</div><div class="stat-value">${escapeHtml(ruleCount)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Test Cases</div><div class="stat-value">${escapeHtml(caseCount)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Automated Cases</div><div class="stat-value">${escapeHtml(automatedCount)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Unclassified Cases</div><div class="stat-value">${escapeHtml(unclassifiedCount)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Uncovered Rules</div><div class="stat-value">${escapeHtml(uncoveredCount)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Lint Errors</div><div class="stat-value">${escapeHtml(errorCount)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Lint Warnings</div><div class="stat-value">${escapeHtml(warningCount)}</div></div>`,
    "</section>",
  ].join("\n");

  const rulesHtml = rules.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Rule</th><th>Feature</th><th>Statement</th><th>Depends On</th><th>Coverage</th></tr></thead>",
      "<tbody>",
      ...rules.map((r) => {
        const covered = r.covered ?? !uncoveredSet.has(r.id);
        const covBadge = covered
          ? '<span class="badge badge-clean">covered</span>'
          : '<span class="badge badge-p1">uncovered</span>';
        const titleLine = r.title ? `<div>${escapeHtml(r.title)}</div>` : "";
        const pathLine = r.path ? `<div class="muted"><code>${escapeHtml(r.path)}</code></div>` : "";
        return [
          "<tr>",
          `  <td><code>${escapeHtml(r.id)}</code>${titleLine}</td>`,
          `  <td><code>${escapeHtml(r.feature)}</code>${pathLine}</td>`,
          `  <td>${r.statement ? escapeHtml(r.statement) : '<span class="muted">none</span>'}</td>`,
          `  <td>${formatCodeListOrNone(r.depends_on)}</td>`,
          `  <td>${covBadge}</td>`,
          "</tr>",
        ].join("\n");
      }),
      "</tbody>",
      "</table>",
    ].join("\n");

  const casesHtml = cases.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Case</th><th>Feature</th><th>Priority</th><th>Verifies</th><th>Requires</th><th>Observed Via</th><th>Automates</th></tr></thead>",
      "<tbody>",
      ...cases.map((c) => {
        const titleLine = c.title ? `<div>${escapeHtml(c.title)}</div>` : "";
        const pathLine = c.path ? `<div class="muted"><code>${escapeHtml(c.path)}</code></div>` : "";
        const priorityCell = formatCasePriorityBadge(c.priority);
        return [
          "<tr>",
          `  <td><code>${escapeHtml(c.id)}</code>${titleLine}</td>`,
          `  <td><code>${escapeHtml(c.feature)}</code>${pathLine}</td>`,
          `  <td>${priorityCell}</td>`,
          `  <td>${formatCodeListOrNone(c.verifies)}</td>`,
          `  <td>${formatCodeListOrNone(c.requires)}</td>`,
          `  <td>${formatCodeListOrNone(c.observed_via)}</td>`,
          `  <td>${formatCodeListOrNone(c.automates)}</td>`,
          "</tr>",
        ].join("\n");
      }),
      "</tbody>",
      "</table>",
    ].join("\n");

  const diagHtml = diagnostics.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Severity</th><th>Code</th><th>Location</th><th>IDs</th><th>Message</th></tr></thead>",
      "<tbody>",
      ...diagnostics.map((d) => {
        const sevCls = d.severity === "error" ? "badge-p0" : d.severity === "warning" ? "badge-p1" : "badge-p2";
        const loc = d.path
          ? `<code>${escapeHtml(d.path)}${d.line !== undefined ? `:${d.line}` : ""}</code>`
          : '<span class="muted">none</span>';
        return [
          "<tr>",
          `  <td><span class="badge ${sevCls}">${escapeHtml(d.severity)}</span></td>`,
          `  <td><code>${escapeHtml(d.code)}</code></td>`,
          `  <td>${loc}</td>`,
          `  <td>${formatCodeListOrNone(d.ids)}</td>`,
          `  <td>${d.message ? escapeHtml(d.message) : '<span class="muted">none</span>'}</td>`,
          "</tr>",
        ].join("\n");
      }),
      "</tbody>",
      "</table>",
    ].join("\n");

  const sections = [
    banner,
    stats,
    renderSection(`Rules (${rules.length})`, rulesHtml, true),
    renderSection(`Test Cases (${cases.length})`, casesHtml, true),
    renderSection(`Uncovered Rules (${uncoveredRules.length})`, renderListOrEmpty(uncoveredRules, "None.", { code: true }), uncoveredRules.length > 0),
    renderSection(`Lint Diagnostics (${diagnostics.length})`, diagHtml, diagnostics.length > 0),
  ].join("\n");

  return wrapDocument(feature ? `Show ${feature}` : "Show All Features", sections);
}

/**
 * Maps an audit `code_status` value to a CSS badge class.
 * @param {AuditCodeStatus | null | undefined} codeStatus
 * @returns {string}
 */
function codeStatusBadgeClass(codeStatus) {
  if (codeStatus === "audited") return "badge-clean";
  if (codeStatus === "partial" || codeStatus === "pending") return "badge-p1";
  if (codeStatus === "unconfigured" || codeStatus === "not_applicable") return "badge-p3";
  return "";
}

/**
 * Formats an audit `code_status` badge or muted `none` placeholder.
 * @param {AuditCodeStatus | null | undefined} codeStatus
 * @returns {string}
 */
function formatCodeStatusBadge(codeStatus) {
  if (codeStatus === null || codeStatus === undefined) {
    return '<span class="muted">none</span>';
  }
  return `<span class="badge ${codeStatusBadgeClass(codeStatus)}">${escapeHtml(codeStatus)}</span>`;
}

/**
 * Formats `tiers_audited` in canonical tier order (`prompt`, `spec`, `code`, `probe`).
 * @param {readonly string[] | undefined} tiers
 * @returns {string}
 */
function formatTiersAuditedCell(tiers) {
  const unique = [...new Set(tiers ?? [])];
  if (unique.length === 0) return '<span class="muted">none</span>';
  /** @type {ReadonlySet<string>} */
  const knownSet = new Set(AUDIT_TIERS);
  const ordered = [
    ...AUDIT_TIERS.filter((tier) => unique.includes(tier)),
    ...unique.filter((tier) => !knownSet.has(tier)).sort(byCodeUnit),
  ];
  return ordered.map((tier) => `<code>${escapeHtml(tier)}</code>`).join(", ");
}

/**
 * Formats a `next summary` notice string for HTML warning output.
 * @param {string} notice
 * @returns {string}
 */
function formatNextNoticeHtml(notice) {
  if (notice === "legacy_same_repo_audit_detected") {
    return `<code>${escapeHtml(notice)}</code> — Legacy single-repo audit metadata detected with no <code>source_repos</code> configured in <code>.qa/project.md</code> (opt in with <code>same_repo: true</code> or configure decoupled <code>source_repos</code>).`;
  }
  return `<code>${escapeHtml(notice)}</code>`;
}

/**
 * The ways to start a project that has no Rules. Tests without a key start it at `/qa-adopt`,
 * anything else (an unknown count included) at `/qa-audit`.
 * @param {number | null} unkeyedTests
 * @returns {string}
 */
function renderFirstStep(unkeyedTests) {
  const audit = "/qa-audit <TASK-ID>";
  const adopt = "/qa-adopt <feature>";
  const code = (/** @type {string} */ command) => `<code>${escapeHtml(command)}</code>`;
  return renderSection("First Step", [
    `<p>No Feature has a Rule yet. Start with ${code(unkeyedTests !== null && unkeyedTests > 0 ? adopt : audit)}.</p>`,
    "<ul>",
    `<li>${code(audit)} for a task or ticket</li>`,
    `<li>${code("/qa-deep-dive <feature>")} for written requirements</li>`,
    `<li>${code(adopt)} for existing automated tests</li>`,
    "</ul>",
  ].join("\n"), true);
}

/**
 * Renders a zero-JS, strict-CSP HTML view for `/qa-next` ecosystem status.
 * Callers must pass pre-scrubbed model and metadata strings (`scrubText` before calling).
 * @param {NextViewModel} preScrubbedModel
 * @param {ViewMeta} meta
 * @returns {string}
 */
export function renderNextHtml(preScrubbedModel, meta) {
  const uncoveredRules = [...(preScrubbedModel.uncovered_rules ?? [])].sort((a, b) => {
    const idA = typeof a === "string" ? a : a.id;
    const idB = typeof b === "string" ? b : b.id;
    return byCodeUnit(idA, idB);
  });
  const openAudits = [...(preScrubbedModel.open_audits ?? [])].sort((a, b) => byCodeUnit(a.task_id, b.task_id));
  const pendingCodeAudits = [...(preScrubbedModel.pending_code_audits ?? openAudits.filter((a) => a.code_status === "pending"))]
    .sort((a, b) => byCodeUnit(a.task_id, b.task_id));
  const staleRuleAudits = [...(preScrubbedModel.stale_rule_audits ?? openAudits.filter((a) => a.stale_rules === true))]
    .sort((a, b) => byCodeUnit(a.task_id, b.task_id));
  const rawNotices = [...(preScrubbedModel.notices ?? [])];
  if (!rawNotices.includes("legacy_same_repo_audit_detected") && openAudits.some((a) => a.legacy_same_repo_audit === true)) {
    rawNotices.push("legacy_same_repo_audit_detected");
  }
  const notices = [...new Set(rawNotices)].sort(byCodeUnit);
  const openPlans = [...(preScrubbedModel.open_plans ?? [])].sort((a, b) => byCodeUnit(a.release_id, b.release_id));
  const latestExecutions = [...(preScrubbedModel.latest_executions ?? [])].sort((a, b) => byCodeUnit(a.run_id, b.run_id));
  const unpublishedBugs = [...(preScrubbedModel.unpublished_bugs ?? [])].sort((a, b) => byCodeUnit(a.id, b.id));
  const unautomatedCases = preScrubbedModel.unautomated_cases ?? 0;
  const neverAutomatedCases = preScrubbedModel.never_automated_cases ?? 0;
  const unkeyedTests = preScrubbedModel.unkeyed_tests ?? null;
  const unclassifiedCases = preScrubbedModel.unclassified_cases ?? preScrubbedModel.by_priority?.unclassified ?? 0;

  const actionItems = uncoveredRules.length + openAudits.length + openPlans.length + unpublishedBugs.length + notices.length;
  const statusLabel = actionItems > 0 ? "actionable" : "clear";
  const statusClass = actionItems > 0 ? "badge-p1" : "badge-clean";
  const pending = actionItems > 0 || latestExecutions.some((e) => (e.failed ?? 0) > 0);
  const firstStep = preScrubbedModel.no_rules === true && !pending ? renderFirstStep(unkeyedTests) : "";
  const banner = renderProvenanceBanner("QA Next Steps", statusLabel, statusClass, { ...meta, archived: false });

  const stats = [
    '<section class="summary-grid" aria-label="Next Steps Summary">',
    `  <div class="stat"><div class="stat-label">Uncovered Rules</div><div class="stat-value">${escapeHtml(uncoveredRules.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Open Audits</div><div class="stat-value">${escapeHtml(openAudits.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Pending Code Audits</div><div class="stat-value">${escapeHtml(pendingCodeAudits.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Stale Rule Audits</div><div class="stat-value">${escapeHtml(staleRuleAudits.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Open Plans</div><div class="stat-value">${escapeHtml(openPlans.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Latest Executions</div><div class="stat-value">${escapeHtml(latestExecutions.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Unpublished Bugs</div><div class="stat-value">${escapeHtml(unpublishedBugs.length)}</div></div>`,
    `  <div class="stat"><div class="stat-label">Unautomated Cases</div><div class="stat-value">${escapeHtml(unautomatedCases)}</div></div>`,
    ...(neverAutomatedCases === 0 ? [] : [`  <div class="stat"><div class="stat-label">Never Automated</div><div class="stat-value">${escapeHtml(neverAutomatedCases)}</div></div>`]),
    ...(unkeyedTests === null ? [] : [`  <div class="stat"><div class="stat-label">Tests Without a Key</div><div class="stat-value">${escapeHtml(unkeyedTests)}</div></div>`]),
    `  <div class="stat"><div class="stat-label">Unclassified Cases</div><div class="stat-value">${escapeHtml(unclassifiedCases)}</div></div>`,
    "</section>",
  ].join("\n");

  const noticesHtml = notices.length === 0
    ? ""
    : [
      '<div class="warning-box">',
      "  <div><strong>Notices:</strong></div>",
      `  <ul>\n${notices.map((n) => `<li>${formatNextNoticeHtml(n)}</li>`).join("\n")}\n  </ul>`,
      "</div>",
    ].join("\n");

  const uncoveredHtml = uncoveredRules.length === 0
    ? '<p class="muted">None.</p>'
    : `<ul>\n${uncoveredRules.map((r) => (typeof r === "string"
      ? `<li><code>${escapeHtml(r)}</code></li>`
      : `<li><code>${escapeHtml(r.id)}</code>${r.feature ? ` (<code>${escapeHtml(r.feature)}</code>)` : ""}${r.title ? `: ${escapeHtml(r.title)}` : ""}</li>`)).join("\n")}\n</ul>`;

  const pendingCodeHtml = pendingCodeAudits.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Task ID</th><th>Status</th><th>Tiers Audited</th><th>Path</th></tr></thead>",
      "<tbody>",
      ...pendingCodeAudits.map((a) => [
        "<tr>",
        `  <td><code>${escapeHtml(a.task_id)}</code></td>`,
        `  <td><span class="badge ${auditStatusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>`,
        `  <td>${formatTiersAuditedCell(a.tiers_audited)}</td>`,
        `  <td>${a.path ? `<code>${escapeHtml(a.path)}</code>` : '<span class="muted">none</span>'}</td>`,
        "</tr>",
      ].join("\n")),
      "</tbody>",
      "</table>",
    ].join("\n");

  const staleRulesHtml = staleRuleAudits.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Task ID</th><th>Status</th><th>Code Status</th><th>Path</th></tr></thead>",
      "<tbody>",
      ...staleRuleAudits.map((a) => [
        "<tr>",
        `  <td><code>${escapeHtml(a.task_id)}</code></td>`,
        `  <td><span class="badge ${auditStatusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>`,
        `  <td>${formatCodeStatusBadge(a.code_status)}</td>`,
        `  <td>${a.path ? `<code>${escapeHtml(a.path)}</code>` : '<span class="muted">none</span>'}</td>`,
        "</tr>",
      ].join("\n")),
      "</tbody>",
      "</table>",
    ].join("\n");

  const auditsHtml = openAudits.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Task ID</th><th>Status</th><th>Code Status</th><th>Tiers Audited</th><th>Source Commits</th><th>Stale Rules</th><th>Open Risks</th><th>Pending Settlements</th><th>Path</th></tr></thead>",
      "<tbody>",
      ...openAudits.map((a) => {
        const risks = a.open_risks ?? {};
        const riskSummary = `total=${risks.total ?? 0} (C=${risks.C ?? 0}, G=${risks.G ?? 0}, W=${risks.W ?? 0}, Q=${risks.Q ?? 0})`;
        const taskCell = a.legacy_same_repo_audit
          ? `<code>${escapeHtml(a.task_id)}</code> <span class="badge badge-p1">legacy-same-repo</span>`
          : `<code>${escapeHtml(a.task_id)}</code>`;
        const staleCell = a.stale_rules
          ? '<span class="badge badge-p0">stale</span>'
          : '<span class="badge badge-clean">current</span>';
        return [
          "<tr>",
          `  <td>${taskCell}</td>`,
          `  <td><span class="badge ${auditStatusBadgeClass(a.status)}">${escapeHtml(a.status)}</span></td>`,
          `  <td>${formatCodeStatusBadge(a.code_status)}</td>`,
          `  <td>${formatTiersAuditedCell(a.tiers_audited)}</td>`,
          `  <td>${escapeHtml(a.source_commits_count ?? 0)}</td>`,
          `  <td>${staleCell}</td>`,
          `  <td><code>${escapeHtml(riskSummary)}</code></td>`,
          `  <td>${escapeHtml(a.pending_settlements ?? 0)}</td>`,
          `  <td>${a.path ? `<code>${escapeHtml(a.path)}</code>` : '<span class="muted">none</span>'}</td>`,
          "</tr>",
        ].join("\n");
      }),
      "</tbody>",
      "</table>",
    ].join("\n");

  const plansHtml = openPlans.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Release ID</th><th>Status</th><th>Tasks</th><th>Path</th></tr></thead>",
      "<tbody>",
      ...openPlans.map((p) => [
        "<tr>",
        `  <td><code>${escapeHtml(p.release_id)}</code></td>`,
        `  <td><span class="badge badge-open">${escapeHtml(p.status ?? "open")}</span></td>`,
        `  <td>${formatCodeListOrNone(p.tasks)}</td>`,
        `  <td>${p.path ? `<code>${escapeHtml(p.path)}</code>` : '<span class="muted">none</span>'}</td>`,
        "</tr>",
      ].join("\n")),
      "</tbody>",
      "</table>",
    ].join("\n");

  const executionsHtml = latestExecutions.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Run ID</th><th>Target / Mode</th><th>Finished At</th><th>Dirty</th><th>Results</th><th>Path</th></tr></thead>",
      "<tbody>",
      ...latestExecutions.map((e) => {
        const results = `passed=${e.passed ?? 0}, failed=${e.failed ?? 0}, blocked=${e.blocked ?? 0}, incomplete=${e.incomplete ?? 0}, skipped=${e.skipped ?? 0}, flaky=${e.flaky ?? 0}, total=${e.total ?? 0}`;
        const dirtyBadge = e.dirty ? '<span class="badge badge-dirty">dirty</span>' : '<span class="badge badge-clean">clean</span>';
        return [
          "<tr>",
          `  <td><code>${escapeHtml(e.run_id)}</code></td>`,
          `  <td><code>${escapeHtml(e.target ?? "none")}</code> / <code>${escapeHtml(e.mode ?? "none")}</code>${e.tested_build ? `<br>${escapeHtml(e.tested_build)}` : ""}</td>`,
          `  <td><code>${escapeHtml(e.finished_at ?? "none")}</code></td>`,
          `  <td>${dirtyBadge}</td>`,
          `  <td><code>${escapeHtml(results)}</code>${(e.results ?? []).map((line) => `<br>${escapeHtml(line)}`).join("")}</td>`,
          `  <td>${e.path ? `<code>${escapeHtml(e.path)}</code>` : '<span class="muted">none</span>'}</td>`,
          "</tr>",
        ].join("\n");
      }),
      "</tbody>",
      "</table>",
    ].join("\n");

  const bugsHtml = unpublishedBugs.length === 0
    ? '<p class="muted">None.</p>'
    : [
      "<table>",
      "<thead><tr><th>Bug ID</th><th>Status</th><th>Provenance</th><th>Case</th><th>Features</th><th>Path</th></tr></thead>",
      "<tbody>",
      ...unpublishedBugs.map((b) => [
        "<tr>",
        `  <td><code>${escapeHtml(b.id)}</code></td>`,
        `  <td><span class="badge badge-p1">${escapeHtml(b.status ?? "draft")}</span></td>`,
        `  <td>${b.provenance ? `<code>${escapeHtml(b.provenance)}</code>` : '<span class="muted">none</span>'}</td>`,
        `  <td>${b.case ? `<code>${escapeHtml(b.case)}</code>` : '<span class="muted">none</span>'}</td>`,
        `  <td>${formatCodeListOrNone(b.features)}</td>`,
        `  <td>${b.path ? `<code>${escapeHtml(b.path)}</code>` : '<span class="muted">none</span>'}</td>`,
        "</tr>",
      ].join("\n")),
      "</tbody>",
      "</table>",
    ].join("\n");

  const sections = [
    banner,
    firstStep,
    stats,
    noticesHtml,
    renderSection(`Uncovered Rules (${uncoveredRules.length})`, uncoveredHtml, true),
    ...(pendingCodeAudits.length > 0
      ? [renderSection(`Pending Code Audits (Shift-Left) (${pendingCodeAudits.length})`, pendingCodeHtml, true)]
      : []),
    ...(staleRuleAudits.length > 0
      ? [renderSection(`Rule-Drift Audits (${staleRuleAudits.length})`, staleRulesHtml, true)]
      : []),
    renderSection(`Open Audits (${openAudits.length})`, auditsHtml, true),
    renderSection(`Open Release Plans (${openPlans.length})`, plansHtml, true),
    renderSection(`Latest Executions (${latestExecutions.length})`, executionsHtml, true),
    renderSection(`Unpublished Bug Drafts (${unpublishedBugs.length})`, bugsHtml, true),
  ].filter(Boolean).join("\n");

  return wrapDocument("QA Next Steps", sections);
}
