#!/usr/bin/env node
// One scripted agent. Each roster behaviour (one intent) runs as its own task:
//
//   wait until the intent is open (and, for onlyAfterRevoke, re-opened by a revocation)
//   -> wait delayMs -> claim (403 revoked: stop; 409 no slot: retry; 429: honour Retry-After)
//   -> [choreography: wait until the intents it races against are live]
//   -> performAttempt (clone the fork, run the recipe, push live) -> push receipt
//      (POST /attempts/:id/pushed {commit}: the Worker verifies it with ls-refs) -> poll the attempt
//   -> rejected: next recipe variant; re-opened later (eviction, conflict, revocation): re-race
//      with the final variant (v2 when the roster has one).
//
// Profile: { name, agentId, model, keyId, startDelayMs,
//            plan: [{ intent, variants: [{ name, recipeSource, postSource, kind, summary } | { apply, ... }],
//                     delayMs, onlyAfterRevoke, minRound, pushAfterLive: [intent keys] }] }
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { HoldoutClient, checkRemote, sendReceipt, sleep, waitForVerdict, withNetworkEnv } from './client.mjs';
import { makeGitEnv } from '../../../emulator/harness.mjs';

/** One poller of GET /intents shared by every agent of a swarm. */
export class IntentWatcher {
  constructor(api, project, { pollMs = 100 } = {}) {
    this.client = new HoldoutClient(api);
    this.project = project;
    this.pollMs = pollMs;
    this.byKey = new Map();
    this.waiters = [];
    this.stopped = false;
  }
  start() {
    const loop = async () => {
      while (!this.stopped) {
        try {
          const list = await this.client.listIntents(this.project, null);
          this.byKey = new Map(list.map((i) => [i.key ?? i.id, i]));
        } catch {
          /* worker restarting or busy: keep the last view */
        }
        const w = this.waiters;
        this.waiters = [];
        for (const r of w) r();
        await sleep(this.pollMs);
      }
    };
    this.loop = loop();
    return this;
  }
  get(key) {
    return this.byKey.get(key);
  }
  tick() {
    return new Promise((r) => this.waiters.push(r));
  }
  async stop() {
    this.stopped = true;
    await this.loop;
  }
}

