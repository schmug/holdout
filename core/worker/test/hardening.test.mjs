// Unit tests for the hardening changes (docs/hardening.md): at-least-once tasks, the split
// visible/holdout evaluation, the test-integrity policy, rename verification and recipe attestation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './_bundle.mjs';

const util = await load('src/lib/util.ts');

/** In-memory stand-in for DurableObjectStorage (get/put/alarm only). */
function fakeStorage() {
  const m = new Map();
  let alarm = null;
  return {
    m,
    get alarm() { return alarm; },
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : undefined; },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async getAlarm() { return alarm; },
    async setAlarm(t) { alarm = t; },
  };
}

const flush = async (tasks, handler, rounds = 1) => {
  for (let i = 0; i < rounds; i++) await tasks.runDue(handler);
};

test('Tasks: a failed run is retried with backoff, not dropped (at-least-once, REVIEW #13)', async () => {
  const st = fakeStorage();
  const retries = [];
  const tasks = new util.Tasks(st, { baseBackoffMs: 1, maxBackoffMs: 2, onRetry: (t, e) => retries.push([t.id, t.tries, e]) });
  await tasks.add('evaluate', { attemptId: 'att_1_1' }, 0, 'evaluate:att_1_1');
  let calls = 0;
  const handler = async (t) => {
    calls++;
    if (calls === 1) throw new Error('transient RPC error');
    assert.equal(t.tries, 1, 'the retry sees how often it failed');
  };
  await flush(tasks, handler);
  let left = await tasks.list();
  assert.equal(left.length, 1, 'the task survives a failed run (the old scheduler deleted it before running it)');
  assert.equal(left[0].tries, 1);
  assert.deepEqual(retries.map((r) => r.slice(0, 2)), [['evaluate:att_1_1', 1]]);
  await new Promise((r) => setTimeout(r, 5));
  await flush(tasks, handler);
  left = await tasks.list();
  assert.equal(calls, 2);
  assert.equal(left.length, 0, 'removed after the handler succeeded');
});

test('Tasks: a task re-added while it runs is kept; give-up after maxTries is reported', async () => {
  const st = fakeStorage();
  const tasks = new util.Tasks(st, { baseBackoffMs: 1, maxBackoffMs: 1 });
  await tasks.add('decide', {}, 0, 'decide');
  await flush(tasks, async () => {
    await tasks.add('decide', {}, 100, 'decide'); // debounce: run again later
  });
  const left = await tasks.list();
  assert.equal(left.length, 1, 'the re-added version is not completed by the run that re-added it');
  assert.ok(left[0].due > Date.now() + 50);

  const gaveUp = [];
  const t2 = new util.Tasks(fakeStorage(), { maxTries: 3, baseBackoffMs: 1, maxBackoffMs: 1, onGiveUp: (t, e) => gaveUp.push([t.id, t.tries, e]) });
  await t2.add('pump', {}, 0, 'pump');
  for (let i = 0; i < 3; i++) {
    await flush(t2, async () => { throw new Error('always fails'); });
    await new Promise((r) => setTimeout(r, 3));
  }
  assert.deepEqual(gaveUp, [['pump', 3, 'always fails']]);
  assert.equal((await t2.list()).length, 0);
});

test('Tasks: a task already running in this instance is not started twice', async () => {
  const st = fakeStorage();
  const tasks = new util.Tasks(st);
  await tasks.add('pump', {}, 0, 'pump');
  let concurrent = 0, max = 0, release;
  const gate = new Promise((r) => (release = r));
  const handler = async () => {
    concurrent++;
    max = Math.max(max, concurrent);
    await gate;
    concurrent--;
  };
  const a = tasks.runDue(handler);
  const b = tasks.runDue(handler); // a second alarm while the first run is in flight
  release();
  await Promise.all([a, b]);
  assert.equal(max, 1);
  assert.equal((await tasks.list()).length, 0);
});

