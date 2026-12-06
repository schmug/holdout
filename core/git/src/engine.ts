// GitEngine: an in-memory git repository for holdout's integrator.
// isomorphic-git stores and parses objects (over MemFS); this module adds what Cloudflare
// Artifacts does not offer server-side: fetch of arbitrary refs, 3-way tree merge, cherry-pick,
// revert, commits with trailers, compare-and-swap push (own receive-pack client), git notes,
// log and first-parent blame.

import { decodeText, EMPTY_TREE, fromUtf8, OID_RE, utf8, ZERO_OID } from "./bytes.ts";
import { blameFile, type BlameLine } from "./blame.ts";
import { GitEngineError } from "./errors.ts";
import { MemFS } from "./memfs.ts";
import { type Conflict, mergeTrees as mergeTreeOids } from "./merge.ts";
import { ObjectStore, type ParsedCommit, type Person, type TreeEntry } from "./store.ts";
import { appendTrailers, parseTrailers } from "./trailers.ts";
import { discover, type FetchLike, receivePack, type Remote, type TransportOptions, uploadPack } from "./transport.ts";
import { checkPath, diffTrees, type EntryValue, getEntry, treeMap, updateTree, walkFiles } from "./trees.ts";

export type { Remote } from "./transport.ts";

/** path -> UTF-8 text. Binary (NUL in the first 8000 bytes) and non-UTF-8 files are omitted. */
export type Files = Record<string, string>;

/**
 * timestamp: seconds since the epoch (default: now).
 * timezoneOffset: minutes, with JavaScript's Date#getTimezoneOffset sign (UTC+2 is -120;
 * default 0 = UTC). This is isomorphic-git's convention.
 */
export interface Signature {
  name: string;
  email: string;
  timestamp?: number;
  timezoneOffset?: number;
}

export interface CommitInfo {
  oid: string;
  tree: string;
  parents: string[];
  message: string;
  author: Signature;
  committer: Signature;
  trailers: Record<string, string[]>;
}

export type MergeResult = { clean: true; tree: string } | { clean: false; conflicts: { path: string; kind: "content" | "add-add" | "modify-delete" | "type" }[] };

export interface PushUpdate {
  ref: string;
  oid: string;
  expectedOld: string;
}

export interface PushRefResult {
  ref: string;
  ok: boolean;
  reason?: string;
  /** The ref's value in the server's advertisement just before the push (ZERO_OID if absent). */
  observed?: string;
}

export interface PushResult {
  ok: boolean;
  results: PushRefResult[];
  /** Messages the server sent on side-band channel 2 (e.g. "error: cannot lock ref ..."). */
  remoteMessages?: string;
}

export interface GitEngineOptions {
  defaultAuthor?: Signature;
  /** fetch implementation (default globalThis.fetch), e.g. a service binding's fetch. */
  fetch?: FetchLike;
  userAgent?: string;
  /** timeout per HTTP request in ms (default 60000; 0 = none) */
  timeoutMs?: number;
}

export interface FileEntry {
  path: string;
  mode: string;
  oid: string;
}

const DEFAULT_AUTHOR: Signature = { name: "integrator", email: "integrator@localhost" };
const NOTES_MESSAGE = "Notes added by 'git notes add'\n";
const VERSION = "0.1.0";

function checkOid(oid: unknown, what: string): string {
  if (typeof oid !== "string" || !OID_RE.test(oid)) throw new GitEngineError("INVALID_ARGUMENT", `${what} must be a 40-hex object id, got ${JSON.stringify(oid)}`);
  return oid;
}

