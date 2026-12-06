// Object store: isomorphic-git's object database (loose objects + packfiles) over MemFS,
// with small parsed-object caches in front. Objects are immutable, so caching by oid is safe.

import * as git from "isomorphic-git";
import { EMPTY_TREE, OID_RE } from "./bytes.ts";
import { GitEngineError } from "./errors.ts";
import { MemFS } from "./memfs.ts";

export type ObjectType = "blob" | "tree" | "commit" | "tag";

export interface TreeEntry {
  mode: string; // "100644" | "100755" | "120000" | "160000" | "040000"
  path: string; // entry name (one path component)
  oid: string;
  type: "blob" | "tree" | "commit";
}

export interface Person {
  name: string;
  email: string;
  timestamp: number;
  timezoneOffset: number;
}

export interface ParsedCommit {
  oid: string;
  tree: string;
  parents: string[];
  message: string;
  author: Person;
  committer: Person;
}

class LRU<K, V> {
  private readonly map = new Map<K, V>();
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  get(k: K): V | undefined {
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k: K, v: V): void {
    if (this.map.has(k)) this.map.delete(k);
    this.map.set(k, v);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as K);
  }
  clear(): void {
    this.map.clear();
  }
  get size(): number {
    return this.map.size;
  }
}

export const GITDIR = "/repo.git";

export function normalizeMode(mode: string | number): string {
  const m = typeof mode === "number" ? mode.toString(8) : mode;
  return m.padStart(6, "0");
}

export function typeForMode(mode: string): "blob" | "tree" | "commit" {
  return mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
}

export class ObjectStore {
  readonly fs: MemFS;
  readonly gitdir = GITDIR;
  /** isomorphic-git cache object (holds parsed pack indexes and pack bytes). */
  cache: Record<string | symbol, unknown> = {};
  private readonly known = new Set<string>();
  private readonly trees = new LRU<string, TreeEntry[]>(20000);
  private readonly commits = new LRU<string, ParsedCommit>(20000);
  private readonly types = new LRU<string, ObjectType>(50000);
  packs = 0;
  packBytes = 0;

  constructor(fs: MemFS) {
    this.fs = fs;
    fs.mkdirpSync(`${GITDIR}/objects/pack`);
    fs.mkdirpSync(`${GITDIR}/refs/heads`);
    fs.writeFileSync(`${GITDIR}/HEAD`, "ref: refs/heads/main\n");
    fs.writeFileSync(`${GITDIR}/config`, "[core]\n\trepositoryformatversion = 0\n\tbare = true\n");
  }

  /** True if the object is in this store (written locally or received in a pack). */
  has(oid: string): boolean {
    return oid === EMPTY_TREE || this.known.has(oid);
  }

  get objectCount(): number {
    return this.known.size;
  }

  /** Drops parsed-object caches and isomorphic-git's pack cache (packs are re-read lazily). */
  clearCaches(): void {
    this.trees.clear();
    this.commits.clear();
    this.types.clear();
    this.cache = {};
  }

  private missing(oid: string, err?: unknown): GitEngineError {
    return new GitEngineError("MISSING_OBJECT", `object ${oid} is not in the local store (fetch it first)`, { cause: err });
  }

  async readRaw(oid: string): Promise<{ type: ObjectType; object: Uint8Array }> {
    if (!OID_RE.test(oid)) throw new GitEngineError("INVALID_ARGUMENT", `not an object id: ${JSON.stringify(oid)}`);
    if (oid === EMPTY_TREE) return { type: "tree", object: new Uint8Array(0) };
    try {
      const r = await git.readObject({ fs: this.fs, gitdir: GITDIR, oid, format: "content", cache: this.cache });
      const type = r.type as ObjectType;
      this.types.set(oid, type);
      return { type, object: r.object as Uint8Array };
    } catch (e) {
      if ((e as { code?: string }).code === "NotFoundError") throw this.missing(oid, e);
      throw e;
    }
  }

  async typeOf(oid: string): Promise<ObjectType> {
    if (oid === EMPTY_TREE) return "tree";
    const t = this.types.get(oid) ?? (this.trees.get(oid) ? "tree" : this.commits.get(oid) ? "commit" : undefined);
    if (t) return t;
    return (await this.readRaw(oid)).type;
  }

  async readTree(oid: string): Promise<TreeEntry[]> {
    if (oid === EMPTY_TREE) return [];
    const hit = this.trees.get(oid);
    if (hit) return hit;
    let r;
    try {
      r = await git.readObject({ fs: this.fs, gitdir: GITDIR, oid, format: "parsed", cache: this.cache });
    } catch (e) {
      if ((e as { code?: string }).code === "NotFoundError") throw this.missing(oid, e);
      throw e;
    }
    if (r.type !== "tree") throw new GitEngineError("INVALID_ARGUMENT", `${oid} is a ${r.type}, expected a tree`);
    const entries = (r.object as TreeEntry[]).map((e) => ({ mode: e.mode, path: e.path, oid: e.oid, type: e.type }));
    this.trees.set(oid, entries);
    this.types.set(oid, "tree");
    return entries;
  }

