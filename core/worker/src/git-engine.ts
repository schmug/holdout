// GitOps on top of core/git's GitEngine (isomorphic-git object store over an in-memory fs, own
// smart-HTTP client with compare-and-swap push, 3-way tree merge, notes, first-parent blame).
//
// One engine per Durable Object instance. All engine calls are serialized by a mutex (evaluations
// run outside it, so Dynamic Workers still run in parallel). Tokens come from the TokenCache and
// travel only in the Authorization header (the full token, `art_v1_<hex>?expires=<unix>`, as the
// git-protocol docs specify), and only to this namespace's git origin (http on loopback for the
// emulator, https://<account>.artifacts.cloudflare.net for real Artifacts). After a DO restart the
// engine is empty: operations that hit a missing object re-fetch the trunk refs once and retry.
// Every git HTTP request is metered (info/refs, git-upload-pack and git-receive-pack each count).
import { GitEngine, GitEngineError, ZERO_OID } from "../../git/src/index.ts";
import { assertGitOrigin, gitUrl, ledgerMeter, type OpMeter } from "./artifacts";
import { BOT, registerGitFactory, type BlameLine, type CarriedEntry, type CommitInfo, type Files, type GitFactoryOptions, type GitOps, type Identity, type MergeOutcome, type PushOutcome, type RefUpdate } from "./git";
import { errMsg, log, Mutex } from "./lib/util";

const fullRef = (ref: string) => (ref.startsWith("refs/") ? ref : `refs/heads/${ref}`);
const isFork = (repo: string) => /--att_[0-9a-f]+_\d+$/.test(repo);

/** Operation kind of a git smart-HTTP request (for the meter). */
export function gitOpKind(url: string): string {
  const p = (() => {
    try {
      return new URL(url).pathname;
    } catch {
      return url;
    }
  })();
  if (p.endsWith("/info/refs")) return "git:info-refs";
  if (p.endsWith("/git-upload-pack")) return "git:upload-pack";
  if (p.endsWith("/git-receive-pack")) return "git:receive-pack";
  return "git:other";
}

/**
 * fetch for GitEngine: a token must never leave for another origin (defense in depth: remotes come
 * from gitUrl() or the binding), and every request counts against the operation budget.
 */
export function meteredGitFetch(env: GitFactoryOptions["env"], meter: OpMeter = env.LEDGER ? ledgerMeter(env) : { charge: async () => {} }) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    assertGitOrigin(env, input);
    await meter.charge(gitOpKind(input));
    return globalThis.fetch(input, init);
  };
}

function sig(i: Identity | undefined): { name: string; email: string; timestamp?: number } | undefined {
  if (!i) return undefined;
  return { name: i.name.replace(/[<>\n]/g, ""), email: i.email.replace(/[<>\n]/g, ""), ...(i.timestamp ? { timestamp: i.timestamp } : {}) };
}

class EngineGitOps implements GitOps {
  private engine: Promise<GitEngine>;
  private lock = new Mutex();
  /** set once a server answers that it does not advertise `atomic` (real Artifacts) */
  private noAtomic = false;
  /**
   * Text snapshots by tree oid (trees are immutable, so this is a pure cache). A merged tree's
   * snapshot is derived from its parent's snapshot plus the changed paths, so landing a change
   * on a cached tip reads only the files it touched instead of inflating every blob again.
   */
  private trees = new Map<string, Files>();
  private static readonly TREE_CACHE = 24;
  /** repos whose refs we fetched into this engine (re-fetched after a restart on a missing object) */
  private known = new Map<string, Set<string>>();

  constructor(private o: GitFactoryOptions) {
    this.engine = GitEngine.create({ defaultAuthor: BOT, fetch: meteredGitFetch(o.env, o.meter) });
  }

  private async remote(repo: string, write: boolean) {
    const scope: "read" | "write" = write ? "write" : isFork(repo) ? "read" : this.o.readScope ?? "read";
    return { url: gitUrl(this.o.env, repo), token: await this.o.tokens.get(repo, scope, write ? 3600 : 600) };
  }

  lsRefs(repo: string): Promise<Record<string, string>> {
    return this.run(async (e) => e.lsRemote(await this.remote(repo, false)));
  }

