// Unit tests for the decision judges and the review gate policy (no network, no workerd):
// request building and response parsing against the documented examples, the mock judge, the
// decision rule (single judge, jury), threshold auto-tuning, sensitivity tags and the gate state.
//
// Documented examples used verbatim:
//   Clef request:  developers.cloudflare.com/workers-ai/models/clef/ (Workers binding example)
//   Clef response: schema-output.json on the same page (no example response is published)
//   Jev request + the three responses: docs.typesafe.ai/api
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './_bundle.mjs';

const clef = await load('src/judge/clef.ts');
const jev = await load('src/judge/jev.ts');
const so = await load('src/judge/system-one.ts');
const mock = await load('src/judge/mock.ts');
const factory = await load('src/judge/index.ts');
const gate = await load('src/review/gate.ts');
const st = await load('src/review/state.ts');

// --- the documented Clef example (Workers binding) ---------------------------------------------
const CLEF_EXAMPLE_QUESTIONS = {
  urgent: { type: 'noul', instructions: 'Is this support request urgent?' },
  team: {
    type: 'choice',
    instructions: 'Which team should handle this request?',
    criteria: { billing: 'Payments, invoices, and refunds', technical: 'Outages, errors, and configuration', sales: 'Plans and upgrades' },
  },
  severity: { type: 'score', instructions: 'How severe is the customer impact?', criteria: ['No impact', 'Minor', 'Major', 'Critical'] },
};
const CLEF_EXAMPLE_STATE = 'Checkout has been failing for every customer for the last hour.';

// A response conforming to the published Clef output schema (model, answers oneOf noul/choice/score, usage).
const CLEF_SCHEMA_RESPONSE = {
  model: 'clef-flash',
  answers: {
    urgent: { type: 'noul', noul: 0.97 },
    team: { type: 'choice', choice: 'technical', probabilities: { billing: 0.04, technical: 0.93, sales: 0.03 }, confidence: 0.88 },
    severity: { type: 'score', score: 2.8, legend: { 0: 'No impact', 1: 'Minor', 2: 'Major', 3: 'Critical' }, probabilities: { 0: 0, 1: 0.02, 2: 0.16, 3: 0.82 }, confidence: 0.71 },
  },
  usage: { input_tokens: 120, output_tokens: 9 },
};

// --- the documented Jev examples ----------------------------------------------------------------
const JEV_EXAMPLE_REQUEST = {
  state: 'Help! My payouts have been failing for 3 days.',
  model: 'jev-latest',
  questions: {
    is_urgent: { type: 'noul', instructions: 'Does this convey urgency?', criteria: { true: 'Explicitly time-sensitive', false: 'No urgency expressed' } },
  },
};
const JEV_NOUL_RESPONSE = { model: 'jev-1.13.0', answers: { is_urgent: { type: 'noul', noul: 0.95 } }, usage: { input_tokens: 307, output_tokens: 20 } };
const JEV_CHOICE_RESPONSE = {
  model: 'jev-1.13.0',
  answers: { department: { type: 'choice', choice: 'billing', probabilities: { billing: 0.88, technical: 0.12, sales: 0.0 }, confidence: 0.81 } },
  usage: { input_tokens: 318, output_tokens: 34 },
};
const JEV_SCORE_RESPONSE = {
  model: 'jev-1.13.0',
  answers: { frustration: { type: 'score', score: 1.05, legend: { 0: 'Calm', 1: 'Frustrated', 2: 'Very angry' }, probabilities: { 0: 0.0, 1: 0.95, 2: 0.05 }, confidence: 0.92 } },
  usage: { input_tokens: 304, output_tokens: 18 },
};
const DEPARTMENT_Q = { department: { type: 'choice', instructions: 'Which department?', criteria: { billing: null, technical: null, sales: null } } };
const FRUSTRATION_Q = { frustration: { type: 'score', instructions: 'How frustrated is the customer?', criteria: ['Calm', 'Frustrated', 'Very angry'] } };

const SECRET = 'tsk_test_0123456789abcdef_never_print_me';

test('Clef: request matches the documented Workers AI binding call', () => {
  for (const variant of ['clef', 'clef-flash']) {
    const r = clef.buildClefRequest(variant, CLEF_EXAMPLE_STATE, CLEF_EXAMPLE_QUESTIONS);
    assert.equal(r.model, `@cf/cloudflare/${variant}`);
    assert.deepEqual(r.inputs, { model: variant, state: CLEF_EXAMPLE_STATE, questions: CLEF_EXAMPLE_QUESTIONS });
  }
  assert.throws(() => clef.buildClefRequest('clef-xl', 's', CLEF_EXAMPLE_QUESTIONS), /unknown Clef variant/);
});

