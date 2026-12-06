// Unit tests for the real-Artifacts plumbing that needs no Worker: the event envelope parser and the
// Queue consumer (routing, dedupe, ack/retry), the operation budget, and the three wrangler configs
// staying in sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from './_bundle.mjs';
import { estimate, formatBudget, loadMeasured, MEASURED } from '../scripts/lib/budget.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const events = await load('src/events.ts');
const util = await load('src/lib/util.ts');

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const envelope = (o = {}) => ({
  type: 'cf.artifacts.repo.pushed',
  source: { type: 'artifacts.repo', namespace: 'holdout', repoName: o.repo ?? 'shop--att_abc123_1' },
  payload: { ref: 'refs/heads/live', before: 'a'.repeat(40), after: o.after ?? 'b'.repeat(40), commits: [], totalCommitsCount: 1, commitsTruncated: false },
  metadata: { accountId: o.account ?? ACCOUNT, eventSubscriptionId: 'sub', eventSchemaVersion: 1, eventTimestamp: new Date().toISOString() },
});

test('parseEventBody: envelope as object, JSON string or bytes; anything else is null', () => {
  const e = envelope();
  assert.equal(events.parseEventBody(e).type, 'cf.artifacts.repo.pushed');
  assert.equal(events.parseEventBody(JSON.stringify(e)).source.repoName, 'shop--att_abc123_1');
  assert.equal(events.parseEventBody(new TextEncoder().encode(JSON.stringify(e))).payload.ref, 'refs/heads/live');
  assert.equal(events.parseEventBody(new TextEncoder().encode(JSON.stringify(e)).buffer).type, 'cf.artifacts.repo.pushed');
  for (const bad of [null, 42, 'not json', '[]', { type: 'cf.r2.bucket.created' }, { hello: 1 }, { type: 'cf.artifacts.repo.pushed', source: 'x' }]) {
    assert.equal(events.parseEventBody(bad), null, JSON.stringify(bad));
  }
});

/** A fake Env: RadarDO with real dedupe semantics, IntentDO stubs that record onPush. */
function fakeEnv({ failRoutes = 0 } = {}) {
  const seen = new Set();
  const calls = { onPush: [], forget: 0, publish: [] };
  let fail = failRoutes;
  const radar = {
    ingest(ev) {
      const p = ev.payload ?? {};
      const key = `push|${ev.source?.namespace}|${ev.source?.repoName}|${p.ref}|${p.before}|${p.after}`;
      const duplicate = seen.has(key);
      seen.add(key);
      return { duplicate, key };
    },
    forget(key) {
      calls.forget++;
      seen.delete(key);
    },
    noteLatency() {},
    publish(type, project, data) {
      calls.publish.push([type, project, data]);
    },
  };
  const intent = {
    onPush(ev) {
      if (fail > 0) {
        fail--;
        throw new Error('IntentDO unavailable');
      }
      calls.onPush.push(ev);
      return { accepted: true };
    },
  };
  return {
    calls,
    env: {
      NAMESPACE: 'holdout',
      ACCOUNT_ID: ACCOUNT,
      RADAR: { idFromName: () => 'r', get: () => radar },
      INTENT: { idFromName: (n) => n, get: () => intent },
    },
  };
}

function batch(bodies) {
  const msgs = bodies.map((body, i) => ({ id: `m${i}`, body, attempts: 1, acked: false, retried: null, ack() { this.acked = true; }, retry(o) { this.retried = o ?? {}; } }));
  return { queue: 'holdout-artifacts-events', messages: msgs, ackAll() {}, retryAll() {} };
}

test('queue consumer: routes pushes to IntentDO, drops duplicates, acks poison messages, retries failures', async () => {
  const { env, calls } = fakeEnv({ failRoutes: 1 });
  const b = batch([envelope(), envelope(), '{not json', envelope({ after: 'c'.repeat(40) })]);
  const r = await events.consumeEventBatch(b, env);
  // m0 fails once (retried, dedupe key forgotten), m1 is then the first delivery of that push and routes,
  // m2 is dropped, m3 is a different push and routes
  assert.deepEqual(r, { routed: 2, duplicates: 0, dropped: 1, retried: 1 });
  assert.equal(calls.forget, 1);
  assert.ok(b.messages[0].retried && b.messages[0].retried.delaySeconds >= 1);
  assert.ok(b.messages[1].acked && b.messages[2].acked && b.messages[3].acked);
  assert.deepEqual(calls.onPush.map((p) => [p.repo, p.after.slice(0, 1), p.via]), [['shop--att_abc123_1', 'b', 'queue'], ['shop--att_abc123_1', 'c', 'queue']]);
  // redelivery of an already-routed push is a duplicate (at-least-once)
  const again = await events.consumeEventBatch(batch([envelope()]), env);
  assert.deepEqual(again, { routed: 0, duplicates: 1, dropped: 0, retried: 0 });
});

