// @ts-check
// The shared test-code edit guards: the one place `/qa-codefix` and `/qa-codegen` ask whether an
// edited test tree is still the tree they are allowed to ship. A caller hands the pinned and edited
// content of every path it touched; the guards answer with refusal facts, never with a repaired
// tree.
//
// Three guards:
//   scope      every path is under `module_paths` (minus `.qa/`) and outside the deny list
//              (universal VCS/knowledge/env/auth/snapshot/image rules and non-adapter build
//              files, plus stack- and runner-owned protected files from `stacks/descriptors.mjs`
//              and `runners/descriptors.mjs`), and its realpath does not escape that scope
//              through a symlink;
//   identity   every test function a file held still holds its `(file, class, name)`, its
//              `automationKeys`, `trackerKeys`, `keyPrefixes` and `parameterised` flag, read
//              through the code index (lib/code-index.mjs). One allowance: `firstKeys`, the first
//              Automation key of a test that has none, which only `adopt write` asks for. Nor may an
//              edit disable a test the file already held, itself or through a class around it;
//   keys       in place of identity on an agent-assisted stack (ADR-0089), where no adapter reads a
//              test: every Automation key an edited file held is still in it, and none is now in one
//              place more. What else an edit did to a test is not seen.
//
// The guard module never names a supported stack's or runner's files or declaration syntax:
// those live in `stacks/descriptors.mjs` and `runners/descriptors.mjs`, while universal and
// cross-ecosystem repository policy lives here.
import { isUtf8 } from "node:buffer";
import { readFileSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { indexSource } from "./code-index.mjs";
import { isContained, isSafeRelativePath, resolveRealPath, within } from "./paths.mjs";
import { RUNNER_PROTECTED_FILES } from "./runners/descriptors.mjs";
import { STACK_PROTECTED_FILES } from "./stacks/descriptors.mjs";

/**
 * @import { KeyPatterns } from "./code-index.mjs"
 * @import { FoundKey, KeyReader } from "./key-search.mjs"
 * @import { StackAdapter } from "./stack.mjs"
 * @import { RefusalFact } from "./refusal.mjs"
 */

/**
 * One path an edit touched: its content at the Run's pinned commit (`null` when it is new) and now
 * (`null` when the edit deletes it).
 * @typedef {{
 *   path: string,
 *   before: string | null,
 *   after: string | null,
 * }} GuardEdit
 */

/**
 * The one identity change a caller may ask for: the first Automation key of an existing test that
 * has none, added to exactly this test.
 * @typedef {{ path: string, class: string, name: string, key: string }} FirstKey
 */

/**
 * The test code's Automation keys as text, for a stack no adapter reads: how to read a text's keys,
 * and every key the test files hold now.
 * @typedef {{ read: KeyReader, found: readonly FoundKey[] }} TextKeys
 */

/**
 * What a guard call is given: the repository, the project's module paths and code-index pattern,
 * the stack adapter (or, on an agent-assisted stack, `textKeys`), and the touched paths.
 * @typedef {{
 *   repo: string,
 *   modulePaths: readonly string[],
 *   annotationMap?: Record<string, readonly string[]> | null,
 *   adapter: StackAdapter | null,
 *   patterns: KeyPatterns,
 *   edits: readonly GuardEdit[],
 *   firstKeys?: readonly FirstKey[],
 *   textKeys?: TextKeys | null,
 * }} GuardInput
 */

/**
 * A refused edit, as the caller's adapter turns it into its own refusal.
 * @typedef {RefusalFact & {
 *   path?: string,
 *   outside?: string,
 *   via?: string,
 *   detail?: string,
 *   kind?: string,
 *   denied?: string,
 *   fn?: string,
 *   class?: string,
 *   what?: string,
 *   key?: string,
 * }} GuardRefusal
 */

/**
 * @typedef {{
 *   ok: boolean,
 *   refusals: GuardRefusal[],
 *   files: string[],
 * }} GuardResult
 */

// Directories no edit may enter, wherever they sit under a module path.
const DENY_DIRS = new Set([".git", ".qa", ".auth", "__snapshots__", "snapshots", "snapshot"]);

// Non-adapter build systems and unrelated app-framework manifests.
const UNIVERSAL_DENY_NAMES = ["build.xml", "ivy.xml", "build.sbt", "angular.json"];

// Universal environment, auth, unrelated test/app config, snapshot, and image patterns.
const UNIVERSAL_DENY_BASENAMES = [
  /^\.env.*/,
  /auth.*\.json$/,
  /^\.mocharc.*/,
  /^(?:vitest|jest|cypress|karma|ava|mocha|next|nuxt|svelte)\.config\.[^.]+$/,
  /\.snap$/,
  /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|tiff?|avif)$/,
];

