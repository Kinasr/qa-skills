// @ts-check
// Pure 3-tier Role resolution for v2 `/qa-execute` (Wave 4 PR 3):
// filters `.qa/access.md` notes by `--target` origin, then resolves:
//   (1) every `As <Role>, ` actor-lead in the Case, one actor (login) each, signed-out leads
//       included; a lead whose Role has no login goes to `blocked`, never refusing the Run
//   (2) for a Case that leads with none: `--role <name>`, else a single Role mentioned in Case
//       prose, then in the `verifies` Rules (`role_ambiguous` on multi-match)
// A `--role` with no login on the target refuses the Run (`role_unknown`), taken or not.
// With `row`, one "Repeat for" row is resolved: its values fill each `<Column>`, and a Case that
// leads with no Role takes the row's `Role` cell as its lead.
//   (3) `--default-role <name>`, `--unauthenticated`, or a single role-less default note
//       (`role_required` if none).

import { fillRow, withoutRepeatSection } from "./repeat-table.mjs";

/**
 * Minimal Access note shape consumed by `resolveCaseRole`.
 * @typedef {{
 *   key: string,
 *   role?: string,
 *   match?: readonly string[] | unknown,
 *   via?: string | unknown,
 *   header_via?: string | unknown,
 *   [key: string]: unknown,
 * }} AccessNoteLike
 */

/**
 * Minimal Rule context consumed for Tier 2 `verifies` fallback.
 * @typedef {{
 *   id?: string,
 *   title?: string,
 *   statement?: string,
 *   elaboration?: string,
 * }} VerifiesRuleContext
 */

/**
 * Tier that produced a resolved Role outcome.
 * @typedef {(
 *   "flag_role" |
 *   "case_actor_lead" |
 *   "case_unauthenticated" |
 *   "case_prose" |
 *   "rule_prose" |
 *   "flag_default_role" |
 *   "flag_unauthenticated" |
 *   "default_note"
 * )} RoleResolutionTier
 */

/**
 * Refusal codes emitted by `resolveCaseRole`.
 * @typedef {"role_unknown" | "role_required" | "role_ambiguous"} RoleRefusalCode
 */

/**
 * Refusal returned when Role resolution fails closed.
 * @typedef {{
 *   code: RoleRefusalCode,
 *   hint: string,
 *   [fact: string]: unknown,
 * }} RoleRefusal
 */

/**
 * One actor of a Case: a Role, the default account, or a signed-out user, and the Access note its
 * session uses.
 * @typedef {{
 *   kind: "role" | "default_note" | "unauthenticated",
 *   role: string | null,
 *   note: AccessNoteLike | null,
 * }} RoleActor
 */

/**
 * Resolved actors for one Case against a target origin. `kind`, `role` and `note` are the first
 * actor's; `blocked` names each lead that has no login.
 * @typedef {RoleActor & {
 *   tier: RoleResolutionTier,
 *   actors: RoleActor[],
 *   blocked: string[],
 *   role_flag_ignored: boolean,
 * }} RoleResolution
 */

/**
 * Input to `resolveCaseRole`.
 * @typedef {{
 *   notes: readonly AccessNoteLike[],
 *   targetOrigin: string,
 *   caseText?: string,
 *   caseTitle?: string,
 *   verifiesRules?: readonly VerifiesRuleContext[],
 *   role?: string,
 *   defaultRole?: string,
 *   unauthenticated?: boolean,
 *   row?: Readonly<Record<string, string>>,
 * }} ResolveCaseRoleInput
 */

/**
 * Result of `resolveCaseRole`.
 * @typedef {{ ok: true, resolution: RoleResolution } | { ok: false, refusal: RoleRefusal }} ResolveRoleResult
 */

/** @type {readonly RoleRefusalCode[]} */
export const ROLE_REFUSAL_CODES = Object.freeze([
  "role_unknown",
  "role_required",
  "role_ambiguous",
]);

