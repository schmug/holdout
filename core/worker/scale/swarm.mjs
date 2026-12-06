// The scale swarm: K autonomous agents that pull work from the open-intent backlog.
//
// Each agent loops: pick an open intent with a free attempt slot it has not tried yet -> claim
// (403: stop; 409: pick another; 429: honour Retry-After) -> author its recipe variant (honest,
// sloppy or gamer; slow agents think before pushing) -> push to its fork -> wait for the verdict
// -> next intent. A recipe that cannot be authored on the claimed base (NeedsReplan: a real
// disagreement) gives the attempt back (POST /attempts/:id/abandon) instead of sitting on its slot.
//
// One shared watcher polls GET /intents?status=open for the whole swarm; a local reservation map
// keeps agents of this process from stampeding the same slot (claims are still decided by the
// platform). Verdicts are long-polled when the Worker supports it, else polled with backoff.
import fs from 'node:fs';
import path from 'node:path';
import { HoldoutClient, sleep } from '../agents/client.mjs';
import { performFast, performClone, AgentGitCache } from './perform-fast.mjs';
import { makeGitEnv } from '../../../emulator/harness.mjs';
import { rng } from './gen.mjs';

const DECIDED = (s) => !['claimed', 'pushed', 'evaluating', 'passed'].includes(s);

export class BacklogWatcher {
  constructor(api, project, { pollMs = 300, openOnly = true } = {}) {
    this.client = new HoldoutClient(api, { timeoutMs: 60_000 });
    this.project = project;
    this.pollMs = pollMs;
    this.openOnly = openOnly;
    this.open = [];
    this.reserved = new Map(); // intentId -> local claims in flight
    this.full = new Set(); // intents that answered 409 since the last poll
    this.waiters = [];
    this.stopped = false;
    this.polls = 0;
    this.pollMsTotal = 0;
    this.errors = 0;
  }
  start() {
    this.loop = (async () => {
      while (!this.stopped) {
        const t0 = Date.now();
        try {
          // openOnly: only the open backlog; else the whole listing like agents/agent.mjs's IntentWatcher
          const r = await this.client.call('GET', `/intents?project=${encodeURIComponent(this.project)}${this.openOnly ? '&status=open' : ''}`);
          this.open = (r.body.intents ?? []).filter((i) => i.status === 'open');
          this.full.clear();
        } catch {
          this.errors++;
        }
        this.polls++;
        this.pollMsTotal += Date.now() - t0;
        const w = this.waiters;
        this.waiters = [];
        for (const f of w) f();
        await sleep(this.pollMs);
      }
    })();
    return this;
  }
  tick() {
    return new Promise((r) => this.waiters.push(r));
  }
  /** An open intent with a free slot the agent has not tried, reserved locally until the claim answers. */
  pick(agent, tried, rand) {
    const cands = [];
    for (const it of this.open) {
      if (tried.has(it.id) || this.full.has(it.id)) continue;
      if ((it.excluded ?? []).some((p) => p === agent.agentId || p === agent.model || p === agent.keyId)) continue;
      const free = (it.slots?.free ?? 0) - (this.reserved.get(it.id) ?? 0);
      if (free <= 0) continue;
      cands.push(it);
      if (cands.length >= 6) break;
    }
    if (!cands.length) return null;
    const it = cands[Math.floor(rand() * cands.length)];
    this.reserved.set(it.id, (this.reserved.get(it.id) ?? 0) + 1);
    return it;
  }
  unreserve(id) {
    const n = (this.reserved.get(id) ?? 1) - 1;
    if (n <= 0) this.reserved.delete(id);
    else this.reserved.set(id, n);
  }
  async stop() {
    this.stopped = true;
    for (const f of this.waiters) f();
    await this.loop;
  }
}

/** verdict: "long" (GET ?wait=, falls back to backoff), "backoff" (100 ms -> 1 s), "fixed" (150 ms, like agents/client.mjs). */
async function waitVerdict(client, attemptId, { timeoutMs = 300_000, verdict = 'long' } = {}) {
  const t0 = Date.now();
  let delay = verdict === 'fixed' ? 150 : 100;
  let polls = 0;
  for (;;) {
    const q = verdict === 'long' ? '?wait=8000' : '';
    const r = await client.call('GET', `/attempts/${attemptId}${q}`, undefined, { allow: [404] });
    polls++;
    const a = r.body ?? {};
    if (DECIDED(a.status)) return { ...a, polls, waitMs: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) return { ...a, timedOut: true, polls, waitMs: Date.now() - t0 };
    if (!a.waited) {
      await sleep(delay);
      if (verdict !== 'fixed') delay = Math.min(1000, Math.round(delay * 1.5));
    }
  }
}

/**
 * Run K agents until `signal` aborts. profiles: agentMix() output. workload: generateWorkload()
 * output (the agents look up recipe variants by intent key). Returns per-agent stats and a list of
 * attempt records (timings, outcome) for the report.
 */