function checkRefName(ref: unknown, what = "ref"): string {
  if (typeof ref !== "string" || !(ref === "HEAD" || ref.startsWith("refs/"))) {
    throw new GitEngineError("INVALID_ARGUMENT", `${what} must be a full ref name (refs/...), got ${JSON.stringify(ref)}`);
  }
  if (/[\0- ~^:?*[\\\x7f]|\.\.|\/\/|@\{|\.lock(\/|$)|\/\.|\/$|\.$/.test(ref)) {
    throw new GitEngineError("INVALID_ARGUMENT", `invalid ref name ${JSON.stringify(ref)}`);
  }
  return ref;
}

function person(sig: Signature | undefined, fallback: Signature, now: number): Person {
  const s = sig ?? fallback;
  if (!s || typeof s.name !== "string" || typeof s.email !== "string") throw new GitEngineError("INVALID_ARGUMENT", "signature needs name and email");
  if (/[<>\n]/.test(s.name) || /[<>\n]/.test(s.email)) throw new GitEngineError("INVALID_ARGUMENT", "signature name/email must not contain '<', '>' or newlines");
  return {
    name: s.name,
    email: s.email,
    timestamp: s.timestamp ?? (sig ? now : (fallback.timestamp ?? now)),
    timezoneOffset: s.timezoneOffset ?? 0,
  };
}

const toSignature = (p: Person): Signature => ({ name: p.name, email: p.email, timestamp: p.timestamp, timezoneOffset: p.timezoneOffset });

function prefixFilter(include?: string[], exclude?: string[]) {
  const inc = include && include.length ? include : null;
  const exc = exclude && exclude.length ? exclude : null;
  return {
    file: (path: string) => (!inc || inc.some((p) => path.startsWith(p))) && !(exc && exc.some((p) => path.startsWith(p))),
    pruneDir: (dir: string) => (inc ? !inc.some((p) => dir.startsWith(p) || p.startsWith(dir)) : false) || (exc ? exc.some((p) => dir.startsWith(p)) : false),
  };
}

/** Max-heap of commits by committer time; ties in insertion order (like git's prio_queue). */
class CommitQueue {
  private items: { c: ParsedCommit; seq: number }[] = [];
  private seq = 0;
  get size(): number {
    return this.items.length;
  }
  private less(i: number, j: number): boolean {
    const a = this.items[i];
    const b = this.items[j];
    return a.c.committer.timestamp !== b.c.committer.timestamp ? a.c.committer.timestamp < b.c.committer.timestamp : a.seq > b.seq;
  }
  push(c: ParsedCommit): void {
    this.items.push({ c, seq: this.seq++ });
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(p, i)) break;
      [this.items[p], this.items[i]] = [this.items[i], this.items[p]];
      i = p;
    }
  }
  pop(): ParsedCommit | undefined {
    if (!this.items.length) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length) {
      this.items[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.items.length && this.less(m, l)) m = l;
        if (r < this.items.length && this.less(m, r)) m = r;
        if (m === i) break;
        [this.items[m], this.items[i]] = [this.items[i], this.items[m]];
        i = m;
      }
    }
    return top.c;
  }
  values(): ParsedCommit[] {
    return this.items.map((x) => x.c);
  }
}

export class GitEngine {
  private readonly fs: MemFS;
  private readonly store: ObjectStore;
  private readonly refs = new Map<string, string>();
  private readonly shallow = new Set<string>();
  /** Tips received by fetch (used as "have"s even when local refs were not updated). */
  private readonly fetchedTips = new Set<string>();
  private readonly defaultAuthor: Signature;
  private readonly transport: TransportOptions;