test('Clef: ClefJudge calls env.AI.run and parses a schema-conformant answer', async () => {
  const calls = [];
  const ai = { run: async (model, inputs) => (calls.push({ model, inputs }), structuredClone(CLEF_SCHEMA_RESPONSE)) };
  const j = new clef.ClefJudge(ai, 'clef-flash');
  assert.equal(j.kind, 'clef');
  assert.equal(j.model, '@cf/cloudflare/clef-flash');
  const out = await j.ask({ state: CLEF_EXAMPLE_STATE, questions: CLEF_EXAMPLE_QUESTIONS });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, '@cf/cloudflare/clef-flash');
  assert.equal(calls[0].inputs.model, 'clef-flash');
  assert.deepEqual(out.judge, { kind: 'clef', model: '@cf/cloudflare/clef-flash', version: 'clef-flash', label: 'Clef-flash (Workers AI)' });
  assert.equal(out.answers.urgent.noul, 0.97);
  assert.equal(out.answers.team.choice, 'technical');
  assert.equal(out.answers.severity.score, 2.8);
  assert.deepEqual(out.usage, { input_tokens: 120, output_tokens: 9 });
  // the REST API wraps results: {result: {...}, success: true} is unwrapped too
  const wrapped = await new clef.ClefJudge({ run: async () => ({ result: structuredClone(CLEF_SCHEMA_RESPONSE), success: true, errors: [], messages: [] }) }, 'clef').ask({ state: 's', questions: CLEF_EXAMPLE_QUESTIONS });
  assert.equal(wrapped.answers.urgent.noul, 0.97);
});

test('Clef: binding errors are retried once, then fail as "unavailable"', async () => {
  let n = 0;
  const flaky = { run: async () => { if (n++ === 0) throw new Error('capacity'); return structuredClone(CLEF_SCHEMA_RESPONSE); } };
  const ok = await new clef.ClefJudge(flaky, 'clef', { sleep: async () => {} }).ask({ state: 's', questions: CLEF_EXAMPLE_QUESTIONS });
  assert.equal(ok.answers.urgent.noul, 0.97);
  const down = { run: async () => { throw new Error('model unavailable'); } };
  await assert.rejects(new clef.ClefJudge(down, 'clef', { sleep: async () => {} }).ask({ state: 's', questions: CLEF_EXAMPLE_QUESTIONS }), (e) => e.code === 'unavailable' && /model unavailable/.test(e.message));
});

test('Jev: request matches the documented example (endpoint, bearer header, body)', () => {
  const r = jev.buildJevRequest({ apiKey: SECRET, state: JEV_EXAMPLE_REQUEST.state, questions: JEV_EXAMPLE_REQUEST.questions });
  assert.equal(r.url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers.authorization, `Bearer ${SECRET}`);
  assert.equal(r.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(r.init.body), JEV_EXAMPLE_REQUEST);
  assert.throws(() => jev.buildJevRequest({ apiKey: '', state: 's', questions: JEV_EXAMPLE_REQUEST.questions }), (e) => e.code === 'unavailable');
});

test('Jev: the three documented responses parse (noul, choice, score)', async () => {
  const respond = (body) => async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const n = await new jev.JevJudge({ apiKey: SECRET, fetch: respond(JEV_NOUL_RESPONSE) }).ask({ state: JEV_EXAMPLE_REQUEST.state, questions: JEV_EXAMPLE_REQUEST.questions });
  assert.deepEqual(n.answers, { is_urgent: { type: 'noul', noul: 0.95 } });
  assert.deepEqual(n.judge, { kind: 'jev', model: 'jev-latest', version: 'jev-1.13.0', label: 'Jev (TypeSafe API)' });
  assert.deepEqual(n.usage, { input_tokens: 307, output_tokens: 20 });
  const c = await new jev.JevJudge({ apiKey: SECRET, fetch: respond(JEV_CHOICE_RESPONSE) }).ask({ state: 's', questions: DEPARTMENT_Q });
  assert.equal(c.answers.department.choice, 'billing');
  assert.equal(c.answers.department.confidence, 0.81);
  const s = await new jev.JevJudge({ apiKey: SECRET, fetch: respond(JEV_SCORE_RESPONSE) }).ask({ state: 's', questions: FRUSTRATION_Q });
  assert.equal(s.answers.frustration.score, 1.05);
  assert.deepEqual(s.answers.frustration.legend, { 0: 'Calm', 1: 'Frustrated', 2: 'Very angry' });
});

