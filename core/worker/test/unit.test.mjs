// Unit tests for the Worker's pure logic (no workerd needed): evidence building, scoped tests,
// suite mounting, hidden-test scrubbing, bisection, trailers, token redaction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './_bundle.mjs';

const checks = await load('src/eval/checks.ts');
const bisect = await load('src/lib/bisect.ts');
const util = await load('src/lib/util.ts');
const trunk = await load('src/do/trunk.ts');

test('splitTree separates source, repo tests and .holdout files', () => {
  const t = checks.splitTree({
    'src/a.js': 'export const a = 1;', 'test/a.test.js': 'test("a", () => {});', 'README.md': '# x',
    '.holdout/meta.json': '{"intentId":"int_1","recipeKind":"codemod"}', '.holdout/recipe.mjs': 'export default () => {}', '.holdout/post.test.js': 'test("p",()=>{})',
  });
  assert.deepEqual(Object.keys(t.src).sort(), ['README.md', 'src/a.js']);
  assert.deepEqual(Object.keys(t.repoTests), ['test/a.test.js']);
  assert.equal(t.meta.recipeKind, 'codemod');
  assert.ok(t.recipe && t.post);
});

test('scopedRepoTests: tests named after the changed modules, never integration tests', () => {
  const tree = {
    'src/math.js': 'export const add = (a, b) => a + b;',
    'src/stats.js': 'import { add } from "./math.js"; export const sum = (xs) => xs.reduce(add, 0);',
    'src/strings.js': 'export const up = (s) => s.toUpperCase();',
    'test/math.test.js': 'import { add } from "../src/math.js";',
    'test/stats.test.js': 'import { sum } from "../src/stats.js";',
    'test/strings.test.js': 'import { up } from "../src/strings.js";',
    'test/integration.test.js': 'import { sum } from "../src/stats.js";',
  };
  assert.deepEqual(Object.keys(checks.scopedRepoTests(tree, ['src/math.js'])), ['test/math.test.js']);
  assert.deepEqual(Object.keys(checks.scopedRepoTests(tree, ['src/strings.js', 'test/strings.test.js'])), ['test/strings.test.js']);
  assert.deepEqual(Object.keys(checks.scopedRepoTests(tree, ['test/integration.test.js'])), []);
  assert.deepEqual(Object.keys(checks.scopedRepoTests(tree, ['README.md'])), []);
  // the import-closure variant pulls in dependents
  assert.deepEqual(Object.keys(checks.dependentRepoTests(tree, ['src/math.js'])).sort(), ['test/integration.test.js', 'test/math.test.js', 'test/stats.test.js']);
  // stage 1 (impactedRepoTests): scoped tests plus importers of the change, never integration tests
  assert.deepEqual(Object.keys(checks.impactedRepoTests(tree, ['src/math.js'])).sort(), ['test/math.test.js', 'test/stats.test.js']);
  assert.deepEqual(Object.keys(checks.impactedRepoTests(tree, ['src/strings.js', 'test/strings.test.js'])), ['test/strings.test.js']);
  assert.deepEqual(Object.keys(checks.impactedRepoTests(tree, ['test/integration.test.js'])), []);
});

test('buildSuite mounts several intents without collisions and maps files back to owners', () => {
  const tree = { 'src/a.js': 'export const a = 1;', 'test/a.test.js': 'x', '.holdout/meta.json': '{}' };
  const s = checks.buildSuite(tree, [
    { intentId: 'int_1', tag: '1', visible: { 'test/visible.test.js': 'v1' }, hidden: { 'test/hidden/h.test.js': 'h1' }, post: 'p1' },
    { intentId: 'int_2', tag: '2', visible: { 'test/visible.test.js': 'v2' }, hidden: { 'test/hidden/h.test.js': 'h2' }, post: null },
  ]);
  assert.deepEqual(Object.keys(s.input.files), ['src/a.js']);
  assert.deepEqual(Object.keys(s.input.tests).sort(), ['.holdout/post.1.test.js', 'test/a.test.js', 'test/visible.1.test.js', 'test/visible.2.test.js']);
  // hardening (REVIEW #4/#15): hidden tests never enter the visible run; the holdout run has the
  // source modules only, and hidden tests under a random directory per intent and evaluation
  assert.equal(s.input.hiddenTests, undefined);
  assert.ok(!JSON.stringify(s.input).includes('h1') && !JSON.stringify(s.input).includes('h2'));
  assert.deepEqual(Object.keys(s.holdout.files), ['src/a.js']);
  const mounts = Object.keys(s.holdout.hiddenTests).sort();
  assert.equal(mounts.length, 2);
  for (const m of mounts) assert.match(m, /^test\/hidden-[0-9a-f]{16}\/h\.test\.js$/);
  assert.notEqual(mounts[0], mounts[1]);
  assert.equal(s.holdout.sealed, true);
  assert.equal(s.owners.get('test/visible.2.test.js').owner, 'int_2');
  assert.equal(s.owners.get(mounts[0]).kind, 'hidden');
  assert.deepEqual(new Set(mounts.map((m) => s.owners.get(m).owner)), new Set(['int_1', 'int_2']));
  assert.equal(s.owners.get('test/a.test.js').owner, 'repo');
  const again = checks.buildSuite(tree, [{ intentId: 'int_1', tag: '1', visible: {}, hidden: { 'test/hidden/h.test.js': 'h1' }, post: null }]);
  assert.ok(!Object.keys(again.holdout.hiddenTests).some((m) => mounts.includes(m)), 'mounts are fresh per evaluation');
  // one intent: paths are kept (trusted visible tests override attempt files on a clash)
  const one = checks.buildSuite({ 'test/visible.test.js': 'attempt version' }, [{ intentId: 'int_1', tag: '1', visible: { 'test/visible.test.js': 'trusted' }, hidden: {}, post: null }]);
  assert.equal(one.input.tests['test/visible.test.js'], 'trusted');
});

