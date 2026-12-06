// Artifacts adapter conformance (no Worker, no lock: the emulator runs on a free port in 8790-8799).
//
// 1. src/conformance.ts, the contract the Worker relies on (the same one POST /api/conformance runs
//    against the REAL binding in npm run demo:real), run against the emulator through the adapter.
// 2. The adapter's normalizations of the raw emulator client, one test per documented difference
//    (docs/real-artifacts.md, "Real vs emulator").
// 3. Real-mode behaviour that needs no network: the repo-name guard, the operation budget, waiting
//    out FORK_IN_PROGRESS, error codes that lost their properties crossing an RPC boundary, git
//    origin rules, and token revocation by plaintext.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './_bundle.mjs';
import { startEmulatorProcess, ACCOUNT_ID, API_TOKEN } from '../../../emulator/harness.mjs';
import { EmulatorArtifacts } from '../../../emulator/client.mjs';

const art = await load('src/artifacts.ts');
const conf = await load('src/conformance.ts');
const NOOP = { charge: async () => {} };
const REAL_ACCOUNT = 'f9f79265f388666de8122cfb508d7776';

let emu;
before(async () => {
  emu = await startEmulatorProcess();
});
after(async () => {
  await emu?.stop();
});

const emuEnv = (extra = {}) => ({ EMULATOR_URL: emu.baseUrl, ACCOUNT_ID, NAMESPACE: 'holdout', ARTIFACTS_API_TOKEN: API_TOKEN, ...extra });

test('contract: every step the Worker relies on holds against the emulator (through the adapter)', async () => {
  const env = emuEnv();
  const r = await conf.runConformance({ env, A: art.artifacts(env, { meter: NOOP }), prefix: 'conftest' });
  const failed = r.steps.filter((s) => !s.ok);
  assert.deepEqual(failed.map((s) => `${s.id}: ${s.detail}`), []);
  assert.equal(r.mode, 'emulator');
  assert.deepEqual(r.steps.map((s) => s.id), [
    'create', 'create.duplicate', 'create.invalidName', 'get.missing', 'get.info', 'git.push', 'log', 'log.unknownRef', 'readFile',
    'readCommit.readTree', 'createToken', 'listTokens', 'revokeToken', 'git.revokedToken', 'fork', 'fork.ready', 'fork.strip', 'list', 'delete',
  ]);
  // emulator facts the real run will measure instead
  assert.equal(r.measurements.forkInProgressAnswers, 0);
  assert.equal(r.measurements.tokenIdFormat, '16 [0-9a-z]');
  assert.equal(r.measurements.revokeByIdTries, 1);
  assert.equal(r.measurements.deleteTwiceReturns, false);
  // a defaultBranchOnly fork of a repo with live, side and refs/notes/evidence copies every ref (as real Artifacts does)
  assert.equal(r.measurements.forkRefs, 'refs/heads/live refs/heads/side refs/notes/evidence');
  assert.equal(r.measurements.forkCopiesNotes, true);
  assert.equal(r.measurements.forkRefsAfterStrip, 'refs/heads/live');
  // stock git: an unadvertised want is refused, but a new ref may point at any stored object, so a
  // known id of a stripped note is recoverable (why notes must not hold hidden results)
  assert.match(String(r.measurements.stripWantDeletedOid), /^refused: .*not our ref/);
  assert.equal(r.measurements.stripRetipDeletedOid, 'accepted');
  assert.equal(r.measurements.stripHidesNotes, false);
  assert.equal(r.measurements.revokedTokenStatus, 401);
  for (const s of r.steps) assert.ok(s.expect.length > 10, `${s.id} documents the real behaviour`);
  // nothing left behind
  const raw = new EmulatorArtifacts({ baseUrl: emu.baseUrl, accountId: ACCOUNT_ID, namespace: 'holdout', apiToken: API_TOKEN });
  assert.equal((await raw.list()).repos.filter((x) => x.name.startsWith('conftest')).length, 0);
});

