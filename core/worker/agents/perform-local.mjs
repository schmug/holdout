// A minimal attempt performer for tests (core/recipes' performAttempt is the real one): clone the
// attempt fork with the git CLI, apply a plain-function recipe, write .holdout/{recipe.mjs,meta.json},
// commit with provenance trailers and push branch `live`. The token travels only in an env var
// (http.extraHeader via GIT_CONFIG_COUNT), never in a URL or a config file.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeGitEnv, gitOk, git } from '../../../emulator/harness.mjs';
import { scopedBearerEnv, withNetworkEnv } from './client.mjs';

async function readTree(dir) {
  const out = {};
  async function walk(rel) {
    for (const e of await fsp.readdir(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(p);
      else out[p] = await fsp.readFile(path.join(dir, p), 'utf8');
    }
  }
  await walk('');
  return out;
}

export async function performLocal({ claim, agent, recipeName, recipe, post = null, baseDir }) {
  const work = baseDir ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'holdout-agent-')));
  const env = withNetworkEnv(makeGitEnv(path.join(work, 'gitenv')));
  const auth = scopedBearerEnv(claim.remote, claim.token, env);
  const repo = path.join(work, 'repo');
  const t0 = Date.now();
  await gitOk(['clone', '-q', '--branch', claim.branch ?? 'live', claim.remote, repo], { env: auth });
  const files = await readTree(repo);
  const { changed = {}, deleted = [] } = await recipe.apply(files, { intent: claim.intent });
  for (const p of deleted) await fsp.rm(path.join(repo, p), { force: true });
  for (const [p, s] of Object.entries(changed)) {
    await fsp.mkdir(path.dirname(path.join(repo, p)), { recursive: true });
    await fsp.writeFile(path.join(repo, p), s);
  }
  const meta = {
    intentId: claim.intentId, attemptId: claim.attemptId, agentId: agent.agentId, model: agent.model, keyId: agent.keyId,
    recipeKind: recipe.kind, summary: recipe.summary, recipe: recipeName,
  };
  await fsp.mkdir(path.join(repo, '.holdout'), { recursive: true });
  await fsp.writeFile(path.join(repo, '.holdout/meta.json'), JSON.stringify(meta, null, 2) + '\n');
  await fsp.writeFile(path.join(repo, '.holdout/recipe.mjs'), recipe.source ?? `// ${recipeName}\nexport const meta = { kind: ${JSON.stringify(recipe.kind)} };\nexport default ${recipe.apply.toString()};\n`);
  if (post) await fsp.writeFile(path.join(repo, '.holdout/post.test.js'), post);
  await gitOk(['add', '-A'], { cwd: repo, env });
  const msg = [`${claim.intent.title}`, '', recipe.summary, '', `Intent-Id: ${claim.intentId}`, `Attempt-Id: ${claim.attemptId}`, `Agent-Id: ${agent.agentId}`, `Model: ${agent.model}`, `Key-Id: ${agent.keyId}`, ''].join('\n');
  await gitOk(['-c', `user.name=${agent.agentId}`, '-c', 'user.email=agent@agents.holdout.invalid', 'commit', '-q', '-m', msg], { cwd: repo, env });
  const head = (await gitOk(['rev-parse', 'HEAD'], { cwd: repo, env })).stdout.trim();
  const push = await git(['push', '--porcelain', claim.remote, 'HEAD:refs/heads/live'], { cwd: repo, env: auth });
  if (!baseDir) await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  return { ok: push.code === 0, commit: head, pushCode: push.code, pushStderr: push.stderr.replace(/art_v\d+_[A-Za-z0-9_]+(\?expires=\d+)?/g, '[redacted-token]'), ms: Date.now() - t0 };
}

/** Push an arbitrary commit with a given token (used to prove revoked tokens get 401). */
export async function tryPush({ remote, token, baseDir }) {
  const work = baseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-push-'));
  const env = withNetworkEnv(makeGitEnv(path.join(work, 'gitenv')));
  const repo = path.join(work, 'r');
  await gitOk(['init', '-q', '-b', 'live', repo], { env });
  await fsp.writeFile(path.join(repo, 'x.txt'), 'after revocation\n');
  await gitOk(['add', '-A'], { cwd: repo, env });
  await gitOk(['commit', '-q', '-m', 'push after revocation'], { cwd: repo, env });
  const r = await git(['push', '--porcelain', remote, 'HEAD:refs/heads/live'], { cwd: repo, env: scopedBearerEnv(remote, token, env) });
  if (!baseDir) fs.rmSync(work, { recursive: true, force: true });
  // real Artifacts answers a revoked token with 403 (2026-10-03), the emulator with 401
  const unauthorized = /\b40[13]\b|Authentication failed|could not read Username|terminal prompts disabled/i.test(r.stderr);
  return { code: r.code, unauthorized, stderr: r.stderr.replace(/art_v\d+_[A-Za-z0-9_]+(\?expires=\d+)?/g, '[redacted-token]').slice(0, 300) };
}

/** The refs a fork advertises to the holder of `token` (git ls-remote; the token stays in env). */
export async function lsRemoteRefs({ remote, token, baseDir }) {
  const work = await fsp.mkdtemp(path.join(baseDir ?? os.tmpdir(), 'holdout-ls-'));
  const env = withNetworkEnv(makeGitEnv(path.join(work, 'gitenv')));
  const r = await git(['ls-remote', remote], { env: scopedBearerEnv(remote, token, env) });
  if (!baseDir) fs.rmSync(work, { recursive: true, force: true });
  if (r.code !== 0) throw new Error(`ls-remote exit ${r.code}: ${r.stderr.replace(/art_v\d+_[A-Za-z0-9_]+(\?expires=\d+)?/g, '[redacted-token]').slice(0, 200)}`);
  return r.stdout.toString().split('\n').map((l) => l.split('\t')[1]).filter((x) => x && x !== 'HEAD').sort();
}
