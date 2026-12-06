// What a scripted agent does after claiming an attempt: clone its fork, run its recipe on a
// text snapshot, apply the result, add .holdout/{recipe.mjs, post.test.js, meta.json}, commit with
// provenance trailers and push to `live` on the fork. The push event triggers evaluation.
//
//   const { commit, recipeHash, ms } = await performAttempt({
//     remote, token, base,                     // from POST /intents/:id/claim
//     intent: { id, title, goal, scope },      // or just the intent id
//     recipePath, postPath,                    // recipe module + optional postconditions
//     agent: { agentId, model, keyId }, attemptId, recipeKind: "codemod", summary,
//     workdir, gitEnv,                         // isolated git env (see emulator/harness.mjs makeGitEnv)
//   });
//
// The token travels only in the environment (GIT_CONFIG_COUNT / http.extraHeader), never in a
// URL, a config file or an error message.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { runRecipeNode } from "./run-node.mjs";

export class AttemptError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "AttemptError";
    this.code = code; // NEEDS_REPLAN | RECIPE_ERROR | NO_CHANGE | GIT | INPUT
    Object.assign(this, extra);
  }
}

export const TRAILER_KEYS = ["Intent-Id", "Attempt-Id", "Agent-Id", "Model", "Key-Id"];

export function sha256Hex(s) {
  return createHash("sha256").update(s).digest("hex");
}

/** git env with Bearer auth appended via GIT_CONFIG_COUNT (keeps any existing GIT_CONFIG_* entries). */
export function withBearer(gitEnv, token) {
  const env = { ...gitEnv };
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  env[`GIT_CONFIG_KEY_${n}`] = "http.extraHeader";
  env[`GIT_CONFIG_VALUE_${n}`] = `Authorization: Bearer ${token}`;
  env.GIT_CONFIG_COUNT = String(n + 1);
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function gitRun(args, { cwd, env, input, timeoutMs = 60_000, secret } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let err = "";
    const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(t);
      const scrub = (s) => (secret ? s.split(secret).join("<redacted>") : s);
      resolve({ code, stdout: scrub(Buffer.concat(out).toString("utf8")), stderr: scrub(err) });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? undefined);
  });
}

async function gitOk(args, opts) {
  const r = await gitRun(args, opts);
  if (r.code !== 0) throw new AttemptError("GIT", `git ${args[0]} failed (exit ${r.code}): ${r.stderr.trim().slice(0, 1000)}`, { stderr: r.stderr });
  return r;
}

/** Text snapshot of the tracked files of a work tree (no .holdout/, no binaries, no symlinks or submodules). */
export async function snapshotTextFiles(dir, env) {
  const ls = await gitOk(["ls-files", "-s", "-z"], { cwd: dir, env });
  const files = {};
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const entry of ls.stdout.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const mode = entry.slice(0, 6);
    const p = entry.slice(tab + 1);
    if (mode === "120000" || mode === "160000") continue;
    if (p === ".holdout" || p.startsWith(".holdout/")) continue;
    const buf = await fsp.readFile(path.join(dir, p));
    if (buf.includes(0)) continue;
    try {
      files[p] = decoder.decode(buf);
    } catch {
      /* not UTF-8: not a text file */
    }
  }
  return files;
}

export function commitMessage({ title, summary, trailers }) {
  const subject = String(summary || title || "attempt").split("\n")[0].trim();
  const body = title && summary && title !== summary ? `\n\n${String(title).trim()}` : "";
  const lines = TRAILER_KEYS.filter((k) => trailers[k]).map((k) => `${k}: ${trailers[k]}`);
  return `${subject}${body}\n\n${lines.join("\n")}\n`;
}

