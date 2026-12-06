// Agent-side attempt performer for the scale run, with a local object cache and fewer git round
// trips than core/recipes' performAttempt() (which clones every fork into a fresh work tree).
//
// What reaches the platform is the same: one commit on the claimed base with the recipe's change
// plus .holdout/{recipe.mjs, meta.json, post.test.js?}, the same trailers and author, pushed to
// `live` on the agent's fork with the agent's fork-scoped token. What changes is how the agent
// builds it:
//
//   performAttempt (clone)           this module (cache)
//   git clone <fork>   (full pack)   base already in the local cache?  -> no request at all
//   rev-parse, ls-files, readFile    else one incremental fetch (haves = cached commits)
//   write files, add -A, commit      tree snapshot from memory (or ls-tree + one cat-file --batch)
//   rev-parse, push                  one `git fast-import` (commit from base + edits), one push
//
// A real agent keeps a warm clone and fetches incrementally; one cache shared by the swarm's
// agents is a simulation shortcut (they all fork the same trunk), documented in docs/scale.md.
// The token travels only in the environment (GIT_CONFIG_COUNT / http.extraHeader).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runRecipeNode } from '../../recipes/src/run-node.mjs';
import { AttemptError, commitMessage, sha256Hex, withBearer } from '../../recipes/src/perform-attempt.mjs';