  private run<T>(fn: (e: GitEngine) => Promise<T>): Promise<T> {
    return this.lock.run(async () => fn(await this.engine));
  }

  /** Retry once after re-fetching every non-fork ref we know of (the engine is memory-only). */
  private async withHydrate<T>(e: GitEngine, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof GitEngineError) || (err.code !== "MISSING_OBJECT" && err.code !== "NOT_FOUND")) throw err;
      if (!(await this.hydrate(e))) throw err;
      return fn();
    }
  }

  private async hydrate(e: GitEngine): Promise<boolean> {
    let any = false;
    for (const [repo, refs] of this.known) {
      try {
        await e.fetch(await this.remote(repo, false), [...refs], { updateRefs: !isFork(repo) });
        any = true;
      } catch (err) {
        log("git", `hydrate ${repo} failed: ${errMsg(err)}`);
      }
    }
    return any;
  }

  track(repo: string, refs: string[]): void {
    if (!isFork(repo)) for (const r of refs) this.remember(repo, fullRef(r));
  }

  private remember(repo: string, ref: string): void {
    if (!this.known.has(repo)) this.known.set(repo, new Set());
    this.known.get(repo)!.add(ref);
  }

  fetchRef(repo: string, ref: string, o: { depth?: number } = {}): Promise<string | null> {
    const r = fullRef(ref);
    return this.run(async (e) => {
      const got = await e.fetch(await this.remote(repo, false), [r], { updateRefs: !isFork(repo), ...(o.depth ? { depth: o.depth } : {}) });
      if (!isFork(repo)) this.remember(repo, r);
      return got[r] ?? null;
    });
  }

  private cacheTree(tree: string, files: Files): void {
    this.trees.delete(tree);
    this.trees.set(tree, files);
    while (this.trees.size > EngineGitOps.TREE_CACHE) this.trees.delete(this.trees.keys().next().value as string);
  }

  /** The tree oid of a commit or tree. */
  private async treeOid(e: GitEngine, oid: string): Promise<string> {
    if (this.trees.has(oid)) return oid;
    try {
      return (await e.readCommit(oid)).tree;
    } catch (err) {
      if (err instanceof GitEngineError && err.code !== "MISSING_OBJECT" && err.code !== "NOT_FOUND") return oid; // not a commit: a tree
      throw err;
    }
  }

  /** engine.readFiles(tree), from the cache when possible (a copy: callers may mutate it). */
  private async filesOf(e: GitEngine, oid: string): Promise<Files> {
    const tree = await this.treeOid(e, oid);
    const hit = this.trees.get(tree);
    if (hit) {
      this.cacheTree(tree, hit);
      return { ...hit };
    }
    const files = await e.readFiles(tree);
    this.cacheTree(tree, files);
    return { ...files };
  }

  /** readFiles(toTree) derived from a cached snapshot of `from` plus the paths that differ. */
  private async derivedFiles(e: GitEngine, from: string, toTree: string): Promise<Files> {
    const fromTree = await this.treeOid(e, from);
    const base = this.trees.get(fromTree);
    if (!base) {
      const files = await e.readFiles(toTree);
      this.cacheTree(toTree, files);
      return { ...files };
    }
    const hit = this.trees.get(toTree);
    if (hit) return { ...hit };
    const out: Files = { ...base };
    for (const c of await e.changedPaths(fromTree, toTree)) {
      if (c.status === "deleted") {
        delete out[c.path];
        continue;
      }
      const text = await e.readFile(toTree, c.path); // null: binary, non-UTF-8 or not a regular file (readFiles omits those too)
      if (text === null) delete out[c.path];
      else out[c.path] = text;
    }
    this.cacheTree(toTree, out);
    return { ...out };
  }

  readFiles(oid: string): Promise<Files> {
    return this.run((e) => this.withHydrate(e, () => this.filesOf(e, oid)));
  }

  readPaths(oid: string, paths: string[]): Promise<Files> {
    return this.run((e) =>
      this.withHydrate(e, async () => {
        const tree = await this.treeOid(e, oid);
        const hit = this.trees.get(tree);
        const out: Files = {};
        for (const p of paths) {
          const text = hit ? hit[p] : await e.readFile(tree, p);
          if (typeof text === "string") out[p] = text;
        }
        return out;
      }),
    );
  }

  changedPaths(from: string, to: string): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]> {
    return this.run((e) => this.withHydrate(e, () => e.changedPaths(from, to)));
  }

  mergeTrees(o: { base: string; ours: string; theirs: string; exclude?: string[] }): Promise<MergeOutcome> {
    return this.run((e) =>
      this.withHydrate(e, async () => {
        const m = await e.mergeTrees(o.base, o.ours, o.theirs, { exclude: o.exclude ?? [] });
        if (!m.clean) return { clean: false, files: {}, conflicts: [...new Set(m.conflicts.map((c) => c.path))] };
        let files = await this.derivedFiles(e, o.ours, m.tree);
        if (o.exclude?.length) files = Object.fromEntries(Object.entries(files).filter(([p]) => !o.exclude!.some((x) => p.startsWith(x))));
        return { clean: true, files, conflicts: [], tree: m.tree };
      }),
    );
  }

  /**
   * Commit a full text snapshot. With a parent, only the text delta is applied on top of the
   * parent's tree, so binary files and file modes the snapshot cannot express are preserved.
   */
  commitFiles(o: { files: Files; parents: string[]; message: string; author: Identity; committer?: Identity; tree?: string }): Promise<string> {
    return this.run((e) =>
      this.withHydrate(e, async () => {
        let tree = o.tree;
        if (!tree) {
          const parent = o.parents[0] ?? null;
          if (parent) {
            const before = await this.filesOf(e, parent);
            const set: Files = {};
            for (const [p, s] of Object.entries(o.files)) if (before[p] !== s) set[p] = s;
            const del = Object.keys(before).filter((p) => !(p in o.files));
            tree = await e.writeTree(parent, { set, delete: del });
          } else {
            tree = await e.writeTree(null, { set: o.files });
          }
        }
        return e.commit({ tree, parents: o.parents, message: o.message, author: sig(o.author), committer: sig(o.committer ?? o.author) });
      }),
    );
  }

  push(repo: string, ref: string, oid: string, expectedOld: string | null): Promise<PushOutcome> {
    const r = fullRef(ref);
    return this.run(async (e) => {
      try {
        const res = await this.withHydrate(e, async () => e.push(await this.remote(repo, true), [{ ref: r, oid, expectedOld: expectedOld ?? ZERO_OID }]));
        const one = res.results[0];
        if (!isFork(repo)) this.remember(repo, r);
        return res.ok ? { ok: true } : { ok: false, error: one?.reason ?? res.remoteMessages ?? "rejected", current: one?.observed ?? null };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    });
  }

  pushRefs(repo: string, updates: RefUpdate[]): Promise<PushOutcome> {
    return this.run(async (e) => {
      try {
        const remote = await this.remote(repo, true);
        const all = updates.map((u) => ({ ref: fullRef(u.ref), oid: u.oid, expectedOld: u.expectedOld ?? ZERO_OID }));
        if (!isFork(repo)) for (const u of all) this.remember(repo, u.ref);
        if (all.length > 1 && !this.noAtomic) {
          try {
            const res = await this.withHydrate(e, () => e.push(remote, all, { atomic: true }));
            if (res.ok) return { ok: true };
            const bad = res.results.find((x) => !x.ok);
            return { ok: false, error: bad?.reason ?? res.remoteMessages ?? "rejected", current: bad?.observed ?? null };
          } catch (err) {
            if (!(err instanceof GitEngineError && err.code === "UNSUPPORTED" && /atomic/.test(err.message))) throw err;
            this.noAtomic = true;
            log("git", "the server does not advertise atomic pushes: multi-ref pushes are sequenced, the first ref decides");
          }
        }
        // Real Artifacts does not advertise `atomic`. The first ref (live) is the deciding CAS and goes
        // alone, so a lost race moves nothing; the rest (notes, verified) follow only once it moved.
        const first = await this.withHydrate(e, () => e.push(remote, all.slice(0, 1)));
        if (!first.ok) {
          const one = first.results[0];
          return { ok: false, error: one?.reason ?? first.remoteMessages ?? "rejected", current: one?.observed ?? null };
        }
        if (all.length === 1) return { ok: true };
        const rest = await e.push(remote, all.slice(1)).catch((err) => ({ ok: false, results: [] as { ref: string; ok: boolean }[], err: errMsg(err) }));
        if (rest.ok) return { ok: true };
        const partial = all.slice(1).map((u) => u.ref).filter((r) => !rest.results.find((x) => x.ref === r)?.ok);
        log("git", `${all[0].ref} moved but ${partial.join(", ")} did not: ${"err" in rest ? rest.err : JSON.stringify(rest.results)}`);
        return { ok: true, partial };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    });
  }

  editTree(base: string, edits: CarriedEntry[]): Promise<string> {
    return this.run((e) =>
      this.withHydrate(e, () => {
        const map: Record<string, { mode: string; content: Uint8Array } | null> = {};
        for (const x of edits) map[x.path] = x.content === null ? null : { mode: x.mode, content: x.content };
        return e.editTree(base, map);
      }),
    );
  }

  diffEntries(from: string, to: string, o: { exclude?: string[] } = {}): Promise<CarriedEntry[] | null> {
    return this.run((e) =>
      this.withHydrate(e, async () => {
        const skip = (p: string) => (o.exclude ?? []).some((x) => p.startsWith(x));
        const changed = (await e.changedPaths(from, to)).filter((c) => !skip(c.path));
        if (!changed.length) return [];
        const entries = new Map((await e.listFiles(to)).map((f) => [f.path, f]));
        const out: CarriedEntry[] = [];
        for (const c of changed) {
          if (c.status === "deleted") {
            out.push({ path: c.path, mode: "", content: null });
            continue;
          }
          const f = entries.get(c.path);
          if (!f || (f.mode !== "100644" && f.mode !== "100755")) return null; // symlink / submodule: not carried
          const bytes = await e.readFileBytes(to, c.path);
          if (!bytes) return null;
          out.push({ path: c.path, mode: f.mode, content: bytes });
        }
        return out;
      }),
    );
  }

  addNote(o: { notesRef: string; target: string; text: string; parent: string | null; author: Identity }): Promise<string> {
    return this.run((e) =>
      this.withHydrate(e, async () => {
        if (o.parent) await e.setRef(o.notesRef, o.parent);
        else await e.deleteRef(o.notesRef);
        return e.addNote(o.notesRef, o.target, o.text, { author: sig(o.author) });
      }),
    );
  }

  readNote(notesRef: string, target: string): Promise<string | null> {
    return this.run((e) => this.withHydrate(e, () => e.readNote(notesRef, target)));
  }

  readCommit(oid: string): Promise<CommitInfo> {
    return this.run((e) =>
      this.withHydrate(e, async () => {
        const c = await e.readCommit(oid);
        return { oid: c.oid, message: c.message, parents: c.parents, tree: c.tree, author: { name: c.author.name, email: c.author.email, timestamp: c.author.timestamp } };
      }),
    );
  }

  log(oid: string, o: { limit?: number } = {}): Promise<CommitInfo[]> {
    return this.run((e) =>
      this.withHydrate(e, async () =>
        (await e.log(oid, { limit: o.limit ?? 100, firstParent: true })).map((c) => ({ oid: c.oid, message: c.message, parents: c.parents, tree: c.tree, author: { name: c.author.name, email: c.author.email, timestamp: c.author.timestamp } })),
      ),
    );
  }

  blame(oid: string, path: string): Promise<BlameLine[]> {
    return this.run((e) => this.withHydrate(e, async () => (await e.blame(oid, path)).map((l) => ({ line: l.line, commit: l.commit, content: l.text }))));
  }

  isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return this.run((e) =>
      this.withHydrate(e, async () => {
        if (ancestor === descendant) return true;
        const seen = new Set<string>();
        const stack = [descendant];
        while (stack.length && seen.size < 20_000) {
          const c = stack.pop()!;
          if (seen.has(c)) continue;
          seen.add(c);
          if (c === ancestor) return true;
          if (!e.hasObject(c)) continue;
          for (const p of (await e.readCommit(c)).parents) stack.push(p);
        }
        return false;
      }),
    );
  }
}

registerGitFactory((o) => new EngineGitOps(o));

/** The engine-backed GitOps without the registry (unit tests). */
export function createEngineGitOps(o: GitFactoryOptions): GitOps {
  return new EngineGitOps(o);
}
