// @ts-check
// Target instances (ADR-0093): the one place that reads `target_ports`, pairs the Targets' ports by
// position, and resolves which Target and which instance a command uses. Pure: no I/O.
import { isMap } from "../dialect.mjs";
import { MAX_PORTS, isPort, parsePortRange, portOf } from "../port-range.mjs";
import { usageError } from "./args.mjs";
import { byCodeUnit } from "./graph.mjs";

/** @import { OriginAlias } from "../credentials.mjs" */
/** @import { LocalOverlayState } from "./local-overlay.mjs" */
/** @import { Project, SchemaRefusal } from "./schema-guard.mjs" */

/**
 * A Target at one Target instance. `port` is set only away from the normal origins, `declared` says
 * the Target lists its ports, and `allowedOrigins` holds the other Targets' origins of this instance.
 * `source` is where the origin comes from: a port other than the normal one is always local.
 * @typedef {{
 *   slug: string,
 *   origin: string,
 *   port: number | null,
 *   declared: boolean,
 *   allowedOrigins: string[],
 *   source: "shared" | "local",
 * }} TargetInstance
 */

/**
 * What a resolver reads from a command's context.
 * @typedef {{ project: Project, overlay?: LocalOverlayState }} InstanceContext
 */

/**
 * A refusal to resolve a Target or its port.
 * @typedef {{ code: "target_unknown" | "target_required" | "target_port_undeclared", hint: string, [fact: string]: unknown }} TargetRefusal
 */

/**
 * What a command asks for. `features` are mapped through `featureTargets`; `mixed: "refuse"` also
 * counts the unmapped ones, on the default Target or as unresolved, where `"ignore"` lets a mapped
 * feature decide for them.
 * @typedef {{
 *   target?: string,
 *   port?: number,
 *   features?: readonly string[],
 *   featureTargets?: Readonly<Record<string, string>>,
 *   defaultTarget?: string | null,
 *   defaultTargetKey?: string,
 *   mixed?: "refuse" | "ignore",
 *   howToPass?: string,
 * }} TargetRequest
 */

/**
 * @param {string} hint
 * @param {Record<string, unknown>} [facts]
 * @returns {{ refusal: SchemaRefusal }}
 */
const invalidPorts = (hint, facts = {}) => ({
  refusal: { code: "project_local_invalid", path: "project.local.md", field: "target_ports", ...facts, hint: `Invalid \`target_ports\` in \`.qa/project.local.md\`: ${hint}` },
});

/**
 * Reads one Target's ports: a list, an ascending range, or a single port.
 * @param {unknown} raw
 * @returns {{ ok: true, ports: number[] } | { ok: false, reason: string }}
 */
function parseTargetPorts(raw) {
  if (typeof raw === "string") {
    return raw.includes("-") ? parsePortRange(raw) : { ok: false, reason: `\`${raw}\` is not a port, a list of ports or a range like \`4200-4210\`` };
  }
  const ports = Array.isArray(raw) ? raw : [raw];
  if (ports.length === 0) return { ok: false, reason: "the list has no ports" };
  if (ports.length > MAX_PORTS) return { ok: false, reason: `the list has ${ports.length} ports, and the limit is ${MAX_PORTS}` };
  const bad = ports.find((port) => !isPort(port));
  if (bad !== undefined) return { ok: false, reason: `port \`${String(bad)}\` is not a whole number from 1 to 65535` };
  return { ok: true, ports };
}

/**
 * @param {string} url
 * @param {number} port
 * @returns {string}
 */
function originAt(url, port) {
  const at = new URL(url);
  at.port = String(port);
  return at.origin;
}

/**
 * Validates `target_ports` against the Targets in use and adds it to the project. Runs after the
 * local URLs are merged, since a port replaces only the port of the URL in use.
 * @param {Project} project
 * @param {Record<string, unknown>} rawPorts
 * @returns {{ project: Project } | { refusal: SchemaRefusal }}
 */