test('Jev: 401/422 fail without the key in the message; 429/529 back off and retry', async () => {
  const seq = (statuses, final) => {
    let i = 0;
    return async (url, init) => {
      assert.equal(init.headers.authorization, `Bearer ${SECRET}`);
      const s = statuses[i++];
      if (s === undefined) return new Response(JSON.stringify(final), { status: 200 });
      return new Response(JSON.stringify({ error: 'nope' }), { status: s, headers: s === 429 ? { 'retry-after': '1' } : {} });
    };
  };
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  for (const [status, code] of [[401, 'auth'], [422, 'validation'], [500, 'http']]) {
    await assert.rejects(new jev.JevJudge({ apiKey: SECRET, fetch: seq([status]), sleep }).ask({ state: 's', questions: JEV_EXAMPLE_REQUEST.questions }), (e) => e.code === code && !e.message.includes(SECRET) && e.status === status);
  }
  const ok = await new jev.JevJudge({ apiKey: SECRET, fetch: seq([429, 529], JEV_NOUL_RESPONSE), sleep, backoffMs: 10 }).ask({ state: 's', questions: JEV_EXAMPLE_REQUEST.questions });
  assert.equal(ok.answers.is_urgent.noul, 0.95);
  assert.deepEqual(sleeps, [1000, 20]); // Retry-After: 1 s, then exponential backoff (10 * 2^1)
  await assert.rejects(new jev.JevJudge({ apiKey: SECRET, fetch: seq([529, 529, 529]), sleep, retries: 2 }).ask({ state: 's', questions: JEV_EXAMPLE_REQUEST.questions }), (e) => e.code === 'overloaded');
  const net = async () => { throw new TypeError(`fetch failed for ${SECRET}`); };
  await assert.rejects(new jev.JevJudge({ apiKey: SECRET, fetch: net, sleep, retries: 1 }).ask({ state: 's', questions: JEV_EXAMPLE_REQUEST.questions }), (e) => e.code === 'network' && !e.message.includes(SECRET));
});

test('System One: question sets are checked against the documented limits before sending', () => {
  const noul = { type: 'noul', instructions: 'q?' };
  assert.doesNotThrow(() => so.validateQuestions(CLEF_EXAMPLE_QUESTIONS));
  assert.throws(() => so.validateQuestions({}), /1 to 64/);
  assert.throws(() => so.validateQuestions(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`q${i}`, noul]))), /1 to 64/);
  assert.doesNotThrow(() => so.validateQuestions(Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`q${i}`, noul]))));
  assert.throws(() => so.validateQuestions({ 'bad id': noul }), /question id/);
  assert.throws(() => so.validateQuestions({ ['x'.repeat(101)]: noul }), /question id/);
  assert.throws(() => so.validateQuestions({ q: { type: 'noul', instructions: '  ' } }), /instructions/);
  assert.throws(() => so.validateQuestions({ q: { type: 'choice', instructions: 'q', criteria: { only: null } } }), /2-255 options/);
  assert.throws(() => so.validateQuestions({ q: { type: 'score', instructions: 'q', criteria: Array.from({ length: 11 }, (_, i) => `l${i}`) } }), /2-10 levels/);
  assert.throws(() => so.validateQuestions({ q: { type: 'ranking', instructions: 'q' } }), /unknown type/);
});

test('System One: off-schema answers are rejected (the gate then fails closed)', () => {
  const q = CLEF_EXAMPLE_QUESTIONS;
  const bad = (mutate) => {
    const r = structuredClone(CLEF_SCHEMA_RESPONSE);
    mutate(r);
    return () => so.parseSystemOneResponse(r, q);
  };
  assert.throws(bad((r) => delete r.answers.urgent), /missing answer for question urgent/);
  assert.throws(bad((r) => (r.answers.urgent = { type: 'choice', choice: 'x' })), /type "choice", expected noul/);
  assert.throws(bad((r) => (r.answers.urgent.noul = 1.2)), /probability/);
  assert.throws(bad((r) => (r.answers.team.choice = 'marketing')), /not one of the options/);
  assert.throws(bad((r) => (r.answers.team.probabilities = { billing: 0.5, technical: 0.1, sales: 0.1 })), /sum to/);
  assert.throws(bad((r) => (r.answers.severity.score = 7)), /score must be between/);
  assert.throws(() => so.parseSystemOneResponse({ model: 'x' }, q), /no answers/);
  // answers to questions that were not asked are dropped; usage is optional
  const extra = structuredClone(CLEF_SCHEMA_RESPONSE);
  extra.answers.unasked = { type: 'noul', noul: 0.1 };
  delete extra.usage;
  const parsed = so.parseSystemOneResponse(extra, q);
  assert.deepEqual(Object.keys(parsed.answers).sort(), ['severity', 'team', 'urgent']);
  assert.equal(parsed.usage, null);
});