test('real vs emulator: the adapter normalizes every shape difference of the raw client', async () => {
  const raw = new EmulatorArtifacts({ baseUrl: emu.baseUrl, accountId: ACCOUNT_ID, namespace: 'holdout', apiToken: API_TOKEN });
  const A = art.artifacts(emuEnv(), { meter: NOOP });
  const created = await A.create('normtest', { setDefaultBranch: 'live' });
  // create(): `description` is null when unset in the binding's type; the emulator stores ""
  assert.deepEqual(Object.keys(created).sort(), ['defaultBranch', 'description', 'id', 'name', 'remote', 'token']);
  const repo = await A.get('normtest');
  const rawRepo = await raw.get('normtest');
  // 16: raw handles expose metadata properties; the binding's do not (RPC stub) - the Worker never reads them
  assert.equal(typeof rawRepo.remote, 'string');
  // listTokens(): raw returns an array of active tokens; the binding returns {tokens (every state), total}
  const t = await repo.createToken('read', 120);
  await repo.revokeToken(t.id);
  assert.ok(Array.isArray(await rawRepo.listTokens()));
  const lt = await repo.listTokens();
  assert.equal(typeof lt.total, 'number');
  assert.equal(lt.tokens.find((x) => x.id === t.id)?.state, 'revoked');
  // log() of an unknown ref: raw throws NOT_FOUND; the binding returns []
  await assert.rejects(rawRepo.log({ ref: 'nope' }), (e) => e.code === 'NOT_FOUND');
  assert.deepEqual(await repo.log({ ref: 'nope' }), []);
  // readCommit/readTree/readBlob of a missing object: raw throws NOT_FOUND; the binding returns null
  await assert.rejects(rawRepo.readCommit('1'.repeat(40)), (e) => e.code === 'NOT_FOUND');
  assert.equal(await repo.readCommit('1'.repeat(40)), null);
  assert.equal(await repo.readTree('1'.repeat(40)), null);
  assert.equal(await repo.readBlob('1'.repeat(40)), null);
  // commit messages: the binding removes one trailing newline; the raw emulator keeps it
  // (covered with a real commit by the contract's "log" step)
  // readFile() requires a ref in the binding's type
  await assert.rejects(repo.readFile({ ref: '', path: 'x' }), (e) => art.artifactsErrorCode(e) === 'INVALID_INPUT');
  // list(): raw cursor is null on the last page; the binding omits it, and listed repos have no remote
  const l = await A.list({ limit: 200 });
  assert.equal('cursor' in l, false);
  assert.equal((await raw.list({ limit: 200 })).cursor, null);
  assert.ok(l.repos.every((x) => !('remote' in x)));
  // errors carry the real numeric codes (REST errors[].code from the docs), not the emulator's
  await assert.rejects(A.create('normtest'), (e) => e.name === 'ArtifactsError' && e.code === 'ALREADY_EXISTS' && e.numericCode === 10201);
  await assert.rejects(A.get('missing-normtest'), (e) => e.code === 'NOT_FOUND' && e.numericCode === 10200);
  await assert.rejects(raw.get('missing-normtest'), (e) => e.code === 'NOT_FOUND' && e.numericCode === undefined);
  assert.equal(await A.delete('normtest'), true);
  assert.equal(await A.delete('normtest'), false);
});

test('error codes survive an RPC boundary: .code, .numericCode or only the message', () => {
  const code = art.artifactsErrorCode;
  assert.equal(code({ name: 'ArtifactsError', code: 'FORK_IN_PROGRESS' }), 'FORK_IN_PROGRESS');
  assert.equal(code({ numericCode: 10303 }), 'FORK_IN_PROGRESS');
  assert.equal(code(new Error('ArtifactsError: NOT_FOUND: repository default/x does not exist')), 'NOT_FOUND');
  assert.equal(code(new Error('Artifacts call failed with code 10201')), 'ALREADY_EXISTS');
  assert.equal(code(new Error('network connection lost')), null);
  assert.equal(code(null), null);
  assert.equal(art.REAL_ERROR_CODES.INVALID_TTL, 10103);
});

test('error codes from the real remote binding: message only (measured 2026-10-03)', () => {
  const code = art.artifactsErrorCode;
  const real = (m) => Object.assign(new Error(m), { name: 'ArtifactsError' });
  assert.equal(code(real('repo already exists: holdout-run-x-conf')), 'ALREADY_EXISTS');
  assert.equal(code(real('Invalid repo name.')), 'INVALID_REPO_NAME');
  assert.equal(code(real('Repository not found: holdout-run-x-conf-missing.')), 'NOT_FOUND');
  assert.equal(code(real('Invalid TTL 59: must be between 60 and 31536000 seconds.')), 'INVALID_TTL');
  assert.equal(code(real('Invalid tokenOrId: must be a token id or artifact token.')), 'INVALID_INPUT');
  assert.equal(code(new Error('ArtifactsError: Repository not found: x.')), 'NOT_FOUND', 'the name can be folded into the message');
  assert.equal(code(new Error('file not found')), null, 'a non-Artifacts error stays unmapped');
});