export function overlayTargetPorts(project, rawPorts) {
  const known = Object.keys(project.targets);
  /** @type {Record<string, number[]>} */
  const targetPorts = {};
  for (const [slug, raw] of Object.entries(rawPorts)) {
    if (!Object.hasOwn(project.targets, slug)) {
      return {
        refusal: {
          code: "project_local_target_unknown",
          path: "project.local.md",
          field: "target_ports",
          target: slug,
          known_targets: known,
          hint: `\`target_ports\` in \`.qa/project.local.md\` names \`${slug}\` (ports ${JSON.stringify(raw)}), which is not a Target in \`.qa/project.md\` (${known.length ? known.join(", ") : "none"}).`,
        },
      };
    }
    const parsed = parseTargetPorts(raw);
    if (!parsed.ok) return invalidPorts(`Target \`${slug}\`: ${parsed.reason}.`, { target: slug });
    targetPorts[slug] = parsed.ports;
  }

  const listed = Object.keys(targetPorts);
  if (listed.length === 0) return { project };
  const [first] = listed;
  const normalAt = targetPorts[first].indexOf(portOf(project.targets[first]));
  for (const slug of listed) {
    const ports = targetPorts[slug];
    const normal = portOf(project.targets[slug]);
    const at = ports.indexOf(normal);
    if (at < 0) return invalidPorts(`Target \`${slug}\` must list its normal port ${normal} (from \`${project.targets[slug]}\`).`, { target: slug, port: normal });
    if (ports.length !== targetPorts[first].length) {
      return invalidPorts(
        `Target \`${slug}\` lists ${ports.length} ports (${ports.join(", ")}) and \`${first}\` lists ${targetPorts[first].length} (${targetPorts[first].join(", ")}). Ports pair by position, so every list needs the same length.`,
        { target: slug, port: normal },
      );
    }
    if (at !== normalAt) {
      return invalidPorts(
        `the normal port ${normal} of Target \`${slug}\` is at position ${at + 1}, and that of \`${first}\` (${portOf(project.targets[first])}) is at position ${normalAt + 1}. Ports pair by position, so the normal ports need the same one.`,
        { target: slug, port: normal },
      );
    }
  }

  // An origin at two positions would let a run on one instance reach another.
  /** @type {Map<string, { slug: string, at: number | null }>} */
  const seen = new Map();
  if (targetPorts[first].length > 1) {
    for (const slug of known) if (!Object.hasOwn(targetPorts, slug)) seen.set(new URL(project.targets[slug]).origin, { slug, at: null });
  }
  for (const slug of listed) {
    for (const [at, port] of targetPorts[slug].entries()) {
      const origin = originAt(project.targets[slug], port);
      const other = seen.get(origin);
      if (other && other.at !== at) {
        return invalidPorts(
          other.at === null
            ? `port ${port} of Target \`${slug}\` is also the origin of \`${other.slug}\`, which lists no ports and so keeps \`${origin}\` in every instance.`
            : `port ${port} of Target \`${slug}\` at position ${at + 1} is the same origin as \`${other.slug}\` at position ${other.at + 1} (\`${origin}\`). An origin belongs to one position.`,
          { target: slug, port, other_target: other.slug },
        );
      }
      seen.set(origin, { slug, at });
    }
  }
  return { project: { ...project, targetPorts } };
}

/**
 * How many instances the project has, and which one is at the normal origins.
 * @param {Project} project
 * @returns {{ count: number, normal: number }}
 */
function positions(project) {
  const [entry] = Object.entries(project.targetPorts ?? {});
  return entry ? { count: entry[1].length, normal: entry[1].indexOf(portOf(project.targets[entry[0]])) } : { count: 1, normal: 0 };
}

/**
 * @param {Project} project
 * @param {string} slug
 * @param {number} at
 * @returns {string}
 */
function originOf(project, slug, at) {
  const url = project.targets[slug];
  const ports = project.targetPorts?.[slug];
  return ports ? originAt(url, ports[at]) : new URL(url).origin;
}

/**
 * @param {InstanceContext} ctx
 * @param {string} slug
 * @param {number} at
 * @returns {TargetInstance}
 */
