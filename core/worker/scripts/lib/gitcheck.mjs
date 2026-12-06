// Provenance checks with the real git CLI: clone the trunk with a short-lived read token (minted
// through the Worker's POST /api/audit-token, which works for the emulator and real Artifacts alike,
// or through the emulator's REST API), sent only as an Authorization header scoped to the remote's
// origin via GIT_CONFIG_COUNT, then read trailers with `git log --format=%(trailers)` and evidence
// with `git notes`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeGitEnv, git, gitOk } from '../../../../emulator/harness.mjs';
import { scopedBearerEnv, withNetworkEnv } from '../../agents/client.mjs';
import { ACCOUNT_ID, API_TOKEN } from './procs.mjs';

export const REQUIRED_TRAILERS = ['Intent-Id', 'Attempt-Id', 'Agent-Id', 'Model', 'Key-Id', 'Recipe', 'Evidence', 'Base', 'Landed-By'];

export async function mintToken(emulatorUrl, repo, scope = 'read', ttl = 600) {
  const res = await fetch(`${emulatorUrl}/client/v4/accounts/${ACCOUNT_ID}/artifacts/namespaces/holdout/tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${API_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ repo, scope, ttl }),
  });
  const j = await res.json();
  if (!j.success) throw new Error(`token mint failed: ${JSON.stringify(j.errors)}`);
  return { id: j.result.id, token: j.result.plaintext };
}

export async function revokeToken(emulatorUrl, repo, id) {
  await fetch(`${emulatorUrl}/client/v4/accounts/${ACCOUNT_ID}/artifacts/namespaces/holdout/tokens/${id}?repo=${repo}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${API_TOKEN}` },
  });
}

/** A read token for a trunk repo from the Worker (operator route; AUDIT_TOKENS=1 configurations only). */
export async function workerAuditToken(api, repo) {
  const res = await fetch(`${api}/api/audit-token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo, ttl: 600 }) });
  const j = await res.json().catch(() => ({}));
  if (res.status !== 201) throw new Error(`audit token for ${repo}: HTTP ${res.status} ${j.error ?? ''}`);
  return {
    remote: j.remote,
    token: j.token,
    revoke: () => fetch(`${api}/api/audit-token/revoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo, token: j.token }) }).then((r) => r.ok).catch(() => false),
  };
}

/**
 * Clone the trunk (live, verified, notes) into a temp dir. Returns helpers bound to it.
 * `source`: { api } (a Worker with AUDIT_TOKENS=1; emulator or real Artifacts) or an emulator base URL.
 */
export async function cloneTrunk(source, project) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-audit-'));
  const env = withNetworkEnv(makeGitEnv(path.join(work, 'gitenv')));
  let remote;
  let token;
  let revoke;
  if (typeof source === 'string') {
    const t = await mintToken(source, project, 'read', 600);
    remote = `${source}/git/holdout/${project}.git`;
    token = t.token;
    revoke = () => revokeToken(source, project, t.id);
  } else {
    ({ remote, token, revoke } = await workerAuditToken(source.api, project));
  }
  const dir = path.join(work, 'trunk');
  const auth = scopedBearerEnv(remote, token, env);
  try {
    await gitOk(['clone', '-q', '--no-checkout', remote, dir], { env: auth });
    await gitOk(['fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*', '+refs/notes/*:refs/notes/*'], { cwd: dir, env: auth });
  } finally {
    token = null;
    await revoke();
  }
  const run = (args) => git(args, { cwd: dir, env });
  return {
    dir,
    run,
    async revParse(ref) {
      return (await gitOk(['rev-parse', ref], { cwd: dir, env })).stdout.trim();
    },
    async firstParentLog(ref) {
      const r = await gitOk(['log', '--first-parent', '--format=%H', ref], { cwd: dir, env });
      return r.stdout.trim().split('\n').filter(Boolean);
    },
    async trailers(commit) {
      const r = await gitOk(['log', '-1', '--format=%(trailers:unfold)', commit], { cwd: dir, env });
      const out = {};
      for (const line of r.stdout.split('\n')) {
        const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line.trim());
        if (m) out[m[1]] = m[2];
      }
      return out;
    },
    async subject(commit) {
      return (await gitOk(['log', '-1', '--format=%s', commit], { cwd: dir, env })).stdout.trim();
    },
    async note(commit) {
      const r = await run(['notes', '--ref=evidence', 'show', commit]);
      return r.code === 0 ? r.stdout : null;
    },
    async isAncestor(a, b) {
      return (await run(['merge-base', '--is-ancestor', a, b])).code === 0;
    },
    async blameLine(ref, file, line) {
      const r = await gitOk(['blame', '--first-parent', '-l', '-L', `${line},${line}`, ref, '--', file], { cwd: dir, env });
      return r.stdout.slice(0, 40);
    },
    cleanup() {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** Every landed commit on `ref` (first-parent, excluding the seed): trailers + an evidence note whose hash matches. */
export async function auditTrunk(repo, ref = 'origin/verified') {
  const commits = await repo.firstParentLog(ref);
  const problems = [];
  const rows = [];
  for (const c of commits) {
    const t = await repo.trailers(c);
    const subject = await repo.subject(c);
    if (!t['Intent-Id'] && !t['Revokes']) {
      if (subject.startsWith('Seed') || t['Landed-By']) {
        rows.push({ commit: c, kind: 'seed', subject });
        continue;
      }
      problems.push(`${c.slice(0, 10)} has no provenance trailers (${subject})`);
      continue;
    }
    if (t['Revokes']) {
      if (!t['Revocation']) problems.push(`${c.slice(0, 10)} revert without Revocation trailer`);
      rows.push({ commit: c, kind: 'revert', revokes: t['Revokes'], revocation: t['Revocation'], subject });
      continue;
    }
    const missing = REQUIRED_TRAILERS.filter((k) => !t[k]);
    if (missing.length) problems.push(`${c.slice(0, 10)} missing trailers ${missing.join(', ')}`);
    const note = await repo.note(c);
    let noteOk = false;
    let evidenceMatches = false;
    if (!note) problems.push(`${c.slice(0, 10)} has no evidence note`);
    else {
      try {
        const doc = JSON.parse(note);
        noteOk = !!doc.evidence && (doc.recipe === null || typeof doc.recipe?.source === 'string');
        const h = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(doc.evidence)).digest('hex');
        evidenceMatches = h === t['Evidence'];
        if (!evidenceMatches) problems.push(`${c.slice(0, 10)} Evidence trailer does not match the note`);
        if (doc.recipe?.source) {
          const rh = 'sha256:' + crypto.createHash('sha256').update(doc.recipe.source).digest('hex');
          if (t['Recipe'] !== rh) problems.push(`${c.slice(0, 10)} Recipe trailer does not match the recipe source in the note`);
        }
      } catch (e) {
        problems.push(`${c.slice(0, 10)} evidence note is not JSON: ${e.message}`);
      }
    }
    rows.push({ commit: c, kind: t['Rederived-From'] ? 'rederived' : 'landing', intent: t['Intent-Id'], agent: t['Agent-Id'], model: t['Model'], rederivedFrom: t['Rederived-From'] ?? null, noteOk, evidenceMatches, subject });
  }
  return { commits: rows, problems };
}