test('diffStats and countTests', () => {
  const d = checks.diffStats({ 'a.js': 'x\ny\nz', 'b.js': 'q' }, { 'a.js': 'x\nY\nz\nw', 'c.js': 'n' });
  assert.equal(d.files, 3);
  assert.equal(d.added, 3); // Y, w, n
  assert.equal(d.removed, 2); // y, q
  assert.equal(checks.countTests({ 't.js': 'test("a", () => {}); test ("b", f); foo.test("x"); // contest(' }), 2);
});

test('agent feedback never carries hidden names, messages or counts', () => {
  const suite = checks.buildSuite({ 'src/a.js': '' }, [{ intentId: 'int_1', tag: '1', visible: { 'test/v.test.js': '' }, hidden: { 'test/hidden/secret_edge_cases.test.js': '' }, post: null }], { tagPaths: false });
  const hiddenFile = suite.hiddenPaths[0];
  const raw = {
    ok: false, total: 5, passed: 2, failed: 3, durationMs: 9, loadMs: 1, runMs: 1, harness: 'h', cache: { mode: 'get' },
    visible: { total: 2, passed: 1, failed: 1 }, hidden: { total: 3, passed: 1, failed: 2 },
    failures: [
      { file: 'test/v.test.js', name: 'adds', message: 'expected 5, got 4', hidden: false },
      { file: hiddenFile, name: 'negative numbers', message: 'expected -12, got 0', hidden: true },
      { file: hiddenFile, name: 'huge', message: 'boom', hidden: true },
    ],
  };
  const holdout = { ran: true, ok: false, passed: 1, failed: 2, total: 3, perOwner: { int_1: { passed: 1, total: 3 } }, integrity: false, durationMs: 1 };
  const fb = checks.feedbackFrom({ ok: false, raw, holdout, durationMs: 9, inputsHash: 'x', failingOwners: [], visibleFailingOwners: [], perOwner: {} }, suite, []);
  const text = JSON.stringify(fb);
  assert.equal(fb.holdout, 'rejected');
  assert.equal(fb.visible.failures.length, 1);
  for (const leak of ['negative numbers', '-12', 'secret_edge_cases', 'huge', '"hidden"', '3']) assert.ok(!text.includes(leak), `feedback leaks ${leak}: ${text}`);
  assert.ok(!('hidden' in fb));
  assert.equal(checks.scrubHidden('Uncaught SyntaxError at test/hidden/secret_edge_cases.h1.test.js:5', suite.hiddenPaths).includes('secret'), false);
  assert.equal(checks.scrubHidden(`at ${hiddenFile}:5`, []).includes('secret'), false, 'random mounts are scrubbed by pattern too');
});