/** A fake of the real binding: records calls, can answer FORK_IN_PROGRESS a few times. */
function fakeBinding({ inProgress = 0 } = {}) {
  const calls = [];
  let left = inProgress;
  const repo = (name) => ({
    async createToken(scope, ttl) {
      calls.push(['createToken', name, scope, ttl]);
      return { id: 'abcdefghij012345', plaintext: `art_v1_${'a'.repeat(40)}?expires=1`, scope, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
    },
    async revokeToken(t) {
      calls.push(['revokeToken', name, t]);
      return true;
    },
    async fork(n) {
      calls.push(['fork', name, n]);
      return { id: '1', name: n, description: null, defaultBranch: 'live', remote: `https://${REAL_ACCOUNT}.artifacts.cloudflare.net/git/default/${n}.git`, token: 't' };
    },
    async log() {
      return [];
    },
    [Symbol.dispose]() {
      calls.push(['dispose', name]);
    },
  });
  return {
    calls,
    async create(n) {
      calls.push(['create', n]);
      return { id: '1', name: n, description: null, defaultBranch: 'main', remote: '', token: '' };
    },
    async get(n) {
      calls.push(['get', n]);
      if (left > 0) {
        left--;
        const e = new Error('repository is still being forked');
        e.name = 'ArtifactsError';
        e.code = 'FORK_IN_PROGRESS';
        throw e;
      }
      return repo(n);
    },
    async list() {
      return { repos: [], total: 0 };
    },
    async delete(n) {
      calls.push(['delete', n]);
      return true;
    },
    async import() {
      throw new Error('unused');
    },
  };
}

const realEnv = (binding, extra = {}) => ({ ARTIFACTS: binding, ACCOUNT_ID: REAL_ACCOUNT, NAMESPACE: 'default', EMULATOR_URL: '', ...extra });

test('real mode: every repo name must carry the run prefix (REPO_PREFIX), "*" lifts it, unset refuses all', async () => {
  const b = fakeBinding();
  const A = art.artifacts(realEnv(b, { REPO_PREFIX: 'holdout-run-x-' }), { meter: NOOP });
  await A.create('holdout-run-x-shop');
  await assert.rejects(A.create('holdout'), (e) => e.code === 'REPO_NOT_ALLOWED');
  await assert.rejects(A.get('production-repo'), (e) => e.code === 'REPO_NOT_ALLOWED');
  await assert.rejects(A.delete('holdout'), (e) => e.code === 'REPO_NOT_ALLOWED');
  const h = await A.get('holdout-run-x-shop');
  await assert.rejects(h.fork('elsewhere'), (e) => e.code === 'REPO_NOT_ALLOWED');
  await assert.rejects(art.artifacts(realEnv(b), { meter: NOOP }).create('anything'), (e) => e.code === 'REPO_NOT_ALLOWED');
  await art.artifacts(realEnv(b, { REPO_PREFIX: '*' }), { meter: NOOP }).create('anything');
  assert.deepEqual(b.calls.filter((c) => c[0] === 'create').map((c) => c[1]), ['holdout-run-x-shop', 'anything']);
});

test('real mode: the meter sees every binding call, and a refused charge stops the call before it is made', async () => {
  const b = fakeBinding();
  const charged = [];
  const meter = { charge: async (kind, n = 1, o = {}) => charged.push([kind, n, !!o.cleanup]) };
  const A = art.artifacts(realEnv(b, { REPO_PREFIX: '*' }), { meter });
  const h = await A.get('r');
  await h.createToken('read', 60);
  await art.artifacts(realEnv(b, { REPO_PREFIX: '*' }), { meter, cleanup: true }).delete('r');
  assert.deepEqual(charged, [['binding:get', 1, false], ['binding:createToken', 1, false], ['binding:delete', 1, true]]);
  const broke = { charge: async () => { throw Object.assign(new Error('budget'), { name: 'ArtifactsError', code: 'OP_BUDGET_EXCEEDED' }); } };
  const before = b.calls.length;
  await assert.rejects(art.artifacts(realEnv(b, { REPO_PREFIX: '*' }), { meter: broke }).create('x'), (e) => art.artifactsErrorCode(e) === 'OP_BUDGET_EXCEEDED');
  assert.equal(b.calls.length, before);
});

test('real forks are asynchronous: get() is retried while FORK_IN_PROGRESS, within a deadline', async () => {
  const b = fakeBinding({ inProgress: 2 });
  const waits = [];
  const h = await art.getRepoWhenReady(b, 'f', { onWait: (code, n) => waits.push(`${code}#${n}`) });
  assert.ok(h);
  assert.deepEqual(waits, ['FORK_IN_PROGRESS#1', 'FORK_IN_PROGRESS#2']);
  const slow = fakeBinding({ inProgress: 1000 });
  const t0 = Date.now();
  await assert.rejects(art.getRepoWhenReady(slow, 'f', { timeoutMs: 600 }), (e) => e.code === 'FORK_IN_PROGRESS');
  assert.ok(Date.now() - t0 < 3000);
  // a handle whose first calls still answer FORK_IN_PROGRESS: retried (idempotent calls only)
  let calls = 0;
  const v = await art.retryInProgress(async () => {
    if (++calls < 3) throw Object.assign(new Error('still forking'), { name: 'ArtifactsError', code: 'FORK_IN_PROGRESS' });
    return 'ok';
  });
  assert.equal(v, 'ok');
  assert.equal(calls, 3);
  await assert.rejects(art.retryInProgress(async () => { throw Object.assign(new Error('gone'), { name: 'ArtifactsError', code: 'NOT_FOUND' }); }), (e) => e.code === 'NOT_FOUND');
  // withRepo releases the RPC stub
  await art.withRepo(b, 'g', async () => 1);
  assert.ok(b.calls.some((c) => c[0] === 'dispose' && c[1] === 'g'));
});

test('git remotes: real origin is https://<account>.artifacts.cloudflare.net; tokens never go elsewhere', () => {
  const env = realEnv(fakeBinding(), { REPO_PREFIX: '*' });
  assert.equal(art.gitUrl(env, 'shop'), `https://${REAL_ACCOUNT}.artifacts.cloudflare.net/git/default/shop.git`);
  art.assertGitOrigin(env, `https://${REAL_ACCOUNT}.artifacts.cloudflare.net/git/default/shop.git/info/refs?service=git-upload-pack`);
  assert.throws(() => art.assertGitOrigin(env, 'https://evil.example/git/default/shop.git'), /not this namespace/);
  assert.throws(() => art.assertGitOrigin(env, `https://x:y@${REAL_ACCOUNT}.artifacts.cloudflare.net/git/default/shop.git`), /credentials/);
  assert.throws(() => art.assertGitOrigin(env, `http://${REAL_ACCOUNT}.artifacts.cloudflare.net/git/default/shop.git`), /not this namespace/);
  const noAccount = realEnv(fakeBinding(), { ACCOUNT_ID: '' });
  assert.throws(() => art.assertGitOrigin(noAccount, art.gitUrl(noAccount, 'shop')), /does not look like/);
  const e = emuEnv();
  assert.equal(art.gitUrl(e, 'shop'), `${emu.baseUrl}/git/holdout/shop.git`);
  assert.equal(art.checkedRemote(env, 'shop', `https://${REAL_ACCOUNT}.artifacts.cloudflare.net/git/default/shop.git`), `https://${REAL_ACCOUNT}.artifacts.cloudflare.net/git/default/shop.git`);
  assert.throws(() => art.checkedRemote(env, 'shop', 'https://elsewhere.example/git/default/shop.git'));
});

test('TokenCache: mints once, revokes by plaintext (a fresh id may not be revocable yet)', async () => {
  const b = fakeBinding();
  const env = realEnv(b, { REPO_PREFIX: '*' });
  const tc = new art.TokenCache(env);
  // the cache uses artifacts(env) with the ledger meter when LEDGER is bound; here it is not
  const t1 = await tc.get('r', 'read', 600);
  const t2 = await tc.get('r', 'read', 600);
  assert.equal(t1, t2);
  await tc.drop('r', 'read');
  const revoke = b.calls.find((c) => c[0] === 'revokeToken');
  assert.equal(revoke[2], t1);
  assert.equal(b.calls.filter((c) => c[0] === 'createToken').length, 1);
});