// --- gate state + mock judge ------------------------------------------------------------------
const principal = (id, trust, extra = {}) => ({ id, trust, wins: 0, rejections: 0, overfits: 0, ...extra });
function stateFor({ changed = { 'src/stats.js': 'export const a = 1;\nexport const b = 2;\n' }, trust = 0.62, sensitive = {}, rederive = false, supersedes = [], risk = 'normal', hidden = { passed: 3, total: 3 }, kind = 'codemod' } = {}) {
  const before = { 'src/stats.js': 'export const a = 1;\n', 'test/stats.test.js': 'x' };
  const after = { ...before, ...changed };
  return st.buildGateState({
    intent: { id: 'int_1', key: 'int-x', title: 'X', goal: 'g', scope: ['src/stats.js'], risk, supersedes, round: 1 },
    attempt: { visible: { passed: 10, total: 10 }, hidden, postconditions: null, goodhartGap: 0, flags: [], repoTestsDelta: 0, recipeKind: kind },
    mode: rederive ? 'rederive' : 'merge',
    rederiveReason: rederive ? 'textual conflict' : null,
    before,
    after,
    changed: Object.keys(changed),
    fast: { ok: true, visible: { passed: 12, total: 12 }, hidden, scopedRepoTests: 1 },
    principals: { agent: principal('agent:a', 0.7), model: principal('model:m', trust, { overfits: trust < 0.5 ? 3 : 0 }), key: principal('key:k', 0.7) },
    sensitive,
    includePatch: true,
    patchMaxChars: 4000,
  });
}

test('gate state: sensitivity tags, scope, sizes, patch excerpt; no hidden test content', () => {
  const s = stateFor({ changed: { 'src/payments.js': 'export function cardFee(c) {\n  return c;\n}\n', 'src/stats.js': 'export const a = 2;\n' }, sensitive: { 'src/payments.js': ['payments'], 'src/secrets/**': ['secrets'] } });
  assert.equal(s.schema, 'holdout.gate-state/v1');
  assert.deepEqual(s.change.sensitive, [{ path: 'src/payments.js', tags: ['payments'] }]);
  assert.deepEqual(s.change.outOfScope, ['src/payments.js']);
  assert.equal(s.change.filesTouched, 2);
  assert.equal(s.change.linesAdded, 4);
  assert.equal(s.change.linesRemoved, 1);
  assert.match(s.change.patch, /--- \/dev\/null\n\+\+\+ b\/src\/payments.js\n@@ -0,0 \+1,3 @@\n\+export function cardFee/);
  assert.match(s.change.patch, /--- a\/src\/stats.js\n\+\+\+ b\/src\/stats.js\n@@ -1,1 \+1,1 @@\n-export const a = 1;\n\+export const a = 2;/);
  assert.equal(s.author.minTrust, 0.62);
  assert.deepEqual(Object.keys(s.evidence.hidden), ['passed', 'total']);
  const capped = st.patchExcerpt({}, { 'a.js': 'x\n'.repeat(500) }, ['a.js'], 100);
  assert.equal(capped.truncated, true);
  assert.ok(capped.patch.length < 200);
});

test('sensitivity globs', () => {
  const rules = { 'src/payments.js': ['payments'], 'src/billing/**': ['billing', 'money'], '**/*.env': ['secrets'], 'config/': ['config'], '.github/**': ['ci'] };
  assert.deepEqual(st.tagsFor('src/payments.js', rules), ['payments']);
  assert.deepEqual(st.tagsFor('src/payments.test.js', rules), []);
  assert.deepEqual(st.tagsFor('src/billing/invoice/pdf.js', rules), ['billing', 'money']);
  assert.deepEqual(st.tagsFor('prod.env', rules), ['secrets']);
  assert.deepEqual(st.tagsFor('deploy/staging.env', rules), ['secrets']);
  assert.deepEqual(st.tagsFor('config/app.json', rules), ['config']);
  assert.deepEqual(st.tagsFor('.github/workflows/ci.yml', rules), ['ci']);
  assert.equal(st.matchGlob('src/a.js', 'src/*.js'), true);
  assert.equal(st.matchGlob('src/x/a.js', 'src/*.js'), false);
  assert.equal(st.matchGlob('src/a+b.js', 'src/a+b.js'), true);
});