  async readCommit(oid: string): Promise<ParsedCommit> {
    const hit = this.commits.get(oid);
    if (hit) return hit;
    let r;
    try {
      r = await git.readObject({ fs: this.fs, gitdir: GITDIR, oid, format: "parsed", cache: this.cache });
    } catch (e) {
      if ((e as { code?: string }).code === "NotFoundError") throw this.missing(oid, e);
      throw e;
    }
    if (r.type !== "commit") throw new GitEngineError("INVALID_ARGUMENT", `${oid} is a ${r.type}, expected a commit`);
    const c = r.object as git.CommitObject;
    const parsed: ParsedCommit = {
      oid,
      tree: c.tree,
      parents: c.parent ?? [],
      message: c.message,
      author: { ...c.author },
      committer: { ...c.committer },
    };
    this.commits.set(oid, parsed);
    this.types.set(oid, "commit");
    return parsed;
  }

  async readBlob(oid: string): Promise<Uint8Array> {
    const { type, object } = await this.readRaw(oid);
    if (type !== "blob") throw new GitEngineError("INVALID_ARGUMENT", `${oid} is a ${type}, expected a blob`);
    return object;
  }

  /** Resolves a commit (or annotated tag) or tree oid to a tree oid. */
  async treeOf(oid: string): Promise<string> {
    if (oid === EMPTY_TREE) return oid;
    let cur = oid;
    for (let i = 0; i < 10; i++) {
      const type = await this.typeOf(cur);
      if (type === "tree") return cur;
      if (type === "commit") return (await this.readCommit(cur)).tree;
      if (type === "tag") {
        const r = await git.readObject({ fs: this.fs, gitdir: GITDIR, oid: cur, format: "parsed", cache: this.cache });
        cur = (r.object as git.TagObject).object;
        continue;
      }
      throw new GitEngineError("INVALID_ARGUMENT", `${oid} is a ${type}, expected a commit or a tree`);
    }
    throw new GitEngineError("INVALID_ARGUMENT", `tag chain too deep at ${oid}`);
  }

  async writeBlob(bytes: Uint8Array): Promise<string> {
    const oid = await git.writeBlob({ fs: this.fs, gitdir: GITDIR, blob: bytes });
    this.known.add(oid);
    this.types.set(oid, "blob");
    return oid;
  }

  async writeTree(entries: TreeEntry[]): Promise<string> {
    if (entries.length === 0) return EMPTY_TREE;
    const normalized = entries.map((e) => {
      const mode = normalizeMode(e.mode);
      return { mode, path: e.path, oid: e.oid, type: typeForMode(mode) };
    });
    const oid = await git.writeTree({ fs: this.fs, gitdir: GITDIR, tree: normalized });
    this.known.add(oid);
    if (!this.trees.get(oid)) {
      normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      this.trees.set(oid, normalized);
    }
    this.types.set(oid, "tree");
    return oid;
  }

  async writeCommit(c: { tree: string; parents: string[]; message: string; author: Person; committer: Person }): Promise<string> {
    const oid = await git.writeCommit({
      fs: this.fs,
      gitdir: GITDIR,
      commit: { tree: c.tree, parent: c.parents, message: c.message, author: c.author, committer: c.committer },
    });
    this.known.add(oid);
    this.types.set(oid, "commit");
    return oid;
  }

  /**
   * Stores a received packfile and indexes it with isomorphic-git's indexPack (which resolves
   * ofs/ref deltas; ref deltas against objects already in the store also work).
   */
  async addPack(pack: Uint8Array): Promise<string[]> {
    if (pack.byteLength < 32 || pack[0] !== 0x50 || pack[1] !== 0x41 || pack[2] !== 0x43 || pack[3] !== 0x4b) {
      throw new GitEngineError("CORRUPT_PACK", "received data is not a packfile");
    }
    const count = ((pack[8] << 24) | (pack[9] << 16) | (pack[10] << 8) | pack[11]) >>> 0;
    if (count === 0) return [];
    let name = "";
    for (let i = pack.byteLength - 20; i < pack.byteLength; i++) name += pack[i].toString(16).padStart(2, "0");
    const rel = `objects/pack/pack-${name}.pack`;
    if (this.fs.existsSync(`${GITDIR}/${rel}`)) return [];
    this.fs.writeFileSync(`${GITDIR}/${rel}`, pack);
    let oids: string[];
    try {
      ({ oids } = await git.indexPack({ fs: this.fs, dir: GITDIR, gitdir: GITDIR, filepath: rel, cache: this.cache }));
    } catch (e) {
      this.fs.unlinkSync(`${GITDIR}/${rel}`);
      throw new GitEngineError("CORRUPT_PACK", `indexing the received pack failed: ${(e as Error).message}`, { cause: e });
    }
    if (oids.length !== count) {
      // isomorphic-git skips objects it cannot resolve (e.g. a thin pack's missing base) silently.
      this.fs.unlinkSync(`${GITDIR}/${rel}`);
      this.fs.unlinkSync(`${GITDIR}/${rel.replace(/\.pack$/, ".idx")}`);
      throw new GitEngineError("CORRUPT_PACK", `pack declares ${count} objects but only ${oids.length} could be indexed`);
    }
    for (const oid of oids) this.known.add(oid);
    this.packs++;
    this.packBytes += pack.byteLength;
    return oids;
  }

  /** Builds a (non-deltified) packfile with isomorphic-git's packObjects. */
  async packObjects(oids: string[]): Promise<Uint8Array> {
    const { packfile } = await git.packObjects({ fs: this.fs, gitdir: GITDIR, oids, cache: this.cache });
    if (!packfile) throw new GitEngineError("CORRUPT_PACK", "packObjects returned no data");
    return packfile;
  }
}
