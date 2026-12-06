// Merge gate for Holdout's own repo (.claude/plans/merge-gate.md, docs/merge-gate.md): `main` on the
// canonical repo advances only by a fast-forward CAS to the exact SHA every required check passed on.
// Runs offline against the emulator: canonical + intake repos, the real git engine, a fake DO storage.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './_bundle.mjs';
import { restClient, startEmulatorProcess, ZERO_OID } from '../../../emulator/harness.mjs';

const engine = await load('src/git-engine.ts');
const { Gate } = await load('src/gate/gate.ts');
const { GateDO } = await load('src/do/gate.ts');
const NS = 'holdout';
const DEV = { name: 'dev', email: 'dev@holdout.invalid' };
const REQUIRED = ['unit', 'typecheck'];
const PIPELINE = 'holdout-ci@1';

const emu = await startEmulatorProcess();
after(() => emu.stop());
const rest = restClient(emu, NS);

function fakeStorage() {
  const m = new Map();
  let alarm = null;
  return {
    m,
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async delete(k) { return m.delete(k); },
    async getAlarm() { return alarm; },
    async setAlarm(t) { alarm = t; },
  };
}

let seq = 0;
/** Fresh canonical + intake repos with `main` seeded on both, and a bootstrapped gate. */
async function setup({ wrapGit } = {}) {
  const id = `g${++seq}${Date.now().toString(36)}`;
  const canon = (await rest('POST', '/repos', { name: id })).json.result;
  const intake = (await rest('POST', '/repos', { name: `${id}-work` })).json.result;
  const toks = { [canon.name]: canon.token, [intake.name]: intake.token };
  const env = { EMULATOR_URL: emu.baseUrl, NAMESPACE: NS };
  const tokens = { get: async (repo) => toks[repo] };
  const dev = engine.createEngineGitOps({ env, tokens, readScope: 'write' });
  const root = await dev.commitFiles({ files: { 'a.txt': 'a\n' }, parents: [], message: 'root', author: DEV });
  assert.equal((await dev.push(canon.name, 'main', root, null)).ok, true);
  assert.equal((await dev.push(intake.name, 'main', root, null)).ok, true);
  const logs = [];
  const events = [];
  let git = engine.createEngineGitOps({ env, tokens, readScope: 'read' });
  if (wrapGit) git = wrapGit(git, { dev, canon: canon.name });
  const storage = fakeStorage();
  const makeGate = (g = git) => new Gate({
    storage,
    git: g,
    config: { canonical: canon.name, intake: intake.name, required: REQUIRED, pipeline: PIPELINE },
    publish: (type, data) => events.push({ type, data }),
    log: (...a) => logs.push(a.join(' ')),
  });
  const gate = makeGate();
  await gate.bootstrap();
  const mainOf = async () => (await dev.lsRefs(canon.name))['refs/heads/main'];
  /** Push a commit to land/<name> on the intake repo and deliver the push event to the gate. */
  const request = async (name, files, parent = root, { notify = true } = {}) => {
    const c = await dev.commitFiles({ files, parents: [parent], message: `change ${name}`, author: DEV });
    const before = (await dev.lsRefs(intake.name))[`refs/heads/land/${name}`] ?? ZERO_OID;
    assert.equal((await dev.push(intake.name, `refs/heads/land/${name}`, c, before === ZERO_OID ? null : before)).ok, true);
    if (notify) await gate.onIntakePush({ ref: `refs/heads/land/${name}`, before, after: c });
    return c;
  };
  const report = (sha, check, status, o = {}) =>
    gate.report({ sha, check, status, runId: o.runId ?? `run-${sha.slice(0, 7)}-${check}`, pipeline: o.pipeline ?? PIPELINE });
  const green = async (sha, o) => { for (const c of REQUIRED) await report(sha, c, 'success', o); };
  return { gate, makeGate, env, toks, dev, root, canon: canon.name, intake: intake.name, mainOf, request, report, green, events, logs, storage, tokens: Object.values(toks) };
}

test('a green check on every required check for the current SHA fast-forwards main by CAS', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.report(sha, 'unit', 'success');
  assert.equal(await t.mainOf(), t.root, 'one green check of two does not land');
  const r = await t.report(sha, 'typecheck', 'success');
  assert.equal(r.accepted, true);
  assert.equal(await t.mainOf(), sha, 'main is exactly the checked SHA');
  const st = await t.gate.status();
  assert.equal(st.main, sha);
  assert.equal(st.requests.feat.status, 'landed');
  assert.ok(t.events.some((e) => e.type === 'gate.landed' && e.data.sha === sha));
});