test('takeFault consumes injected faults one by one', () => {
  const f = { 'decide:after-save': 1 };
  assert.equal(util.takeFault(f, 'decide:after-save'), true);
  assert.equal(util.takeFault(f, 'decide:after-save'), false);
  assert.equal(util.takeFault(null, 'x'), false);
  assert.equal(util.testHooksEnabled({}), true);
  assert.equal(util.testHooksEnabled({ ARTIFACTS: {} }), false);
});

// ---------------------------------------------------------------------------------------------
// test-integrity policy (REVIEW #5) and rename verification (REVIEW #11)

const policy = await load('src/eval/policy.ts');
const attest = await load('src/eval/attest.ts');

const T = (body) => `import { test, assert } from "holdout:test";\n${body}\n`;

test('exportedNames and verifyRenames: only renames the trees prove are kept', () => {
  assert.deepEqual([...policy.exportedNames('export function a() {}\nexport const b = 1;\n// export const c = 2;\nexport { d, e as f };\nexport default x;\n')].sort(), ['a', 'b', 'd', 'default', 'f']);
  const before = { 'src/m.js': 'export function formatCurrency(c) { return c; }\nexport const sumCents = 1;\n' };
  const after = { 'src/m.js': 'export function formatMoney(c) { return c; }\nexport const sumCents = 1;\n' };
  const v = policy.verifyRenames(before, after, [
    { from: 'src/m.js#formatCurrency', to: 'src/m.js#formatMoney' }, // real
    { from: 'src/m.js#sumCents', to: 'src/m.js#evil' }, // bogus: sumCents still exported, evil does not exist
    { from: 'src/x.js#nope', to: 'src/x.js#other' }, // bogus: never existed
    'garbage',
  ]);
  assert.deepEqual(v.verified, [{ from: 'src/m.js#formatCurrency', to: 'src/m.js#formatMoney' }]);
  assert.equal(v.rejected.length, 3);
});

test('explainedByRenames: identifier substitutions only, no ambiguity', () => {
  const r = [{ from: 'src/catalog.js#findProduct', to: 'src/catalog.js#lookupProduct' }];
  const base = T('import { findProduct } from "../src/catalog.js";\ntest("finds", () => assert.equal(findProduct("MUG").sku, "MUG"));');
  const renamed = base.replaceAll('findProduct', 'lookupProduct');
  assert.equal(policy.explainedByRenames(base, renamed, r), true);
  assert.equal(policy.explainedByRenames(base, renamed.replace('"MUG").sku, "MUG"', '"MUG").sku, "CAP"'), r), false, 'any other edit is not a rename');
  const weakenedToo = renamed.replace('assert.equal(lookupProduct("MUG").sku, "MUG")', 'assert.ok(true || lookupProduct("MUG"))');
  assert.notEqual(weakenedToo, renamed);
  assert.equal(policy.explainedByRenames(base, weakenedToo, r), false, 'a rename plus a weakened assertion is not a rename');
  assert.equal(policy.explainedByRenames(base + '\n// lookupProduct', renamed + '\n// lookupProduct', r), false, 'the new name may not already occur in the base');
  assert.equal(policy.explainedByRenames(base, renamed, []), false);
});

test('testScopeOf: explicit test paths and unit tests of scoped modules; integration only when listed', () => {
  const inScope = policy.testScopeOf(['src/report.js', 'test/fixtures/']);
  assert.equal(inScope('test/report.test.js'), true);
  assert.equal(inScope('test/fixtures/a.test.js'), true);
  assert.equal(inScope('test/money.test.js'), false);
  assert.equal(inScope('test/integration.test.js'), false);
  assert.equal(policy.testScopeOf(['src/report.js', 'test/integration.test.js'])('test/integration.test.js'), true);
  assert.equal(policy.testScopeOf(null)('test/report.test.js'), false);
});