function instanceAt({ project, overlay }, slug, at) {
  const origin = originOf(project, slug, at);
  const ports = project.targetPorts?.[slug];
  // A Target with one origin in every instance has no port of its own to record.
  const port = ports && at !== positions(project).normal ? ports[at] : null;
  return {
    slug,
    origin,
    port,
    declared: ports !== undefined,
    allowedOrigins: [...new Set(Object.keys(project.targets).map((name) => originOf(project, name, at)))].filter((o) => o !== origin),
    source: port !== null ? "local" : (overlay?.target_sources?.[slug] ?? "shared"),
  };
}

/**
 * The instance of Target `slug` at `port`, or the one at the normal origins without a port.
 * @param {InstanceContext} ctx
 * @param {string} slug
 * @param {number | undefined} port
 * @returns {{ ok: true, target: TargetInstance } | { ok: false, refusal: TargetRefusal }}
 */
function instanceByPort(ctx, slug, port) {
  const { normal } = positions(ctx.project);
  if (port === undefined) return { ok: true, target: instanceAt(ctx, slug, normal) };
  const normalPort = portOf(ctx.project.targets[slug]);
  const listed = ctx.project.targetPorts?.[slug];
  const at = listed ? listed.indexOf(port) : port === normalPort ? normal : -1;
  if (at >= 0) return { ok: true, target: instanceAt(ctx, slug, at) };
  const declared = listed ?? [normalPort];
  return {
    ok: false,
    refusal: {
      code: "target_port_undeclared",
      target: slug,
      port,
      declared_ports: declared,
      hint: `Port ${port} is not declared for Target \`${slug}\`; its ports are ${declared.join(", ")}. Add it to \`target_ports\` in \`.qa/project.local.md\` to use it.`,
    },
  };
}

/**
 * Which Target a request names: `target`, else the one its features map to, else the default, else
 * the only one.
 * @param {InstanceContext} ctx
 * @param {TargetRequest} request
 * @returns {{ ok: true, slug: string } | { ok: false, refusal: TargetRefusal }}
 */
function targetSlug({ project, overlay }, request) {
  const { features = [], featureTargets = {}, defaultTarget = null, defaultTargetKey = "default_target", mixed = "ignore", howToPass = "`--target <name>`" } = request;
  const known = Object.keys(project.targets);
  /** @param {string} target @param {string} hint @param {Record<string, unknown>} [facts] */
  const unknown = (target, hint, facts = {}) => ({ ok: /** @type {const} */ (false), refusal: { code: /** @type {const} */ ("target_unknown"), target, ...facts, known_targets: known, hint } });
  /** @param {string} hint @param {Record<string, unknown>} facts */
  const required = (hint, facts) => ({ ok: /** @type {const} */ (false), refusal: { code: /** @type {const} */ ("target_required"), ...facts, hint } });
  const badDefault = () => unknown(String(defaultTarget), `Configured \`${defaultTargetKey}\` \`${defaultTarget}\` is not in \`targets\`.`);

  if (request.target !== undefined) {
    if (Object.hasOwn(project.targets, request.target)) return { ok: true, slug: request.target };
    return unknown(request.target, `Unknown target \`${request.target}\`; configured targets: ${known.length ? known.join(", ") : "none"}.`);
  }

  /** @type {Set<string>} */
  const mapped = new Set();
  let unmapped = false;
  for (const feature of new Set(features)) {
    const target = Object.hasOwn(featureTargets, feature) ? featureTargets[feature] : undefined;
    if (target !== undefined) {
      if (!Object.hasOwn(project.targets, target)) return unknown(target, `Feature target \`${target}\` for \`${feature}\` is not configured in \`.qa/project.md\`.`, { feature });
      mapped.add(target);
    } else if (mixed === "refuse" && defaultTarget !== null) {
      if (!Object.hasOwn(project.targets, defaultTarget)) return badDefault();
      mapped.add(defaultTarget);
    } else if (mixed === "refuse" && known.length > 1) {
      unmapped = true;
    }
  }
  if (mapped.size > 1) {
    const targets = [...mapped].sort(byCodeUnit);
    return required(
      mixed === "refuse"
        ? `Scheduled features span multiple targets (${targets.join(", ")}); split runs with \`--target <name> --feature <slug>\`.`
        : `Scoped features span multiple targets (${targets.join(", ")}); pass ${howToPass}.`,
      { targets },
    );
  }
  if (mapped.size === 1) {
    const [slug] = mapped;
    if (!unmapped) return { ok: true, slug };
    return required(`Scheduled features mix mapped target \`${slug}\` with unmapped features across multiple targets (${known.join(", ")}); pass ${howToPass}.`, { targets: [slug], known_targets: known });
  }

  if (defaultTarget !== null) return Object.hasOwn(project.targets, defaultTarget) ? { ok: true, slug: defaultTarget } : badDefault();
  if (known.length === 1) return { ok: true, slug: known[0] };
  return required(
    known.length === 0
      ? `No \`targets\` are configured in \`${overlay?.project_local ? ".qa/project.md` / `.qa/project.local.md" : ".qa/project.md"}\`; configure one with \`/qa-init\`.`
      : `Multiple targets are configured (${known.join(", ")}); pass ${howToPass}.`,
    { known_targets: known },
  );
}