test('a red check blocks', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.report(sha, 'unit', 'success');
  await t.report(sha, 'typecheck', 'failure');
  assert.equal(await t.mainOf(), t.root);
  const st = await t.gate.status();
  assert.equal(st.requests.feat.status, 'blocked');
  assert.match(st.requests.feat.reason, /typecheck/);
});

test('an error status blocks, and a run that finished red cannot be flipped green', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.report(sha, 'unit', 'error', { runId: 'r1' });
  const flip = await t.report(sha, 'unit', 'success', { runId: 'r1' });
  assert.equal(flip.accepted, false, 'a terminal verdict of one run is final');
  await t.report(sha, 'typecheck', 'success');
  assert.equal(await t.mainOf(), t.root);
  // a new run (retry) of the check may replace the old result
  await t.report(sha, 'unit', 'success', { runId: 'r2' });
  assert.equal(await t.mainOf(), sha);
});

test('a missing check blocks', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.report(sha, 'unit', 'success');
  await t.report(sha, 'unit', 'pending', { runId: 'r-other' });
  await t.report(sha, 'lint', 'success'); // not a required check: does not stand in for one
  assert.equal(await t.mainOf(), t.root);
  const st = await t.gate.status();
  assert.equal(st.requests.feat.status, 'waiting');
  assert.deepEqual(st.requests.feat.missing, ['typecheck', 'unit']);
});

test('a result from another pipeline version does not count', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.green(sha, { pipeline: 'holdout-ci@0' });
  assert.equal(await t.mainOf(), t.root);
});

test('a pass on a stale SHA is ignored (newer push to the same land ref)', async () => {
  const t = await setup();
  const old = await t.request('feat', { 'a.txt': 'b\n' });
  const cur = await t.request('feat', { 'a.txt': 'c\n' });
  const r = await t.report(old, 'unit', 'success');
  assert.equal(r.stale, true);
  await t.report(old, 'typecheck', 'success');
  assert.equal(await t.mainOf(), t.root, 'green on the old SHA lands nothing');
  assert.equal((await t.gate.status()).requests.feat.sha, cur);
  await t.green(cur);
  assert.equal(await t.mainOf(), cur);
});

test('a pass is ignored when the land ref moved before the gate saw the push event', async () => {
  const t = await setup();
  const old = await t.request('feat', { 'a.txt': 'b\n' });
  const cur = await t.request('feat', { 'a.txt': 'c\n' }, t.root, { notify: false });
  await t.green(old);
  assert.equal(await t.mainOf(), t.root, 'the gate re-reads the land ref before landing');
  assert.notEqual(cur, old);
  assert.equal((await t.gate.status()).requests.feat.status, 'waiting');
});

test('a request that is not a fast-forward of main is blocked as needs-rebase', async () => {
  const t = await setup();
  const a = await t.request('a', { 'a.txt': 'b\n' });
  const b = await t.request('b', { 'b.txt': 'b\n' }); // also based on root
  await t.green(a);
  assert.equal(await t.mainOf(), a);
  await t.green(b);
  assert.equal(await t.mainOf(), a, 'b was checked on a tree without a; it does not land');
  const st = await t.gate.status();
  assert.equal(st.requests.b.status, 'blocked');
  assert.match(st.requests.b.reason, /rebase/);
});

test('a concurrent push loses the CAS cleanly: no landing recorded, request stays open, gate freezes', async () => {
  let other = null;
  const t = await setup({
    // Another writer moves canonical main between the gate's read and its CAS push.
    wrapGit: (git, { dev, canon }) => new Proxy(git, {
      get(target, prop) {
        const v = target[prop];
        if (prop !== 'push' && prop !== 'pushRefs') return typeof v === 'function' ? v.bind(target) : v;
        return async (...args) => {
          if (args[0] === canon && !other) {
            const cur = (await dev.lsRefs(canon))['refs/heads/main'];
            other = await dev.commitFiles({ files: { 'x.txt': 'x\n' }, parents: [cur], message: 'out of band', author: DEV });
            assert.equal((await dev.push(canon, 'main', other, cur)).ok, true);
          }
          return v.apply(target, args);
        };
      },
    }),
  });
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.green(sha);
  assert.ok(other);
  assert.equal(await t.mainOf(), other, 'the other writer won; the gate did not overwrite it');
  const st = await t.gate.status();
  assert.equal(st.main, t.root, 'no landing recorded');
  assert.notEqual(st.requests.feat.status, 'landed');
  assert.ok(st.frozen, 'main moved to a SHA the gate did not land');
  assert.ok(!t.events.some((e) => e.type === 'gate.landed'));
});

