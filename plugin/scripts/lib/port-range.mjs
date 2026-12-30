// @ts-check
// Port lists and ranges (ADR-0093), shared by a Target's `target_ports` in `.qa/project.local.md`
// and an Access note's `match` prefix in `.qa/access.local.md`. Pure leaf: no imports.

/**
 * The most ports one Target or one `match` prefix may name.
 * @type {number}
 */
export const MAX_PORTS = 32;

/**
 * Whether `value` is a usable TCP port number.
 * @param {unknown} value
 * @returns {value is number}
 */
export function isPort(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * The port an origin uses, its scheme's own when the URL names none.
 * @param {string} url
 * @returns {number}
 */
export function portOf(url) {
  const { port, protocol } = new URL(url);
  return port ? Number(port) : protocol === "https:" ? 443 : 80;
}

/**
 * Reads an ascending `<first>-<last>` range into its ports.
 * @param {string} text
 * @returns {{ ok: true, ports: number[] } | { ok: false, reason: string }}
 */
export function parsePortRange(text) {
  const found = /^(\d+)-(\d+)$/.exec(text);
  if (!found) return { ok: false, reason: `\`${text}\` is not a port range like \`4200-4210\`` };
  const first = Number(found[1]);
  const last = Number(found[2]);
  const outside = [first, last].find((port) => !isPort(port));
  if (outside !== undefined) return { ok: false, reason: `port ${outside} is outside 1-65535` };
  if (last <= first) return { ok: false, reason: `range \`${text}\` must go up, from its lowest port to its highest` };
  if (last - first + 1 > MAX_PORTS) return { ok: false, reason: `range \`${text}\` has ${last - first + 1} ports, and the limit is ${MAX_PORTS}` };
  return { ok: true, ports: Array.from({ length: last - first + 1 }, (_, i) => first + i) };
}