test('router: trunk pushes become trunk.pushed; foreign accounts, other namespaces and bad payloads are ignored', async () => {
  const { env, calls } = fakeEnv();
  assert.equal((await events.routeEvent(env, envelope({ repo: 'shop' }), { receivedAt: Date.now(), via: 'queue' })).routed, 'trunk');
  assert.equal(calls.publish[0][0], 'trunk.pushed');
  assert.equal((await events.routeEvent(env, envelope({ account: 'f'.repeat(32) }), { receivedAt: Date.now(), via: 'queue' })).reason, 'event from another account');
  const other = envelope({ repo: 'shop--att_abc123_2' });
  other.source.namespace = 'elsewhere';
  assert.equal((await events.routeEvent(env, other, { receivedAt: Date.now(), via: 'queue' })).routed, 'none');
  assert.equal((await events.routeEvent(env, envelope({ repo: 'shop--att_abc123_3', after: 'HEAD' }), { receivedAt: Date.now(), via: 'webhook' })).reason, 'malformed push payload');
  assert.equal((await events.routeEvent(env, envelope({ repo: 'shop--oracle' }), { receivedAt: Date.now(), via: 'webhook' })).routed, 'none');
  assert.equal(calls.onPush.length, 0);
});

test('redaction covers the real token format (art_v1_<40 hex>?expires=<unix>)', () => {
  const tok = `art_v1_${'0123456789abcdef0123'.repeat(2)}?expires=1791234567`;
  assert.equal(util.redactTokens(`push failed with ${tok}`), 'push failed with [redacted-token]');
  assert.deepEqual(util.redactTokens({ a: [tok] }), { a: ['[redacted-token]'] });
});

test('redaction covers the measured real format (art_v2_x_<40 hex>?expires=<unix>, 2026-10-03)', () => {
  const tok = `art_v2_x_${'0123456789abcdef0123'.repeat(2)}?expires=1791234567`;
  assert.equal(util.redactTokens(`push failed with ${tok}`), 'push failed with [redacted-token]');
  assert.deepEqual(util.redactTokens({ a: [tok] }), { a: ['[redacted-token]'] });
  assert.ok(!util.redactTokens(`Bearer ${tok.split('?')[0]}`).includes('0123456789abcdef'), 'the bare secret is redacted too');
});

test('budget: the estimate adds up, the cap leaves headroom, the Worker cap excludes script-side git', () => {
  const est = estimate();
  const top = est.lines.filter((l) => !l.detail).reduce((n, l) => n + l.ops, 0);
  assert.equal(est.subtotal, top);
  assert.equal(est.total, est.subtotal + est.margin);
  assert.ok(est.cap >= est.total * 1.3 && est.cap % 100 === 0);
  assert.equal(est.workerCap, est.cap - est.outsideWorker);
  assert.equal(est.lines[0].ops, MEASURED.total);
  assert.equal(est.lines[1].ops + est.lines[2].ops, MEASURED.total); // control plane + git = measured total
  const text = formatBudget(est);
  assert.match(text, /ESTIMATE/);
  assert.match(text, /HARD CAP/);
  assert.match(text, /\$0\.15 per 1,000/);
  assert.equal(estimate({ cap: 5000 }).cap, 5000);
  assert.deepEqual(loadMeasured('/nonexistent/report.json'), MEASURED);
});

function jsonc(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  let out = '';
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += src[++i];
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

test('wrangler configs stay in sync: same Worker, real binding where it belongs', () => {
  const dev = jsonc('wrangler.jsonc');
  const real = jsonc('wrangler.real.jsonc');
  const prod = jsonc('wrangler.production.jsonc');
  for (const [name, c] of [['real', real], ['production', prod]]) {
    for (const k of ['main', 'compatibility_date', 'compatibility_flags', 'worker_loaders', 'durable_objects', 'migrations', 'rules']) {
      assert.deepEqual(c[k], dev[k], `${name}.${k} differs from wrangler.jsonc`);
    }
  }
  assert.equal(dev.artifacts, undefined, 'emulator config has no Artifacts binding');
  assert.deepEqual(real.artifacts, [{ binding: 'ARTIFACTS', namespace: 'default', remote: true }]);
  assert.equal(real.vars.REPO_PREFIX, '', 'without a run prefix the real config refuses every repo');
  assert.equal(real.queues, undefined);
  assert.equal(real.ai, undefined, 'no remote AI session in local real runs');
  assert.deepEqual(prod.artifacts, [{ binding: 'ARTIFACTS', namespace: 'holdout' }]);
  assert.equal(prod.queues.consumers[0].queue, dev.queues.consumers[0].queue);
  assert.ok(prod.queues.consumers[0].dead_letter_queue);
  assert.equal(prod.queues.producers, undefined, 'production has no test producer');
  assert.deepEqual(prod.ai, { binding: 'AI' });
  assert.equal(prod.vars.AUDIT_TOKENS, undefined, 'no audit-token route in production');
  assert.equal(prod.dev, undefined);
});