test('runSuite fails closed on harness tamper signals (review fix)', async () => {
  // A stub Worker Loader whose "harness" reports every test file it was given as passing, plus one
  // tamper signal. (Hardening: the visible and the holdout run are two isolates; the stub reads
  // each isolate's test files from the harness config embedded in its main module.)
  const testFilesOf = (code) => JSON.parse(/__claim\((\{.*\}), \(f\)/.exec(code.modules['__holdout/main.js'].js)[1]).testFiles;
  const report = (files, tamper) => ({
    harness: 'h', total: files.length, passed: files.length, failed: 0, failures: [], failuresOmitted: 0,
    files: Object.fromEntries(files.map((f) => [f, { total: 1, passed: 1, failed: 0, assertions: 1 }])),
    diagnostics: [], rejectedRegistrations: 0, rejectedSamples: [], overflow: 0, canaryFailures: [],
    tamperSignals: tamper ? ['JSON.stringify was modified'] : [], internalRunMs: 1,
  });
  // suites run in fresh isolates (load); content-hash ids (get) behave the same
  const worker = (codeP, tamper) => ({ getEntrypoint: () => ({ fetch: async (u) => new Response(String(u).endsWith('/__ping') ? 'pong' : JSON.stringify(report(testFilesOf(await codeP), tamper))) }) });
  const loaderFor = (tamper) => ({
    get: (id, getCode) => worker(getCode(), tamper),
    load: (code) => worker(Promise.resolve(code), tamper),
  });
  const suite = checks.buildSuite({ 'src/a.js': 'export const a = 1;' }, [{ intentId: 'int_1', tag: 'h', visible: { 'test/v.test.js': 'x' }, hidden: { 'test/hidden/h.test.js': 'y' }, post: null }], { tagPaths: false });
  const sem = new util.Semaphore(1);
  const clean = await checks.runSuite(loaderFor(false), sem, suite);
  assert.equal(clean.ok, true);
  const tampered = await checks.runSuite(loaderFor(true), sem, suite);
  assert.equal(tampered.raw.ok, true, 'the evaluator itself leaves tamper signals out of ok');
  assert.equal(tampered.ok, false);
  assert.ok(tampered.failingOwners.includes('integrity'));
});

test('probePoints and findFirstFailing find every culprit position', async () => {
  assert.deepEqual(bisect.probePoints(0, 2), [0, 1]);
  assert.deepEqual(bisect.probePoints(0, 4), [0, 1, 2, 3]);
  for (let n = 1; n <= 40; n++) {
    for (let culprit = 0; culprit < n; culprit++) {
      const r = await bisect.findFirstFailing(n, async (k) => k < culprit);
      assert.equal(r.index, culprit, `n=${n} culprit=${culprit}`);
      assert.ok(r.rounds <= Math.ceil(Math.log(Math.max(n, 2)) / Math.log(5)) + 1, `n=${n} rounds=${r.rounds}`);
    }
  }
  const r3 = await bisect.findFirstFailing(3, async (k) => k < 1);
  assert.equal(r3.rounds, 1); // B=3: one round of 2 parallel probes
});

test('parseTrailers and redactTokens', () => {
  const msg = 'Title (int_1)\n\nSummary line\n\nIntent-Id: int_1\nAgent-Id: agent:alice\nRederived-From: abc\n';
  assert.deepEqual(util.parseTrailers(msg), { 'Intent-Id': 'int_1', 'Agent-Id': 'agent:alice', 'Rederived-From': 'abc' });
  const tok = 'art_v1_' + 'a'.repeat(40) + '?expires=1790000000';
  assert.equal(util.redactTokens(`push with ${tok} failed`), 'push with [redacted-token] failed');
  assert.deepEqual(util.redactTokens({ nested: [tok] }), { nested: ['[redacted-token]'] });
});

test('landed commit message matches the DESIGN.md provenance format', () => {
  const w = { title: 'Rename add to sum', intentId: 'int_7f3a', attemptId: 'att_7f3a_2', agent: 'agent:alice', model: 'model:trusted-1', key: 'key:alice-2026', base: 'b'.repeat(40), summary: 'rename add -> sum everywhere' };
  const m = trunk.landedMessage(w, { evidenceHash: 'e'.repeat(64), recipeHash: 'sha256:' + 'r'.repeat(64), project: 'demo' });
  assert.equal(m, [
    'Rename add to sum (int_7f3a)', '', 'rename add -> sum everywhere', '',
    'Intent-Id: int_7f3a', 'Attempt-Id: att_7f3a_2', 'Agent-Id: agent:alice', 'Model: model:trusted-1', 'Key-Id: key:alice-2026',
    'Recipe: sha256:' + 'r'.repeat(64), 'Evidence: sha256:' + 'e'.repeat(64), 'Base: ' + 'b'.repeat(40), 'Landed-By: trunk/demo', '',
  ].join('\n'));
  const r = trunk.landedMessage(w, { evidenceHash: 'e'.repeat(64), recipeHash: 'none', project: 'demo', rederivedFrom: 'c'.repeat(40) });
  assert.match(r, /\nBase: b{40}\nRederived-From: c{40}\nLanded-By: trunk\/demo\n$/);
});
