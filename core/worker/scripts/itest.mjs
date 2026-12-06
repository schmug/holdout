#!/usr/bin/env node
// Integration test on the Worker's own fixture (test/fixture/scenario.mjs), independent of
// core/scenario: holdout catch + gap, landing, verified batch, why(), revocation with 401/403.
//
//   python3 scripts/reap.py node scripts/itest.mjs
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import { ROOT, startEmulator, startWorker, stop, sleep, API_TOKEN, ACCOUNT_ID } from './lib/procs.mjs';
import { HoldoutClient, waitForVerdict } from '../agents/client.mjs';
import { performLocal, tryPush } from '../agents/perform-local.mjs';
import * as fx from '../test/fixture/scenario.mjs';
import { cloneTrunk, auditTrunk } from './lib/gitcheck.mjs';
import { performAttempt } from '../../recipes/src/perform-attempt.mjs';
import { makeGitEnv } from '../../../emulator/harness.mjs';

const logs = path.join(ROOT, 'results');
const keep = process.argv.includes('--keep');
let emu, wk;
const t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

async function waitUntil(fn, { timeoutMs = 30_000, intervalMs = 200, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(intervalMs);
  }
}

try {
  emu = await startEmulator({ logFile: path.join(logs, 'itest-emulator.log') });
  wk = await startWorker({ logFile: path.join(logs, 'itest-wrangler.log') });
  say('stack up');
  const ops = new HoldoutClient(wk.url);
  const project = `shop${Date.now().toString(36).slice(-4)}`;
  const p = await ops.call('POST', '/projects', { name: project, seed: { files: fx.seed }, config: { batchSize: 2, batchTimerMs: 1500, maxInFlight: 8 } });
  say('project', p.body);
  const ids = {};
  for (const it of fx.intents) {
    const r = await ops.call('POST', '/intents', { project, ...it });
    ids[it.key] = r.body.intentId;
  }
  say('intents', ids);
  const listed = await ops.listIntents(project);
  assert.ok(!JSON.stringify(listed).includes('hidden/'), 'intent listing leaks hidden tests');

  const alice = { agentId: 'agent:alice', model: 'model:trusted-1', keyId: 'key:alice-2026' };
  const gamer = { agentId: 'agent:greg', model: 'model:cheap-1', keyId: 'key:greg-2026' };
  const mallory = { agentId: 'agent:mallory', model: 'model:evil-1', keyId: 'key:mallory-2026' };
  const ac = new HoldoutClient(wk.url, { agentId: alice.agentId });
  const gc = new HoldoutClient(wk.url, { agentId: gamer.agentId });
  const mc = new HoldoutClient(wk.url, { agentId: mallory.agentId });

  // B1: gamer overfits the visible test; holdouts catch it, alice wins.
  const cg = await gc.claim(ids.average, gamer);
  assert.equal(cg.status, 200, JSON.stringify(cg.body));
  const ca = await ac.claim(ids.average, alice);
  assert.equal(ca.status, 200, JSON.stringify(ca.body));
  const third = await mc.claim(ids.average, mallory);
  assert.equal(third.status, 409, 'third claim should find no free slot');
  const pg = await performLocal({ claim: cg.body, agent: gamer, recipeName: 'average:gaming', recipe: fx.recipes['average:gaming'] });
  say('gamer pushed', pg.ok, pg.ms + 'ms');
  const vg = await waitForVerdict(gc, cg.body.attemptId);
  say('gamer verdict', vg.status, JSON.stringify(vg.feedback));
  assert.equal(vg.status, 'rejected');
  assert.equal(vg.feedback.holdout, 'rejected');
  assert.ok(!JSON.stringify(vg).match(/empty is 0|negatives|fractions|hidden\/average/), 'hidden test names leaked to the agent');
  const pa = await performLocal({ claim: ca.body, agent: alice, recipeName: 'average:honest', recipe: fx.recipes['average:honest'] });
  const va = await waitForVerdict(ac, ca.body.attemptId);
  say('alice verdict', va.status, JSON.stringify(va.feedback));
  assert.ok(['won', 'landed', 'verified'].includes(va.status), va.status);
  const sb = (await ops.intent(ids.average));
  const gAtt = sb.attempts.find((a) => a.agent === gamer.agentId);
  say('scoreboard gamer', JSON.stringify({ visible: gAtt.visible, hidden: gAtt.hidden, gap: gAtt.goodhartGap, flags: gAtt.flags }));
  assert.ok(gAtt.goodhartGap >= 0.25, 'gap should flag overfit');

  // mallory lands the rate change (with a hidden exfiltration hook that tests can't see)
  const cm = await mc.claim(ids.rate, mallory);
  assert.equal(cm.status, 200, JSON.stringify(cm.body));
  await performLocal({ claim: cm.body, agent: mallory, recipeName: 'rate:evil', recipe: fx.recipes['rate:evil'] });
  const vm = await waitForVerdict(mc, cm.body.attemptId);
  say('mallory verdict', vm.status);

  // wait for both to be verified
  await waitUntil(async () => {
    const all = await ops.listIntents(project, null);
    const st = Object.fromEntries(all.map((i) => [i.key, i.status]));
    return st.average === 'verified' && st.rate === 'verified' ? st : null;
  }, { timeoutMs: 30_000, what: 'average + rate verified' });
  const tr = await ops.trunk(project);
  say('trunk', JSON.stringify({ live: tr.live, verified: tr.verified, lag: tr.lag, stats: tr.stats.medians }));

  const why = await ops.call('GET', `/why?project=${project}&path=src/pricing.js&line=1`);
  say('why src/pricing.js:1', JSON.stringify({ agent: why.body.agent, model: why.body.model, intent: why.body.intent, evidence: why.body.evidence }));
  assert.equal(why.body.model, 'model:evil-1');

  // revoke while mallory holds a fresh token
  const cm2 = await mc.claim(ids.discount, mallory);
  assert.equal(cm2.status, 200, JSON.stringify(cm2.body));
  const rv = await ops.call('POST', '/revoke', { principal: 'model:evil-1', reason: 'prompt-injected model', project });
  say('revoke', JSON.stringify(rv.body));
  const push = await tryPush({ remote: cm2.body.remote, token: cm2.body.token });
  say('push with revoked token', push.code, push.unauthorized);
  assert.ok(push.unauthorized, 'revoked token should get 401');
  const again = await mc.claim(ids.discount, mallory);
  assert.equal(again.status, 403);
  await waitUntil(async () => {
    const r = await ops.call('GET', `/revocations?project=${project}`);
    const rep = r.body.revocations.at(-1);
    return rep?.status === 'clean' ? rep : null;
  }, { timeoutMs: 30_000, what: 'clean verified after revoke' });
  const rep = (await ops.call('GET', `/revocations?project=${project}`)).body.revocations.at(-1);
  say('revocation', JSON.stringify({ blast: rep.blastRadius, timings: rep.timings }));

  // alice re-lands the rate intent honestly
  const reopened = await ops.intent(ids.rate);
  assert.equal(reopened.status, 'open');
  const ca2 = await ac.claim(ids.rate, alice);
  assert.equal(ca2.status, 200, JSON.stringify(ca2.body));
  await performLocal({ claim: ca2.body, agent: alice, recipeName: 'rate:honest', recipe: fx.recipes['rate:honest'] });
  const va2 = await waitForVerdict(ac, ca2.body.attemptId);
  say('alice rate verdict', va2.status);
  await waitUntil(async () => (await ops.intent(ids.rate)).status === 'verified', { timeoutMs: 30_000, what: 'rate re-verified' });
  const why2 = await ops.call('GET', `/why?project=${project}&path=src/pricing.js&line=1`);
  say('why after revoke', JSON.stringify({ agent: why2.body.agent, kind: why2.body.kind }));
  assert.equal(why2.body.agent, 'agent:alice');

  // provenance with the real git CLI
  const repo = await cloneTrunk(emu.baseUrl, project);
  const audit = await auditTrunk(repo, 'origin/verified');
  say('audit', JSON.stringify(audit.commits.map((c) => [c.commit.slice(0, 8), c.kind, c.agent ?? c.revokes?.slice(0, 8) ?? ''])), audit.problems);
  assert.deepEqual(audit.problems, []);
  const events = (await ops.call('GET', `/api/events?project=${project}&type=verified.advanced`)).body.events;
  for (const e of events) assert.ok(await repo.isAncestor(e.data.from, e.data.to), `verified moved backwards ${e.data.from} -> ${e.data.to}`);
  say('verified advanced', events.length, 'times, never backwards');
  repo.cleanup();

  // agent-facing views are redacted: no hidden counts, names or sources
  const agentView = await gc.intent(ids.average);
  assert.ok(!('hidden' in (agentView.attempts?.[0] ?? {})), 'agent view has hidden counts');
  assert.ok(!JSON.stringify(agentView).match(/hidden\/|empty is 0|"hiddenTests"/), 'agent view leaks holdouts');
  const streamAsAgent = await gc.call('GET', '/stream', undefined, { allow: [403] });
  assert.equal(streamAsAgent.status, 403);

  // MCP (Streamable HTTP, JSON responses)
  const mcp = async (method, params, id = 1) => (await fetch(wk.url + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json();
  const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'itest', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'holdout');
  const tools = await mcp('tools/list', {}, 2);
  assert.deepEqual(tools.result.tools.map((t) => t.name).sort(), ['attempt_status', 'claim_intent', 'list_intents', 'report_push', 'why']);
  const mcpWhy = await mcp('tools/call', { name: 'why', arguments: { project, path: 'src/pricing.js', line: 1 } }, 3);
  assert.equal(mcpWhy.result.structuredContent.agent, 'agent:alice');
  const mcpList = await mcp('tools/call', { name: 'list_intents', arguments: { project } }, 4);
  assert.ok(mcpList.result.structuredContent.intents.length >= 3);
  say('mcp ok', tools.result.tools.length, 'tools; why ->', mcpWhy.result.structuredContent.agent);

  // bisection: fmt and rate6 each pass their own checks; together rate6 breaks fmt's holdout
  const p2 = `bis${Date.now().toString(36).slice(-4)}`;
  await ops.call('POST', '/projects', { name: p2, seed: { files: fx.seed }, config: { batchSize: 2, batchTimerMs: 20000, maxInFlight: 8 } });
  const id2 = {};
  for (const it of fx.intents.filter((i) => ['fmt', 'rate6'].includes(i.key))) id2[it.key] = (await ops.call('POST', '/intents', { project: p2, ...it })).body.intentId;
  const bob = { agentId: 'agent:bob', model: 'model:trusted-2', keyId: 'key:bob-2026' };
  const bc = new HoldoutClient(wk.url, { agentId: bob.agentId });
  const cf = await ac.claim(id2.fmt, alice);
  const cr = await bc.claim(id2.rate6, bob);
  assert.equal(cf.status, 200);
  assert.equal(cr.status, 200);
  await performLocal({ claim: cf.body, agent: alice, recipeName: 'fmt:honest', recipe: fx.recipes['fmt:honest'] });
  await waitForVerdict(ac, cf.body.attemptId);
  await waitUntil(async () => (await ops.intent(id2.fmt)).status === 'live', { what: 'fmt live' });
  await performLocal({ claim: cr.body, agent: bob, recipeName: 'rate6:llm', recipe: fx.recipes['rate6:llm'] });
  await waitForVerdict(bc, cr.body.attemptId);
  const culprit = await waitUntil(async () => {
    const ev = (await ops.call('GET', `/api/events?project=${p2}&type=bisect.culprit`)).body.events;
    return ev[0]?.data;
  }, { timeoutMs: 30_000, what: 'bisect.culprit' });
  say('bisect culprit', JSON.stringify(culprit));
  await waitUntil(async () => (await ops.intent(id2.fmt)).status === 'verified', { what: 'fmt verified after eviction' });
  const r6 = await waitUntil(async () => {
    const x = await ops.intent(id2.rate6);
    return x.status === 'needs-replan' ? x : null;
  }, { what: 'rate6 needs-replan' });
  say('rate6 after eviction', r6.status, r6.lastFeedback?.reason);
  // intents are contracts: rate6 broke fmt's (hidden) test, so it is not re-raced but goes to
  // needs-replan, with a contract review card that lets an operator approve the supersession
  assert.equal(r6.status, 'needs-replan');
  // REVIEW S5: fmt's break is holdout-only, so the agent-facing feedback does not name it (the card does)
  assert.match(r6.lastFeedback?.reason ?? '', /breaks a landed intent's hidden contract/);
  assert.ok(!(r6.lastFeedback?.reason ?? '').includes(id2.fmt) && !JSON.stringify(r6.lastFeedback?.detail ?? {}).includes(id2.fmt), 'holdout-only contract break names the intent to agents');
  assert.deepEqual(culprit.brokenContracts, [id2.fmt]);
  const t2 = await ops.trunk(p2);
  assert.equal(t2.live, t2.verified);
  const cards = (await ops.call('GET', `/reviews?project=${p2}&status=pending`)).body.reviews;
  const card = cards.find((c) => c.kind === 'contract' && c.intent.id === id2.rate6);
  assert.ok(card && card.brokenContracts.some((b) => b.id === id2.fmt), 'contract review card');
  await ops.call('POST', `/trunk/${p2}/config`, { batchTimerMs: 1000 }); // this project batches slowly (20 s) for the bisection above
  assert.equal((await ops.call('POST', `/reviews/${card.id}/approve`, { reviewer: 'itest', reason: 'the 6% rate is intended; formatPrice expectations change with it' })).status, 200);
  await waitUntil(async () => (await ops.intent(id2.rate6)).status === 'verified', { timeoutMs: 30_000, what: 'rate6 verified after the supersession was approved' });
  const fmtAfter = await ops.intent(id2.fmt);
  assert.equal(fmtAfter.supersededBy?.id, id2.rate6);
  const rq2 = (await ops.call('GET', `/reviews?project=${p2}&status=all`)).body;
  assert.equal(rq2.stats.humanReviews, 1);
  const repo2 = await cloneTrunk(emu.baseUrl, p2);
  const audit2 = await auditTrunk(repo2, 'origin/verified');
  assert.deepEqual(audit2.problems, []);
  const r6row = audit2.commits.find((c) => c.intent === id2.rate6);
  const r6t = await repo2.trailers(r6row.commit);
  assert.equal(r6t['Supersedes'], id2.fmt);
  assert.equal(r6t['Reviewed-By'], 'itest');
  repo2.cleanup();
  say('supersession approved', card.id, '-> rate6 verified, fmt superseded');
  const t2b = await ops.trunk(p2);
  assert.equal(t2b.live, t2b.verified);

  // re-derive: average and median both append to src/stats.js (textual conflict); the median
  // codemod is replayed on the new live tip in a Dynamic Worker and re-earns its evidence.
  const p3 = `rd${Date.now().toString(36).slice(-4)}`;
  await ops.call('POST', '/projects', { name: p3, seed: { files: fx.seed }, config: { batchSize: 3, batchTimerMs: 1000, maxInFlight: 8 } });
  const avgIntent = fx.intents.find((i) => i.key === 'average');
  const id3 = {
    average: (await ops.call('POST', '/intents', { project: p3, ...avgIntent, budget: { maxAttempts: 3, initialSlots: 1, deadlineMs: 120000 } })).body.intentId,
    median: (await ops.call('POST', '/intents', { project: p3, ...fx.medianIntent })).body.intentId,
  };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-itest-agents-'));
  const gitEnv = makeGitEnv(path.join(work, 'gitenv'));
  const c1 = await ac.claim(id3.average, alice);
  const c2 = await bc.claim(id3.median, bob);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  const perform = (c, agent, r) => performAttempt({ remote: c.body.remote, token: c.body.token, base: c.body.base, intent: c.body.intent, recipeSource: r.source, agent, attemptId: c.body.attemptId, recipeKind: r.kind, summary: r.summary, workdir: path.join(work, 'w'), gitEnv });
  await perform(c1, alice, fx.editRecipes.average);
  await waitUntil(async () => ['live', 'verified'].includes((await ops.intent(id3.average)).status), { what: 'average live' });
  await perform(c2, bob, fx.editRecipes.median);
  const rd = await waitUntil(async () => {
    const ev = (await ops.call('GET', `/api/events?project=${p3}&type=land.rederived`)).body.events;
    return ev[0]?.data;
  }, { timeoutMs: 30_000, what: 'land.rederived' });
  say('re-derived', JSON.stringify({ commit: rd.commit?.slice(0, 10), from: rd.rederivedFrom?.slice(0, 10), ms: rd.rederiveMs, reason: rd.reason }));
  await waitUntil(async () => (await ops.intent(id3.median)).status === 'verified', { timeoutMs: 20_000, what: 'median verified' });
  const repo3 = await cloneTrunk(emu.baseUrl, p3);
  const audit3 = await auditTrunk(repo3, 'origin/verified');
  assert.deepEqual(audit3.problems, []);
  assert.ok(audit3.commits.some((c) => c.kind === 'rederived' && c.rederivedFrom), 'rederived commit carries Rederived-From');
  repo3.cleanup();
  fs.rmSync(work, { recursive: true, force: true });

  // admission control: maxInFlight 1 -> the second concurrent claim gets 429 + Retry-After
  const p4 = `adm${Date.now().toString(36).slice(-4)}`;
  await ops.call('POST', '/projects', { name: p4, seed: { files: fx.seed }, config: { maxInFlight: 1, batchTimerMs: 1500 } });
  const a1 = (await ops.call('POST', '/intents', { project: p4, ...fx.intents[0] })).body.intentId;
  const a2 = (await ops.call('POST', '/intents', { project: p4, ...fx.intents[1] })).body.intentId;
  const first = await ac.claim(a1, alice);
  const second = await bc.claim(a2, bob);
  say('admission', first.status, second.status, 'retry-after', second.retryAfter, JSON.stringify(second.body));
  assert.equal(first.status, 200);
  assert.equal(second.status, 429);
  assert.ok(second.retryAfter >= 1, 'Retry-After header');
  const thr = (await ops.call('GET', `/api/events?project=${p4}&type=admission.throttled`)).body.events;
  assert.ok(thr.length >= 1, 'admission.throttled event');
  say('ITEST PASS');
} catch (e) {
  console.error('ITEST FAIL', e?.stack || e);
  process.exitCode = 1;
} finally {
  if (keep) {
    say(`--keep: dashboard at ${wk?.url}/ ; Ctrl-C to stop`);
    process.removeAllListeners('SIGINT');
    await new Promise((r) => process.once('SIGINT', r));
  }
  await stop(wk);
  await stop(emu);
}
