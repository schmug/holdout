#!/usr/bin/env node
// Queue consumer test: the production event path (event subscription -> Queue -> queue()) on a
// local Queue binding, fed with synthetic `cf.artifacts.repo.pushed` messages.
//
//   flock <lock> npm run qtest      (= python3 scripts/reap.py node scripts/queue-test.mjs)
//
// The emulator runs WITHOUT webhooks and the Worker WITHOUT the fallback poll, and the agent sends
// no receipt, so the only way the push can reach the attempt is the queue. Checks: routing, the
// envelope fields the consumer relies on, at-least-once dedupe (a redelivered message is a
// duplicate), events for unknown attempts, foreign accounts and other namespaces are acked and
// ignored, malformed bodies are rejected before the queue.
import path from 'node:path';
import assert from 'node:assert/strict';
import { ROOT, startEmulator, startWorker, stop, sleep, ACCOUNT_ID } from './lib/procs.mjs';
import { HoldoutClient } from '../agents/client.mjs';
import { performLocal } from '../agents/perform-local.mjs';

const logs = path.join(ROOT, 'results');
let emu, wk;
const t0 = Date.now();
const say = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

async function waitUntil(fn, { timeoutMs = 20_000, intervalMs = 150, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(intervalMs);
  }
}

/** The envelope an Artifacts event subscription delivers (docs: queues/event-subscriptions/events-schemas). */
function pushedEnvelope({ namespace = 'holdout', repo, before, after, accountId = ACCOUNT_ID }) {
  return {
    type: 'cf.artifacts.repo.pushed',
    source: { type: 'artifacts.repo', namespace, repoName: repo },
    payload: {
      ref: 'refs/heads/live', before, after,
      commits: [{ id: after, message: 'attempt', messageTruncated: false, timestamp: new Date().toISOString(), author: { name: 'bob', email: 'bob@agents.invalid' }, committer: { name: 'bob', email: 'bob@agents.invalid' }, parents: [before] }],
      totalCommitsCount: 1, commitsTruncated: false,
    },
    metadata: { accountId, eventSubscriptionId: 'qtest-subscription', eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
  };
}

try {
  emu = await startEmulator({ logFile: path.join(logs, 'qtest-emulator.log'), webhook: null });
  wk = await startWorker({ logFile: path.join(logs, 'qtest-wrangler.log') });
  say('stack up (emulator events off, no poll, local queue)');
  const ops = new HoldoutClient(wk.url);
  const health = (await ops.call('GET', '/health')).body;
  assert.equal(health.queue, true, 'EVENTS_QUEUE producer bound');
  assert.equal(health.pushPollMs, 0, 'fallback poll is off');

  const project = `q${Date.now().toString(36).slice(-5)}`;
  await ops.call('POST', '/projects', { name: project, seed: { files: { 'src/a.js': 'export const a = 1;\n', 'test/a.test.js': 'import { test, assert } from "holdout:test";\nimport { a } from "../src/a.js";\ntest("a is a number", () => assert.equal(typeof a, "number"));\n' } } });
  const intentId = (await ops.call('POST', '/intents', { project, key: 'q', title: 'Queue probe', visibleTests: { 'test/visible.test.js': 'import { test, assert } from "holdout:test";\nimport { a } from "../src/a.js";\ntest("a is 2", () => assert.equal(a, 2));\n' }, budget: { deadlineMs: 120_000 } })).body.intentId;
  const bob = { agentId: 'agent:bob', model: 'model:trusted-2', keyId: 'key:bob-2026' };
  const bc = new HoldoutClient(wk.url, { agentId: bob.agentId });
  const claim = (await bc.claim(intentId, bob)).body;
  assert.ok(claim.attemptId, JSON.stringify(claim));
  const fork = `${project}--${claim.attemptId}`;
  const pushed = await performLocal({ claim, agent: bob, recipeName: 'q:set-a', recipe: { kind: 'codemod', summary: 'Set a to 2', apply: () => ({ changed: { 'src/a.js': 'export const a = 2;\n' } }) } });
  assert.ok(pushed.ok, 'push');
  await sleep(1500);
  assert.equal((await bc.attempt(claim.attemptId)).status, 'claimed', 'with events, receipts and the poll off, the push is not seen yet');
  say('pushed', pushed.commit.slice(0, 10), '- attempt still claimed: nothing but the queue can deliver it');

  // malformed envelopes are refused before they reach the queue
  const bad = await ops.call('POST', '/events?via=queue', { hello: 'world' }, { allow: [400] });
  assert.equal(bad.status, 400);

  // the push event, through the queue
  const env = pushedEnvelope({ repo: fork, before: claim.base, after: pushed.commit });
  const enq = await ops.call('POST', '/events?via=queue', env);
  assert.equal(enq.status, 202);
  const t1 = Date.now();
  const a = await waitUntil(async () => {
    const x = await bc.attempt(claim.attemptId);
    return x.status !== 'claimed' ? x : null;
  }, { what: 'the queue consumer to route the push' });
  const pushedEvent = (await ops.call('GET', `/api/events?project=${project}&type=attempt.pushed`)).body.events.find((e) => e.data.attemptId === claim.attemptId);
  assert.equal(pushedEvent?.data?.via, 'queue');
  say(`queue -> attempt ${a.status} in ${Date.now() - t1} ms (via ${pushedEvent.data.via})`);

  // at-least-once delivery: the same message again is a duplicate, the attempt is evaluated once
  const before = (await ops.call('GET', '/api/events?limit=1')).body.stats;
  await ops.call('POST', '/events?via=queue', env);
  await waitUntil(async () => (await ops.call('GET', '/api/events?limit=1')).body.stats.duplicates > before.duplicates, { what: 'the duplicate to be dropped' });
  // events nobody should act on: an unknown attempt, another account, another namespace
  await ops.call('POST', '/events?via=queue', pushedEnvelope({ repo: `${project}--att_ffffff_9`, before: claim.base, after: pushed.commit }));
  await ops.call('POST', '/events?via=queue', pushedEnvelope({ repo: fork, before: claim.base, after: 'b'.repeat(40), accountId: 'f'.repeat(32) }));
  await ops.call('POST', '/events?via=queue', pushedEnvelope({ namespace: 'elsewhere', repo: fork, before: claim.base, after: 'c'.repeat(40) }));
  await sleep(2500);
  await waitUntil(async () => !['pushed', 'evaluating', 'passed'].includes((await bc.attempt(claim.attemptId)).status), { what: 'a decision' });
  const evals = (await ops.call('GET', `/api/events?project=${project}&type=attempt.evaluated`)).body.events.filter((e) => e.data.attemptId === claim.attemptId);
  assert.equal(evals.length, 1, 'evaluated exactly once');
  const after = (await ops.call('GET', '/api/events?limit=1')).body.stats;
  say('radar', JSON.stringify(after));
  assert.equal(after.duplicates, before.duplicates + 1);
  const finalStatus = (await bc.attempt(claim.attemptId)).status;
  assert.ok(['won', 'landed', 'verified'].includes(finalStatus), finalStatus);
  const wlog = (await import('node:fs')).readFileSync(path.join(logs, 'qtest-wrangler.log'), 'utf8');
  assert.ok(!/routing .* failed/.test(wlog), 'no routing failures in the Worker log');
  assert.ok(!/art_v\d+_[A-Za-z0-9_]{40,}/.test(wlog), 'no token values in the Worker log');
  say(`QTEST PASS (attempt ${finalStatus}; 1 routed via the queue, 1 duplicate dropped, 3 ignored, 1 malformed refused)`);
} catch (e) {
  console.error('QTEST FAIL', e?.stack || e);
  process.exitCode = 1;
} finally {
  await stop(wk);
  await stop(emu);
}