// Compose universal policy with all registered stack and runner protected files.
const PROTECTED_FILES = [...STACK_PROTECTED_FILES, ...RUNNER_PROTECTED_FILES];
const DENY_NAMES = new Set([
  ...UNIVERSAL_DENY_NAMES,
  ...PROTECTED_FILES.flatMap((entry) => entry.names).map((name) => name.toLowerCase()),
]);
const DENY_BASENAMES = [
  ...UNIVERSAL_DENY_BASENAMES,
  ...PROTECTED_FILES.flatMap((entry) => entry.basenames),
];

/**
 * The scope guard: each touched path under `modulePaths` minus `.qa/`, outside the deny list, and
 * resolving (through any symlink) inside that scope.
 * @param {{ repo: string, modulePaths: readonly string[], edits: readonly GuardEdit[] }} input
 * @returns {GuardRefusal[]}
 */
export function scopeRefusals({ repo, modulePaths, edits }) {
  const roots = modulePaths.map(normalizePath).filter((p) => p !== null);
  /** @type {GuardRefusal[]} */
  const refusals = [];
  for (const edit of edits) {
    const path = normalizePath(edit.path);
    if (path === null || !roots.some((root) => within(path, root))) {
      refusals.push({ code: "out_of_scope", path: String(edit.path), outside: "module_paths" });
      continue;
    }
    const real = resolveRealPath(repo, path);
    if ("error" in real) {
      refusals.push({ code: "realpath_escape", path, detail: real.error });
      continue;
    }
    const repoReal = realpathSync(repo);
    const insideRepo = isContained(repoReal, real.real);
    const rootReals = roots.flatMap((root) => {
      const resolved = resolveRealPath(repo, root);
      return "error" in resolved ? [] : [resolved.real];
    });
    if (!insideRepo || !rootReals.some((root) => isContained(root, real.real))) {
      refusals.push({ code: "realpath_escape", path, outside: "module_paths", via: "symlink" });
      continue;
    }
    const realRel = relative(repoReal, real.real).split(sep).join("/");
    const denied = denyReason(path) ?? (realRel ? denyReason(realRel) : null);
    if (denied) refusals.push({ code: "denied_path", path, ...denied });
  }
  return refusals;
}

/**
 * The identity guard: each test function that existed still exists with the same keys, Key
 * prefixes, enclosing package and class tracker keys, with no duplicate `(class,
 * name)` collisions. New functions are allowed (code gen adds them). A test named in `firstKeys`
 * must have had no Automation key and must now carry exactly the key named there. A test that ran and
 * is now disabled is `test_disabled`, keyed or not; one that was already disabled may stay so. The same
 * holds for one that now hides a failure in another way (`test_expects_failure`, `test_focused`), which
 * a new test may not do either.
 * @param {{
 *   annotationMap?: Record<string, readonly string[]> | null,
 *   adapter: StackAdapter | null,
 *   patterns: KeyPatterns,
 *   edits: readonly GuardEdit[],
 *   firstKeys?: readonly FirstKey[],
 * }} input
 * @returns {GuardRefusal[]}
 */