export async function performAttempt(opts) {
  const t0 = performance.now();
  const {
    remote,
    token,
    base = null,
    intent,
    recipePath,
    recipeSource: recipeSourceIn,
    postPath,
    postSource: postSourceIn,
    agent,
    attemptId,
    recipeKind = "codemod",
    summary,
    workdir,
    gitEnv,
    branch = "live",
    symbols,
  } = opts ?? {};
  for (const [k, v] of Object.entries({ remote, token, attemptId, workdir })) {
    if (typeof v !== "string" || !v) throw new AttemptError("INPUT", `performAttempt: ${k} is required`);
  }
  if (!gitEnv || typeof gitEnv !== "object") throw new AttemptError("INPUT", "performAttempt: gitEnv is required (use an isolated git config)");
  if (!agent || !agent.agentId || !agent.model || !agent.keyId) throw new AttemptError("INPUT", "performAttempt: agent { agentId, model, keyId } is required");
  if (!["codemod", "llm", "manual"].includes(recipeKind)) throw new AttemptError("INPUT", `performAttempt: bad recipeKind ${recipeKind}`);
  const remoteUrl = new URL(remote);
  if (remoteUrl.username || remoteUrl.password) throw new AttemptError("INPUT", "performAttempt: credentials must not be embedded in the remote URL");
  const intentObj = typeof intent === "string" ? { id: intent } : { ...(intent ?? {}) };
  const intentId = opts.intentId ?? intentObj.id ?? intentObj.intentId;
  if (!intentId) throw new AttemptError("INPUT", "performAttempt: intent id is required (intent: string | { id })");
  intentObj.id = intentId;
  delete intentObj.hiddenTests;

  const recipeSource = recipeSourceIn ?? (recipePath ? await fsp.readFile(recipePath, "utf8") : null);
  if (!recipeSource) throw new AttemptError("INPUT", "performAttempt: recipePath (or recipeSource) is required");
  const postSource = postSourceIn ?? (postPath ? await fsp.readFile(postPath, "utf8") : null);
  const recipeHash = `sha256:${sha256Hex(recipeSource)}`;

  const name = String(agent.agentId).replace(/^agent:/, "");
  const env = {
    ...withBearer(gitEnv, token),
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: `${name}@agents.invalid`,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: `${name}@agents.invalid`,
  };
  const git = (args, o = {}) => gitOk(args, { env, secret: token, ...o });

  await fsp.mkdir(workdir, { recursive: true });
  const dir = path.join(workdir, attemptId);
  if (existsSync(dir)) throw new AttemptError("INPUT", `performAttempt: ${dir} already exists`);
  await git(["clone", "--quiet", "--no-tags", "--branch", branch, remote, dir]);
  let head = (await git(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  if (base && head !== base) {
    const has = await gitRun(["cat-file", "-e", `${base}^{commit}`], { cwd: dir, env });
    if (has.code !== 0) throw new AttemptError("GIT", `base ${base} is not in the fork (its ${branch} is at ${head})`);
    await git(["checkout", "-q", "-B", branch, base], { cwd: dir });
    head = base;
  }

  const files = await snapshotTextFiles(dir, env);
  const r = await runRecipeNode({ recipeSource, files, ctx: { intent: intentObj, base: head, symbols } });
  if (!r.ok) {
    if (r.needsReplan) throw new AttemptError("NEEDS_REPLAN", `recipe needs re-planning: ${r.needsReplan}`, { needsReplan: r.needsReplan });
    throw new AttemptError("RECIPE_ERROR", `recipe failed: ${r.error}`, { recipeError: r.error });
  }
  const changedPaths = Object.keys(r.changed);
  if (!changedPaths.length && !r.deleted.length) throw new AttemptError("NO_CHANGE", r.alreadyApplied ? "recipe is already applied on this base" : "recipe produced no changes", { alreadyApplied: r.alreadyApplied });

  for (const p of changedPaths) {
    const full = path.join(dir, p);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, r.changed[p]);
  }
  for (const p of r.deleted) await fsp.rm(path.join(dir, p), { force: true });

  const holdout = path.join(dir, ".holdout");
  await fsp.rm(holdout, { recursive: true, force: true });
  await fsp.mkdir(holdout, { recursive: true });
  await fsp.writeFile(path.join(holdout, "recipe.mjs"), recipeSource);
  if (postSource) await fsp.writeFile(path.join(holdout, "post.test.js"), postSource);
  const meta = {
    intentId,
    attemptId,
    agentId: agent.agentId,
    model: agent.model,
    keyId: agent.keyId,
    recipeKind,
    summary: summary ?? intentObj.title ?? "",
    base: head,
    recipeHash,
    renames: r.renames,
  };
  await fsp.writeFile(path.join(holdout, "meta.json"), JSON.stringify(meta, null, 2) + "\n");

  await git(["add", "-A"], { cwd: dir });
  const message = commitMessage({
    title: intentObj.title ? `${intentObj.title} (${intentId})` : null,
    summary: meta.summary || `attempt ${attemptId}`,
    trailers: { "Intent-Id": intentId, "Attempt-Id": attemptId, "Agent-Id": agent.agentId, Model: agent.model, "Key-Id": agent.keyId },
  });
  await git(["-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "--cleanup=whitespace", "-F", "-"], { cwd: dir, input: message });
  const commit = (await git(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  const push = await gitRun(["push", "--porcelain", "origin", `HEAD:refs/heads/${branch}`], { cwd: dir, env, secret: token });
  if (push.code !== 0) throw new AttemptError("GIT", `push to ${branch} failed (exit ${push.code}): ${(push.stderr + push.stdout).trim().slice(0, 1000)}`);
  return {
    commit,
    recipeHash,
    ms: Math.round(performance.now() - t0),
    base: head,
    changed: changedPaths,
    deleted: r.deleted,
    renames: r.renames,
    dir,
  };
}