export async function runScaleSwarm({ api, project, profiles, workload, signal, workdir, mode = 'fast', pollMs = 300, openOnly = true, verdict = 'long', slowThinkMs = [2000, 5000], log = () => {} }) {
  const byKey = new Map(workload.intents.map((i) => [i.key, i]));
  const gitEnv = makeGitEnv(path.join(workdir, 'gitenv'));
  const cache = mode === 'fast' ? await new AgentGitCache({ dir: path.join(workdir, 'cache.git'), gitEnv }).init() : null;
  const watcher = new BacklogWatcher(api, project, { pollMs, openOnly }).start();
  const attempts = [];
  const t0 = Date.now();

  const runOne = async (profile, n) => {
    const client = new HoldoutClient(api, { agentId: profile.agentId, timeoutMs: 120_000 });
    const ids = { agentId: profile.agentId, model: profile.model, keyId: profile.keyId };
    const rand = rng(1000 + n);
    const tried = new Set();
    const st = { claims: 0, pushes: 0, won: 0, rejected: 0, abandoned: 0, noSlot: 0, throttled: 0, errors: 0, revoked: false };
    while (!signal.aborted && !st.revoked) {
      const it = watcher.pick(ids, tried, rand);
      if (!it) {
        await watcher.tick();
        continue;
      }
      const spec = byKey.get(it.key);
      const rec = { agent: profile.name, behavior: profile.behavior, intent: it.key, intentId: it.id, kind: spec?.kind, t: Date.now() - t0 };
      const tc = Date.now();
      let c;
      try {
        c = await client.claim(it.id, ids);
      } catch (e) {
        c = { status: 0, body: { error: String(e?.message ?? e) } };
      } finally {
        watcher.unreserve(it.id);
      }
      rec.claimMs = Date.now() - tc;
      if (c.status === 429) {
        st.throttled++;
        await sleep(Math.max(250, (c.retryAfter ?? 1) * 1000));
        continue;
      }
      if (c.status === 403) {
        st.revoked = true;
        break;
      }
      if (c.status === 409) {
        st.noSlot++;
        watcher.full.add(it.id);
        continue;
      }
      if (c.status !== 200) {
        st.errors++;
        log({ agent: profile.name, event: 'claim-error', status: c.status, error: c.body?.error });
        await sleep(500);
        continue;
      }
      st.claims++;
      tried.add(it.id);
      const claim = c.body;
      rec.attemptId = claim.attemptId;
      rec.round = claim.round;
      if (!spec) {
        st.errors++;
        continue;
      }
      const vName = profile.behavior === 'slow' ? 'honest' : profile.behavior;
      const v = spec.variants[vName];
      const thinkMs = profile.behavior === 'slow' ? Math.round(slowThinkMs[0] + rand() * (slowThinkMs[1] - slowThinkMs[0])) : 0;
      const variant = { recipeSource: v.source, kind: v.kind, summary: spec.title, thinkMs };
      const tp = Date.now();
      try {
        let res;
        if (mode === 'fast') {
          res = await performFast({ cache, claim, variant, agent: ids, symbols: claim.symbols ?? undefined });
        } else {
          res = await performClone({ claim, variant, agent: ids, symbols: claim.symbols ?? undefined, workdir: path.join(workdir, profile.name), gitEnv });
        }
        st.pushes++;
        rec.performMs = Date.now() - tp;
        rec.timings = res.timings ?? null;
        rec.pushedAt = Date.now() - t0;
      } catch (e) {
        rec.performMs = Date.now() - tp;
        const msg = String(e?.message ?? e);
        rec.error = e?.code ?? 'ERROR';
        if (e?.code === 'NEEDS_REPLAN') {
          const ab = await client.call('POST', `/attempts/${claim.attemptId}/abandon`, { reason: msg.slice(0, 300), needsReplan: true }, { allow: [400, 403, 404, 409] }).catch((x) => ({ status: 0, body: { error: String(x) } }));
          st.abandoned++;
          rec.outcome = ab.status === 200 ? 'abandoned' : `abandon-failed:${ab.status}`;
        } else {
          st.errors++;
          rec.outcome = 'push-failed';
          log({ agent: profile.name, event: 'push-failed', intent: it.key, kind: spec.kind, attemptId: claim.attemptId, code: e?.code, error: msg.slice(0, 300) });
          if (/\b401\b|Authentication failed|could not read Username/i.test(msg)) st.revoked = true;
          else await client.call('POST', `/attempts/${claim.attemptId}/abandon`, { reason: `could not push: ${msg.slice(0, 200)}` }, { allow: [400, 403, 404, 409] }).catch(() => {});
        }
        attempts.push(rec);
        continue;
      }
      const tv = Date.now();
      const verdictRes = await waitVerdict(client, claim.attemptId, { verdict });
      rec.verdictMs = Date.now() - tv;
      rec.verdictPolls = verdictRes.polls;
      rec.outcome = verdictRes.status;
      rec.holdout = verdictRes.feedback?.holdout;
      rec.reason = verdictRes.reason ?? null;
      if (['won', 'landed', 'verified'].includes(verdictRes.status)) st.won++;
      else st.rejected++;
      attempts.push(rec);
    }
    return st;
  };

  const stats = await Promise.all(profiles.map((p, n) => runOne(p, n).catch((e) => ({ crashed: String(e?.stack ?? e).slice(0, 500) }))));
  await watcher.stop();
  return {
    agents: Object.fromEntries(profiles.map((p, i) => [p.name, { behavior: p.behavior, ...stats[i] }])),
    attempts,
    cache: cache?.stats ?? null,
    watcher: { polls: watcher.polls, avgPollMs: watcher.polls ? Math.round(watcher.pollMsTotal / watcher.polls) : null, errors: watcher.errors },
  };
}