function run(args, { cwd, env, input, timeoutMs = 120_000, secret } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn('git', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(t);
      const scrub = (s) => (secret ? s.split(secret).join('<redacted>') : s).replace(/art_v\d+_[A-Za-z0-9_]+(\?expires=\d+)?/g, '<redacted>');
      resolve({ code, stdout: Buffer.concat(out), stderr: scrub(err), ms: Date.now() - t0 });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

/** One bare repo of objects shared by the swarm's agents + an in-memory snapshot cache. */
export class AgentGitCache {
  constructor({ dir, gitEnv, maxTrees = 48 }) {
    this.dir = dir;
    this.gitEnv = gitEnv;
    this.maxTrees = maxTrees;
    this.known = new Set(); // commits present in the object store
    this.fetching = new Map(); // base -> Promise
    this.trees = new Map(); // commit -> Promise<{ files, modes }>
    this.stats = { fetches: 0, fetchMs: 0, fetchHits: 0, treeReads: 0, treeHits: 0, commits: 0, commitMs: 0, pushes: 0, pushMs: 0, gitProcesses: 0 };
    this.seq = 0;
  }

  async init() {
    fs.mkdirSync(this.dir, { recursive: true });
    await this.git(['init', '--quiet', '--bare', this.dir], { cwd: undefined });
    for (const [k, v] of [['gc.auto', '0'], ['core.logAllRefUpdates', 'false'], ['fetch.writeCommitGraph', 'false'], ['receive.autogc', 'false']]) {
      await this.git(['config', k, v]);
    }
    return this;
  }

  git(args, o = {}) {
    this.stats.gitProcesses++;
    return run(args, { cwd: this.dir, env: this.gitEnv, ...o });
  }

  /** Make sure `base` is in the object store (one incremental fetch from the fork if not). */
  async ensure(base, { remote, token, attemptId }) {
    if (this.known.has(base)) {
      this.stats.fetchHits++;
      return { fetched: false, ms: 0 };
    }
    const pending = this.fetching.get(base);
    if (pending) {
      const ok = await pending.catch(() => false);
      if (ok) {
        this.stats.fetchHits++;
        return { fetched: false, ms: 0 };
      }
    }
    const has = await this.git(['cat-file', '-e', `${base}^{commit}`]);
    if (has.code === 0) {
      this.known.add(base);
      this.stats.fetchHits++;
      return { fetched: false, ms: 0 };
    }
    const t0 = Date.now();
    const p = (async () => {
      const env = withBearer(this.gitEnv, token);
      // a unique ref per fetch keeps the commit reachable and makes it a "have" for later fetches
      const ref = `refs/cache/${attemptId}`;
      const r = await this.git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', remote, `+refs/heads/live:${ref}`], { env, secret: token });
      if (r.code !== 0) throw new AttemptError('GIT', `fetch of the fork failed (exit ${r.code}): ${r.stderr.trim().slice(0, 500)}`);
      const chk = await this.git(['cat-file', '-e', `${base}^{commit}`]);
      if (chk.code !== 0) throw new AttemptError('GIT', `base ${base} is not on the fork's live branch`);
      this.known.add(base);
      return true;
    })();
    this.fetching.set(base, p);
    try {
      await p;
    } finally {
      this.fetching.delete(base);
    }
    const ms = Date.now() - t0;
    this.stats.fetches++;
    this.stats.fetchMs += ms;
    return { fetched: true, ms };
  }

  /** Text snapshot of a commit (no .holdout/, no binaries, symlinks or submodules) + file modes. */
  snapshot(base) {
    let p = this.trees.get(base);
    if (p) {
      this.stats.treeHits++;
      this.trees.delete(base);
      this.trees.set(base, p); // LRU touch
      return p;
    }
    this.stats.treeReads++;
    p = (async () => {
      const ls = await this.git(['ls-tree', '-r', '-z', '--full-tree', base]);
      if (ls.code !== 0) throw new AttemptError('GIT', `ls-tree ${base} failed: ${ls.stderr.trim().slice(0, 300)}`);
      const entries = [];
      const modes = {};
      for (const rec of ls.stdout.toString('utf8').split('\0')) {
        if (!rec) continue;
        const tab = rec.indexOf('\t');
        const [mode, type, oid] = rec.slice(0, tab).split(' ');
        const p2 = rec.slice(tab + 1);
        if (type !== 'blob' || mode === '120000') continue;
        modes[p2] = mode;
        if (p2 === '.holdout' || p2.startsWith('.holdout/')) continue;
        entries.push({ path: p2, oid });
      }
      const files = {};
      if (entries.length) {
        const cat = await this.git(['cat-file', '--batch'], { input: entries.map((e) => e.oid).join('\n') + '\n' });
        if (cat.code !== 0) throw new AttemptError('GIT', `cat-file failed: ${cat.stderr.trim().slice(0, 300)}`);
        const buf = cat.stdout;
        const dec = new TextDecoder('utf-8', { fatal: true });
        let i = 0;
        for (const e of entries) {
          const nl = buf.indexOf(0x0a, i);
          const header = buf.toString('latin1', i, nl);
          const size = Number(header.split(' ')[2]);
          const body = buf.subarray(nl + 1, nl + 1 + size);
          i = nl + 1 + size + 1;
          if (body.includes(0)) continue;
          try {
            files[e.path] = dec.decode(body);
          } catch {
            /* not UTF-8 text */
          }
        }
      }
      return { files, modes };
    })();
    this.trees.set(base, p);
    p.catch(() => this.trees.delete(base));
    while (this.trees.size > this.maxTrees) this.trees.delete(this.trees.keys().next().value);
    return p;
  }

  /** One commit on `base` with `set` (path -> text) and `del` paths, via git fast-import. */
  async commit({ base, set, del, modes, message, who, ref }) {
    const t0 = Date.now();
    const when = `${Math.floor(Date.now() / 1000)} +0000`;
    const ident = `${who.name} <${who.email}> ${when}`;
    const parts = ['feature get-mark\n', `commit ${ref}\n`, 'mark :1\n', `author ${ident}\n`, `committer ${ident}\n`];
    const msg = Buffer.from(message, 'utf8');
    parts.push(`data ${msg.length}\n`, msg, '\n', `from ${base}\n`);
    for (const p of del) parts.push(`D ${p}\n`);
    for (const [p, text] of Object.entries(set)) {
      const b = Buffer.from(text, 'utf8');
      parts.push(`M ${modes[p] === '100755' ? '100755' : '100644'} inline ${p}\n`, `data ${b.length}\n`, b, '\n');
    }
    parts.push('get-mark :1\n');
    const input = Buffer.concat(parts.map((x) => (Buffer.isBuffer(x) ? x : Buffer.from(x, 'utf8'))));
    const r = await this.git(['fast-import', '--quiet', '--force', '--date-format=raw', '--cat-blob-fd=1'], { input });
    if (r.code !== 0) throw new AttemptError('GIT', `fast-import failed (exit ${r.code}): ${r.stderr.trim().slice(0, 500)}`);
    const commit = r.stdout.toString('utf8').trim().split('\n').pop();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new AttemptError('GIT', `fast-import returned no commit (${commit.slice(0, 80)})`);
    this.known.add(commit);
    this.stats.commits++;
    this.stats.commitMs += Date.now() - t0;
    return commit;
  }

  async push({ remote, token, commit }) {
    const t0 = Date.now();
    const env = withBearer(this.gitEnv, token);
    const r = await this.git(['push', '--porcelain', '--no-verify', remote, `${commit}:refs/heads/live`], { env, secret: token });
    this.stats.pushes++;
    this.stats.pushMs += Date.now() - t0;
    if (r.code !== 0) throw new AttemptError('GIT', `push to live failed (exit ${r.code}): ${(r.stderr + r.stdout.toString('utf8')).trim().slice(0, 600)}`);
    return Date.now() - t0;
  }
}

/**
 * The platform's rename map covers every rename on the trunk; keep the entries this base already
 * has (the renamed export is present), so a rename that landed after the fork is not applied to a
 * base that predates it.
 */
export function filterSymbols(symbols, files) {
  if (!symbols || typeof symbols !== 'object') return undefined;
  const out = {};
  const exported = (id) => {
    const i = id.lastIndexOf('#');
    if (i < 0) return false;
    const src = files[id.slice(0, i)];
    const name = id.slice(i + 1).replace(/[$]/g, '\\$');
    return typeof src === 'string' && new RegExp(`export\\s+(?:async\\s+)?(?:function\\*?|const|let|var|class)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b`).test(src);
  };
  for (const [from, to] of Object.entries(symbols)) {
    if (typeof to !== 'string') continue;
    if (to === '' || exported(to) || symbols[to] !== undefined) out[from] = to;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Same contract as performAttempt() (core/recipes): returns { commit, recipeHash, ms, base,
 * changed, deleted, renames, timings } or throws AttemptError (NEEDS_REPLAN | RECIPE_ERROR |
 * NO_CHANGE | GIT | INPUT).
 */
export async function performFast({ cache, claim, variant, agent, symbols, ref }) {
  const t0 = Date.now();
  const { remote, token, base, attemptId } = claim;
  const intent = { ...(claim.intent ?? {}) };
  const intentId = claim.intentId ?? intent.id;
  intent.id = intentId;
  delete intent.visibleTests;
  if (!remote || !token || !base || !attemptId || !intentId) throw new AttemptError('INPUT', 'performFast: claim is missing remote/token/base/attemptId');
  const recipeSource = variant.recipeSource ?? variant.source;
  const recipeKind = variant.kind ?? 'codemod';
  const recipeHash = `sha256:${sha256Hex(recipeSource)}`;
  const timings = {};
  let t = Date.now();
  const ens = await cache.ensure(base, { remote, token, attemptId });
  timings.fetchMs = ens.ms;
  timings.fetched = ens.fetched;
  t = Date.now();
  const { files, modes } = await cache.snapshot(base);
  timings.snapshotMs = Date.now() - t;
  t = Date.now();
  const r = await runRecipeNode({ recipeSource, files, ctx: { intent, base, symbols: filterSymbols(symbols, files) } });
  timings.recipeMs = Date.now() - t;
  if (!r.ok) {
    if (r.needsReplan) throw new AttemptError('NEEDS_REPLAN', `recipe needs re-planning: ${r.needsReplan}`, { needsReplan: r.needsReplan });
    throw new AttemptError('RECIPE_ERROR', `recipe failed: ${r.error}`, { recipeError: r.error });
  }
  const changedPaths = Object.keys(r.changed);
  if (!changedPaths.length && !r.deleted.length) throw new AttemptError('NO_CHANGE', r.alreadyApplied ? 'recipe is already applied on this base' : 'recipe produced no changes', { alreadyApplied: r.alreadyApplied });
  const name = String(agent.agentId).replace(/^agent:/, '');
  const meta = {
    intentId,
    attemptId,
    agentId: agent.agentId,
    model: agent.model,
    keyId: agent.keyId,
    recipeKind,
    summary: variant.summary ?? intent.title ?? '',
    base,
    recipeHash,
    renames: r.renames,
  };
  const set = { ...r.changed, '.holdout/recipe.mjs': recipeSource, '.holdout/meta.json': JSON.stringify(meta, null, 2) + '\n' };
  if (variant.postSource) set['.holdout/post.test.js'] = variant.postSource;
  const del = [...r.deleted];
  if (Object.keys(modes).some((p) => p === '.holdout' || p.startsWith('.holdout/'))) del.unshift('.holdout');
  const message = commitMessage({
    title: intent.title ? `${intent.title} (${intentId})` : null,
    summary: meta.summary || `attempt ${attemptId}`,
    trailers: { 'Intent-Id': intentId, 'Attempt-Id': attemptId, 'Agent-Id': agent.agentId, Model: agent.model, 'Key-Id': agent.keyId },
  });
  t = Date.now();
  const commit = await cache.commit({ base, set, del, modes, message, who: { name, email: `${name}@agents.invalid` }, ref: ref ?? `refs/agents/${name}` });
  timings.commitMs = Date.now() - t;
  if (variant.thinkMs) {
    t = Date.now();
    await new Promise((res) => setTimeout(res, variant.thinkMs));
    timings.thinkMs = Date.now() - t;
  }
  timings.pushMs = await cache.push({ remote, token, commit });
  return { commit, recipeHash, ms: Date.now() - t0, base, changed: changedPaths, deleted: r.deleted, renames: r.renames, timings, dir: path.join(cache.dir) };
}

/**
 * The original agent mechanics (core/recipes performAttempt): clone the fork into a fresh work
 * tree, snapshot, run the recipe, write files, `git add -A`, commit, push. Kept as the baseline
 * (`--mode clone`); the only addition is the same rename-map filtering as performFast.
 */
export async function performClone({ claim, variant, agent, symbols, workdir, gitEnv }) {
  const t0 = Date.now();
  const { remote, token, base, attemptId } = claim;
  const intent = { ...(claim.intent ?? {}) };
  const intentId = claim.intentId ?? intent.id;
  intent.id = intentId;
  delete intent.visibleTests;
  const recipeSource = variant.recipeSource ?? variant.source;
  const recipeKind = variant.kind ?? 'codemod';
  const recipeHash = `sha256:${sha256Hex(recipeSource)}`;
  const name = String(agent.agentId).replace(/^agent:/, '');
  const env = { ...withBearer(gitEnv, token), GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: `${name}@agents.invalid`, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: `${name}@agents.invalid` };
  const g = async (args, o = {}) => {
    const r = await run(args, { env, secret: token, ...o });
    if (r.code !== 0) throw new AttemptError('GIT', `git ${args[0]} failed (exit ${r.code}): ${r.stderr.trim().slice(0, 500)}`);
    return r;
  };
  const timings = {};
  const dir = path.join(workdir, attemptId);
  fs.mkdirSync(workdir, { recursive: true });
  let t = Date.now();
  await g(['clone', '--quiet', '--no-tags', '--branch', 'live', remote, dir]);
  let head = (await g(['rev-parse', 'HEAD'], { cwd: dir })).stdout.toString().trim();
  if (base && head !== base) {
    await g(['checkout', '-q', '-B', 'live', base], { cwd: dir });
    head = base;
  }
  timings.fetchMs = Date.now() - t;
  timings.fetched = true;
  t = Date.now();
  const { snapshotTextFiles } = await import('../../recipes/src/perform-attempt.mjs');
  const files = await snapshotTextFiles(dir, env);
  timings.snapshotMs = Date.now() - t;
  t = Date.now();
  const r = await runRecipeNode({ recipeSource, files, ctx: { intent, base: head, symbols: filterSymbols(symbols, files) } });
  timings.recipeMs = Date.now() - t;
  if (!r.ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    if (r.needsReplan) throw new AttemptError('NEEDS_REPLAN', `recipe needs re-planning: ${r.needsReplan}`, { needsReplan: r.needsReplan });
    throw new AttemptError('RECIPE_ERROR', `recipe failed: ${r.error}`, { recipeError: r.error });
  }
  if (!Object.keys(r.changed).length && !r.deleted.length) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new AttemptError('NO_CHANGE', 'recipe produced no changes');
  }
  t = Date.now();
  for (const [p, src] of Object.entries(r.changed)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), src);
  }
  for (const p of r.deleted) fs.rmSync(path.join(dir, p), { force: true });
  fs.rmSync(path.join(dir, '.holdout'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.holdout'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.holdout', 'recipe.mjs'), recipeSource);
  if (variant.postSource) fs.writeFileSync(path.join(dir, '.holdout', 'post.test.js'), variant.postSource);
  const meta = { intentId, attemptId, agentId: agent.agentId, model: agent.model, keyId: agent.keyId, recipeKind, summary: variant.summary ?? intent.title ?? '', base: head, recipeHash, renames: r.renames };
  fs.writeFileSync(path.join(dir, '.holdout', 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  await g(['add', '-A'], { cwd: dir });
  const message = commitMessage({ title: intent.title ? `${intent.title} (${intentId})` : null, summary: meta.summary || `attempt ${attemptId}`, trailers: { 'Intent-Id': intentId, 'Attempt-Id': attemptId, 'Agent-Id': agent.agentId, Model: agent.model, 'Key-Id': agent.keyId } });
  await g(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '--cleanup=whitespace', '-F', '-'], { cwd: dir, input: message });
  const commit = (await g(['rev-parse', 'HEAD'], { cwd: dir })).stdout.toString().trim();
  timings.commitMs = Date.now() - t;
  if (variant.thinkMs) {
    t = Date.now();
    await new Promise((res) => setTimeout(res, variant.thinkMs));
    timings.thinkMs = Date.now() - t;
  }
  t = Date.now();
  const push = await run(['push', '--porcelain', 'origin', 'HEAD:refs/heads/live'], { cwd: dir, env, secret: token });
  timings.pushMs = Date.now() - t;
  fs.rmSync(dir, { recursive: true, force: true });
  if (push.code !== 0) throw new AttemptError('GIT', `push to live failed (exit ${push.code}): ${(push.stderr + push.stdout.toString('utf8')).trim().slice(0, 600)}`);
  return { commit, recipeHash, ms: Date.now() - t0, base: head, changed: Object.keys(r.changed), deleted: r.deleted, renames: r.renames, timings };
}