export function identityRefusals({ annotationMap, adapter, patterns, edits, firstKeys = [] }) {
  if (!adapter) return [];
  /** @type {GuardRefusal[]} */
  const refusals = [];
  /** @param {readonly import("./code-index.mjs").IndexedFunction[]} list */
  const groupByKey = (list) => {
    /** @type {Map<string, import("./code-index.mjs").IndexedFunction[]>} */
    const groups = new Map();
    for (const f of list) {
      const key = `${f.class}\0${f.name}`;
      const entries = groups.get(key);
      if (entries) entries.push(f);
      else groups.set(key, [f]);
    }
    return groups;
  };
  for (const edit of edits) {
    const before = indexSource(edit.before ?? "", edit.path, annotationMap, adapter, patterns);
    const after = indexSource(edit.after ?? "", edit.path, annotationMap, adapter, patterns);
    if (before.functions.length > 0 && before.package !== after.package) {
      refusals.push({ code: "identity_changed", path: edit.path, fn: edit.path, what: "package" });
    }
    const afterClasses = new Map(after.classes.map((c) => [c.path, c]));
    for (const wasClass of before.classes) {
      const isClass = afterClasses.get(wasClass.path);
      if ((wasClass.trackerKeys.length > 0 && (!isClass || !sameKeys(wasClass.trackerKeys, isClass.trackerKeys)))
        || (isClass && wasClass.trackerKeys.length === 0 && isClass.trackerKeys.length > 0)) {
        refusals.push({ code: "identity_changed", path: edit.path, fn: wasClass.path, what: "trackerKeys" });
      }
    }
    const beforeGroups = groupByKey(before.functions);
    const afterGroups = groupByKey(after.functions);
    /** @type {Set<string>} */
    const seenDuplicates = new Set();
    for (const was of before.functions) {
      const key = `${was.class}\0${was.name}`;
      const isList = afterGroups.get(key) ?? [];
      if (isList.length === 0) {
        refusals.push({ code: "identity_changed", path: edit.path, fn: was.name, what: "name" });
        continue;
      }
      if (isList.length > 1) {
        if (!seenDuplicates.has(key)) {
          seenDuplicates.add(key);
          refusals.push({ code: "identity_changed", path: edit.path, fn: was.name, what: "duplicate" });
        }
        continue;
      }
      const is = isList[0];
      if (is.disabled && !was.disabled) refusals.push({ code: "test_disabled", path: edit.path, fn: was.name, ...(was.class && { class: was.class }) });
      refusals.push(...hiding(edit.path, is, was.hides));
      const first = firstKeys.find((k) => k.path === edit.path && k.class === was.class && k.name === was.name);
      const allowed = first !== undefined && was.automationKeys.length === 0 ? [{ key: first.key }] : [];
      // Where one carrier holds both kinds of key, the new Automation key is read as a tracker key too.
      const trackerAllowed = allowed.filter((k) => is.trackerKeys.some((t) => t.key === k.key));
      for (const [field, added] of /** @type {const} */ ([["automationKeys", allowed], ["trackerKeys", trackerAllowed]])) {
        if (!sameKeys([...was[field], ...added], is[field])) refusals.push({ code: "identity_changed", path: edit.path, fn: was.name, what: field });
      }
      if (was.parameterised !== is.parameterised) refusals.push({ code: "identity_changed", path: edit.path, fn: was.name, what: "parameterised" });
      if (!sameList(prefixesOf(before, was), prefixesOf(after, is))) refusals.push({ code: "identity_changed", path: edit.path, fn: was.name, what: "keyPrefixes" });
    }
    for (const [key, isList] of afterGroups) {
      if (isList.length > 1 && !beforeGroups.has(key) && !seenDuplicates.has(key)) {
        seenDuplicates.add(key);
        refusals.push({ code: "identity_changed", path: edit.path, fn: isList[0].name, what: "duplicate" });
      }
      if (!beforeGroups.has(key)) for (const added of isList) refusals.push(...hiding(edit.path, added));
    }
  }
  return refusals;
}

/**
 * A refusal for each way a test hides a failure that it didn't have `before`.
 * @param {string} path
 * @param {import("./code-index.mjs").IndexedFunction} fn
 * @param {readonly import("./code-index.mjs").Hiding[]} [before]
 * @returns {GuardRefusal[]}
 */
const hiding = (path, fn, before = []) => fn.hides.filter((how) => !before.includes(how))
  .map((how) => ({ code: `test_${how}`, path, fn: fn.name, ...(fn.class && { class: fn.class }) }));

/**
 * How many lines hold each key.
 * @param {readonly { key: string }[]} keys
 * @returns {Map<string, number>}
 */
function countKeys(keys) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const { key } of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/**
 * The key guard: each Automation key an edited file held is still in that file, and no key ends up
 * in more places than before unless it is new and in one place only. A file that isn't UTF-8 text is
 * refused, because it could be neither edited nor restored without changing other bytes in it.
 * @param {{ repo: string, edits: readonly GuardEdit[], textKeys: TextKeys }} input
 * @returns {GuardRefusal[]}
 */
