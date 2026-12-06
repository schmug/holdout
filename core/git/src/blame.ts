// First-parent blame, matching `git blame --first-parent` attribution:
// walk the first-parent chain; at each step diff the parent's version of the file against the
// current one with the git-compatible diff; lines changed or added by a commit are blamed on it,
// unchanged lines pass to the parent. Lines still pending at a root commit, at a commit whose
// parent lacks the file, or at a shallow boundary are blamed on that commit.
// Not followed (unlike git): whole-file renames.

import { fromUtf8 } from "./bytes.ts";
import { GitEngineError } from "./errors.ts";
import type { ObjectStore } from "./store.ts";
import { getEntry } from "./trees.ts";
import { countLines, mapLines } from "./xdiff.ts";

export interface BlameLine {
  line: number;
  text: string;
  commit: string;
}

function lineTexts(b: Uint8Array): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 10) {
      out.push(fromUtf8(b.subarray(start, i)));
      start = i + 1;
    }
  }
  if (start < b.length) out.push(fromUtf8(b.subarray(start)));
  return out;
}

export async function blameFile(store: ObjectStore, commitOid: string, path: string): Promise<BlameLine[]> {
  let commit = await store.readCommit(commitOid);
  const entry = await getEntry(store, commit.tree, path);
  if (!entry || entry.type !== "blob") throw new GitEngineError("NOT_FOUND", `${path} is not a file in ${commitOid}`);
  const bytes = await store.readBlob(entry.oid);
  const n = countLines(bytes);
  const owner: string[] = new Array(n);
  let pendCur = Int32Array.from({ length: n }, (_, i) => i);
  let pendOrig = Int32Array.from({ length: n }, (_, i) => i);
  let curBlob = entry.oid;
  let curBytes = bytes;
  while (pendCur.length) {
    const parentOid = commit.parents[0];
    if (!parentOid || !store.has(parentOid)) break;
    const parent = await store.readCommit(parentOid);
    if (parent.tree === commit.tree) {
      commit = parent;
      continue;
    }
    const pEntry = await getEntry(store, parent.tree, path);
    if (!pEntry || pEntry.type !== "blob") break;
    if (pEntry.oid === curBlob) {
      commit = parent;
      continue;
    }
    const pBytes = await store.readBlob(pEntry.oid);
    const map = mapLines(pBytes, curBytes);
    const nextCur: number[] = [];
    const nextOrig: number[] = [];
    for (let k = 0; k < pendCur.length; k++) {
      const m = map[pendCur[k]];
      if (m < 0) owner[pendOrig[k]] = commit.oid;
      else {
        nextCur.push(m);
        nextOrig.push(pendOrig[k]);
      }
    }
    pendCur = Int32Array.from(nextCur);
    pendOrig = Int32Array.from(nextOrig);
    commit = parent;
    curBlob = pEntry.oid;
    curBytes = pBytes;
  }
  for (let k = 0; k < pendOrig.length; k++) owner[pendOrig[k]] = commit.oid;
  const texts = lineTexts(bytes);
  return texts.map((text, i) => ({ line: i + 1, text, commit: owner[i] }));
}
