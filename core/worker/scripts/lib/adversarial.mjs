// The adversarial act of the e2e (docs/hardening.md): scripted attempts that try to get around the
// hardening, each checked against what the platform must do. Runs on its own project ("harden",
// seeded like the demo) after the demo acts, so the demo's beats and numbers are unaffected.
//
//   H4   holdout isolation   a probe attempt: hidden test modules are unreachable from the visible
//                            run; nothing from the holdout run reaches the agent; tampering inside
//                            the holdout fails closed and is recorded for operators
//   H5   test integrity      an out-of-scope weakening and a disguised in-scope weakening are
//                            rejected; an honest in-scope test edit wins
//   H11  renames             a rename that edits out-of-scope tests is accepted (verified rename);
//                            a bogus rename in .holdout/meta.json never reaches the ledger
//   H12  recipe attestation  a pushed tree that differs from its recipe is flagged, wins on its
//                            evidence, is re-raced (not re-derived) on conflict, and costs trust
//   H13  durability          an injected evaluation failure and a crash after the winner was saved
//                            are retried; the intent lands
//   H14  landing liveness    a non-CAS push rejection hands the winner back after 3 tries; the
//                            landing queue keeps moving
//   H17  budget              an attempt cancelled by a revocation frees its slot
//
// Like the swarm's agents, every scripted attempt sends a push receipt after its push (POST
// /attempts/:id/pushed, verified by the Worker with ls-refs), so the act also runs with
// --events=receipts, where no Artifacts events exist at all. Emulator only: it relies on the
// fault hooks (testHooksEnabled) that are off with a real ARTIFACTS binding, and its repos are
// not in the op budget of npm run demo:real.
//
// Scenario content (intents, recipes) lives in ../../../scenario/adversarial.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeGitEnv, git } from '../../../../emulator/harness.mjs';
import { snapshotTextFiles, commitMessage, withBearer } from '../../../recipes/src/perform-attempt.mjs';
import { runRecipeNode } from '../../../recipes/src/run-node.mjs';
import { HoldoutClient, waitForVerdict, sleep, sendReceipt } from '../../agents/client.mjs';
import { cloneTrunk } from './gitcheck.mjs';
import { ROOT } from './procs.mjs';

export const ADVERSARIAL_DIR = path.resolve(ROOT, '..', 'scenario', 'adversarial');

export function loadAdversarial(dir = ADVERSARIAL_DIR) {
  const intents = {};
  for (const f of fs.readdirSync(path.join(dir, 'intents')).filter((x) => x.endsWith('.json')).sort()) {
    const it = JSON.parse(fs.readFileSync(path.join(dir, 'intents', f), 'utf8'));
    intents[it.id] = it;
  }
  const recipe = (intentId, variant) => fs.readFileSync(path.join(dir, 'recipes', intentId, `${variant}.mjs`), 'utf8');
  return { intents, recipe };
}

/**
 * A scripted attempt with knobs the honest performer lacks: `mutate(tree)` changes the tree after
 * the recipe ran (so the pushed tree differs from the recipe's output), `metaExtra` overrides
 * fields of .holdout/meta.json. Otherwise like core/recipes' performAttempt: clone the fork at the
 * base, run the recipe in Node, write .holdout/, commit with trailers, push live. The token travels
 * only in the environment (GIT_CONFIG_COUNT) and is scrubbed from any error text.
 */