test('mock judge: deterministic, labelled, and moves with the evidence features', async () => {
  const j = new mock.MockJudge();
  assert.equal(j.kind, 'mock');
  assert.equal(j.label, 'mock — not a model');
  const ask = async (s) => (await j.ask({ state: s, questions: gate.GATE_QUESTIONS }));
  const clean = await ask(stateFor());
  const again = await ask(stateFor());
  assert.deepEqual(clean.answers, again.answers, 'deterministic');
  const p = (r) => r.answers.land_unreviewed.noul;
  assert.ok(p(clean) >= 0.95, `clean change p=${p(clean)}`);
  const sens = await ask(stateFor({ changed: { 'src/payments.js': 'export const fee = 30;\n' }, sensitive: { 'src/payments.js': ['payments'] } }));
  assert.ok(p(sens) < 0.75 && p(sens) > 0.5, `sensitive p=${p(sens)}`);
  assert.equal(sens.answers.blast_radius.score >= 3.5, true);
  const low = await ask(stateFor({ trust: 0.15 }));
  assert.ok(p(low) < 0.6, `low trust p=${p(low)}`);
  assert.ok(low.explain.some((e) => e.feature === 'min author trust' && e.effect < 0));
  const sup = await ask(stateFor({ supersedes: ['int_9'] }));
  assert.ok(p(sup) < p(clean) && p(sup) > 0.9, `supersedes p=${p(sup)}`);
  const high = await ask(stateFor({ risk: 'high' }));
  assert.ok(p(high) < 0.9);
  // valid System One output for any question set (parses with the strict parser)
  assert.doesNotThrow(() => so.parseSystemOneResponse({ model: 'mock', answers: clean.answers }, gate.GATE_QUESTIONS));
  const other = await j.ask({ state: 'free text', questions: CLEF_EXAMPLE_QUESTIONS });
  assert.doesNotThrow(() => so.parseSystemOneResponse({ model: 'mock', answers: other.answers }, CLEF_EXAMPLE_QUESTIONS));
  assert.equal(other.answers.urgent.noul, 0.5);
});

test('judge factory: auto picks Clef when AI is bound, mock otherwise; missing bindings fail closed', () => {
  assert.equal(factory.makeJudge({}, 'auto').kind, 'mock');
  assert.equal(factory.makeJudge({ AI: { run: async () => ({}) } }, 'auto').model, '@cf/cloudflare/clef');
  assert.equal(factory.makeJudge({ AI: { run: async () => ({}) } }, 'clef-flash').model, '@cf/cloudflare/clef-flash');
  assert.throws(() => factory.makeJudge({}, 'clef'), (e) => e.code === 'unavailable');
  assert.throws(() => factory.makeJudge({}, 'jev'), (e) => e.code === 'unavailable');
  assert.equal(factory.makeJudge({ TYPESAFE_API_KEY: SECRET }, 'jev').kind, 'jev');
});

test('gate decision: threshold, jury split, jury disagreement, judge errors', () => {
  const o = (kind, p, error) => ({ judge: { kind, model: kind, version: '1', label: kind }, p, ...(error ? { error } : {}) });
  assert.equal(gate.decide([o('mock', 0.96)], 0.8, 0.3).decision, 'auto');
  const r = gate.decide([o('mock', 0.7)], 0.8, 0.3);
  assert.equal(r.decision, 'review');
  assert.match(r.reasons[0], /0.700 < threshold 0.800/);
  const split = gate.decide([o('clef', 0.91), o('jev', 0.62)], 0.8, 0.5);
  assert.equal(split.decision, 'review');
  assert.match(split.reasons[0], /jury split/);
  assert.equal(split.p, 0.62);
  const far = gate.decide([o('clef', 0.99), o('jev', 0.81)], 0.8, 0.15);
  assert.equal(far.decision, 'review');
  assert.match(far.reasons[0], /disagrees by 0.180/);
  assert.equal(gate.decide([o('clef', 0.95), o('jev', 0.9)], 0.8, 0.3).decision, 'auto');
  const err = gate.decide([o('clef', 0.95), o('jev', null, 'Jev: missing or invalid API key (401)')], 0.8, 0.3);
  assert.equal(err.decision, 'review');
  assert.match(err.reasons[0], /judge error \(jev\/jev\)/);
  assert.equal(gate.decide([], 0.8, 0.3).decision, 'review');
});