test('canonical push events: the gate ignores its own landing, freezes on an out-of-band move or a deletion', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.green(sha);
  await t.gate.onCanonicalPush({ ref: 'refs/heads/main', before: t.root, after: sha });
  assert.equal((await t.gate.status()).frozen, null, 'own landing (even redelivered) does not freeze');
  await t.gate.onCanonicalPush({ ref: 'refs/heads/main', before: t.root, after: sha });
  assert.equal((await t.gate.status()).frozen, null);

  const t2 = await setup();
  await t2.gate.onCanonicalPush({ ref: 'refs/heads/main', before: t2.root, after: ZERO_OID });
  assert.match((await t2.gate.status()).frozen.reason, /main/);
  const s2 = await t2.request('feat', { 'a.txt': 'b\n' });
  await t2.green(s2);
  assert.equal(await t2.mainOf(), t2.root, 'a frozen gate lands nothing');

  const t3 = await setup();
  await t3.gate.onCanonicalPush({ ref: 'refs/heads/other', before: ZERO_OID, after: 'f'.repeat(40) });
  assert.ok((await t3.gate.status()).frozen, 'any ref change on canonical not made by the gate freezes');
});

test('reconcile freezes on drift; unfreeze needs the acknowledged current main', async () => {
  const t = await setup();
  const cur = await t.mainOf();
  const x = await t.dev.commitFiles({ files: { 'x.txt': 'x\n' }, parents: [cur], message: 'drift', author: DEV });
  assert.equal((await t.dev.push(t.canon, 'main', x, cur)).ok, true);
  await t.gate.reconcile();
  assert.ok((await t.gate.status()).frozen);
  assert.equal((await t.gate.unfreeze(t.root)).ok, false, 'acknowledging a stale main does not unfreeze');
  assert.equal((await t.gate.unfreeze(x)).ok, true);
  const st = await t.gate.status();
  assert.equal(st.frozen, null);
  assert.equal(st.main, x);
});

test('no token reaches status, events or logs', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.green(sha);
  await t.gate.reconcile();
  const blob = JSON.stringify([await t.gate.status(), t.events, t.logs, [...t.storage.m.entries()]]);
  for (const tok of t.tokens) assert.ok(!blob.includes(String(tok).split('?')[0]), 'token leaked');
});

test('concurrent reports for the same SHA land once and do not freeze the gate', async () => {
  const t = await setup();
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await Promise.all([
    t.report(sha, 'unit', 'success'),
    t.report(sha, 'typecheck', 'success'),
    t.report(sha, 'typecheck', 'success', { runId: 'dup' }),
    t.gate.onIntakePush({ ref: 'refs/heads/land/feat', before: ZERO_OID, after: sha }),
  ]);
  assert.equal(await t.mainOf(), sha);
  const st = await t.gate.status();
  assert.equal(st.frozen, null);
  assert.equal(t.events.filter((e) => e.type === 'gate.landed').length, 1);
});

test('security: rolling canonical main back to an older gate-landed SHA freezes; a stale redelivered event does not', async () => {
  const t = await setup();
  const a = await t.request('a', { 'a.txt': 'b\n' });
  await t.green(a);
  const b = await t.request('b', { 'a.txt': 'c\n' }, a);
  await t.green(b);
  assert.equal(await t.mainOf(), b);
  // a redelivered event of the earlier landing while main is still b: not an attack
  await t.gate.onCanonicalPush({ ref: 'refs/heads/main', before: t.root, after: a });
  assert.equal((await t.gate.status()).frozen, null, 'stale event for an old landing does not freeze');
  // someone rolls main back to a (a SHA the gate once landed)
  const tok = t.tokens[0];
  assert.ok(tok);
  const ok = await rest('PATCH', `/repos/${t.canon}`, {}).catch(() => null); // no-op; the rollback below uses git
  void ok;
  const rb = await t.dev.pushRefs(t.canon, [{ ref: 'refs/heads/main', oid: a, expectedOld: b }]);
  assert.equal(rb.ok, true, rb.error);
  await t.gate.onCanonicalPush({ ref: 'refs/heads/main', before: b, after: a });
  assert.ok((await t.gate.status()).frozen, 'rollback to an old landing freezes');
});

