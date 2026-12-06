// 3-way tree merge (the core of merge, cherry-pick and revert).
//
// Tree level: like git's merge-ort without rename detection. Identical subtrees are never
// descended into; a side that did not change an entry takes the other side's entry wholesale.
// File level: text files changed on both sides are merged line by line with node-diff3
// (identical changes on both sides are not conflicts; overlapping or touching changes are).
// Binary files (NUL in the first 8000 bytes), symlinks and submodules changed differently on
// both sides are content conflicts.

import { diff3Merge } from "node-diff3";
import { EMPTY_TREE, isBinary } from "./bytes.ts";
import type { ObjectStore, TreeEntry } from "./store.ts";
import { treeMap } from "./trees.ts";
import { splitLinesLatin1 } from "./xdiff.ts";

export type ConflictKind = "content" | "add-add" | "modify-delete" | "type";
export interface Conflict {
  path: string;
  kind: ConflictKind;
}

type Entry = Pick<TreeEntry, "mode" | "oid" | "type">;

const same = (a: Entry | undefined, b: Entry | undefined) => (a === undefined ? b === undefined : b !== undefined && a.oid === b.oid && a.mode === b.mode);

/** S_IFMT class of a mode: regular files share one class regardless of the exec bit. */
const fileKind = (mode: string) => (mode === "100644" || mode === "100755" ? "file" : mode === "120000" ? "symlink" : mode === "160000" ? "gitlink" : "tree");

// ---- exclusion: THEIRS contributes no change under the excluded prefixes ----

function matchesFile(path: string, prefixes: string[]): boolean {
  return prefixes.some((p) => path.startsWith(p));
}
function dirFully(dir: string, prefixes: string[]): boolean {
  return prefixes.some((p) => (dir + "/").startsWith(p));
}
function dirPartially(dir: string, prefixes: string[]): boolean {
  return prefixes.some((p) => p.startsWith(dir + "/"));
}

/**
 * Returns `theirs` with every path under an excluded prefix replaced by base's version
 * (or removed when base has none). Only directories on the way to an excluded prefix are rewritten.
 */
export async function applyExclusion(store: ObjectStore, theirs: string | null, base: string | null, prefixes: string[], prefix = ""): Promise<string | null> {
  if (!prefixes.length) return theirs;
  const T = await treeMap(store, theirs);
  const B = await treeMap(store, base);
  let changed = false;
  const out = new Map(T);
  for (const name of new Set([...T.keys(), ...B.keys()])) {
    const te = T.get(name);
    const be = B.get(name);
    const path = prefix + name;
    const treeLike = te ? te.type === "tree" : be?.type === "tree";
    let replaceWithBase = false;
    if (treeLike) {
      if (dirFully(path, prefixes)) replaceWithBase = true;
      else if (dirPartially(path, prefixes)) {
        const sub = await applyExclusion(store, te?.type === "tree" ? te.oid : null, be?.type === "tree" ? be.oid : null, prefixes, path + "/");
        const cur = te?.type === "tree" ? te.oid : null;
        if (sub !== cur) {
          changed = true;
          if (sub === null) out.delete(name);
          else out.set(name, { mode: "040000", path: name, oid: sub, type: "tree" });
        }
        continue;
      }
    } else if (matchesFile(path, prefixes)) replaceWithBase = true;
    if (replaceWithBase && !same(te, be)) {
      changed = true;
      if (be) out.set(name, be);
      else out.delete(name);
    }
  }
  if (!changed) return theirs;
  if (out.size === 0) return null;
  return store.writeTree([...out.values()]);
}

// ---- merge ----

export interface TreeMergeResult {
  tree: string; // EMPTY_TREE when nothing is left
  conflicts: Conflict[];
}

export async function mergeTrees(store: ObjectStore, base: string | null, ours: string | null, theirs: string | null, exclude: string[] = []): Promise<TreeMergeResult> {
  const norm = (t: string | null) => (t === EMPTY_TREE ? null : t);
  const b = norm(base);
  const o = norm(ours);
  const t = norm(await applyExclusion(store, norm(theirs), b, exclude));
  const conflicts: Conflict[] = [];
  const tree = await mergeDir(store, b, o, t, "", conflicts);
  conflicts.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return { tree: tree ?? EMPTY_TREE, conflicts };
}