test('threshold auto-tuning: misses raise it, clean streaks relax it back to the base', () => {
  const { config } = gate.normalizeReviewConfig({ threshold: 0.8, autoTune: { step: 0.02, max: 0.86, relaxStep: 0.01, relaxEvery: 3 } });
  let s = { threshold: config.threshold, streak: 0 };
  const changes = [];
  const apply = (ev) => {
    const r = gate.tune(config, s, ev);
    s = { threshold: r.threshold, streak: r.streak };
    if (r.change) changes.push(r.change);
  };
  apply({ kind: 'miss', cause: 'evicted' });
  assert.equal(s.threshold, 0.82);
  apply({ kind: 'miss', cause: 'revoked' });
  apply({ kind: 'miss', cause: 'contract' });
  apply({ kind: 'miss', cause: 'revoked' });
  assert.equal(s.threshold, 0.86, 'capped at max');
  for (let i = 0; i < 3; i++) apply({ kind: 'clean' });
  assert.equal(s.threshold, 0.85);
  for (let i = 0; i < 30; i++) apply({ kind: 'clean' });
  assert.equal(s.threshold, 0.8, 'never below the configured base');
  assert.deepEqual(changes.slice(0, 3).map((c) => c.cause), ['evicted', 'revoked', 'contract']);
  const off = gate.normalizeReviewConfig({ autoTune: { enabled: false } }).config;
  assert.equal(gate.tune(off, { threshold: 0.8, streak: 0 }, { kind: 'miss', cause: 'revoked' }).threshold, 0.8);
});

test('review config: validation and defaults', () => {
  const d = gate.normalizeReviewConfig(undefined).config;
  assert.equal(d.threshold, 0.8);
  assert.equal(d.judge, 'auto');
  const { config, errors } = gate.normalizeReviewConfig({ judge: 'gpt', jury: 'jev', threshold: 2, sensitive: { 'src/payments.js': ['payments'] } });
  assert.deepEqual(errors, ['review.judge: one of auto, mock, clef, clef-flash, jev']);
  assert.equal(config.jury, 'jev');
  assert.equal(config.threshold, 0.99, 'clamped');
  assert.equal(config.base, 0.99);
  assert.deepEqual(gate.normalizeReviewConfig({ sensitive: { 'a.js': 'tag' } }).errors, ['review.sensitive: { glob: [tag, ...] }']);
  assert.equal(Object.keys(gate.GATE_QUESTIONS).length, 4);
  assert.doesNotThrow(() => so.validateQuestions(gate.GATE_QUESTIONS));
});

// --- provenance helpers in the trunk integrator ------------------------------------------------
const trunkMod = await load('src/do/trunk.ts');

test('landed commits carry Supersedes / Review-Gate / Reviewed-By trailers only when they apply', () => {
  const w = { title: 'T', intentId: 'int_1', attemptId: 'att_1_1', agent: 'agent:a', model: 'model:m', key: 'key:k', base: 'b'.repeat(40), summary: 's' };
  const plain = trunkMod.landedMessage(w, { evidenceHash: 'e'.repeat(64), recipeHash: 'none', project: 'p' });
  assert.ok(!/Supersedes|Review-Gate|Reviewed-By/.test(plain));
  const judges = [{ kind: 'mock', model: 'mock', version: 'holdout-mock-judge/1', label: 'mock', p: 0.962 }];
  const auto = trunkMod.landedMessage({ ...w, supersedes: ['int_9', 'int_8'] }, { evidenceHash: 'e'.repeat(64), recipeHash: 'none', project: 'p', gate: { decision: 'auto', p: 0.962, threshold: 0.82, judges } });
  assert.match(auto, /\nSupersedes: int_9,int_8\nReview-Gate: auto threshold=0\.820 judge=mock\/holdout-mock-judge\/1\nLanded-By: trunk\/p\n$/);
  const human = trunkMod.landedMessage(w, { evidenceHash: 'e'.repeat(64), recipeHash: 'none', project: 'p', gate: { decision: 'human', p: 0.7, threshold: 0.82, judges, review: { id: 'rev_p_1', kind: 'gate', reviewer: 'ops\nInjected: x', reason: '', at: 0 } } });
  assert.match(human, /\nReview-Gate: human threshold=0\.820 judge=mock\/holdout-mock-judge\/1\nReviewed-By: ops Injected: x\nLanded-By/);
  assert.equal(trunkMod.gateTrailer({ decision: 'human', p: null, threshold: null, judges: [] }), 'human');
});