/**
 * The Target and instance a command uses. Every command that takes a port resolves it here.
 * @param {InstanceContext} ctx
 * @param {TargetRequest} request
 * @returns {{ ok: true, target: TargetInstance } | { ok: false, refusal: TargetRefusal }}
 */
export function resolveTarget(ctx, request) {
  const named = targetSlug(ctx, request);
  return named.ok ? instanceByPort(ctx, named.slug, request.port) : named;
}

/**
 * Every Target at `origin`, on the one instance that origin belongs to: the instance at the normal
 * origins when it is there, since a Target with no ports has the same origin in all of them.
 * @param {InstanceContext} ctx
 * @param {string} origin
 * @returns {TargetInstance[]}
 */
export function targetsAtOrigin(ctx, origin) {
  const { count, normal } = positions(ctx.project);
  for (const at of [normal, ...Array.from({ length: count }, (_, i) => i).filter((i) => i !== normal)]) {
    const found = Object.keys(ctx.project.targets).map((slug) => instanceAt(ctx, slug, at)).filter((target) => target.origin === origin);
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * Every origin the Targets have, over all instances, those at the normal origins first.
 * @param {Project} project
 * @returns {string[]}
 */
export function declaredOrigins(project) {
  const { count, normal } = positions(project);
  const slugs = Object.keys(project.targets);
  return [...new Set([normal, ...Array.from({ length: count }, (_, i) => i)].flatMap((at) => slugs.map((slug) => originOf(project, slug, at))))];
}

/**
 * The origins of every port the project declares, by Target, for `aliasOrigins`.
 * @param {Project} project
 * @returns {OriginAlias[]}
 */
export function declaredPortAliases(project) {
  return Object.entries(project.targetPorts ?? {}).flatMap(([slug, ports]) => ports.map((_, at) => {
    const origin = originOf(project, slug, at);
    return { slug, origin, host: new URL(origin).host };
  }));
}

/**
 * Reads the `--port <n>` option.
 * @param {unknown} raw
 * @param {{ mode: string, action: string }} where
 * @returns {number | undefined}
 */
export function readPortOption(raw, where) {
  if (raw === undefined) return undefined;
  const port = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
  if (!isPort(port)) throw usageError("`--port <n>` requires a port number from 1 to 65535.", { ...where, option: "port" });
  return port;
}

/**
 * What a command that returns to a recorded port tells the engineer, also when that port has become
 * the normal one.
 * @param {TargetInstance} target
 * @returns {string}
 */
export const samePortReminder = (target) =>
  `This uses port ${portOf(target.origin)} of Target \`${target.slug}\`, the port of the recorded run. Check that it still serves the same branch.`;

/**
 * What a refused `port` field of a JSON input says.
 * @type {string}
 */
export const PORT_FIELD_HINT = "`port` must be a whole number from 1 to 65535 when provided.";