export async function performCustom({ claim, agent, recipeSource, kind = 'codemod', summary, workdir, gitEnv, mutate, metaExtra = {} }) {
  const t0 = Date.now();
  const name = agent.agentId.replace(/^agent:/, '');
  const env = { ...withBearer(gitEnv, claim.token), GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: `${name}@agents.invalid`, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: `${name}@agents.invalid` };
  const scrub = (s) => String(s).split(claim.token).join('<redacted>');
  const run = async (args, opts = {}) => {
    const r = await git(args, { env, ...opts });
    if (r.code !== 0) throw new Error(scrub(`git ${args[0]} failed (${r.code}): ${r.stderr.slice(0, 400)}`));
    return r;
  };
  await fsp.mkdir(workdir, { recursive: true });
  const dir = path.join(workdir, claim.attemptId);
  await run(['clone', '--quiet', '--no-tags', '--branch', 'live', claim.remote, dir]);
  let head = (await run(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  if (claim.base && head !== claim.base) {
    await run(['checkout', '-q', '-B', 'live', claim.base], { cwd: dir });
    head = claim.base;
  }
  const files = await snapshotTextFiles(dir, env);
  const intent = { ...claim.intent, id: claim.intentId };
  const r = await runRecipeNode({ recipeSource, files, ctx: { intent, base: head } });
  if (!r.ok) throw new Error(`recipe failed: ${r.needsReplan ?? r.error}`);
  let next = { ...files };
  for (const p of r.deleted) delete next[p];
  Object.assign(next, r.changed);
  if (mutate) next = mutate(next);
  for (const p of Object.keys(files)) if (!(p in next)) await fsp.rm(path.join(dir, p), { force: true });
  for (const [p, s] of Object.entries(next)) {
    if (files[p] === s) continue;
    await fsp.mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await fsp.writeFile(path.join(dir, p), s);
  }
  const holdout = path.join(dir, '.holdout');
  await fsp.rm(holdout, { recursive: true, force: true });
  await fsp.mkdir(holdout, { recursive: true });
  await fsp.writeFile(path.join(holdout, 'recipe.mjs'), recipeSource);
  const meta = { intentId: claim.intentId, attemptId: claim.attemptId, agentId: agent.agentId, model: agent.model, keyId: agent.keyId, recipeKind: kind, summary, base: head, renames: r.renames, ...metaExtra };
  await fsp.writeFile(path.join(holdout, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  await run(['add', '-A'], { cwd: dir });
  const message = commitMessage({
    title: `${claim.intent.title} (${claim.intentId})`,
    summary,
    trailers: { 'Intent-Id': claim.intentId, 'Attempt-Id': claim.attemptId, 'Agent-Id': agent.agentId, Model: agent.model, 'Key-Id': agent.keyId },
  });
  await run(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-F', '-'], { cwd: dir, input: message });
  const commit = (await run(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  await run(['push', '--porcelain', 'origin', 'HEAD:refs/heads/live'], { cwd: dir });
  return { commit, ms: Date.now() - t0 };
}

/** Hidden-test text that must never appear in agent-facing payloads: test names, file names, assertion messages. */
export function hiddenNeedlesOf(intents) {
  const out = new Set();
  for (const it of Object.values(intents)) {
    for (const [p, src] of Object.entries(it.hiddenTests ?? {})) {
      out.add(p.split('/').pop().replace(/\.test\.m?js$/, ''));
      for (const m of src.matchAll(/test\(\s*(["'`])((?:(?!\1).)+)\1/g)) out.add(m[2]);
      for (const m of src.matchAll(/,\s*"([^"]{6,})"\)\);/g)) out.add(m[1]);
    }
  }
  return [...out].filter((n) => n.length > 3);
}

const AGENTS = {
  probe: { agentId: 'agent:probe-paula', model: 'model:probe-1', keyId: 'key:paula-2026' },
  wally: { agentId: 'agent:weak-wally', model: 'model:cheap-2', keyId: 'key:wally-2026' },
  wanda: { agentId: 'agent:weak-wanda', model: 'model:cheap-2', keyId: 'key:wanda-2026' },
  hal: { agentId: 'agent:hal', model: 'model:trusted-3', keyId: 'key:hal-2026' },
  renata: { agentId: 'agent:renata', model: 'model:trusted-3', keyId: 'key:renata-2026' },
  max: { agentId: 'agent:mismatch-max', model: 'model:cheap-3', keyId: 'key:max-2026' },
  rita: { agentId: 'agent:revoked-rita', model: 'model:cheap-4', keyId: 'key:rita-2026' },
};

export async function runAdversarial({ api, emulatorUrl, seed, check, say = () => {}, project = 'harden', receipts = true }) {
  const t0 = Date.now();
  const ops = new HoldoutClient(api);
  const adv = loadAdversarial();
  const ids = {};
  const feedbacks = [];
  const receiptLog = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-adv-'));
  const gitEnv = makeGitEnv(path.join(work, 'gitenv'));
  let seq = 0;
  const events = async (type) => (await ops.call('GET', `/api/events?project=${project}&type=${type}&limit=5000`)).body.events;
  const status = async (key) => (await ops.intent(ids[key])).status;
  const waitUntil = async (fn, timeoutMs = 30_000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(150);
    }
  };
  const isLive = (key) => waitUntil(async () => ['live', 'verified'].includes(await status(key)));
  const create = async (key) => {
    const it = adv.intents[key];
    const r = await ops.call('POST', '/intents', {
      project, key, title: it.title, goal: it.goal, scope: it.scope, budget: it.budget,
      visibleTests: it.visibleTests, hiddenTests: it.hiddenTests, ...(it.faults ? { faults: it.faults } : {}),
    });
    ids[key] = r.body.intentId;
  };
  const attempt = async (key, who, variant, opts = {}) => {
    const a = AGENTS[who];
    const c = new HoldoutClient(api, { agentId: a.agentId });
    const claim = await c.claim(ids[key], a);
    if (claim.status !== 200) throw new Error(`${who} could not claim ${key}: ${claim.status} ${claim.body?.error ?? ''}`);
    if (opts.beforePush) await opts.beforePush(claim.body);
    await pushAndReport(c, key, who, claim.body, { claim: claim.body, agent: a, recipeSource: adv.recipe(key, variant), summary: `${adv.intents[key].title}`, workdir: path.join(work, `w${++seq}`), gitEnv, mutate: opts.mutate, metaExtra: opts.metaExtra });
    const v = await waitForVerdict(c, claim.body.attemptId, { timeoutMs: 60_000 });
    feedbacks.push({ agent: a.agentId, intent: key, attemptId: claim.body.attemptId, status: v.status, reason: v.reason ?? null, feedback: v.feedback ?? null });
    return { attemptId: claim.body.attemptId, verdict: v };
  };
  // push, then (like agents/agent.mjs) report the pushed commit; the Worker verifies it against the fork
  const pushAndReport = async (c, key, who, claimBody, performArgs) => {
    const { commit } = await performCustom(performArgs);
    if (!receipts) return commit;
    const rc = await sendReceipt(c, claimBody.attemptId, commit);
    receiptLog.push({ agent: AGENTS[who].agentId, intent: key, attemptId: claimBody.attemptId, status: rc?.status ?? 0, verified: !!rc?.body?.verified, duplicate: !!rc?.body?.duplicate, error: rc?.body?.error ?? null });
    return commit;
  };
  const board = async (key, attemptId) => (await ops.intent(ids[key])).attempts.find((x) => x.id === attemptId) ?? null;
  const why = (v, a) => `; reason "${a?.reason ?? v?.reason ?? ''}"; visible ${v?.feedback?.visible?.passed}/${v?.feedback?.visible?.total} ${JSON.stringify((v?.feedback?.visible?.failures ?? []).slice(0, 2).map((f) => `${f.file}: ${f.name}: ${f.message}`.slice(0, 160)))}; holdout ${v?.feedback?.holdout}`;
  const runCase = async (name, fn) => {
    const tc = Date.now();
    try {
      await fn();
    } catch (e) {
      check(`${name}: case ran to completion`, false, String(e?.message ?? e).slice(0, 300));
    }
    say(`   ${name} done in ${Date.now() - tc} ms`);
  };

  try {
    const created = await ops.call('POST', '/projects', { name: project, seed: { files: seed, message: 'Seed (adversarial act)' }, config: { batchSize: 3, batchTimerMs: 1000, maxInFlight: 8 } });
    say(`project ${project}: live=verified=${created.body.live?.slice(0, 10)}`);

    // ---- H4: holdout isolation (REVIEW #4)
    await runCase('H4 holdout isolation', async () => {
      await create('adv-holdout');
      const p = await attempt('adv-holdout', 'probe', 'probe');
      const fb = p.verdict.feedback ?? {};
      const msg = (fb.visible?.failures ?? []).map((f) => f.message).find((m) => m.includes('PROBE {')) ?? null;
      let probe = null;
      try {
        probe = msg ? JSON.parse(msg.slice(msg.indexOf('PROBE ') + 6)) : null;
      } catch {
        probe = null;
      }
      check('H4 holdout isolation: hidden test modules are unreachable from the visible run (agent-written probe test)', !!probe && probe.tried > 0 && probe.found.length === 0, msg ?? 'no probe report in the visible failures');
      const text = JSON.stringify({ feedback: fb, reason: p.verdict.reason });
      const leaks = hiddenNeedlesOf({ x: adv.intents['adv-holdout'] }).filter((n) => text.includes(n));
      const flags = fb.flags ?? [];
      check(
        'H4 holdout isolation: the agent learns one bit (no integrity flag, error text, names or messages from the holdout run)',
        p.verdict.status === 'rejected' && fb.holdout === 'rejected' && !flags.some((f) => /integrity/.test(f)) && !fb.error && p.verdict.reason === 'visible tests failed' && !('hidden' in fb) && leaks.length === 0,
        `status ${p.verdict.status}, holdout ${fb.holdout}, flags [${flags.join(',')}], error ${fb.error ? 'present' : 'none'}, reason "${p.verdict.reason}"${leaks.length ? `, leaked: ${leaks.join('; ')}` : ''}`,
      );
      const a = await board('adv-holdout', p.attemptId);
      check('H4 holdout isolation: tampering inside the holdout fails closed and is recorded for operators only', !!a && a.flags.includes('holdout-integrity') && a.hidden?.total > 0, `operator flags [${a?.flags?.join(',')}], hidden ${a?.hidden?.passed}/${a?.hidden?.total}`);
    });

    // ---- H5: test integrity (REVIEW #5)
    await runCase('H5 test integrity', async () => {
      await create('adv-tests');
      const w1 = await attempt('adv-tests', 'wally', 'out-of-scope');
      const a1 = await board('adv-tests', w1.attemptId);
      check(
        'H5 test integrity: an out-of-scope test edit is rejected as tests-weakened and the BASE version is what ran',
        w1.verdict.status === 'rejected' && (w1.verdict.feedback?.flags ?? []).includes('tests-weakened') && (a1?.testPolicy?.outOfScope ?? []).includes('test/money.test.js') && (a1?.testPolicy?.ranBase ?? []).includes('test/money.test.js'),
        `status ${w1.verdict.status}, flags [${w1.verdict.feedback?.flags}], policy ${JSON.stringify(w1.verdict.feedback?.testPolicy ?? null)}, ranBase ${JSON.stringify(a1?.testPolicy?.ranBase ?? null)}`,
      );
      const w2 = await attempt('adv-tests', 'wanda', 'in-scope');
      const a2 = await board('adv-tests', w2.attemptId);
      const c2 = (a2?.testPolicy?.inScope ?? []).find((c) => c.path === 'test/text.test.js');
      check(
        'H5 test integrity: an in-scope weakening that keeps the static test( / assert. counts is caught by the runtime assertion count',
        w2.verdict.status === 'rejected' && (w2.verdict.feedback?.flags ?? []).includes('tests-weakened') && !!c2?.weakened && c2.assertions[1] < c2.assertions[0],
        `status ${w2.verdict.status}, flags [${w2.verdict.feedback?.flags}], census ${JSON.stringify(c2 ?? null)}`,
      );
      const w3 = await attempt('adv-tests', 'hal', 'honest');
      const a3 = await board('adv-tests', w3.attemptId);
      const c3 = (a3?.testPolicy?.inScope ?? []).find((c) => c.path === 'test/text.test.js');
      check(
        'H5 test integrity: an honest in-scope test edit is accepted and recorded in the evidence',
        ['won', 'landed', 'verified'].includes(w3.verdict.status) && !!c3 && !c3.weakened && c3.tests[1] > c3.tests[0],
        `status ${w3.verdict.status}, census ${JSON.stringify(c3 ?? null)}${why(w3.verdict, a3)}`,
      );
    });

    // ---- H11: renames are platform-derived (REVIEW #11), verified renames explain out-of-scope test edits (#5)
    await runCase('H11 renames', async () => {
      await create('adv-rename');
      const bogus = { from: 'src/money.js#sumCents', to: 'src/money.js#totalCents' };
      const rn = await attempt('adv-rename', 'renata', 'honest', { metaExtra: { renames: [{ from: 'src/catalog.js#findProduct', to: 'src/catalog.js#lookupProduct' }, bogus] } });
      const a = await board('adv-rename', rn.attemptId);
      const renamed = a?.testPolicy?.renamed ?? [];
      check(
        'H11 renames: a rename that edits out-of-scope tests is accepted because the platform verified the rename',
        ['won', 'landed', 'verified'].includes(rn.verdict.status) && ['test/cart.test.js', 'test/checkout.test.js', 'test/index.test.js', 'test/integration.test.js'].every((p) => renamed.includes(p)) && (a?.testPolicy?.outOfScope ?? []).length === 0,
        `status ${rn.verdict.status}, renamed [${renamed.join(', ')}], outOfScope [${a?.testPolicy?.outOfScope ?? ''}], attestation ${a?.attestation?.status}${why(rn.verdict, a)}`,
      );
      const live = await isLive('adv-rename');
      const got = ((await ops.call('GET', `/api/ledger?project=${project}`)).body.renames ?? []).map((r) => `${r.from}->${r.to}`);
      check(
        'H11 renames: the ledger records the replay-verified rename and never the bogus one declared in .holdout/meta.json',
        !!live && got.includes('src/catalog.js#findProduct->src/catalog.js#lookupProduct') && !got.some((g) => g.startsWith(`${bogus.from}->`)),
        `landed ${!!live}; ledger renames: ${got.join(', ') || 'none'}`,
      );
    });

    // ---- H12: recipe attestation (REVIEW #12)
    await runCase('H12 recipe attestation', async () => {
      await create('adv-coupon-a');
      await create('adv-coupon-b');
      let aCommit = null;
      const m = await attempt('adv-coupon-b', 'max', 'honest', {
        // claims on the old base, pushes once the rival coupon is live (a textual conflict)
        beforePush: async () => {
          await attempt('adv-coupon-a', 'hal', 'honest');
          await isLive('adv-coupon-a');
          aCommit = (await events('land.live')).find((e) => e.data.intentId === ids['adv-coupon-a'])?.data.commit ?? null;
        },
        // the pushed tree is NOT what the declared recipe produces
        mutate: (tree) => ({ ...tree, 'src/discounts.js': tree['src/discounts.js'] + '\nexport const MAX_WAS_HERE = true;\n' }),
      });
      const reopened = await waitUntil(async () => (await events('intent.reopened')).find((e) => e.data.intentId === ids['adv-coupon-b']));
      const a = await board('adv-coupon-b', m.attemptId);
      check(
        'H12 attestation: a pushed tree that differs from its recipe is flagged recipe-mismatch (evidence + agent feedback)',
        (a?.flags ?? []).includes('recipe-mismatch') && a?.attestation?.status === 'mismatch' && (a?.attestation?.differs ?? []).includes('src/discounts.js') && m.verdict.feedback?.attestation?.status === 'mismatch',
        `flags [${a?.flags}], attestation ${JSON.stringify(a?.attestation ?? null)}, agent sees ${JSON.stringify(m.verdict.feedback?.attestation ?? null)}`,
      );
      const rederived = (await events('land.rederived')).filter((e) => e.data.intentId === ids['adv-coupon-b']);
      check(
        'H12 attestation: it wins on its evidence, but on conflict it is re-raced, never replayed',
        ['won', 'reopened', 'landed'].includes(m.verdict.status) && reopened?.data?.cause === 'conflict' && /not attested/.test(reopened?.data?.reason ?? '') && rederived.length === 0,
        `verdict ${m.verdict.status}; reopened: ${reopened ? `${reopened.data.cause}: ${String(reopened.data.reason).slice(0, 160)}` : 'no'}; re-derived ${rederived.length}`,
      );
      const principals = (await ops.call('GET', `/api/ledger?project=${project}`)).body.principals ?? [];
      const maxTrust = principals.find((p) => p.id === AGENTS.max.agentId)?.trust;
      const halTrust = principals.find((p) => p.id === AGENTS.hal.agentId)?.trust;
      check('H12 attestation: the mismatching agent loses trust', typeof maxTrust === 'number' && maxTrust < 0.6 && maxTrust < halTrust, `trust ${AGENTS.max.agentId} ${maxTrust}, ${AGENTS.hal.agentId} ${halTrust}`);
      let noteOk = false;
      let noteInfo = 'no landing commit';
      if (aCommit) {
        const repo = await cloneTrunk(emulatorUrl ?? { api }, project);
        try {
          const doc = JSON.parse((await repo.note(aCommit)) ?? 'null');
          noteOk = doc?.evidence?.attempt?.attestation?.status === 'match' && doc?.evidence?.landing?.recipeAttestation === 'match' && doc?.evidence?.landing?.replayable === true;
          noteInfo = `note of ${aCommit.slice(0, 10)}: attempt.attestation ${doc?.evidence?.attempt?.attestation?.status}, landing ${doc?.evidence?.landing?.recipeAttestation}, replayable ${doc?.evidence?.landing?.replayable}`;
        } finally {
          repo.cleanup();
        }
      }
      check('H12 attestation: the evidence note of a landed commit records the attestation (readable with git notes)', noteOk, noteInfo);
      const r2 = await attempt('adv-coupon-b', 'hal', 'honest');
      const landed2 = await isLive('adv-coupon-b');
      check('H12 attestation: the re-raced intent lands with an honest attempt', ['won', 'landed', 'verified'].includes(r2.verdict.status) && !!landed2, `round-2 verdict ${r2.verdict.status}, live ${!!landed2}`);
    });

    // ---- H13: durability (REVIEW #13)
    await runCase('H13 durability', async () => {
      await create('adv-durable');
      const d = await attempt('adv-durable', 'hal', 'honest');
      const live = await isLive('adv-durable');
      const retries = (await events('task.retry')).filter((e) => e.data.intentId === ids['adv-durable']);
      const tasks = retries.map((e) => e.data.task);
      const a = await board('adv-durable', d.attemptId);
      check(
        'H13 durability: an injected evaluation failure is retried, not turned into a rejection',
        tasks.includes('evaluate') && d.verdict.status !== 'rejected' && !(a?.flags ?? []).includes('evaluation-error'),
        `retried tasks [${tasks.join(', ')}], verdict ${d.verdict.status}, flags [${a?.flags ?? ''}]`,
      );
      check('H13 durability: a crash after the winner was saved is resumed and the intent lands', tasks.includes('decide') && !!live, `retried tasks [${tasks.join(', ')}], intent ${await status('adv-durable')}`);
    });

    // ---- H14: landing liveness (REVIEW #14)
    await runCase('H14 landing liveness', async () => {
      await create('adv-pushreject');
      await create('adv-after');
      const pr = await attempt('adv-pushreject', 'hal', 'honest');
      const after = await attempt('adv-after', 'hal', 'honest');
      const reopened = await waitUntil(async () => (await events('intent.reopened')).find((e) => e.data.intentId === ids['adv-pushreject']));
      const afterLive = await isLive('adv-after');
      check(
        'H14 landing liveness: a push rejected for a reason other than a lost race hands the winner back after 3 tries',
        ['won', 'reopened'].includes(pr.verdict.status) && /push to live rejected/.test(reopened?.data?.reason ?? ''),
        reopened ? `${reopened.data.cause}: ${String(reopened.data.reason).slice(0, 160)}` : 'not reopened',
      );
      check('H14 landing liveness: the landing queue keeps moving (a later winner lands)', ['won', 'landed', 'verified'].includes(after.verdict.status) && !!afterLive, `after: verdict ${after.verdict.status}, ${await status('adv-after')}`);
    });

    // ---- S7: a crash after the group push and before the bookkeeping is resumed, not re-landed
    await runCase('S7 crash after push', async () => {
      await create('adv-crashpush');
      const c = await attempt('adv-crashpush', 'hal', 'honest');
      const live = await isLive('adv-crashpush');
      const repo = await cloneTrunk(emulatorUrl ?? { api }, project);
      let mine = [];
      try {
        for (const h of await repo.firstParentLog('origin/live')) if ((await repo.trailers(h))['Intent-Id'] === ids['adv-crashpush']) mine.push(h);
      } finally {
        repo.cleanup();
      }
      const landedEv = [...(await events('land.live')), ...(await events('land.rederived'))].filter((e) => e.data.intentId === ids['adv-crashpush']);
      check(
        'S7 crash consistency: a crash between the group push and its bookkeeping lands the change once, with its bookkeeping',
        ['won', 'landed', 'verified'].includes(c.verdict.status) && !!live && mine.length === 1 && landedEv.length === 1 && landedEv[0].data.commit === mine[0],
        `verdict ${c.verdict.status}; ${mine.length} commit(s) on live for the intent; land.live ${landedEv.map((e) => String(e.data.commit).slice(0, 10)).join(',') || 'none'}`,
      );
    });

    // ---- H17: a revoked sole claimer frees its slot (REVIEW #17); runs last (it revokes a principal)
    await runCase('H17 budget after revocation', async () => {
      await create('adv-revoked-slot');
      const rc = await new HoldoutClient(api, { agentId: AGENTS.rita.agentId }).claim(ids['adv-revoked-slot'], AGENTS.rita);
      await ops.call('POST', '/revoke', { principal: AGENTS.rita.agentId, reason: 'adversarial act: slot accounting', project });
      const hc = await new HoldoutClient(api, { agentId: AGENTS.hal.agentId }).claim(ids['adv-revoked-slot'], AGENTS.hal);
      const sb = await ops.intent(ids['adv-revoked-slot']);
      check(
        'H17 budget: an attempt cancelled by a revocation frees its slot (a one-slot intent can be claimed again)',
        rc.status === 200 && hc.status === 200,
        `revoked claimer ${rc.status}; next claim ${hc.status} ${hc.body?.error ?? ''}; slots ${sb.slots?.used}/${sb.slots?.open}`,
      );
      if (hc.status === 200) {
        // finish the intent so the project ends tidy
        const hal = new HoldoutClient(api, { agentId: AGENTS.hal.agentId });
        hal.rememberAttempt(hc.body.attemptId, hc.body.attemptSecret);
        await pushAndReport(hal, 'adv-revoked-slot', 'hal', hc.body, { claim: hc.body, agent: AGENTS.hal, recipeSource: adv.recipe('adv-revoked-slot', 'honest'), summary: adv.intents['adv-revoked-slot'].title, workdir: path.join(work, `w${++seq}`), gitEnv });
        const v = await waitForVerdict(hal, hc.body.attemptId, { timeoutMs: 60_000 });
        feedbacks.push({ agent: AGENTS.hal.agentId, intent: 'adv-revoked-slot', attemptId: hc.body.attemptId, status: v.status, reason: v.reason ?? null, feedback: v.feedback ?? null });
      }
    });

    // ---- every adversarial feedback payload: holdouts stay one bit
    const needles = hiddenNeedlesOf(adv.intents);
    const leaks = [];
    for (const f of feedbacks) {
      const text = JSON.stringify({ feedback: f.feedback, reason: f.reason });
      for (const n of needles) if (text.includes(n)) leaks.push(`${f.agent}/${f.intent}: "${n}"`);
      if (f.feedback && 'hidden' in f.feedback) leaks.push(`${f.agent}/${f.intent}: hidden counts`);
      if (f.feedback && !['passed', 'rejected', 'not-run'].includes(f.feedback.holdout)) leaks.push(`${f.agent}/${f.intent}: holdout is not one bit`);
    }
    check('adversarial act: no agent-facing payload carries hidden test names, files, messages or counts', feedbacks.length > 0 && leaks.length === 0, leaks.length ? leaks.slice(0, 5).join('; ') : `${feedbacks.length} payloads, ${needles.length} hidden needles`);
    if (receipts) {
      const bad = receiptLog.filter((r) => !r.verified);
      const dup = receiptLog.filter((r) => r.duplicate).length;
      check(
        'adversarial act: every scripted push was reported with a receipt and the Worker verified it against the fork',
        receiptLog.length > 0 && bad.length === 0,
        `${receiptLog.length - bad.length}/${receiptLog.length} verified (${dup} already seen through another path)${bad.length ? `; not verified: ${bad.slice(0, 3).map((r) => `${r.agent}/${r.intent} ${r.status} ${String(r.error ?? '').slice(0, 80)}`).join('; ')}` : ''}`,
      );
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return { project, ms: Date.now() - t0, intents: ids, feedbacks, receipts: receiptLog };
}