test('reviewer feedback is scrubbed of hidden test paths and names before agents see it', () => {
  const hidden = { 'test/hidden/fee.hidden.test.js': 'import { test } from "holdout:test";\ntest("the fixed part applies to a zero charge", () => {});\n' };
  const out = trunkMod.scrubHiddenText('fails test/hidden/fee.hidden.test.js: the fixed part applies to a zero charge\nsecond line', hidden);
  assert.ok(!out.includes('fee.hidden') && !out.includes('fixed part'), out);
  assert.ok(!out.includes('\n'));
});

test('operator card view drops the internal winner record and the raw gate state', () => {
  const card = { id: 'rev_p_1', kind: 'gate', gate: { decision: 'review', p: 0.5, state: { secret: 1 }, judges: [] }, winner: { recipe: { source: 'x' } }, intent: { id: 'int_1' } };
  const v = trunkMod.cardView(card);
  assert.equal(v.winner, undefined);
  assert.equal(v.gate.state, undefined);
  assert.equal(v.gate.p, 0.5);
});

// --- the review API stays behind the control plane's guards -------------------------------------
const worker = (await load('src/index.ts')).default;

test('review routes answer only on localhost and only to operators (an agent identity gets 403)', async () => {
  const env = {}; // the guards answer before any binding is touched
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const call = (method, url, headers = {}) => worker.fetch(new Request(url, { method, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body: '{"reviewer":"ops","reason":"ok"}' } : {}) }), env, ctx);
  for (const [method, p] of [['GET', '/reviews?project=shop'], ['POST', '/reviews/rev_shop_1/approve'], ['POST', '/reviews/rev_shop_1/reject'], ['POST', '/api/rejudge?project=shop&commit=abc']]) {
    const off = await call(method, `https://holdout.example.com${p}`);
    assert.equal(off.status, 403, `${method} ${p} from a public hostname`);
    assert.match((await off.json()).error, /only answers on localhost/);
    const agent = await call(method, `http://127.0.0.1:8788${p}`, { 'x-agent-id': 'agent:alice' });
    assert.equal(agent.status, 403, `${method} ${p} as an agent`);
    assert.match((await agent.json()).error, /operator endpoint/);
  }
});

// Second review: an approval covers the diff the human saw (review/state.ts changeIdentity)
test('changeIdentity: the same edits on a moved base keep their identity; other edits do not', () => {
  const base = { 'src/a.js': 'export const a = 1;\nexport const b = 2;\n', 'src/c.js': 'x\n' };
  const reviewed = { ...base, 'src/a.js': 'export const a = 1;\nexport const b = 3;\n' };
  const id = st.changeIdentity(base, reviewed, ['src/a.js']);
  // live moved elsewhere in the same file and in another file; the attempt's edit is unchanged
  const moved = { 'src/a.js': 'export const z = 0;\nexport const a = 1;\nexport const b = 2;\n', 'src/c.js': 'y\n' };
  const remerged = { ...moved, 'src/a.js': 'export const z = 0;\nexport const a = 1;\nexport const b = 3;\n' };
  assert.equal(st.changeIdentity(moved, remerged, ['src/a.js']), id);
  // a re-derive that produced other edits (or touched another file) is a different diff
  const other = { ...moved, 'src/a.js': 'export const z = 0;\nexport const a = 1;\nexport const b = 3;\nexport const evil = 1;\n' };
  assert.notEqual(st.changeIdentity(moved, other, ['src/a.js']), id);
  assert.notEqual(st.changeIdentity(moved, { ...remerged, 'src/d.js': 'new\n' }, ['src/a.js', 'src/d.js']), id);
  // added vs modified matters
  assert.notEqual(st.changeIdentity({}, { 'src/a.js': 'export const b = 3;\n' }, ['src/a.js']), st.changeIdentity({ 'src/a.js': '' }, { 'src/a.js': 'export const b = 3;\n' }, ['src/a.js']));
});