export function keyRefusals({ repo, edits: given, textKeys }) {
  const edits = given.map((edit) => ({ ...edit, path: normalizePath(edit.path) ?? edit.path }));
  const edited = new Set(edits.map((edit) => edit.path));
  const before = countKeys(textKeys.found.filter((f) => !edited.has(f.file)));
  const after = new Map(before);
  /** @type {GuardRefusal[]} */
  const refusals = [];
  /** @type {Map<string, string>} */
  const gainedIn = new Map();
  for (const edit of edits) {
    if (!isUtf8File(join(repo, edit.path))) refusals.push({ code: "not_utf8", path: edit.path });
    const was = countKeys(textKeys.read(edit.before ?? ""));
    const is = countKeys(textKeys.read(edit.after ?? ""));
    for (const [key, count] of was) {
      before.set(key, (before.get(key) ?? 0) + count);
      if (!is.has(key)) refusals.push({ code: "key_removed", path: edit.path, key });
    }
    for (const [key, count] of is) {
      after.set(key, (after.get(key) ?? 0) + count);
      if (count > (was.get(key) ?? 0)) gainedIn.set(key, edit.path);
    }
  }
  for (const [key, path] of gainedIn) {
    const places = after.get(key) ?? 0;
    if (places > 1 && places > (before.get(key) ?? 0)) refusals.push({ code: "key_duplicated", path, key });
  }
  return refusals;
}

/**
 * Whether the file at `path` holds valid UTF-8. A file that isn't there yet does.
 * @param {string} path
 * @returns {boolean}
 */
function isUtf8File(path) {
  try {
    return isUtf8(readFileSync(path));
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT";
  }
}

/**
 * Every guard, over the touched paths: scope, then identity, or keys where no adapter reads the stack.
 * @param {GuardInput} input
 * @returns {GuardResult}
 */
export function checkEdits(input) {
  const scope = scopeRefusals(input);
  /** @type {Set<string>} */
  const refusedAt = new Set(scope.flatMap((r) => (r.path === undefined ? [] : [r.path])));
  const usable = input.edits.filter((edit) => !refusedAt.has(edit.path));
  /** @type {GuardRefusal[]} */
  const refusals = [...scope];
  if (input.adapter) refusals.push(...identityRefusals({ ...input, edits: usable }));
  else if (input.textKeys) refusals.push(...keyRefusals({ repo: input.repo, edits: usable, textKeys: input.textKeys }));
  else if (usable.length) refusals.push({ code: "no_adapter" });
  return { ok: refusals.length === 0, refusals, files: usable.map((edit) => edit.path) };
}

// A repository-relative POSIX path, or null when it is absolute or climbs out of the repository.
/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizePath(value) {
  if (!isSafeRelativePath(String(value))) return null;
  const path = posix.normalize(String(value).replace(/\\/g, "/")).replace(/\/+$/, "");
  // `isSafeRelativePath` already refused every `..` segment and absolute or drive path.
  if (!path || path === ".") return null;
  return path;
}

/**
 * The deny-list match for a repo-relative path, or null.
 * @param {string} path
 * @returns {{ kind: "directory" | "file" | "pattern", denied: string } | null}
 */
export function denyReason(path) {
  const parts = path.split("/");
  const name = /** @type {string} */ (parts.pop()).toLowerCase();
  for (const part of parts) {
    const dir = part.toLowerCase();
    if (DENY_DIRS.has(dir)) return { kind: "directory", denied: part };
  }
  if (DENY_DIRS.has(name)) return { kind: "directory", denied: name };
  if (DENY_NAMES.has(name) || name.endsWith(".lock")) return { kind: "file", denied: name };
  for (const pattern of DENY_BASENAMES) if (pattern.test(name)) return { kind: "pattern", denied: name };
  return null;
}

/**
 * The keys of an index entry, deduplicated and sorted, so line moves never change an identity.
 * @param {{ key: string }[]} keys
 * @returns {string[]}
 */
const keyNames = (keys) => [...new Set(keys.map((k) => k.key))].sort();

/**
 * @param {{ key: string }[]} a
 * @param {{ key: string }[]} b
 * @returns {boolean}
 */
const sameKeys = (a, b) => sameList(keyNames(a), keyNames(b));

/**
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {boolean}
 */
const sameList = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * The Key prefixes a test function inherits: those of its enclosing classes, else its file's
 * header (the adapter's fallback for a test no class gives a prefix).
 * @param {{ header: { keyPrefixes: { key: string }[] } | null }} index
 * @param {{ classes: { keyPrefixes: { key: string }[] }[] }} fn
 * @returns {string[]}
 */
function prefixesOf(index, fn) {
  const fromClasses = fn.classes.flatMap((c) => c.keyPrefixes.map((k) => k.key));
  const source = fromClasses.length ? fromClasses : (index.header?.keyPrefixes ?? []).map((k) => k.key);
  return [...new Set(source)].sort();
}