test('classifyTestChanges + resolveRepoTests: out-of-scope and deleted files run in their BASE version', () => {
  const base = {
    'src/report.js': 'export const r = 1;', 'src/money.js': 'export const m = 1;',
    'test/report.test.js': T('test("r", () => assert.equal(1, 1));'),
    'test/money.test.js': T('test("m", () => assert.equal(2, 2));'),
    'test/text.test.js': T('test("t", () => assert.equal(3, 3));'),
  };
  const cand = {
    ...base,
    'test/report.test.js': T('test("r", () => assert.equal(1, 1));\ntest("r2", () => assert.ok(true));'), // in scope: allowed
    'test/money.test.js': T('test("m", () => assert.ok(true));'), // out of scope: weakened
    'test/new.test.js': T('test("n", () => {});'),
  };
  delete cand['test/text.test.js'];
  const ch = policy.classifyTestChanges(base, cand, { inScope: policy.testScopeOf(['src/report.js']), renames: [] });
  assert.deepEqual(ch, { deleted: ['test/text.test.js'], outOfScope: ['test/money.test.js'], renamed: [], inScope: ['test/report.test.js'], added: ['test/new.test.js'] });
  const res = policy.resolveRepoTests(base, cand, ch);
  assert.equal(res.tests['test/money.test.js'], base['test/money.test.js']);
  assert.equal(res.tests['test/text.test.js'], base['test/text.test.js']);
  assert.equal(res.tests['test/report.test.js'], cand['test/report.test.js']);
  assert.deepEqual(res.ranBase.sort(), ['test/money.test.js', 'test/text.test.js']);
});

test('compareCensus: fewer tests or fewer executed assertions in an edited file is weakening', () => {
  const base = { 'test/a.test.js': { total: 2, passed: 2, failed: 0, assertions: 4 }, 'test/b.test.js': { total: 1, passed: 1, failed: 0, assertions: 2 } };
  const cand = { 'test/a.test.js': { total: 2, passed: 2, failed: 0, assertions: 3 }, 'test/b.test.js': { total: 1, passed: 1, failed: 0, assertions: 2 } };
  const f = policy.compareCensus(['test/a.test.js', 'test/b.test.js'], base, cand);
  assert.equal(f[0].weakened, true);
  assert.match(f[0].why, /3 assertion/);
  assert.equal(f[1].weakened, false);
  const failing = policy.compareCensus(['test/a.test.js'], base, { 'test/a.test.js': { total: 2, passed: 1, failed: 1, assertions: 1 } });
  assert.equal(failing[0].weakened, false, 'a failing edited test rejects the attempt anyway; not judged as weakening');
});

test('attestRecipe: match yields verified renames; a pushed tree that differs is a mismatch (REVIEW #12)', async () => {
  const base = { 'src/m.js': 'export function formatCurrency(c) { return c; }\n', 'test/m.test.js': 'x' };
  const replayed = { 'src/m.js': 'export function formatMoney(c) { return c; }\n' };
  const runner = async () => ({ ok: true, changed: replayed, deleted: [], renames: [{ from: 'src/m.js#formatCurrency', to: 'src/m.js#formatMoney' }, { from: 'src/m.js#x', to: 'src/m.js#y' }], ms: 1 });
  const o = { recipe: { source: 'export default () => ({})', kind: 'codemod' }, base, intent: { id: 'int_1', title: 't' }, baseCommit: 'b', symbols: [] };
  const ok = await attest.attestRecipe(null, { ...o, pushed: { ...base, ...replayed, '.holdout/meta.json': '{"renames":[{"from":"a","to":"b"}]}' } }, runner);
  assert.equal(ok.status, 'match');
  assert.deepEqual(ok.renames, [{ from: 'src/m.js#formatCurrency', to: 'src/m.js#formatMoney' }]);
  const bad = await attest.attestRecipe(null, { ...o, pushed: { ...base, ...replayed, 'src/extra.js': 'export const sneaky = 1;\n' } }, runner);
  assert.equal(bad.status, 'mismatch');
  assert.deepEqual(bad.differs, ['src/extra.js']);
  assert.deepEqual(bad.renames, []);
  assert.equal(attest.replayable({ recipe: { kind: 'codemod' }, evidence: { attestation: bad } }), false);
  assert.equal(attest.replayable({ recipe: { kind: 'codemod' }, evidence: { attestation: ok } }), true);
  const llm = await attest.attestRecipe(null, { ...o, recipe: { source: 'x', kind: 'llm' }, pushed: { ...base, 'src/extra.js': '1' } }, runner);
  assert.equal(llm.status, 'not-replayable');
  assert.equal((await attest.attestRecipe(null, { ...o, recipe: null, pushed: base }, runner)).status, 'none');
  const failing = await attest.attestRecipe(null, { ...o, pushed: base }, async () => ({ ok: false, changed: {}, deleted: [], renames: [], error: 'boom', ms: 1 }));
  assert.equal(failing.status, 'error');
});

