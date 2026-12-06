// The git operations the control plane needs, behind one small interface (GitOps).
// Implemented on top of core/git's GitEngine (isomorphic-git over an in-memory fs) once that
// package is READY; see makeGit() below. Everything is addressed by Artifacts repo name; tokens
// come from the TokenCache and travel only in the Authorization header.
import type { Env } from "./env";
import type { OpMeter, TokenCache } from "./artifacts";

export type Files = Record<string, string>;

export interface Identity {
  name: string;
  email: string;
  timestamp?: number; // seconds
}

export interface CommitInfo {
  oid: string;
  message: string;
  parents: string[];
  tree?: string;
  author?: Identity;
}

export interface MergeOutcome {
  clean: boolean;
  files: Files;
  conflicts: string[];
  /** the merged tree (when clean): committing it preserves binary files and modes */
  tree?: string;
}

export interface PushOutcome {
  ok: boolean;
  error?: string;
  /** the ref's value on the server after a failed CAS, when known */
  current?: string | null;
  /**
   * ok with a non-atomic server only: refs after the first that did not move. The first ref (live)
   * is the deciding CAS and did move; the caller must resync these refs from the server.
   */
  partial?: string[];
}

/** One ref of an atomic multi-ref push. expectedOld null = the ref must not exist. */
export interface RefUpdate {
  ref: string;
  oid: string;
  expectedOld: string | null;
}

/** A regular file of a tree diff with its exact mode and bytes (content null = deleted). */
export interface CarriedEntry {
  path: string;
  mode: string;
  content: Uint8Array | null;
}

export interface BlameLine {
  line: number;
  commit: string;
  content: string;
}

export interface GitOps {
  /** Fetch `ref` (e.g. "live", "refs/notes/evidence") of an Artifacts repo into the local store. Returns its oid, or null if the ref is missing. depth: shallow fetch. */
  fetchRef(repo: string, ref: string, o?: { depth?: number }): Promise<string | null>;
  /** The refs a repo advertises (one info/refs request, nothing downloaded): full ref name -> oid. */
  lsRefs(repo: string): Promise<Record<string, string>>;
  /** Text snapshot of a commit's tree. */
  readFiles(oid: string): Promise<Files>;
  /** Text of some paths of a commit's tree (missing, binary or non-regular files are left out). */
  readPaths(oid: string, paths: string[]): Promise<Files>;
  /** Paths that differ between two commits or trees. */
  changedPaths(from: string, to: string): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]>;
  /** 3-way tree merge. Paths under `exclude` prefixes are dropped from `files`. */
  mergeTrees(o: { base: string; ours: string; theirs: string; exclude?: string[] }): Promise<MergeOutcome>;
  /** Write a commit whose tree is `tree` when given, else `files` (applied as a text delta on the first parent). */
  commitFiles(o: { files: Files; parents: string[]; message: string; author: Identity; committer?: Identity; tree?: string }): Promise<string>;
  /** Compare-and-swap update of one ref on the remote. expectedOld null = the ref must not exist. */
  push(repo: string, ref: string, oid: string, expectedOld: string | null): Promise<PushOutcome>;
  /** Atomic compare-and-swap update of several refs in one receive-pack (all or nothing). */
  pushRefs(repo: string, updates: RefUpdate[]): Promise<PushOutcome>;
  /** The tree of `base` with explicit entry edits applied (an attempt's changes carried from its evaluation). */
  editTree(base: string, edits: CarriedEntry[]): Promise<string>;
  /**
   * Regular-file changes from `from` to `to` (exact modes and bytes; paths under `exclude` skipped),
   * or null when a change is not a regular file (symlink, submodule) and cannot be carried.
   */
  diffEntries(from: string, to: string, o?: { exclude?: string[] }): Promise<CarriedEntry[] | null>;
  /** Add (or replace) a note on `target` under `notesRef`; returns the new notes commit (not pushed). */
  addNote(o: { notesRef: string; target: string; text: string; parent: string | null; author: Identity }): Promise<string>;
  readNote(notesRef: string, target: string): Promise<string | null>;
  readCommit(oid: string): Promise<CommitInfo>;
  log(oid: string, o?: { limit?: number }): Promise<CommitInfo[]>;
  /** First-parent blame of `path` at `oid`. */
  blame(oid: string, path: string): Promise<BlameLine[]>;
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  /**
   * Register refs of a (non-fork) repo to re-fetch when an object is missing. The engine is
   * memory-only: after a Durable Object eviction the stored tips survive but the objects do not.
   */
  track(repo: string, refs: string[]): void;
  /** Release memory held for the repo (optional). */
  dispose?(): void;
}

export interface GitFactoryOptions {
  env: Env;
  tokens: TokenCache;
  /** default scope for tokens minted for fetches */
  readScope?: "read" | "write";
  /** Artifacts op meter for git HTTP requests (default: LedgerDO when bound, else none). */
  meter?: OpMeter;
}

// Filled in by ./git-engine.ts (Phase 2). Kept as an indirection so the DOs compile and run
// their non-git paths before core/git is ready.
let factory: ((o: GitFactoryOptions) => GitOps) | null = null;

export function registerGitFactory(f: (o: GitFactoryOptions) => GitOps): void {
  factory = f;
}

export function makeGit(o: GitFactoryOptions): GitOps {
  if (!factory) throw new Error("git engine not available (core/git not integrated yet)");
  return factory(o);
}

export const BOT: Identity = { name: "holdout trunk", email: "trunk@holdout.invalid" };

export function agentIdentity(agentId: string): Identity {
  const handle = agentId.replace(/^agent:/, "").replace(/[^A-Za-z0-9._-]/g, "-") || "agent";
  return { name: agentId, email: `${handle}@agents.holdout.invalid` };
}
