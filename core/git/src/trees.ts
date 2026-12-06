// Tree helpers over the object store: path lookup, recursive update, diff.

import { EMPTY_TREE } from "./bytes.ts";
import { GitEngineError } from "./errors.ts";
import { type ObjectStore, type TreeEntry, typeForMode } from "./store.ts";

export interface EntryValue {
  mode: string;
  oid: string;
}

/** Validates a repository-relative file path ("a/b.txt"). */
export function checkPath(path: string): string[] {
  if (typeof path !== "string" || path.length === 0) throw new GitEngineError("INVALID_ARGUMENT", "path must be a non-empty string");
  if (path.includes("\0")) throw new GitEngineError("INVALID_ARGUMENT", `path contains NUL: ${JSON.stringify(path)}`);
  const parts = path.split("/");
  for (const p of parts) {
    if (p === "" || p === "." || p === ".." || p.toLowerCase() === ".git") {
      throw new GitEngineError("INVALID_ARGUMENT", `invalid path ${JSON.stringify(path)} (empty, '.', '..' or '.git' component)`);
    }
  }
  return parts;
}

export async function treeMap(store: ObjectStore, tree: string | null): Promise<Map<string, TreeEntry>> {
  const m = new Map<string, TreeEntry>();
  if (!tree || tree === EMPTY_TREE) return m;
  for (const e of await store.readTree(tree)) m.set(e.path, e);
  return m;
}

/** The entry at `path` inside `tree`, or null. */
export async function getEntry(store: ObjectStore, tree: string, path: string): Promise<TreeEntry | null> {
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  let cur = tree;
  for (let i = 0; i < parts.length; i++) {
    const entries = await store.readTree(cur);
    const e = findEntry(entries, parts[i]);
    if (!e) return null;
    if (i === parts.length - 1) return e;
    if (e.type !== "tree") return null;
    cur = e.oid;
  }
  return null;
}

function findEntry(entries: TreeEntry[], name: string): TreeEntry | undefined {
  // entries are sorted by name (isomorphic-git order); binary search for large trees
  if (entries.length < 16) return entries.find((e) => e.path === name);
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = entries[mid].path;
    if (p === name) return entries[mid];
    if (p < name) lo = mid + 1;
    else hi = mid - 1;
  }
  return entries.find((e) => e.path === name); // fallback for non-ASCII orderings
}

interface Edit {
  parts: string[];
  value: EntryValue | null;
}

/**
 * Applies edits (path -> entry, or null to delete a file or a whole directory) to `base`.
 * Returns the new tree oid (EMPTY_TREE if nothing is left). Unchanged subtrees are reused.
 */
export async function updateTree(store: ObjectStore, base: string | null, edits: Map<string, EntryValue | null>): Promise<string> {
  const list: Edit[] = [];
  for (const [path, value] of edits) list.push({ parts: checkPath(path), value });
  const r = await updateLevel(store, base && base !== EMPTY_TREE ? base : null, list, "");
  return r ?? EMPTY_TREE;
}

async function updateLevel(store: ObjectStore, tree: string | null, edits: Edit[], prefix: string): Promise<string | null> {
  const entries = await treeMap(store, tree);
  let changed = false;
  const sub = new Map<string, Edit[]>();
  const direct = new Map<string, EntryValue | null>();
  for (const ed of edits) {
    const name = ed.parts[0];
    if (ed.parts.length === 1) direct.set(name, ed.value);
    else {
      let l = sub.get(name);
      if (!l) sub.set(name, (l = []));
      l.push({ parts: ed.parts.slice(1), value: ed.value });
    }
  }
  for (const [name, value] of direct) {
    const subEdits = sub.get(name);
    if (value && subEdits && subEdits.some((s) => s.value)) {
      throw new GitEngineError("INVALID_ARGUMENT", `conflicting edits: ${prefix + name} is set as a file and also has paths below it`);
    }
    const cur = entries.get(name);
    if (value === null) {
      // deleting "a" while also setting "a/x" means: replace "a" with a directory holding only the sets
      if (cur && !(subEdits && subEdits.some((s) => s.value))) {
        entries.delete(name);
        changed = true;
      }
      continue;
    }
    if (!cur || cur.mode !== value.mode || cur.oid !== value.oid) {
      entries.set(name, { mode: value.mode, path: name, oid: value.oid, type: typeForMode(value.mode) });
      changed = true;
    }
  }
  for (const [name, subEdits] of sub) {
    const directValue = direct.get(name);
    const cur = entries.get(name);
    const hasSets = subEdits.some((s) => s.value !== null);
    if (directValue === null) {
      // delete the path itself, then apply any sets below it on an empty directory
      if (!hasSets) continue;
    }
    const curTree = cur && cur.type === "tree" && directValue !== null ? cur.oid : null;
    if (!curTree && !hasSets) continue; // deleting below a file or a missing directory: no-op
    const newSub = await updateLevel(store, curTree, subEdits, prefix + name + "/");
    if (newSub === null) {
      if (cur) {
        entries.delete(name);
        changed = true;
      }
    } else if (!cur || cur.oid !== newSub || cur.type !== "tree") {
      entries.set(name, { mode: "040000", path: name, oid: newSub, type: "tree" });
      changed = true;
    }
  }
  if (!changed) return tree;
  if (entries.size === 0) return null;
  return store.writeTree([...entries.values()]);
}

export type ChangeStatus = "added" | "modified" | "deleted";

/** Files that differ between two trees (recursive; identical subtrees are skipped). */
export async function diffTrees(store: ObjectStore, a: string | null, b: string | null): Promise<{ path: string; status: ChangeStatus }[]> {
  const out: { path: string; status: ChangeStatus }[] = [];
  await diffLevel(store, a, b, "", out);
  out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return out;
}

async function diffLevel(store: ObjectStore, a: string | null, b: string | null, prefix: string, out: { path: string; status: ChangeStatus }[]): Promise<void> {
  if (a === b) return;
  const A = await treeMap(store, a);
  const B = await treeMap(store, b);
  const names = new Set([...A.keys(), ...B.keys()]);
  for (const name of names) {
    const x = A.get(name);
    const y = B.get(name);
    if (x && y && x.oid === y.oid && x.mode === y.mode) continue;
    const path = prefix + name;
    const xt = x?.type === "tree";
    const yt = y?.type === "tree";
    if (xt && yt) await diffLevel(store, x!.oid, y!.oid, path + "/", out);
    else if (xt) {
      await diffLevel(store, x!.oid, null, path + "/", out);
      if (y) out.push({ path, status: "added" });
    } else if (yt) {
      if (x) out.push({ path, status: "deleted" });
      await diffLevel(store, null, y!.oid, path + "/", out);
    } else if (x && y) out.push({ path, status: "modified" });
    else if (x) out.push({ path, status: "deleted" });
    else out.push({ path, status: "added" });
  }
}

/** Calls `fn` for every non-tree entry under `tree` (depth-first, sorted). `prune(dir)` skips directories. */
export async function walkFiles(
  store: ObjectStore,
  tree: string,
  fn: (path: string, e: TreeEntry) => void | Promise<void>,
  prune?: (dir: string) => boolean,
  prefix = "",
): Promise<void> {
  for (const e of await store.readTree(tree)) {
    const path = prefix + e.path;
    if (e.type === "tree") {
      if (prune && prune(path + "/")) continue;
      await walkFiles(store, e.oid, fn, prune, path + "/");
    } else await fn(path, e);
  }
}