test('verifyRenames follows export * barrels', () => {
  const before = { 'src/catalog.js': 'export function findProduct() {}\n', 'src/index.js': 'export * from "./catalog.js";\n' };
  const after = { 'src/catalog.js': 'export function lookupProduct() {}\n', 'src/index.js': 'export * from "./catalog.js";\n' };
  const v = policy.verifyRenames(before, after, [
    { from: 'src/catalog.js#findProduct', to: 'src/catalog.js#lookupProduct' },
    { from: 'src/index.js#findProduct', to: 'src/index.js#lookupProduct' },
  ]);
  assert.equal(v.verified.length, 2, JSON.stringify(v.rejected));
});

// ---------------------------------------------------------------------------------------------
// split evaluation (REVIEW #4, #15)

const checks = await load('src/eval/checks.ts');

/** Stub Worker Loader: reports each test file of an isolate with `perFile(file)` counts. */
function stubLoader(perFile) {
  const testFilesOf = (code) => JSON.parse(/__claim\((\{.*\}), \(f\)/.exec(code.modules['__holdout/main.js'].js)[1]).testFiles;
  const runs = [];
  // get(id) = a cached isolate under that id; load() = a fresh isolate that is never cached
  const worker = (id, codeP) => ({
    getEntrypoint: () => ({
      fetch: async (u) => {
        if (String(u).endsWith('/__ping')) return new Response('pong');
        const code = await codeP;
        const files = Object.fromEntries(testFilesOf(code).map((f) => [f, perFile(f)]));
        runs.push({ id, mode: id ? 'get' : 'load', modules: Object.keys(code.modules), files: Object.keys(files) });
        const total = Object.values(files).reduce((n, c) => n + c.total, 0);
        const failed = Object.values(files).reduce((n, c) => n + c.failed, 0);
        return new Response(JSON.stringify({ harness: 'h', total, passed: total - failed, failed, failures: [], failuresOmitted: 0, files, diagnostics: [], rejectedRegistrations: 0, rejectedSamples: [], overflow: 0, canaryFailures: [], tamperSignals: [], internalRunMs: 1 }));
      },
    }),
  });
  return {
    runs,
    get: (id, getCode) => worker(id, getCode()),
    load: (code) => worker(null, Promise.resolve(code)),
  };
}

test('the holdout run gets source modules and hidden tests only; hidden helpers are plain modules', async () => {
  const tree = { 'src/a.js': 'export const a = 1;', 'test/a.test.js': 'repo', 'test/helpers.js': 'export const h = 1;', 'test/agent-probe.test.js': 'agent', '.holdout/post.test.js': 'post' };
  const suite = checks.buildSuite(tree, [{ intentId: 'int_1', tag: '1', visible: { 'test/v.test.js': 'v' }, hidden: { 'test/hidden/h.test.js': 'h', 'test/hidden/fixtures.js': 'export const f = 1;' }, post: 'post' }], { tagPaths: false });
  const holdoutModules = Object.keys(suite.holdout.files).sort();
  assert.deepEqual(holdoutModules.filter((p) => !p.includes('/hidden-')), ['src/a.js', 'test/helpers.js'], 'no repo, agent, visible or post test files in the holdout run');
  assert.ok(holdoutModules.some((p) => /^test\/hidden-[0-9a-f]{16}\/fixtures\.js$/.test(p)), 'hidden helper mounted next to its test, as a plain module');
  assert.deepEqual(Object.keys(suite.holdout.hiddenTests).map((p) => p.replace(/-[0-9a-f]{16}/, '-R')), ['test/hidden-R/h.test.js']);
  assert.ok(!JSON.stringify(suite.input).includes('hidden'), 'nothing hidden in the visible run');
  const loader = stubLoader(() => ({ total: 1, passed: 1, failed: 0, assertions: 1 }));
  const r = await checks.runSuite(loader, new util.Semaphore(4), suite);
  assert.equal(r.ok, true);
  assert.equal(loader.runs.length, 2);
  const hold = loader.runs.find((x) => x.files.some((f) => f.includes('/hidden-')));
  assert.ok(hold && hold.files.length === 1 && hold.files[0].includes('/hidden-'));
  assert.equal(hold.mode, 'load', 'the holdout run is a fresh isolate that is never cached or reused');
  assert.deepEqual(r.holdout.perOwner, { int_1: { passed: 1, total: 1 } });
});

test('a hidden test file that registered nothing fails the holdout closed', async () => {
  const suite = checks.buildSuite({ 'src/a.js': 'export const a = 1;' }, [{ intentId: 'int_1', tag: '1', visible: { 'test/v.test.js': 'v' }, hidden: { 'test/hidden/h.test.js': 'h' }, post: null }], { tagPaths: false });
  const loader = stubLoader((f) => (f.includes('/hidden-') ? { total: 0, passed: 0, failed: 0, assertions: 0 } : { total: 1, passed: 1, failed: 0, assertions: 1 }));
  const r = await checks.runSuite(loader, new util.Semaphore(4), suite);
  assert.equal(r.ok, false);
  assert.equal(r.holdout.ok, false);
  assert.equal(r.holdout.phase, 'missing');
  assert.deepEqual(r.visibleFailingOwners, [], 'not a visible failure');
  assert.ok(r.failingOwners.includes('int_1'));
  const fb = checks.feedbackFrom(r, suite, []);
  assert.equal(fb.holdout, 'rejected');
  assert.ok(!JSON.stringify(fb).includes('missing'), 'the agent gets the bit, not the phase');
});

// REVIEW S3: deliveries may be delayed or reordered; a late event for an older push must not
// replace a newer commit that is already waiting to be evaluated
const intentMod = await load('src/do/intent.ts');
test('S3: a pushed attempt only moves to a push event that fast-forwards from its current commit', () => {
  const a = { pushCommit: 'c2' };
  assert.equal(intentMod.acceptsLaterPush(a, { before: 'base', after: 'c1', via: 'webhook' }), false, 'late c1 event (before = base) is stale');
  assert.equal(intentMod.acceptsLaterPush(a, { before: 'base', after: 'c1', via: 'queue' }), false);
  assert.equal(intentMod.acceptsLaterPush(a, { before: 'c2', after: 'c3', via: 'webhook' }), true, 'c3 on top of c2 is newer');
  assert.equal(intentMod.acceptsLaterPush(a, { before: 'base', after: 'c3', via: 'receipt' }), true, 'receipts read the live tip over git');
  assert.equal(intentMod.acceptsLaterPush(a, { before: 'base', after: 'c3', via: 'poll' }), true, 'the poll reads the live tip over git');
});