export async function runAgent({ api, project, profile, perform, watcher, log = () => {}, onFeedback = () => {}, signal, workdir, receipts = true }) {
  const client = new HoldoutClient(api, { agentId: profile.agentId });
  const ids = { agentId: profile.agentId, model: profile.model, keyId: profile.keyId };
  const ownsWork = !workdir;
  const work = workdir ?? fs.mkdtempSync(path.join(os.tmpdir(), `holdout-${profile.name}-`));
  const gitEnv = withNetworkEnv(makeGitEnv(path.join(work, 'gitenv')));
  const stats = { claims: 0, pushes: 0, won: 0, rejected: 0, throttled: 0, noSlot: 0, revoked: false, errors: 0, receipts: 0, receiptsVerified: 0, receiptsLate: 0 };
  const stopped = () => signal?.aborted || stats.revoked;
  const mine = (it) => (it?.excluded ?? []).some((p) => p === ids.agentId || p === ids.model || p === ids.keyId);
  let seq = 0;
  log({ event: 'start', model: profile.model, plan: profile.plan.map((p) => p.intent) });

  const waitLive = async (keys, timeoutMs = 30_000) => {
    const t0 = Date.now();
    while (!stopped() && Date.now() - t0 < timeoutMs) {
      if (keys.every((k) => ['live', 'verified'].includes(watcher.get(k)?.status))) return true;
      await watcher.tick();
    }
    return false;
  };

  const behave = async (step) => {
    let firstSeen = null;
    let attemptedRound = 0;
    let k = 0;
    let done = false;
    while (!stopped()) {
      const it = watcher.get(step.intent);
      if (!it) {
        await watcher.tick();
        continue;
      }
      firstSeen ??= Date.now();
      const round = it.round ?? 1;
      if (it.status !== 'open' || mine(it)) {
        await watcher.tick();
        continue;
      }
      if (step.onlyAfterRevoke && !(it.excluded ?? []).length) {
        await watcher.tick();
        continue;
      }
      if (step.minRound && round < step.minRound) {
        await watcher.tick(); // e.g. re-race only after a human rejected the first winner in review
        continue;
      }
      const readyAt = firstSeen + (profile.startDelayMs ?? 0) + (step.delayMs ?? 0);
      if (Date.now() < readyAt) {
        await sleep(Math.min(50, readyAt - Date.now()));
        continue;
      }
      if (attemptedRound > 0 && round > attemptedRound) {
        k = step.variants.length - 1; // re-opened: re-race with the final variant (v2)
        done = false;
      }
      if (round === attemptedRound && (done || k >= step.variants.length)) {
        await watcher.tick();
        continue;
      }
      const variant = step.variants[Math.min(k, step.variants.length - 1)];
      const c = await client.claim(it.id, ids).catch((e) => ({ status: 0, body: { error: e.message } }));
      if (c.status === 429) {
        stats.throttled++;
        log({ event: 'throttled', intent: step.intent, retryAfter: c.retryAfter, inFlight: c.body?.inFlight, max: c.body?.maxInFlight });
        await sleep(Math.max(200, (c.retryAfter ?? 1) * 1000));
        continue;
      }
      if (c.status === 403) {
        stats.revoked = true;
        log({ event: 'revoked', intent: step.intent, error: c.body?.error, crlId: c.body?.crlId });
        return;
      }
      if (c.status === 409) {
        if (stats.noSlot++ % 20 === 0) log({ event: 'no-slot', intent: step.intent, error: c.body?.error, slots: c.body?.slots });
        await watcher.tick();
        continue;
      }
      if (c.status !== 200) {
        stats.errors++;
        log({ event: 'claim-error', intent: step.intent, status: c.status, error: c.body?.error });
        await sleep(500);
        continue;
      }
      stats.claims++;
      const claim = c.body;
      attemptedRound = claim.round ?? round;
      log({ event: 'claimed', intent: step.intent, attemptId: claim.attemptId, round: claim.round, variant: variant.name, base: claim.base?.slice(0, 10) });
      if (step.pushAfterLive?.length) {
        const ok = await waitLive(step.pushAfterLive);
        log({ event: ok ? 'choreography' : 'choreography-timeout', intent: step.intent, waitedFor: step.pushAfterLive });
      }
      let pushed;
      try {
        checkRemote(claim.remote); // before the token goes anywhere
        pushed = await perform({ claim, variant, agent: ids, workdir: path.join(work, `w${++seq}`), gitEnv });
        if (pushed?.ok === false) throw Object.assign(new Error(`push failed (exit ${pushed.pushCode}): ${String(pushed.pushStderr ?? '').slice(0, 300)}`), { code: 'GIT' });
        stats.pushes++;
        log({ event: 'pushed', intent: step.intent, attemptId: claim.attemptId, commit: pushed.commit?.slice(0, 10), ms: pushed.ms });
      } catch (e) {
        const msg = String(e?.message ?? e);
        log({ event: 'push-failed', intent: step.intent, attemptId: claim.attemptId, code: e?.code ?? 'ERROR', error: msg.slice(0, 300) });
        if (/\b401\b|Authentication failed|could not read Username/i.test(msg)) {
          stats.revoked = true;
          return;
        }
        k++;
        continue;
      }
      if (receipts && pushed?.commit) {
        const rc = await sendReceipt(client, claim.attemptId, pushed.commit, { pushedAt: Date.now() });
        stats.receipts++;
        if (rc?.body?.verified) stats.receiptsVerified++;
        else if (rc?.status === 409 && ['cancelled', 'expired', 'rejected', 'revoked'].includes(rc.body?.status)) stats.receiptsLate++; // decided before the receipt
        log({ event: 'receipt', intent: step.intent, attemptId: claim.attemptId, status: rc?.status, verified: !!rc?.body?.verified, duplicate: !!rc?.body?.duplicate, verifyMs: rc?.body?.verifyMs ?? null, error: rc?.body?.error });
      }
      const v = await waitForVerdict(client, claim.attemptId, { timeoutMs: 120_000 });
      onFeedback({ agent: profile.agentId, intent: step.intent, attemptId: claim.attemptId, status: v.status, reason: v.reason, feedback: v.feedback });
      log({ event: 'verdict', intent: step.intent, attemptId: claim.attemptId, status: v.status, holdout: v.feedback?.holdout, visible: v.feedback ? `${v.feedback.visible.passed}/${v.feedback.visible.total}` : null, reason: v.reason });
      if (['won', 'landed', 'verified'].includes(v.status)) {
        stats.won++;
        done = true;
      } else {
        stats.rejected++;
        k++;
      }
    }
  };

  await Promise.all(profile.plan.map((step) => behave(step).catch((e) => {
    stats.errors++;
    log({ event: 'task-crashed', intent: step.intent, error: String(e?.stack ?? e).slice(0, 400) });
  })));
  log({ event: 'stop', ...stats });
  if (ownsWork) fs.rmSync(work, { recursive: true, force: true });
  return stats;
}