const URL_HOST_ONLY = /^url:https?:\/\/[^/?#]+$/;
const CASE_HEADING_PREFIX = /^###\s+tc_[^\s]+\s*/;
const AS_ACTOR_LEAD = /(?:^|[\r\n]|(?:\*\*|\d+[.)]|[-*+>])\s+|[.!?:;]["')\]]?\s+)\s*(?:\*\*|__|[*_])?As\s+([^,\r\n]{1,80}),/g;
const UNAUTHENTICATED_ACTOR = /^(?:an?\s+)?unauthenticated\s+(?:user|visitor)$/i;
const UNAUTHENTICATED_NOTE_TOKEN = /^(?:(?:unauthenticated|anonymous|public|(?:signed|logged)[- ]out)(?:\s+(?:user|visitor))?|anon|guest|visitor)$/i;
const LEADING_ARTICLE = /^(?:a|an|the)\s+/i;
// Words that say which session or account of a Role, not which Role: "a signed-in Librarian".
const SAME_ROLE_WORDS = /^(?:(?:same|that|(?:signed|logged)[- ]in|authenticated|registered|authori[sz]ed|existing|valid)\s+)+/i;
// What follows a person: "an auditor with access", "a Member who owes a fine".
const PERSON_CLAUSE = /\s+(?:with|who|whose)\s.*$/i;
// What may follow a known Role: "a member of the library".
const ROLE_CLAUSE = /\s+(?:of|on|in|from|at)\s.*$/i;
// What follows the noun of an ordinary phrase: "result of the error", "alternative to email".
const NOUN_CLAUSE = /\s+(?:of|to|for|on|in|from|at)\s.*$/i;
const NAME_WORD = /^\p{L}[\p{L}\p{N}_-]*$/u;
const CLAUSE_VERB = /^(?:can|could|will|would|shall|should|must|may|might|is|are|was|were|be|has|have|had|does|do|did)$/i;
// The first and last words of ordinary "As …," phrases: "As soon as …,", "As a result,".
const PHRASE_OPENERS = new Set(
  ("of in on at per for to from with by if though we you they it he she i this that these those there same one "
    + "soon long far much many more each every all both no part such well before after when while "
    + "expected shown described noted stated required mentioned listed specified documented opposed compared seen written given done")
    .split(" "),
);
const PHRASE_ENDINGS = new Set(
  ("result consequence outcome effect reminder example aside note exception precondition prerequisite step check rule test "
    + "case scenario path flow point condition action verification assertion variation "
    + "precaution control baseline alternative workaround safeguard fallback comparison bonus matter default whole follow-up followup "
    + "normal proof evidence input output data preparation background context experiment "
    + "setup cleanup above below before after always usual such well ever follows shown written seen done given next first second last final now here in out on up off")
    .split(" "),
);
const NO_LOGIN_VIA = "none";
const ROLE_COLUMN = "role";

/**
 * Finds a matching `via: none` Access note for signed-out execution without inventing a login
 * when multiple unrelated `via: none` notes coexist on the target origin.
 * @param {readonly AccessNoteLike[]} targetNotes
 * @param {string | undefined} [actorHint]
 * @returns {AccessNoteLike | null}
 */
function findUnauthenticatedNote(targetNotes, actorHint) {
  const noLoginNotes = targetNotes.filter((n) => n?.via === NO_LOGIN_VIA);
  if (noLoginNotes.length === 0) return null;

  /** @param {AccessNoteLike} note */
  const noteRoleNorm = (note) => (typeof note.role === "string" ? note.role.trim().replace(/[_-]+/g, " ") : "");
  /** @param {AccessNoteLike} note */
  const noteKeyNorm = (note) => note.key.replace(/^acc[_-]?/i, "").replace(/[_-]+/g, " ").trim();

  const aliasMatches = noLoginNotes.filter((note) => {
    const roleNorm = noteRoleNorm(note);
    return (roleNorm !== "" && UNAUTHENTICATED_NOTE_TOKEN.test(roleNorm))
      || UNAUTHENTICATED_NOTE_TOKEN.test(noteKeyNorm(note));
  });

  if (aliasMatches.length === 1) return aliasMatches[0];
  if (aliasMatches.length > 1) {
    const hint = actorHint?.trim().toLowerCase();
    if (hint) {
      const exact = aliasMatches.filter((n) => {
        const r = noteRoleNorm(n).toLowerCase();
        const k = noteKeyNorm(n).toLowerCase();
        return r === hint || k === hint || r.includes(hint) || k.includes(hint);
      });
      if (exact.length === 1) return exact[0];
    }
    return null;
  }

  const roleLess = noLoginNotes.filter((note) => noteRoleNorm(note) === "");
  return roleLess.length === 1 ? roleLess[0] : null;
}

/**
 * Normalizes a target URL or origin string to its `protocol//host[:port]` origin, or `null`.
 * @param {unknown} originOrUrl
 * @returns {string | null}
 */
export function normalizeTargetOrigin(originOrUrl) {
  if (typeof originOrUrl !== "string" || originOrUrl.trim() === "") return null;
  try {
    const parsed = new URL(originOrUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Whether an Access note `match` prefix covers `uri` (matching `access-read.mjs:covers`).
 * @param {string} prefix
 * @param {string} uri
 * @returns {boolean}
 */
function coversPrefix(prefix, uri) {
  if (!uri.startsWith(prefix)) return false;
  return !URL_HOST_ONLY.test(prefix) || uri.length === prefix.length || /[/:?#]/.test(uri[prefix.length]);
}

/**
 * Ranks how strongly an Access note matches `targetOrigin`:
 * -1 = does not match origin; >= 0 = matches origin (higher means root-covering with longer prefix).
 * @param {AccessNoteLike} note
 * @param {string} normalizedOrigin
 * @returns {number}
 */
function noteOriginRank(note, normalizedOrigin) {
  const matches = Array.isArray(note.match) ? note.match : [];
  const rootUri = `url:${normalizedOrigin}/`;
  let bestRank = -1;
  for (const raw of matches) {
    if (typeof raw !== "string" || !raw.startsWith("url:")) continue;
    let parsed;
    try {
      parsed = new URL(raw.slice(4));
    } catch {
      continue;
    }
    if (parsed.origin !== normalizedOrigin) continue;
    const rank = coversPrefix(raw, rootUri) ? 10000 + raw.length : raw.length;
    if (rank > bestRank) bestRank = rank;
  }
  return bestRank;
}

/**
 * Filters Access notes to those whose `match` prefixes target `targetOrigin`.
 * @param {readonly AccessNoteLike[]} notes
 * @param {string} targetOrigin
 * @returns {AccessNoteLike[]}
 */
export function filterNotesByOrigin(notes, targetOrigin) {
  const normalizedOrigin = normalizeTargetOrigin(targetOrigin);
  if (!normalizedOrigin) return [];
  return notes.filter((note) => noteOriginRank(note, normalizedOrigin) >= 0);
}

/**
 * Extracts Case prose + optional title from a raw `### tc_<8>` block, stripping any fenced YAML
 * metadata blocks so rule/automation IDs are never matched as prose tokens.
 * @param {string} rawBlock
 * @returns {string}
 */
export function extractCaseProse(rawBlock) {
  const lines = rawBlock.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  /** @type {string[]} */
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const open = line.match(/^(`{3,}|~{3,})/);
      if (open) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      if (i === 0 && CASE_HEADING_PREFIX.test(line)) {
        const title = line.replace(CASE_HEADING_PREFIX, "").trim();
        if (title) out.push(title);
        continue;
      }
      out.push(line);
    } else {
      const close = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (close.test(line)) {
        inFence = false;
      }
    }
  }
  return out.join("\n").trim();
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Picks the best matching note for a Role on `normalizedOrigin`, preferring root-covering notes.
 * @param {readonly AccessNoteLike[]} notes
 * @param {string} normalizedOrigin
 * @returns {AccessNoteLike}
 */
function pickBestNote(notes, normalizedOrigin) {
  let best = notes[0];
  let bestRank = noteOriginRank(best, normalizedOrigin);
  for (let i = 1; i < notes.length; i++) {
    const rank = noteOriginRank(notes[i], normalizedOrigin);
    if (rank > bestRank) {
      best = notes[i];
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Builds role index and role-less default note list from origin-filtered Access notes.
 * @param {readonly AccessNoteLike[]} targetNotes
 * @param {string} normalizedOrigin
 * @returns {{
 *   roleList: string[],
 *   roleNotes: Map<string, AccessNoteLike>,
 *   lowerMap: Map<string, string[]>,
 *   roleLessNotes: AccessNoteLike[],
 * }}
 */
function indexTargetNotes(targetNotes, normalizedOrigin) {
  /** @type {Map<string, AccessNoteLike[]>} */
  const byRole = new Map();
  /** @type {AccessNoteLike[]} */
  const roleLessNotes = [];
  for (const note of targetNotes) {
    if (typeof note.role === "string" && note.role.trim() !== "") {
      const role = note.role.trim();
      const list = byRole.get(role) ?? [];
      list.push(note);
      byRole.set(role, list);
    } else {
      roleLessNotes.push(note);
    }
  }
  /** @type {Map<string, AccessNoteLike>} */
  const roleNotes = new Map();
  /** @type {Map<string, string[]>} */
  const lowerMap = new Map();
  for (const [role, list] of byRole) {
    roleNotes.set(role, pickBestNote(list, normalizedOrigin));
    const lower = role.toLowerCase();
    const entries = lowerMap.get(lower) ?? [];
    entries.push(role);
    lowerMap.set(lower, entries);
  }
  return {
    roleList: [...roleNotes.keys()],
    roleNotes,
    lowerMap,
    roleLessNotes,
  };
}

/**
 * Matches a candidate Role name against `roleNotes` (exact case first, then case-insensitive).
 * @param {string} candidate
 * @param {Map<string, AccessNoteLike>} roleNotes
 * @param {Map<string, string[]>} lowerMap
 * @returns {string[]}
 */
function lookupRoleCandidate(candidate, roleNotes, lowerMap) {
  const trimmed = candidate.replace(/\s+/g, " ").trim();
  if (!trimmed) return [];
  if (roleNotes.has(trimmed)) return [trimmed];
  return lowerMap.get(trimmed.toLowerCase()) ?? [];
}

/**
 * Whether a phrase that names no known Role still reads as a Role name, so its lead is not dropped:
 * a few plain words that are neither an ordinary phrase nor a clause ("the page loads").
 * @param {string} phrase without its article
 * @param {boolean} qualified whether a word such as "same" or "that" came before it
 * @returns {boolean}
 */
function looksLikeRole(phrase, qualified) {
  const words = phrase.split(" ");
  const last = words[words.length - 1];
  if (words.length > 4 || !words.every((word) => NAME_WORD.test(word))) return false;
  if (PHRASE_OPENERS.has(words[0].toLowerCase()) || PHRASE_ENDINGS.has(last.toLowerCase())) return false;
  // "a result of the error" is about its first noun. A capital keeps a name such as "Point of Sale".
  if (PHRASE_ENDINGS.has(/** @type {string} */ (phrase.replace(NOUN_CLAUSE, "").split(" ").pop()))) return false;
  if (words.some((word) => CLAUSE_VERB.test(word))) return false;
  // "As requested," is one participle, "As previously," an adverb; "As time passes," ends on a verb.
  // "As that happens," is a clause although one word is left of it.
  return words.length === 1 && !qualified ? !/(?:ed|ly)$/.test(last) : !/^\p{Ll}.*(?:s|ed|ing)$/u.test(last);
}

/**
 * What one `As …,` lead names, or `null` for an ordinary phrase. A `role` lead with no `matches`
 * has no login on the target.
 * @param {string} raw
 * @param {Map<string, AccessNoteLike>} roleNotes
 * @param {Map<string, string[]>} lowerMap
 * @param {ReadonlySet<string>} knownRoles every Role any note names, lower case
 * @returns {{ type: "unauthenticated", hint: string } | { type: "role", name: string, matches: string[] } | { type: "user", name: string } | null}
 */
function classifyLead(raw, roleNotes, lowerMap, knownRoles) {
  const actor = raw.replace(/\([^)]*\)/g, " ").replace(/[*`]/g, "").replace(/\s+/g, " ").trim().replace(/^_+|_+$/g, "");
  if (!actor) return null;
  const hint = /** @type {string} */ (actor.split(" ").pop());
  if (UNAUTHENTICATED_ACTOR.test(actor)) return { type: "unauthenticated", hint };
  const bare = actor.replace(LEADING_ARTICLE, "");
  const plain = bare.replace(SAME_ROLE_WORDS, "").replace(/\s+(?:again|too)$/i, "");
  const who = plain.replace(PERSON_CLAUSE, "");
  const names = [actor, bare, plain, who, who.replace(ROLE_CLAUSE, "")];
  for (const name of names) {
    const matches = lookupRoleCandidate(name, roleNotes, lowerMap);
    if (matches.length > 0) return { type: "role", name, matches };
  }
  const elsewhere = names.find((name) => knownRoles.has(name.toLowerCase()));
  if (elsewhere !== undefined) return { type: "role", name: elsewhere, matches: [] };
  if (UNAUTHENTICATED_NOTE_TOKEN.test(who)) return { type: "unauthenticated", hint };
  // "user" names no particular Role.
  if (/^user$/i.test(who)) return { type: "user", name: who };
  return looksLikeRole(who, SAME_ROLE_WORDS.test(bare)) ? { type: "role", name: who, matches: [] } : null;
}

/** @param {AccessNoteLike | null} note @returns {string | null} */
const roleOf = (note) => (typeof note?.role === "string" && note.role.trim() ? note.role.trim() : null);

/**
 * The actors the Case's `As <Actor>, ` leads name, one per login, and the leads with no login.
 * `null` when no lead names a Role or a signed-out user: a lone "user" leaves the Case unnamed.
 * @param {string} prose
 * @param {{
 *   notes: readonly AccessNoteLike[],
 *   targetNotes: readonly AccessNoteLike[],
 *   roleNotes: Map<string, AccessNoteLike>,
 *   lowerMap: Map<string, string[]>,
 *   roleLessNotes: readonly AccessNoteLike[],
 *   row?: Readonly<Record<string, string>>,
 * }} index
 * @returns {{ actors: RoleActor[], blocked: string[], first: string | null } | null}
 */
function actorsLedBy(prose, { notes, targetNotes, roleNotes, lowerMap, roleLessNotes, row }) {
  const knownRoles = new Set(notes.map((note) => roleOf(note)?.toLowerCase()).filter((role) => role !== undefined));
  /** @param {string} raw */
  const leadOf = (raw) => {
    const filled = row ? fillRow(raw, row) : raw;
    if (filled === raw) return classifyLead(raw, roleNotes, lowerMap, knownRoles);
    // The row names this actor, so a value that reads as no Role is one without a login, never
    // an ordinary phrase to pass over. A Role's exact name wins over how a lead would read it.
    const value = filled.replace(/^[\s*_`]+|[\s*_`]+$/g, "");
    if (!value) return { type: /** @type {const} */ ("unnamed"), name: raw.replace(/[*`]/g, "").trim() };
    const matches = lookupRoleCandidate(value, roleNotes, lowerMap);
    if (matches.length > 0) return { type: /** @type {const} */ ("role"), name: value, matches };
    return classifyLead(value, roleNotes, lowerMap, knownRoles) ?? { type: /** @type {const} */ ("role"), name: value, matches: [] };
  };
  const leads = [...prose.matchAll(AS_ACTOR_LEAD)]
    .map((match) => leadOf(match[1]))
    .filter((lead) => lead !== null);
  if (leads.every((lead) => lead.type === "user")) return null;
  /** @type {Map<string, RoleActor>} */
  const actors = new Map();
  /** @type {Map<string, string>} */
  const blocked = new Map();
  /** @type {string | null} */
  let first = null;
  /** @param {RoleActor} actor */
  const add = (actor) => {
    const id = actor.note?.key ?? "signed-out";
    if (!actors.has(id)) actors.set(id, actor);
  };
  /** @param {string} name @param {string} reason */
  const block = (name, reason) => {
    first ??= name;
    if (!blocked.has(name.toLowerCase())) blocked.set(name.toLowerCase(), reason);
  };
  for (const lead of leads) {
    if (lead.type === "unnamed") {
      block(lead.name, `the row gives no value for ${lead.name}`);
    } else if (lead.type === "unauthenticated") {
      const note = findUnauthenticatedNote(targetNotes, lead.hint);
      add({ kind: "unauthenticated", role: roleOf(note), note });
    } else if (lead.type === "user") {
      if (roleLessNotes.length === 1) add({ kind: "default_note", role: null, note: roleLessNotes[0] });
      else block(lead.name, `no login for ${lead.name}`);
    } else if (lead.matches.length === 1) {
      const role = lead.matches[0];
      add({ kind: "role", role, note: roleNotes.get(role) ?? null });
    } else if (lead.matches.length > 1) {
      block(lead.name, `more than one login for ${lead.name} (${lead.matches.join(", ")})`);
    } else {
      block(lead.name, `no login for ${lead.name}`);
    }
  }
  return { actors: [...actors.values()], blocked: [...blocked.values()], first };
}

/**
 * The resolution of a Case that leads with no Role: one actor.
 * @param {RoleActor["kind"]} kind
 * @param {string | null} role
 * @param {AccessNoteLike | null} note
 * @param {RoleResolutionTier} tier
 * @returns {{ ok: true, resolution: RoleResolution }}
 */
function oneActor(kind, role, note, tier) {
  return { ok: true, resolution: { kind, role, note, tier, actors: [{ kind, role, note }], blocked: [], role_flag_ignored: false } };
}

/**
 * Matches known Roles as whole tokens inside `text` (exact-case preferred when ambiguous only by case).
 * @param {string} text
 * @param {readonly string[]} roleList
 * @returns {string[]}
 */
function matchWholeTokenRoles(text, roleList) {
  if (!text.trim() || roleList.length === 0) return [];
  /** @type {string[]} */
  const matched = [];
  for (const role of roleList) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(role)}(?![A-Za-z0-9_-])`, "i");
    if (pattern.test(text)) {
      matched.push(role);
    }
  }
  return matched;
}

/**
 * Resolves a Test Case's Role and Access note deterministically against `.qa/access.md` notes
 * filtered by `targetOrigin`.
 * @param {ResolveCaseRoleInput} input
 * @returns {ResolveRoleResult}
 */
export function resolveCaseRole(input) {
  const normalizedOrigin = normalizeTargetOrigin(input.targetOrigin);
  const targetNotes = normalizedOrigin ? filterNotesByOrigin(input.notes, normalizedOrigin) : [];
  const { roleList, roleNotes, lowerMap, roleLessNotes } = indexTargetNotes(
    targetNotes,
    normalizedOrigin ?? "",
  );

  // `--role` must name a Role with a login here, whether or not this Case takes it.
  /** @type {string | undefined} */
  let flagRole;
  if (input.role !== undefined) {
    const requested = input.role.trim();
    const matched = lookupRoleCandidate(requested, roleNotes, lowerMap);
    if (matched.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          role: requested,
          candidates: matched,
          hint: `Multiple Access notes on ${normalizedOrigin ?? input.targetOrigin} match Role \`${requested}\`: ${matched.join(", ")}.`,
        },
      };
    }
    if (matched.length === 0) {
      return {
        ok: false,
        refusal: {
          code: "role_unknown",
          role: requested,
          target_origin: normalizedOrigin ?? input.targetOrigin,
          available_roles: roleList,
          hint: `Role \`${requested}\` has no Access note covering ${normalizedOrigin ?? input.targetOrigin}.`,
        },
      };
    }
    flagRole = matched[0];
  }

  const { row } = input;
  const caseText = input.caseText ?? "";
  const written = [input.caseTitle ?? "", extractCaseProse(row ? withoutRepeatSection(caseText) : caseText)]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");

  // Tier 1: the Case's own `As <Role>, ` leads, which `--role` never replaces.
  const index = { notes: input.notes, targetNotes, roleNotes, lowerMap, roleLessNotes, row };
  const roleColumn = row && Object.keys(row).find((column) => column.toLowerCase() === ROLE_COLUMN);
  const led = actorsLedBy(written, index) ?? (roleColumn && row?.[roleColumn] ? actorsLedBy(`As <${roleColumn}>,`, index) : null);
  const prose = row ? fillRow(written, row) : written;
  if (led) {
    const { actors, blocked } = led;
    const primary = actors[0] ?? { kind: /** @type {const} */ ("role"), role: led.first, note: null };
    const signedOut = blocked.length === 0 && actors.every((actor) => actor.kind === "unauthenticated");
    const taken = blocked.length === 0 && actors.length === 1 && actors[0].role === flagRole;
    return {
      ok: true,
      resolution: {
        ...primary,
        tier: signedOut ? "case_unauthenticated" : "case_actor_lead",
        actors,
        blocked,
        role_flag_ignored: flagRole !== undefined && !taken,
      },
    };
  }

  // Tier 2: `--role <name>`, for a Case that names no Role itself.
  if (flagRole !== undefined) return oneActor("role", flagRole, roleNotes.get(flagRole) ?? null, "flag_role");

  // A Role the Case only mentions: then its `verifies` Rules.
  if (prose) {
    const proseMatches = matchWholeTokenRoles(prose, roleList);
    if (proseMatches.length === 1) {
      const role = proseMatches[0];
      return oneActor("role", role, roleNotes.get(role) ?? null, "case_prose");
    }
    if (proseMatches.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          candidates: proseMatches,
          hint: `Case prose mentions multiple Roles (${proseMatches.join(", ")}). Pass \`--role <name>\` or open with \`As <Role>, \`.`,
        },
      };
    }
  }

  // `verifies` Rules only when Case prose had no match.
  const ruleCorpus = (input.verifiesRules ?? [])
    .flatMap((rule) => [rule.title ?? "", rule.statement ?? "", rule.elaboration ?? ""])
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");
  if (ruleCorpus) {
    const ruleMatches = matchWholeTokenRoles(ruleCorpus, roleList);
    if (ruleMatches.length === 1) {
      const role = ruleMatches[0];
      return oneActor("role", role, roleNotes.get(role) ?? null, "rule_prose");
    }
    if (ruleMatches.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          candidates: ruleMatches,
          hint: `Verified Rules mention multiple Roles (${ruleMatches.join(", ")}). Pass \`--role <name>\` or name the Role in Case prose.`,
        },
      };
    }
  }

  // Tier 3: `--default-role <name>`, `--unauthenticated`, or single role-less default note.
  if (input.defaultRole !== undefined) {
    const requested = input.defaultRole.trim();
    const matched = lookupRoleCandidate(requested, roleNotes, lowerMap);
    if (matched.length === 1) {
      const role = matched[0];
      return oneActor("role", role, roleNotes.get(role) ?? null, "flag_default_role");
    }
    if (matched.length > 1) {
      return {
        ok: false,
        refusal: {
          code: "role_ambiguous",
          role: requested,
          candidates: matched,
          hint: `Multiple Access notes on ${normalizedOrigin ?? input.targetOrigin} match \`--default-role ${requested}\`: ${matched.join(", ")}.`,
        },
      };
    }
    return {
      ok: false,
      refusal: {
        code: "role_unknown",
        role: requested,
        target_origin: normalizedOrigin ?? input.targetOrigin,
        available_roles: roleList,
        hint: `Default Role \`${requested}\` has no Access note covering ${normalizedOrigin ?? input.targetOrigin}.`,
      },
    };
  }

  if (input.unauthenticated === true) {
    const unauthNote = findUnauthenticatedNote(targetNotes);
    return oneActor("unauthenticated", roleOf(unauthNote), unauthNote, "flag_unauthenticated");
  }

  if (roleLessNotes.length === 1) {
    return oneActor("default_note", null, roleLessNotes[0], "default_note");
  }

  return {
    ok: false,
    refusal: {
      code: "role_required",
      target_origin: normalizedOrigin ?? input.targetOrigin,
      available_roles: roleList,
      hint: roleLessNotes.length > 1
        ? `Multiple role-less Access notes cover ${normalizedOrigin ?? input.targetOrigin}; pass \`--role <name>\`, \`--default-role <name>\`, or \`--unauthenticated\`.`
        : `Could not resolve a Role for ${normalizedOrigin ?? input.targetOrigin}; pass \`--role <name>\`, \`--default-role <name>\`, or \`--unauthenticated\`.`,
    },
  };
}