async function mergeDir(store: ObjectStore, b: string | null, o: string | null, t: string | null, prefix: string, conflicts: Conflict[]): Promise<string | null> {
  if (o === t) return o;
  if (b === o) return t;
  if (b === t) return o;
  const B = await treeMap(store, b);
  const O = await treeMap(store, o);
  const T = await treeMap(store, t);
  const out: TreeEntry[] = [];
  for (const name of new Set([...B.keys(), ...O.keys(), ...T.keys()])) {
    const r = await mergeEntry(store, B.get(name), O.get(name), T.get(name), prefix + name, conflicts);
    if (r) out.push({ mode: r.mode, path: name, oid: r.oid, type: r.type });
  }
  if (out.length === 0) return null;
  if (sameEntries(out, O)) return o;
  if (sameEntries(out, T)) return t;
  return store.writeTree(out);
}

function sameEntries(out: TreeEntry[], m: Map<string, TreeEntry>): boolean {
  if (out.length !== m.size) return false;
  for (const e of out) {
    const x = m.get(e.path);
    if (!x || x.oid !== e.oid || x.mode !== e.mode) return false;
  }
  return true;
}

async function mergeEntry(
  store: ObjectStore,
  be: Entry | undefined,
  oe: Entry | undefined,
  te: Entry | undefined,
  path: string,
  conflicts: Conflict[],
): Promise<Entry | undefined> {
  if (same(oe, te)) return oe;
  if (same(be, oe)) return te;
  if (same(be, te)) return oe;

  const bt = be?.type === "tree";
  const ot = oe?.type === "tree";
  const tt = te?.type === "tree";

  if (ot && tt) {
    const sub = await mergeDir(store, bt ? be!.oid : null, oe!.oid, te!.oid, path + "/", conflicts);
    return sub ? { mode: "040000", oid: sub, type: "tree" } : undefined;
  }
  if (ot || tt) {
    if (bt && (!oe || !te)) {
      // one side deleted the directory, the other changed something inside it
      const sub = await mergeDir(store, be!.oid, ot ? oe!.oid : null, tt ? te!.oid : null, path + "/", conflicts);
      return sub ? { mode: "040000", oid: sub, type: "tree" } : undefined;
    }
    conflicts.push({ path, kind: "type" }); // file/directory conflict
    return oe;
  }

  // both entries are non-trees (or absent), changed differently
  if (!be) {
    conflicts.push({ path, kind: "add-add" });
    return oe;
  }
  if (!oe || !te) {
    conflicts.push({ path, kind: "modify-delete" });
    return oe ?? te;
  }
  if (bt) {
    // base was a directory, both sides replaced it with (different) files
    conflicts.push({ path, kind: "add-add" });
    return oe;
  }
  if (fileKind(oe.mode) !== fileKind(te.mode)) {
    conflicts.push({ path, kind: "type" });
    return oe;
  }
  // mode: take the side that changed it
  let mode: string | null;
  if (oe.mode === be.mode) mode = te.mode;
  else if (te.mode === be.mode || te.mode === oe.mode) mode = oe.mode;
  else mode = null;

  let oid: string | null;
  if (oe.oid === te.oid || te.oid === be.oid) oid = oe.oid;
  else if (oe.oid === be.oid) oid = te.oid;
  else if (fileKind(oe.mode) !== "file") oid = null; // symlink or submodule changed on both sides
  else oid = await mergeBlobs(store, be.oid, oe.oid, te.oid);

  if (oid === null || mode === null) {
    conflicts.push({ path, kind: "content" });
    return oe;
  }
  return { mode, oid, type: "blob" };
}

const latin1Bytes = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

/** Line-level 3-way merge; returns the merged blob oid, or null on conflict or binary content. */
export async function mergeBlobs(store: ObjectStore, base: string, ours: string, theirs: string): Promise<string | null> {
  const [b, o, t] = await Promise.all([store.readBlob(base), store.readBlob(ours), store.readBlob(theirs)]);
  if (isBinary(b) || isBinary(o) || isBinary(t)) return null;
  const merged = mergeText(splitLinesLatin1(b), splitLinesLatin1(o), splitLinesLatin1(t));
  if (merged === null) return null;
  return store.writeBlob(latin1Bytes(merged.join("")));
}

/** diff3 over line arrays: null on conflict. */
export function mergeText(base: string[], ours: string[], theirs: string[]): string[] | null {
  const regions = diff3Merge(ours, base, theirs, { excludeFalseConflicts: true });
  const out: string[] = [];
  for (const r of regions) {
    if ("conflict" in r && r.conflict) return null;
    if ("ok" in r && r.ok) for (const l of r.ok) out.push(l);
  }
  return out;
}