  private constructor(opts: GitEngineOptions) {
    this.fs = new MemFS();
    this.store = new ObjectStore(this.fs);
    this.defaultAuthor = opts.defaultAuthor ?? DEFAULT_AUTHOR;
    const f = opts.fetch;
    this.transport = {
      fetch: f ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init)),
      userAgent: opts.userAgent ?? `git/2.0 (holdout-git-engine ${VERSION})`,
      timeoutMs: opts.timeoutMs ?? 60_000,
    };
  }

  /** A fresh, empty in-memory repository. */
  static async create(opts: GitEngineOptions = {}): Promise<GitEngine> {
    return new GitEngine(opts);
  }

  // -------------------------------------------------------------------------------------------
  // remote operations
  // -------------------------------------------------------------------------------------------

  /** All refs the remote advertises (ref name -> oid), including HEAD when advertised. */
  async lsRemote(remote: Remote): Promise<Record<string, string>> {
    const adv = await discover(remote, "git-upload-pack", this.transport);
    return Object.fromEntries(adv.refs);
  }

  /**
   * Downloads the objects for `refs` (full names, e.g. refs/heads/live, refs/notes/evidence) in
   * one negotiation and returns ref -> oid for the refs that exist on the remote.
   * Local refs with the same names are set to the fetched values, and requested refs missing on
   * the remote are deleted locally (mirror semantics), so e.g. addNote() right after fetching
   * refs/notes/evidence builds on the remote's notes. Pass { updateRefs: false } to leave local
   * refs untouched (e.g. when fetching an attempt fork into the same engine as the trunk).
   * depth: shallow fetch (the server sends `depth` commits per tip).
   */
  async fetch(remote: Remote, refs: string[], opts: { depth?: number; updateRefs?: boolean } = {}): Promise<Record<string, string>> {
    if (!Array.isArray(refs) || refs.length === 0) throw new GitEngineError("INVALID_ARGUMENT", "fetch needs at least one ref");
    for (const r of refs) checkRefName(r);
    if (opts.depth !== undefined && !(Number.isInteger(opts.depth) && opts.depth > 0)) {
      throw new GitEngineError("INVALID_ARGUMENT", "depth must be a positive integer");
    }
    const adv = await discover(remote, "git-upload-pack", this.transport);
    const result: Record<string, string> = {};
    const wants = new Set<string>();
    for (const ref of refs) {
      const oid = adv.refs.get(ref);
      if (!oid) continue;
      result[ref] = oid;
      if (!this.store.has(oid)) wants.add(oid);
    }
    if (wants.size) {
      const haves = await this.haveCandidates([...adv.refs.values(), ...this.refs.values(), ...this.fetchedTips], wants);
      const res = await uploadPack(remote, adv, { wants: [...wants], haves, shallows: [...this.shallow], depth: opts.depth }, this.transport);
      if (res.pack) await this.store.addPack(res.pack);
      for (const s of res.shallow) this.shallow.add(s);
      for (const u of res.unshallow) this.shallow.delete(u);
      for (const w of wants) {
        if (!this.store.has(w)) throw new GitEngineError("MISSING_OBJECT", `the server did not send ${w}`);
        this.fetchedTips.add(w);
      }
      if (this.fetchedTips.size > 512) this.fetchedTips.delete(this.fetchedTips.values().next().value as string);
    }
    if (opts.updateRefs !== false) {
      for (const ref of refs) {
        if (result[ref]) this.refs.set(ref, result[ref]);
        else this.refs.delete(ref);
      }
    }
    return result;
  }

  /**
   * Compare-and-swap push over receive-pack. Each update is sent as "<expectedOld> <oid> <ref>",
   * so the server rejects it unless the ref is still at expectedOld (ZERO_OID = must not exist,
   * i.e. create; oid ZERO_OID = delete). Never forces. With atomic, all refs update or none do.
   * The packfile holds only objects the remote lacks (reachable from the new oids minus what is
   * reachable from the remote's advertised tips that exist locally).
   * Returns per-ref results; ok is true only if every ref was updated. Throws GitEngineError
   * (code UNAUTHORIZED/FORBIDDEN/NOT_FOUND/HTTP_ERROR) on HTTP failures. Successful updates are
   * mirrored into local refs.
   */
  async push(remote: Remote, updates: PushUpdate[], opts: { atomic?: boolean } = {}): Promise<PushResult> {
    if (!Array.isArray(updates) || updates.length === 0) throw new GitEngineError("INVALID_ARGUMENT", "push needs at least one update");
    const seen = new Set<string>();
    for (const u of updates) {
      checkRefName(u.ref, "update.ref");
      if (!u.ref.startsWith("refs/")) throw new GitEngineError("INVALID_ARGUMENT", "can only push refs/...");
      checkOid(u.oid, `update.oid for ${u.ref}`);
      checkOid(u.expectedOld, `update.expectedOld for ${u.ref}`);
      if (seen.has(u.ref)) throw new GitEngineError("INVALID_ARGUMENT", `duplicate update for ${u.ref}`);
      seen.add(u.ref);
      if (u.oid !== ZERO_OID && !this.store.has(u.oid)) throw new GitEngineError("MISSING_OBJECT", `cannot push ${u.ref}: ${u.oid} is not in the local store`);
    }
    const adv = await discover(remote, "git-receive-pack", this.transport);
    // git's receive-pack skips the old-value check of a *delete* when it does not have the
    // expected-old object, so stale deletes are rejected here. (When expectedOld equals the
    // advertised tip the server has the object and enforces CAS against concurrent pushes.)
    const local = new Map<string, string>();
    for (const u of updates) {
      const cur = adv.refs.get(u.ref) ?? ZERO_OID;
      if (u.oid === ZERO_OID && cur !== u.expectedOld) local.set(u.ref, `stale expectedOld: remote is at ${cur} (delete rejected before sending)`);
    }
    if (opts.atomic && local.size) {
      return {
        ok: false,
        results: updates.map((u) => ({ ref: u.ref, ok: false, reason: local.get(u.ref) ?? "atomic push rejected: another ref's expectedOld is stale", observed: adv.refs.get(u.ref) ?? ZERO_OID })),
      };
    }
    const toSend = updates.filter((u) => !local.has(u.ref));
    let res: Awaited<ReturnType<typeof receivePack>> | null = null;
    if (toSend.length) {
      const newTips = toSend.filter((u) => u.oid !== ZERO_OID).map((u) => u.oid);
      let pack: Uint8Array | null = null;
      if (newTips.length) {
        const remoteTips = [...adv.refs.values()].filter((oid) => this.store.has(oid));
        const oids = await this.objectsToSend(newTips, remoteTips);
        pack = await this.store.packObjects(oids);
      }
      res = await receivePack(
        remote,
        adv,
        toSend.map((u) => ({ ref: u.ref, old: u.expectedOld, new: u.oid })),
        pack,
        { atomic: Boolean(opts.atomic) },
        this.transport,
      );
    }
    const results: PushRefResult[] = updates.map((u) => {
      const observed = adv.refs.get(u.ref) ?? ZERO_OID;
      const pre = local.get(u.ref);
      if (pre || !res) return { ref: u.ref, ok: false, reason: pre ?? "not sent", observed };
      if (!res.unpackOk) return { ref: u.ref, ok: false, reason: `unpack failed: ${res.unpackStatus}`, observed };
      const r = res.refs.get(u.ref);
      if (!r) return { ref: u.ref, ok: false, reason: "no status reported by the server", observed };
      return r.ok ? { ref: u.ref, ok: true, observed } : { ref: u.ref, ok: false, reason: r.reason, observed };
    });
    for (let i = 0; i < updates.length; i++) {
      if (!results[i].ok) continue;
      if (updates[i].oid === ZERO_OID) this.refs.delete(updates[i].ref);
      else this.refs.set(updates[i].ref, updates[i].oid);
    }
    const out: PushResult = { ok: results.every((r) => r.ok), results };
    if (res && res.messages.trim()) out.remoteMessages = res.messages.trim();
    return out;
  }

  /**
   * "have" lines for a single-round (stateless) negotiation: all local tips, then their
   * ancestors newest-first, consecutively for the first 32 and with doubling gaps after that
   * (like git's skipping negotiator), so a fork point far behind the tips is still found.
   */
  private async haveCandidates(tipCandidates: string[], wants: Set<string>, max = 256, maxVisit = 4096): Promise<string[]> {
    const out = new Set<string>();
    const queue = new CommitQueue();
    const seen = new Set<string>();
    for (const oid of tipCandidates) {
      if (seen.has(oid) || wants.has(oid) || !this.store.has(oid)) continue;
      seen.add(oid);
      out.add(oid);
      if ((await this.store.typeOf(oid)) === "commit") queue.push(await this.store.readCommit(oid));
    }
    let visited = 0;
    let step = 1;
    let sinceEmit = 0;
    let emittedAtStep = 0;
    while (queue.size && out.size < max && visited < maxVisit) {
      const c = queue.pop()!;
      visited++;
      if (visited > 32) {
        if (++sinceEmit >= step) {
          out.add(c.oid);
          sinceEmit = 0;
          if (++emittedAtStep >= 16) {
            step *= 2;
            emittedAtStep = 0;
          }
        }
      } else out.add(c.oid);
      for (const p of c.parents) {
        if (seen.has(p) || !this.store.has(p)) continue;
        seen.add(p);
        queue.push(await this.store.readCommit(p));
      }
    }
    return [...out];
  }

  /** Objects reachable from `tips` but not from `haveTips` (git rev-list --objects tips ^haves). */
  private async objectsToSend(tips: string[], haveTips: string[]): Promise<string[]> {
    const out: string[] = [];
    const sent = new Set<string>();
    const flags = new Map<string, "U" | "I">();
    const queue = new CommitQueue();
    const interesting: ParsedCommit[] = [];
    const add = (oid: string) => {
      if (!sent.has(oid)) {
        sent.add(oid);
        out.push(oid);
      }
    };

    const enqueue = async (oid: string, flag: "U" | "I") => {
      const cur = flags.get(oid);
      if (cur === "U" || (cur === "I" && flag === "I")) return;
      flags.set(oid, flag);
      if (cur === undefined && this.store.has(oid)) queue.push(await this.store.readCommit(oid));
    };

    for (const h of haveTips) if ((await this.store.typeOf(h)) === "commit") await enqueue(h, "U");
    for (const t of tips) {
      const type = await this.store.typeOf(t);
      if (type === "commit") await enqueue(t, "I");
      else if (type === "tree") await this.collectTree(t, [], add, sent);
      else if (type === "blob") add(t);
      else add(t); // annotated tag: the tag object only (targets must already exist remotely)
    }
    while (queue.size && queue.values().some((c) => flags.get(c.oid) === "I")) {
      const c = queue.pop()!;
      const flag = flags.get(c.oid)!;
      for (const p of c.parents) {
        if (!this.store.has(p)) continue; // shallow boundary
        if (flag === "U") {
          if (flags.get(p) !== "U") {
            const was = flags.get(p);
            flags.set(p, "U");
            if (was === undefined) queue.push(await this.store.readCommit(p));
          }
        } else await enqueue(p, "I");
      }
      if (flag === "I") interesting.push(c);
    }
    // Trees the remote has at its tips: objects at the same path in them are not sent either
    // (path-aligned like git's sparse reachability walk, pack.useSparse).
    const tipTrees: string[] = [];
    for (const h of haveTips) {
      const type = await this.store.typeOf(h);
      if (type === "commit") tipTrees.push((await this.store.readCommit(h)).tree);
      else if (type === "tree") tipTrees.push(h);
    }
    for (const c of interesting) {
      if (flags.get(c.oid) !== "I") continue;
      add(c.oid);
      const refTrees = new Set<string>(tipTrees);
      for (const p of c.parents) if (this.store.has(p)) refTrees.add((await this.store.readCommit(p)).tree);
      await this.collectTree(c.tree, [...refTrees], add, sent);
    }
    return out;
  }

  /** Adds tree/blob objects of `tree` that are not at the same path in any reference tree. */
  private async collectTree(tree: string, parentTrees: (string | null)[], add: (oid: string) => void, sent: Set<string>): Promise<void> {
    if (sent.has(tree) || parentTrees.includes(tree)) return;
    add(tree);
    if (tree === EMPTY_TREE) return;
    const parents = await Promise.all(parentTrees.map((p) => treeMap(this.store, p)));
    for (const e of await this.store.readTree(tree)) {
      if (e.type === "commit" || sent.has(e.oid)) continue; // gitlinks are not objects of this repo
      const pes = parents.map((m) => m.get(e.path));
      if (pes.some((pe) => pe && pe.oid === e.oid)) continue;
      if (e.type === "tree") await this.collectTree(e.oid, pes.map((pe) => (pe && pe.type === "tree" ? pe.oid : null)), add, sent);
      else add(e.oid);
    }
  }

  // -------------------------------------------------------------------------------------------
  // reading
  // -------------------------------------------------------------------------------------------

  /** Text files of a commit or tree. include/exclude are path prefixes ("src/", ".holdout/"). */
  async readFiles(oid: string, opts: { include?: string[]; exclude?: string[] } = {}): Promise<Files> {
    const tree = await this.store.treeOf(checkOid(oid, "oid"));
    const f = prefixFilter(opts.include, opts.exclude);
    const out: Files = {};
    await walkFiles(
      this.store,
      tree,
      async (path, e) => {
        if ((e.mode !== "100644" && e.mode !== "100755") || !f.file(path)) return;
        const text = decodeText(await this.store.readBlob(e.oid));
        if (text !== null) out[path] = text;
      },
      f.pruneDir,
    );
    return out;
  }

  /** Every file entry (any mode, including binary files, symlinks and submodules). */
  async listFiles(oid: string, opts: { include?: string[]; exclude?: string[] } = {}): Promise<FileEntry[]> {
    const tree = await this.store.treeOf(checkOid(oid, "oid"));
    const f = prefixFilter(opts.include, opts.exclude);
    const out: FileEntry[] = [];
    await walkFiles(this.store, tree, (path, e) => {
      if (f.file(path)) out.push({ path, mode: e.mode, oid: e.oid });
    }, f.pruneDir);
    return out;
  }

  /** A regular file's text, or null if missing, not a regular file, or binary/non-UTF-8. */
  async readFile(oid: string, path: string): Promise<string | null> {
    const bytes = await this.readFileBytes(oid, path);
    return bytes === null ? null : decodeText(bytes);
  }

  /** A regular file's raw bytes, or null if missing or not a regular file. */
  async readFileBytes(oid: string, path: string): Promise<Uint8Array | null> {
    checkPath(path);
    const tree = await this.store.treeOf(checkOid(oid, "oid"));
    const e = await getEntry(this.store, tree, path);
    if (!e || (e.mode !== "100644" && e.mode !== "100755")) return null;
    return this.store.readBlob(e.oid);
  }

  /** Files that differ between two commits or trees, sorted by path. */
  async changedPaths(fromOid: string, toOid: string): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]> {
    const a = await this.store.treeOf(checkOid(fromOid, "fromOid"));
    const b = await this.store.treeOf(checkOid(toOid, "toOid"));
    return diffTrees(this.store, a, b);
  }

  async readCommit(oid: string): Promise<CommitInfo> {
    return this.info(await this.store.readCommit(checkOid(oid, "oid")));
  }

  private info(c: ParsedCommit): CommitInfo {
    return {
      oid: c.oid,
      tree: c.tree,
      parents: [...c.parents],
      message: c.message,
      author: toSignature(c.author),
      committer: toSignature(c.committer),
      trailers: parseTrailers(c.message),
    };
  }

  /**
   * Commits reachable from `oid`, newest first (git log order: by committer date, ties in
   * discovery order). firstParent follows only first parents. Stops quietly at shallow boundaries.
   */
  async log(oid: string, opts: { limit?: number; firstParent?: boolean } = {}): Promise<CommitInfo[]> {
    const limit = opts.limit ?? Infinity;
    const out: CommitInfo[] = [];
    if (limit <= 0) return out;
    let start = await this.store.readCommit(checkOid(oid, "oid"));
    if (opts.firstParent) {
      for (;;) {
        out.push(this.info(start));
        if (out.length >= limit) break;
        const p = start.parents[0];
        if (!p || !this.store.has(p)) break;
        start = await this.store.readCommit(p);
      }
      return out;
    }
    const queue = new CommitQueue();
    const seen = new Set<string>([start.oid]);
    queue.push(start);
    while (queue.size && out.length < limit) {
      const c = queue.pop()!;
      out.push(this.info(c));
      for (const p of c.parents) {
        if (seen.has(p) || !this.store.has(p)) continue;
        seen.add(p);
        queue.push(await this.store.readCommit(p));
      }
    }
    return out;
  }

  /** First-parent blame of a file at a commit: one entry per line (1-based). */
  async blame(oid: string, path: string): Promise<BlameLine[]> {
    checkPath(path);
    return blameFile(this.store, checkOid(oid, "oid"), path);
  }

  // -------------------------------------------------------------------------------------------
  // writing
  // -------------------------------------------------------------------------------------------

  /**
   * New tree = base (commit or tree; null = empty) with `set` files written (UTF-8) and `delete`
   * paths removed (a directory path removes the whole directory; missing paths are ignored).
   * Existing files keep their mode (e.g. executables stay 100755); new files are 100644.
   */
  async writeTree(base: string | null, changes: { set?: Files; delete?: string[] }): Promise<string> {
    const baseTree = base === null ? null : await this.store.treeOf(checkOid(base, "base"));
    const edits = new Map<string, EntryValue | null>();
    for (const p of changes.delete ?? []) {
      checkPath(p);
      edits.set(p, null);
    }
    for (const [p, content] of Object.entries(changes.set ?? {})) {
      checkPath(p);
      if (edits.has(p)) throw new GitEngineError("INVALID_ARGUMENT", `${p} is both set and deleted`);
      if (typeof content !== "string") throw new GitEngineError("INVALID_ARGUMENT", `content for ${p} must be a string`);
      const oid = await this.store.writeBlob(utf8(content));
      let mode = "100644";
      if (baseTree) {
        const cur = await getEntry(this.store, baseTree, p);
        if (cur && cur.mode === "100755") mode = "100755";
      }
      edits.set(p, { mode, oid });
    }
    return updateTree(this.store, baseTree, edits);
  }

  /** Lower-level tree edit with explicit entries (binary blobs, modes, symlinks). */
  async editTree(base: string | null, edits: Record<string, { mode?: string; oid?: string; content?: Uint8Array } | null>): Promise<string> {
    const baseTree = base === null ? null : await this.store.treeOf(checkOid(base, "base"));
    const map = new Map<string, EntryValue | null>();
    for (const [p, v] of Object.entries(edits)) {
      checkPath(p);
      if (v === null) map.set(p, null);
      else {
        const oid = v.content ? await this.store.writeBlob(v.content) : checkOid(v.oid, `oid for ${p}`);
        const mode = v.mode ?? "100644";
        if (!["100644", "100755", "120000", "160000"].includes(mode)) throw new GitEngineError("INVALID_ARGUMENT", `bad mode ${mode} for ${p}`);
        map.set(p, { mode, oid });
      }
    }
    return updateTree(this.store, baseTree, map);
  }

  /** Writes a blob and returns its oid. */
  async writeBlob(content: string | Uint8Array): Promise<string> {
    return this.store.writeBlob(typeof content === "string" ? utf8(content) : content);
  }

  /**
   * Creates a commit object (refs are not moved). Trailers are appended to the message's trailer
   * block (a new paragraph if it has none). author defaults to the engine's defaultAuthor,
   * committer to author; timestamps default to now.
   */
  async commit(opts: { tree: string; parents: string[]; message: string; trailers?: [string, string][]; author?: Signature; committer?: Signature }): Promise<string> {
    const tree = await this.store.treeOf(checkOid(opts.tree, "tree"));
    if (!Array.isArray(opts.parents)) throw new GitEngineError("INVALID_ARGUMENT", "parents must be an array");
    for (const p of opts.parents) checkOid(p, "parent");
    if (typeof opts.message !== "string" || !opts.message.trim()) throw new GitEngineError("INVALID_ARGUMENT", "commit message must not be empty");
    let message: string;
    try {
      message = appendTrailers(opts.message, opts.trailers ?? []);
    } catch (e) {
      throw new GitEngineError("INVALID_ARGUMENT", (e as Error).message);
    }
    const now = Math.floor(Date.now() / 1000);
    const author = person(opts.author, this.defaultAuthor, now);
    const committer = opts.committer ? person(opts.committer, this.defaultAuthor, now) : { ...author };
    return this.store.writeCommit({ tree, parents: opts.parents, message, author, committer });
  }

  // -------------------------------------------------------------------------------------------
  // merging
  // -------------------------------------------------------------------------------------------

  /**
   * 3-way merge of trees (commit or tree oids). `exclude` lists path prefixes that THEIRS must not
   * change (e.g. ".holdout/"): under them THEIRS is replaced by BASE before merging.
   */
  async mergeTrees(base: string, ours: string, theirs: string, opts: { exclude?: string[] } = {}): Promise<MergeResult> {
    const b = base === null || base === undefined ? null : await this.store.treeOf(checkOid(base, "base"));
    const o = await this.store.treeOf(checkOid(ours, "ours"));
    const t = await this.store.treeOf(checkOid(theirs, "theirs"));
    return this.toResult(await mergeTreeOids(this.store, b, o, t, opts.exclude ?? []));
  }

  private toResult(r: { tree: string; conflicts: Conflict[] }): MergeResult {
    return r.conflicts.length ? { clean: false, conflicts: r.conflicts } : { clean: true, tree: r.tree };
  }

  /** git cherry-pick semantics: base = commit^1 (empty tree for a root), theirs = commit, ours = onto. */
  async cherryPick(commit: string, onto: string, opts: { exclude?: string[] } = {}): Promise<MergeResult> {
    const c = await this.store.readCommit(checkOid(commit, "commit"));
    const base = c.parents.length ? await this.store.treeOf(c.parents[0]) : EMPTY_TREE;
    const o = await this.store.treeOf(checkOid(onto, "onto"));
    return this.toResult(await mergeTreeOids(this.store, base, o, c.tree, opts.exclude ?? []));
  }

  /** git revert semantics: base = commit, theirs = commit^1 (empty tree for a root), ours = onto. */
  async revert(commit: string, onto: string): Promise<MergeResult> {
    const c = await this.store.readCommit(checkOid(commit, "commit"));
    const parentTree = c.parents.length ? await this.store.treeOf(c.parents[0]) : EMPTY_TREE;
    const o = await this.store.treeOf(checkOid(onto, "onto"));
    return this.toResult(await mergeTreeOids(this.store, c.tree, o, parentTree, []));
  }

  // -------------------------------------------------------------------------------------------
  // notes (standard git notes: a commit chain whose tree maps <target oid> -> note blob)
  // -------------------------------------------------------------------------------------------

  /**
   * Adds (or replaces) the note for `target` on the local notesRef and returns the new notes
   * commit; the local notesRef moves to it. Push it with push() to publish. Existing fanout
   * layouts (ab/cdef...) written by git are honoured; new notes trees are flat.
   */
  async addNote(notesRef: string, target: string, content: string, opts: { author?: Signature } = {}): Promise<string> {
    checkRefName(notesRef, "notesRef");
    checkOid(target, "target");
    if (typeof content !== "string") throw new GitEngineError("INVALID_ARGUMENT", "note content must be a string");
    const parent = this.refs.get(notesRef) ?? null;
    const baseTree = parent ? (await this.store.readCommit(parent)).tree : null;
    const { path, existing } = await this.notePath(baseTree, target);
    const blob = await this.store.writeBlob(utf8(content));
    const edits = new Map<string, EntryValue | null>();
    if (existing && existing !== path) edits.set(existing, null);
    edits.set(path, { mode: "100644", oid: blob });
    const tree = await updateTree(this.store, baseTree, edits);
    const now = Math.floor(Date.now() / 1000);
    const author = person(opts.author, this.defaultAuthor, now);
    const commit = await this.store.writeCommit({ tree, parents: parent ? [parent] : [], message: NOTES_MESSAGE, author, committer: { ...author } });
    this.refs.set(notesRef, commit);
    return commit;
  }

  /** The note for `target` on the local notesRef, or null. */
  async readNote(notesRef: string, target: string): Promise<string | null> {
    checkRefName(notesRef, "notesRef");
    checkOid(target, "target");
    const head = this.refs.get(notesRef);
    if (!head) return null;
    const tree = (await this.store.readCommit(head)).tree;
    const { existing } = await this.notePath(tree, target);
    if (!existing) return null;
    const e = await getEntry(this.store, tree, existing);
    if (!e || e.type !== "blob") return null;
    return fromUtf8(await this.store.readBlob(e.oid));
  }

  /** Where the note for `target` lives (existing) or should go (path), following git's fanout lookup. */
  private async notePath(tree: string | null, target: string): Promise<{ path: string; existing: string | null }> {
    if (!tree) return { path: target, existing: null };
    let dir = "";
    let cur: string | null = tree;
    for (let level = 0; level < 19 && cur; level++) {
      const consumed = level * 2;
      const entries = await treeMap(this.store, cur);
      const rest = target.slice(consumed);
      const blob = entries.get(rest);
      if (blob && blob.type === "blob") return { path: dir + rest, existing: dir + rest };
      const sub: TreeEntry | undefined = entries.get(target.slice(consumed, consumed + 2));
      if (sub && sub.type === "tree") {
        dir += target.slice(consumed, consumed + 2) + "/";
        cur = sub.oid;
        continue;
      }
      // a level that fans out gets a new 2-hex subtree for the note, as git would write it
      let fansOut = false;
      for (const e of entries.values()) if (e.type === "tree" && /^[0-9a-f]{2}$/.test(e.path)) fansOut = true;
      if (fansOut) return { path: dir + target.slice(consumed, consumed + 2) + "/" + target.slice(consumed + 2), existing: null };
      return { path: dir + rest, existing: null };
    }
    return { path: dir + target.slice(dir.replace(/\//g, "").length), existing: null };
  }

  // -------------------------------------------------------------------------------------------
  // refs and misc
  // -------------------------------------------------------------------------------------------

  /** A local ref's oid (full ref name), a raw oid that exists locally, or null. */
  async resolveRef(ref: string): Promise<string | null> {
    if (typeof ref === "string" && OID_RE.test(ref)) return this.store.has(ref) ? ref : null;
    return this.refs.get(checkRefName(ref)) ?? null;
  }

  /** Sets a local ref (ZERO_OID deletes it). The object must exist locally. */
  async setRef(ref: string, oid: string): Promise<void> {
    checkRefName(ref);
    checkOid(oid, "oid");
    if (oid === ZERO_OID) {
      this.refs.delete(ref);
      return;
    }
    if (!this.store.has(oid)) throw new GitEngineError("MISSING_OBJECT", `cannot set ${ref}: ${oid} is not in the local store`);
    this.refs.set(ref, oid);
  }

  async deleteRef(ref: string): Promise<void> {
    this.refs.delete(checkRefName(ref));
  }

  /** Local refs (optionally under a prefix). */
  listRefs(prefix = ""): Record<string, string> {
    return Object.fromEntries([...this.refs].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  hasObject(oid: string): boolean {
    return this.store.has(oid);
  }

  /** Memory accounting for the in-memory repository. */
  stats(): { objects: number; packs: number; packBytes: number; fsBytes: number; fsFiles: number; refs: number; shallow: number } {
    const u = this.fs.usage();
    return { objects: this.store.objectCount, packs: this.store.packs, packBytes: this.store.packBytes, fsBytes: u.bytes, fsFiles: u.files, refs: this.refs.size, shallow: this.shallow.size };
  }

  /** Drops parsed-object and pack caches (they refill lazily). */
  clearCaches(): void {
    this.store.clearCaches();
  }
}
