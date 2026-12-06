// Shared test helpers: an emulator per test file (ports 8790-8799 via the emulator's harness),
// repos seeded with the real git CLI under an isolated git config (never the sandbox's global one).
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  bearerEnv,
  git,
  gitOk,
  makeGitEnv,
  restClient,
  startEmulatorProcess,
  // @ts-ignore: plain JS module without types
} from "../../../emulator/harness.mjs";
import type { Remote } from "../src/index.ts";

export { bearerEnv, git, gitOk };

export interface GitResult {
  code: number;
  stdout: string;
  stdoutBuf: Buffer;
  stderr: string;
}

export interface Ctx {
  work: string;
  genv: Record<string, string>;
  emu: { baseUrl: string; port: number; stop(): Promise<unknown>; gitUrl(ns: string, repo: string): string };
  api: (method: string, p: string, body?: unknown) => Promise<{ status: number; json: any; text: string }>;
  ns: string;
}

export async function setup(ns = "holdout", o: { atomic?: boolean } = {}): Promise<Ctx> {
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), "holdout-git-test-"));
  const genv = makeGitEnv(work);
  const emu = await startEmulatorProcess({ extraArgs: ["--quiet", ...(o.atomic ? ["--atomic"] : [])] });
  const api = restClient(emu, ns);
  return { work, genv, emu, api, ns };
}

export async function teardown(ctx: Ctx | undefined): Promise<void> {
  if (!ctx) return;
  await ctx.emu.stop();
  await fsp.rm(ctx.work, { recursive: true, force: true });
}

export interface RepoHandle {
  name: string;
  remote: Remote;
  /** env for git CLI with Bearer auth for this repo */
  authEnv: Record<string, string>;
}

export async function createRepo(ctx: Ctx, name: string): Promise<RepoHandle> {
  const r = await ctx.api("POST", "/repos", { name, default_branch: "live" });
  if (r.status !== 200) throw new Error(`create repo ${name}: ${r.status} ${r.text}`);
  const repo = r.json.result;
  return { name, remote: { url: repo.remote, token: repo.token }, authEnv: { ...ctx.genv, ...bearerEnv(repo.token) } };
}

export async function createToken(ctx: Ctx, name: string, scope: "read" | "write" = "read"): Promise<{ id: string; plaintext: string }> {
  const r = await ctx.api("POST", `/tokens`, { repo: name, scope, ttl: 3600 });
  if (r.status !== 200) throw new Error(`token: ${r.status} ${r.text}`);
  return { id: r.json.result.id, plaintext: r.json.result.plaintext };
}

export async function revokeToken(ctx: Ctx, id: string): Promise<void> {
  const r = await ctx.api("DELETE", `/tokens/${id}`);
  if (r.status !== 200) throw new Error(`revoke: ${r.status} ${r.text}`);
}

let dateCounter = 1_700_000_000;
/** Deterministic, strictly increasing commit dates for the git CLI. */
export function nextDateEnv(): Record<string, string> {
  dateCounter += 60;
  const d = `${dateCounter} +0000`;
  return { GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d };
}

/** A local work tree (git CLI). */
export class WorkTree {
  readonly dir: string;
  readonly ctx: Ctx;
  constructor(ctx: Ctx, dir: string) {
    this.ctx = ctx;
    this.dir = dir;
  }
  static async init(ctx: Ctx, name: string, branch = "live"): Promise<WorkTree> {
    const dir = path.join(ctx.work, name);
    await gitOk(["init", "-q", "-b", branch, dir], { env: ctx.genv });
    return new WorkTree(ctx, dir);
  }
  static async clone(ctx: Ctx, repo: RepoHandle, name: string, args: string[] = []): Promise<WorkTree> {
    const dir = path.join(ctx.work, name);
    await gitOk(["clone", "-q", ...args, repo.remote.url, dir], { env: repo.authEnv });
    return new WorkTree(ctx, dir);
  }
  async git(args: string[], env: Record<string, string> = {}, input?: string): Promise<string> {
    return (await gitOk(args, { cwd: this.dir, env: { ...this.ctx.genv, ...env }, input })).stdout;
  }
  async gitRaw(args: string[], env: Record<string, string> = {}, input?: string): Promise<GitResult> {
    return git(args, { cwd: this.dir, env: { ...this.ctx.genv, ...env }, input });
  }
  async write(files: Record<string, string | Buffer | null>): Promise<void> {
    for (const [p, content] of Object.entries(files)) {
      const full = path.join(this.dir, p);
      if (content === null) {
        await fsp.rm(full, { recursive: true, force: true });
        continue;
      }
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, content);
    }
  }
  /** Writes files (null deletes) and commits with a deterministic date. Returns the new HEAD. */
  async commit(files: Record<string, string | Buffer | null>, message: string): Promise<string> {
    await this.write(files);
    await this.git(["add", "-A"]);
    await this.git(["commit", "-q", "--allow-empty", "-m", message], nextDateEnv());
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }
  async head(): Promise<string> {
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }
  async push(repo: RepoHandle, refspec: string, extra: string[] = []): Promise<void> {
    await gitOk(["push", "-q", ...extra, repo.remote.url, refspec], { cwd: this.dir, env: repo.authEnv });
  }
  async fetch(repo: RepoHandle, refspecs: string[]): Promise<void> {
    await gitOk(["fetch", "-q", repo.remote.url, ...refspecs], { cwd: this.dir, env: repo.authEnv });
  }
  async treeOf(rev: string): Promise<string> {
    return (await this.git(["rev-parse", `${rev}^{tree}`])).trim();
  }
}

export async function remoteRef(repo: RepoHandle, ref: string, ctx: Ctx): Promise<string | null> {
  const r = await gitOk(["ls-remote", repo.remote.url, ref], { env: repo.authEnv });
  const line = r.stdout.split("\n").find((l: string) => l.endsWith(`\t${ref}`));
  return line ? line.split("\t")[0] : null;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