// REVIEW S4: a truncated patch means the judge and the reviewer saw only an excerpt
test('S4: a truncated patch forces human review and an approval must acknowledge the truncation', () => {
  const big = stateFor({ changed: { 'src/stats.js': 'export const a = 1;\n' + 'export const z = 0;\n'.repeat(400) } });
  assert.equal(big.change.patchTruncated, true);
  assert.ok(st.signalsOf(big).some((x) => /patch truncated/.test(x)));
  const forced = st.forcedReviewReasons(big);
  assert.equal(forced.length, 1);
  const o = { judge: { kind: 'mock', model: 'mock', version: '1', label: 'mock' }, p: 0.99 };
  const d = gate.decide([o], 0.8, 0.3, forced);
  assert.equal(d.decision, 'review');
  assert.match(d.reasons.join('; '), /patch truncated/);
  assert.deepEqual(st.forcedReviewReasons(stateFor()), []);
  assert.equal(gate.decide([o], 0.8, 0.3, []).decision, 'auto');
  const card = { change: { patch: 'x\n[... patch truncated: 10 more characters]\n', patchTruncated: true } };
  assert.match(trunkMod.truncatedApprovalRefusal(card, false) ?? '', /acknowledgeTruncated/);
  assert.equal(trunkMod.truncatedApprovalRefusal(card, true), null);
  assert.equal(trunkMod.truncatedApprovalRefusal({ change: { patch: 'short', patchTruncated: false } }, false), null);
  // cards stored before the flag existed: detect the excerpt marker
  assert.match(trunkMod.truncatedApprovalRefusal({ change: { patch: 'x\n[... patch truncated: 5 more characters]\n' } }, false) ?? '', /truncated/);
});

// REVIEW S6: a reviewer named like the card's own agent, model or key cannot approve it
test('S6: self-review is refused (trimmed, case-folded)', () => {
  const w = { agent: 'agent:alice', model: 'model:m1', key: 'key:alice-1' };
  assert.equal(trunkMod.isSelfReview(' Agent:Alice ', w), true);
  assert.equal(trunkMod.isSelfReview('model:m1', w), true);
  assert.equal(trunkMod.isSelfReview('KEY:alice-1', w), true);
  assert.equal(trunkMod.isSelfReview('e2e-operator', w), false);
});

// REVIEW S9: a reviewer rejecting a contract card reasons about the broken intents' hidden tests
test('S9: a rejection reason is scrubbed with the hidden tests of the culprit and of every broken contract', () => {
  const card = { kind: 'contract', winner: { intentId: 'int_y' }, brokenContracts: [{ id: 'int_x', key: 'x', title: 'X' }, { id: 'int_z', key: 'z', title: 'Z' }] };
  assert.deepEqual(trunkMod.scrubSourcesOf(card), ['int_y', 'int_x', 'int_z']);
  assert.deepEqual(trunkMod.scrubSourcesOf({ kind: 'gate', winner: { intentId: 'int_y' } }), ['int_y']);
});

// REVIEW S5: a holdout-only contract break must not tell the agent which intent's holdouts failed
test('S5: agents are named only the contracts broken in visible tests', () => {
  const info = [{ id: 'int_x', key: 'x', title: 'X' }, { id: 'int_z', key: 'z', title: 'Z' }];
  const both = trunkMod.contractBreakForAgent(info, ['int_x', 'int_z']);
  assert.match(both.reason, /breaks contract of x \(X\), z \(Z\)/);
  assert.equal(both.brokenContracts.length, 2);
  const hiddenOnly = trunkMod.contractBreakForAgent(info, []);
  assert.ok(!/\bx\b|\(X\)|\bz\b|\(Z\)|int_/.test(hiddenOnly.reason), hiddenOnly.reason);
  assert.match(hiddenOnly.reason, /hidden contract/);
  assert.deepEqual(hiddenOnly.brokenContracts, []);
  const mixed = trunkMod.contractBreakForAgent(info, ['int_x']);
  assert.match(mixed.reason, /x \(X\)/);
  assert.ok(!/\(Z\)|int_z/.test(mixed.reason));
  assert.deepEqual(mixed.brokenContracts.map((b) => b.id), ['int_x']);
});

// REVIEW S10: a human approval credits trust when the approved change lands, not at approval time
test('S10: trust for a human approval is credited per landed change that a reviewer approved', () => {
  const w = (a) => ({ agent: `agent:${a}`, model: `model:${a}`, key: `key:${a}` });
  const prepared = [{ w: w('a'), gate: { decision: 'human', review: { reviewer: 'ops' } } }, { w: w('b'), gate: { decision: 'auto' } }, { w: w('c'), gate: null }];
  assert.deepEqual(trunkMod.approvalCredits(prepared), [['agent:a', 'model:a', 'key:a']]);
});