test('security: an acknowledged SHA unfreezes once; a later freeze with main unchanged is not undone by the same ack', async () => {
  const t = await setup();
  await t.gate.onCanonicalPush({ ref: 'refs/heads/evil', before: ZERO_OID, after: 'e'.repeat(40) });
  assert.equal((await t.gate.unfreeze(t.root)).ok, true);
  await t.gate.onCanonicalPush({ ref: 'refs/heads/evil2', before: ZERO_OID, after: 'e'.repeat(40) });
  const again = await t.gate.unfreeze(t.root);
  assert.equal(again.ok, false, 'a used acknowledgement is not reusable');
  assert.ok((await t.gate.status()).frozen);
});

test('security: a canonical event freezes without any git operation (budget exhausted or Artifacts down)', async () => {
  let gitDown = false;
  const t = await setup({
    wrapGit: (git) => new Proxy(git, {
      get(target, prop) {
        const v = target[prop];
        if (typeof v !== 'function') return v;
        return (...args) => { if (gitDown) throw new Error('OP_BUDGET_EXCEEDED'); return v.apply(target, args); };
      },
    }),
  });
  gitDown = true;
  await t.gate.onCanonicalPush({ ref: 'refs/heads/main', before: t.root, after: 'f'.repeat(40) });
  assert.ok((await t.gate.status()).frozen);
});

test('security: a landing whose push succeeded but whose state was not saved is recovered by reconcile, not left drifting', async () => {
  let crash = true;
  const t = await setup({
    wrapGit: (git) => new Proxy(git, {
      get(target, prop) {
        const v = target[prop];
        if (typeof v !== 'function') return v;
        if (prop !== 'push') return v.bind(target);
        return async (...args) => { const r = await v.apply(target, args); if (crash) { crash = false; throw new Error('evicted after push'); } return r; };
      },
    }),
  });
  const sha = await t.request('feat', { 'a.txt': 'b\n' });
  await t.green(sha).catch(() => {});
  assert.equal(await t.mainOf(), sha, 'the push itself went through');
  const g2 = t.makeGate(); // restart: fresh in-memory state from storage
  assert.equal((await g2.reconcile()).ok, true);
  const st = await g2.status();
  assert.equal(st.main, sha, 'main promoted to the recovered landing');
  assert.equal(st.landing, null);
  assert.equal(st.frozen, null);
  assert.equal(st.requests.feat.status, 'landed');
  // and the next event for that landing is ours
  await g2.onCanonicalPush({ ref: 'refs/heads/main', before: t.root, after: sha });
  assert.equal((await g2.status()).frozen, null);
});

// ---- GateDO wiring (src/do/gate.ts): ops spent per call, budget exhaustion, ack reuse ----
function fakeCtx() {
  const storage = fakeStorage();
  return { storage, blockConcurrencyWhile: (fn) => fn() };
}
const opsUsed = async (ctx) => (await ctx.storage.get(`ops:${new Date().toISOString().slice(0, 7)}`)) ?? 0;

test('GateDO: status, reports and intake events do not spend a reconcile each; the gate freezes when the op budget runs out', async () => {
  const t = await setup();
  const ctx = fakeCtx();
  const env = { ...t.env, ACCOUNT_ID: '0123456789abcdef0123456789abcdef', REPO_PREFIX: '*', GATE_CANONICAL_REPO: t.canon, GATE_INTAKE_REPO: t.intake, GATE_REQUIRED_CHECKS: REQUIRED.join(','), GATE_PIPELINE: PIPELINE, MAX_OPS: '0' };
  const dob = new GateDO(ctx, env);
  await dob.status();
  const afterBoot = await opsUsed(ctx);
  assert.ok(afterBoot > 0, 'bootstrap read canonical main');
  for (let i = 0; i < 5; i++) await dob.status();
  await dob.report({ sha: 'a'.repeat(40), check: 'unit', status: 'success', runId: 'r', pipeline: PIPELINE });
  assert.equal(await opsUsed(ctx), afterBoot, 'no Artifacts ops for status or a stale report');

  // budget exhausted: the hourly reconcile cannot run -> fail closed (frozen), not silent
  const dob2 = new GateDO(ctx, { ...env, MAX_OPS: String(afterBoot) });
  await dob2.alarm();
  const st = await dob2.status();
  assert.match(st.frozen?.reason ?? '', /budget/);
  // and a canonical event still freezes/records without any op
  await dob2.onPush(t.canon, { ref: 'refs/heads/main', before: t.root, after: 'f'.repeat(40) });
  assert.ok((await dob2.status()).frozen);
});
