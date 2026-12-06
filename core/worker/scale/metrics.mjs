// Measurement helpers for the scale run: CPU sampling from /proc, the emulator's request log,
// and the per-run metrics computed from the Worker's event log (RadarDO) + agent records.
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export function quantiles(xs) {
  const a = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return { n: 0, p50: null, p95: null, max: null, mean: null };
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  return { n: a.length, p50: q(0.5), p95: q(0.95), max: a[a.length - 1], mean: Math.round(a.reduce((s, x) => s + x, 0) / a.length) };
}

const CLK_TCK = (() => {
  try {
    return Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100;
  } catch {
    return 100;
  }
})();

function procStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = s.slice(s.lastIndexOf(')') + 2).split(' ');
    // rest[0] = state (field 3); utime = field 14 -> rest[11]; stime 15 -> rest[12]; cutime 16; cstime 17; rss 24 -> rest[21]
    return { comm: s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')), pgrp: Number(rest[2]), utime: Number(rest[11]), stime: Number(rest[12]), cutime: Number(rest[13]), cstime: Number(rest[14]), rssPages: Number(rest[21]) };
  } catch {
    return null;
  }
}

function machineStat() {
  const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = line[3] + (line[4] ?? 0);
  const total = line.reduce((a, b) => a + b, 0);
  return { idle, total };
}

function groupPids(pgid) {
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const st = procStat(d);
    if (st && st.pgrp === pgid) out.push({ pid: Number(d), ...st });
  }
  return out;
}

/**
 * Per-thread scheduler stats of a process: { tid: { run, wait } } in ns (time on a CPU, time runnable
 * but waiting for a CPU), from /proc/<pid>/task/<tid>/schedstat; null when the kernel lacks schedstats.
 */
export function threadSchedstats(pids) {
  const out = {};
  try {
    for (const pid of pids)
      for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
        const [run, wait] = fs.readFileSync(`/proc/${pid}/task/${tid}/schedstat`, 'utf8').trim().split(/\s+/).map(Number);
        if (Number.isFinite(run) && Number.isFinite(wait)) out[tid] = { run, wait };
      }
  } catch {
    return null;
  }
  return out;
}

/** The busiest thread between two threadSchedstats() readings: its on-CPU and run-queue-wait % of wall time. */
export function busiestThread(a, b, wallMs) {
  if (!a || !b || !(wallMs > 0)) return null;
  let best = null;
  for (const [tid, cur] of Object.entries(b)) {
    const prev = a[tid];
    if (!prev) continue;
    const run = cur.run - prev.run;
    if (!best || run > best.run) best = { tid, run, wait: cur.wait - prev.wait };
  }
  if (!best) return null;
  const pct = (ns) => Math.round((100 * ns) / (wallMs * 1e6));
  return { cpu: pct(best.run), wait: pct(best.wait), demand: pct(best.run + best.wait) };
}

/**
 * Samples machine and per-component CPU every `intervalMs`. Components:
 *   workerd   the workerd process(es) in wrangler's process group (all Durable Objects, the
 *             Dynamic Workers and the git engine run here, on one thread)
 *   wrangler  the wrangler CLI node process
 *   emulator  the Artifacts emulator node process + its git children (cutime/cstime when reaped)
 *   swarm     this process (agents, recipes) + its git children
 *   other     machine busy time not explained by the above (other tenants of the box)
 */
export class CpuSampler {
  constructor({ wranglerPgid, emulatorPid, intervalMs = 1000 }) {
    this.wranglerPgid = wranglerPgid;
    this.emulatorPid = emulatorPid;
    this.intervalMs = intervalMs;
    this.samples = [];
    this.cpus = os.cpus().length;
  }
  read() {
    const m = machineStat();
    const g = groupPids(this.wranglerPgid);
    const workerd = g.filter((p) => p.comm.startsWith('workerd'));
    const wr = g.filter((p) => !p.comm.startsWith('workerd'));
    const sum = (xs, k = ['utime', 'stime', 'cutime', 'cstime']) => xs.reduce((a, p) => a + k.reduce((b, f) => b + (p[f] ?? 0), 0), 0);
    const em = procStat(this.emulatorPid);
    const self = procStat(process.pid);
    return {
      t: Date.now(),
      workerdThreads: threadSchedstats(workerd.map((p) => p.pid)),
      machineTotal: m.total,
      machineIdle: m.idle,
      workerd: sum(workerd),
      workerdRssMb: Math.round((workerd.reduce((a, p) => a + p.rssPages, 0) * 4096) / 1048576),
      wrangler: sum(wr),
      emulator: em ? sum([em]) : 0,
      emulatorSelf: em ? sum([em], ['utime', 'stime']) : 0,
      swarm: self ? sum([self]) : 0,
      swarmSelf: self ? sum([self], ['utime', 'stime']) : 0,
      load: os.loadavg()[0],
    };
  }
  start() {
    this.prev = this.read();
    this.first = this.prev;
    this.timer = setInterval(() => {
      const cur = this.read();
      const p = this.prev;
      const dtTicks = ((cur.t - p.t) / 1000) * CLK_TCK;
      const pct = (k) => (dtTicks > 0 ? Math.round((100 * (cur[k] - p[k])) / dtTicks) : 0);
      const busyTicks = cur.machineTotal - p.machineTotal - (cur.machineIdle - p.machineIdle);
      const machineTicks = cur.machineTotal - p.machineTotal;
      const machinePct = machineTicks > 0 ? Math.round((100 * this.cpus * busyTicks) / machineTicks) : 0;
      const s = { t: cur.t, machine: machinePct, workerd: pct('workerd'), wrangler: pct('wrangler'), emulator: pct('emulator'), swarm: pct('swarm'), workerdRssMb: cur.workerdRssMb, load: +cur.load.toFixed(2) };
      const th = busiestThread(p.workerdThreads, cur.workerdThreads, cur.t - p.t);
      if (th) Object.assign(s, { wdThreadCpu: th.cpu, wdThreadWait: th.wait });
      s.other = Math.max(0, s.machine - s.workerd - s.wrangler - s.emulator - s.swarm);
      this.samples.push(s);
      this.prev = cur;
    }, this.intervalMs);
    this.timer.unref?.();
    return this;
  }
  stop() {
    clearInterval(this.timer);
    const last = this.read();
    const f = this.first;
    const secs = (last.t - f.t) / 1000;
    const pct = (k) => (secs > 0 ? Math.round((100 * (last[k] - f[k])) / (secs * CLK_TCK)) : 0);
    const busy = last.machineTotal - f.machineTotal - (last.machineIdle - f.machineIdle);
    const machine = last.machineTotal - f.machineTotal > 0 ? Math.round((100 * this.cpus * busy) / (last.machineTotal - f.machineTotal)) : 0;
    const avg = { seconds: +secs.toFixed(1), cpus: this.cpus, machine, workerd: pct('workerd'), wrangler: pct('wrangler'), emulator: pct('emulator'), swarm: pct('swarm') };
    avg.other = Math.max(0, avg.machine - avg.workerd - avg.wrangler - avg.emulator - avg.swarm);
    avg.cpuSeconds = {
      workerd: +((last.workerd - f.workerd) / CLK_TCK).toFixed(1),
      emulator: +((last.emulator - f.emulator) / CLK_TCK).toFixed(1),
      emulatorNode: +((last.emulatorSelf - f.emulatorSelf) / CLK_TCK).toFixed(1),
      emulatorGit: +((last.emulator - f.emulator - (last.emulatorSelf - f.emulatorSelf)) / CLK_TCK).toFixed(1),
      swarm: +((last.swarm - f.swarm) / CLK_TCK).toFixed(1),
      swarmNode: +((last.swarmSelf - f.swarmSelf) / CLK_TCK).toFixed(1),
      swarmGit: +((last.swarm - f.swarm - (last.swarmSelf - f.swarmSelf)) / CLK_TCK).toFixed(1),
      wrangler: +((last.wrangler - f.wrangler) / CLK_TCK).toFixed(1),
    };
    avg.workerdThread = busiestThread(f.workerdThreads, last.workerdThreads, last.t - f.t);
    const peakRss = Math.max(0, ...this.samples.map((s) => s.workerdRssMb));
    return { avg, peakWorkerdRssMb: peakRss, samples: this.samples };
  }
}

/** Emulator request log (one line per request: "METHOD path status 12.3ms token=... note"). */
export function parseEmulatorLog(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const kinds = {};
  const add = (k, ms) => {
    const e = (kinds[k] ??= { n: 0, ms: 0, list: [] });
    e.n++;
    e.ms += ms;
    e.list.push(ms);
  };
  let deliveries = 0;
  let deliveryMs = 0;
  let failedDeliveries = 0;
  for (const line of text.split('\n')) {
    const m = /^\S+ (GET|POST|PUT|DELETE|PATCH) (\S+) (\d{3}) ([\d.]+)ms/.exec(line);
    if (m) {
      const [, method, url, , msS] = m;
      const ms = Number(msS);
      let k;
      if (url.includes('/info/refs?service=git-upload-pack')) k = 'git info/refs (fetch)';
      else if (url.includes('/info/refs?service=git-receive-pack')) k = 'git info/refs (push)';
      else if (url.endsWith('/git-upload-pack')) k = 'git upload-pack (fetch)';
      else if (url.endsWith('/git-receive-pack')) k = 'git receive-pack (push)';
      else if (/\/repos\/[^/?]+\/fork/.test(url)) k = 'REST fork';
      else if (/\/tokens\/[^/?]+$/.test(url) && method === 'DELETE') k = 'REST revoke token';
      else if (/\/tokens$/.test(url) && method === 'POST') k = 'REST create token';
      else if (/\/log\b/.test(url)) k = 'REST log';
      else if (/\/repos\/[^/?]+$/.test(url) && method === 'GET') k = 'REST repo info';
      else if (/\/repos\/?$/.test(url) && method === 'POST') k = 'REST create repo';
      else if (/\/repos\/[^/?]+$/.test(url) && method === 'DELETE') k = 'REST delete repo';
      else if (url.startsWith('/__emulator')) k = 'emulator hooks';
      else k = `${method} other`;
      add(k, ms);
      continue;
    }
    const d = /event #\d+ \S+ \S+ -> \S+ delivered \(attempt (\d+), (\d+)ms\)/.exec(line);
    if (d) {
      deliveries++;
      deliveryMs += Number(d[2]);
      continue;
    }
    if (/ failed after \d+ attempt/.test(line)) failedDeliveries++;
  }
  const out = {};
  let requests = 0;
  let totalMs = 0;
  for (const [k, e] of Object.entries(kinds).sort((a, b) => b[1].ms - a[1].ms)) {
    const q = quantiles(e.list);
    out[k] = { n: e.n, totalMs: Math.round(e.ms), p50: q.p50, p95: q.p95 };
    requests += e.n;
    totalMs += e.ms;
  }
  return { requests, totalMs: Math.round(totalMs), byKind: out, webhook: { deliveries, totalMs: deliveryMs, failed: failedDeliveries } };
}

/**
 * Per-run metrics from the event log (RadarDO) + intent listing + agent attempt records.
 * Timestamps are the Worker's (ms since epoch).
 */
export function analyzeRun({ events, intents, agentAttempts, workload, startedAt }) {
  const keyOf = new Map(intents.map((i) => [i.id, i.key]));
  const kindOf = new Map(workload.intents.map((i) => [i.key, i.kind]));
  const att = new Map();
  const A = (id) => {
    if (!att.has(id)) att.set(id, { id });
    return att.get(id);
  };
  const intentT = new Map();
  const I = (id) => {
    if (!intentT.has(id)) intentT.set(id, { id, key: keyOf.get(id), landings: [], verified: null });
    return intentT.get(id);
  };
  const c = {
    claims: 0, pushes: 0, evaluated: 0, rejected: 0, overfit: 0, holdoutCatches: 0, visibleFailures: 0, flagged: 0, abandoned: 0,
    wins: 0, landedMerge: 0, landedRederive: 0, conflicts: 0, rederiveFailed: 0, casRetries: 0, batches: 0, batchFailures: 0,
    bisections: 0, evicted: 0, reopened: 0, requeued: 0, needsReplanEvents: 0, throttled: 0, revokedDropped: 0, trunkErrors: 0,
  };
  const conflictReasons = {};
  const rederiveFailReasons = {};
  const needsReplanReasons = {};
  const reopenCauses = {};
  const culpritKinds = {};
  const bump = (m, k) => (m[k] = (m[k] ?? 0) + 1);
  const short = (r) => String(r ?? 'unknown').replace(/int_[0-9a-f]+/g, 'int_*').replace(/\b[0-9a-f]{7,40}\b/g, '<oid>').replace(/\d+/g, 'N').slice(0, 90);
  const evalMs = [], evalTotalMs = [], stage1Ms = [], rederiveMs = [], verifyChecksMs = [], batchCommits = [], eventLatency = [];
  const landTs = [];
  for (const e of events) {
    const d = e.data ?? {};
    switch (e.type) {
      case 'attempt.claimed': c.claims++; Object.assign(A(d.attemptId), { claimedAt: e.ts, intentId: d.intentId, agent: d.agent, model: d.model, round: d.round }); break;
      case 'attempt.pushed': c.pushes++; Object.assign(A(d.attemptId), { pushedAt: e.ts }); if (d.eventLatencyMs != null) eventLatency.push(d.eventLatencyMs); break;
      case 'attempt.evaluated': c.evaluated++; Object.assign(A(d.attemptId), { evaluatedAt: e.ts, visible: d.visible, hidden: d.hidden, gap: d.goodhartGap, ok: d.ok, flags: d.flags }); if (d.evalMs != null) evalMs.push(d.evalMs); if (d.totalMs != null) evalTotalMs.push(d.totalMs); break;
      case 'attempt.rejected': {
        if (!d.attemptId || !att.get(d.attemptId)?.evaluatedAt) break; // token expiry, not a judged rejection
        c.rejected++;
        const a = A(d.attemptId);
        a.rejectedAt = e.ts;
        a.reason = d.reason;
        if (d.overfit) c.overfit++;
        if (a.hidden && a.visible && a.hidden.passed < a.hidden.total && a.visible.passed === a.visible.total) c.holdoutCatches++;
        else if (a.visible && a.visible.passed < a.visible.total) c.visibleFailures++;
        else c.flagged++;
        break;
      }
      case 'attempt.abandoned': c.abandoned++; A(d.attemptId).abandonedAt = e.ts; break;
      case 'intent.won': c.wins++; Object.assign(A(d.attemptId), { wonAt: e.ts }); break;
      case 'land.live':
      case 'land.rederived': {
        if (e.type === 'land.live') c.landedMerge++;
        else c.landedRederive++;
        landTs.push(e.ts);
        const it = I(d.intentId);
        it.landings.push({ ts: e.ts, attemptId: d.attemptId, rederived: e.type === 'land.rederived', commit: d.commit });
        if (d.stage1Ms != null) stage1Ms.push(d.stage1Ms);
        if (d.rederiveMs != null) rederiveMs.push(d.rederiveMs);
        break;
      }
      case 'land.conflict': {
        c.conflicts++;
        const r = String(d.reason ?? '').startsWith('textual conflict') ? 'textual conflict' : String(d.reason ?? '').startsWith('fast checks failed') ? 'clean merge, red fast checks' : String(d.reason ?? 'other').slice(0, 40);
        conflictReasons[r] = (conflictReasons[r] ?? 0) + 1;
        break;
      }
      case 'land.rederive_failed': c.rederiveFailed++; bump(rederiveFailReasons, short(d.reason)); break;
      case 'land.cas_retry': c.casRetries++; break;
      case 'land.revoked_dropped': c.revokedDropped++; break;
      case 'verified.advanced':
        c.batches++;
        batchCommits.push(d.commits ?? 0);
        if (d.checksMs != null) verifyChecksMs.push(d.checksMs);
        for (const id of d.intents ?? []) {
          const it = I(id);
          const last = it.landings[it.landings.length - 1];
          if (last && !last.verifiedAt) last.verifiedAt = e.ts;
          if (!it.verified) it.verified = e.ts;
        }
        break;
      case 'verify.failed': c.batchFailures++; break;
      case 'bisect.culprit': c.bisections++; bump(culpritKinds, kindOf.get(keyOf.get(d.intentId)) ?? 'unknown'); break;
      case 'live.evicted': c.evicted += (d.dropped ?? []).length || 1; break;
      case 'intent.reopened': c.reopened++; bump(reopenCauses, d.cause ?? 'unknown'); break;
      case 'intent.requeued': c.requeued++; break;
      case 'intent.needs_replan': c.needsReplanEvents++; bump(needsReplanReasons, short(d.reason)); break;
      case 'admission.throttled': c.throttled++; break;
      case 'trunk.error': c.trunkErrors++; break;
    }
  }
  const claimToPush = [], pushToVerdict = [], pushToLive = [], winToLive = [], liveToVerified = [], pushToVerified = [];
  for (const a of att.values()) {
    if (a.claimedAt && a.pushedAt) claimToPush.push(a.pushedAt - a.claimedAt);
    const verdictAt = a.rejectedAt ?? a.wonAt;
    if (a.pushedAt && verdictAt) pushToVerdict.push(verdictAt - a.pushedAt);
  }
  for (const it of intentT.values()) {
    for (const l of it.landings) {
      const a = att.get(l.attemptId);
      if (a?.pushedAt) pushToLive.push(l.ts - a.pushedAt);
      if (a?.wonAt) winToLive.push(l.ts - a.wonAt);
      if (l.verifiedAt) liveToVerified.push(l.verifiedAt - l.ts);
      if (l.verifiedAt && a?.pushedAt) pushToVerified.push(l.verifiedAt - a.pushedAt);
    }
  }
  const finalStatus = {};
  for (const i of intents) finalStatus[i.status] = (finalStatus[i.status] ?? 0) + 1;
  const needsReplan = intents.filter((i) => i.status === 'needs-replan').map((i) => ({ key: i.key, kind: kindOf.get(i.key) }));
  const firstClaim = Math.min(...[...att.values()].map((a) => a.claimedAt ?? Infinity));
  const t0 = Number.isFinite(firstClaim) ? firstClaim : startedAt;
  landTs.sort((a, b) => a - b);
  const lastLand = landTs.length ? landTs[landTs.length - 1] : t0;
  const verifiedTs = [...intentT.values()].map((i) => i.verified).filter(Boolean).sort((a, b) => a - b);
  const lastVerified = verifiedTs.length ? verifiedTs[verifiedTs.length - 1] : null;
  const landed = new Set([...intentT.values()].filter((i) => i.landings.length).map((i) => i.id)).size;
  // peak rate over a sliding 30 s window of landings
  let peak30 = 0;
  for (let i = 0, j = 0; i < landTs.length; i++) {
    while (landTs[i] - landTs[j] > 30_000) j++;
    peak30 = Math.max(peak30, i - j + 1);
  }
  const steady = (() => {
    if (landTs.length < 10) return null;
    const a = landTs[Math.floor(landTs.length * 0.1)];
    const b = landTs[Math.floor(landTs.length * 0.9) - 1];
    const n = Math.floor(landTs.length * 0.9) - Math.floor(landTs.length * 0.1);
    return b > a ? +((n * 60_000) / (b - a)).toFixed(1) : null;
  })();
  const spanMin = (lastLand - t0) / 60_000;
  // agent side
  const ag = agentAttempts ?? [];
  const agentPerform = quantiles(ag.filter((r) => r.performMs != null && !r.error).map((r) => r.performMs));
  const agentClaim = quantiles(ag.map((r) => r.claimMs));
  const tim = (k) => quantiles(ag.map((r) => r.timings?.[k]).filter((x) => x != null));
  const honestRejections = ag.filter((r) => (r.behavior === 'honest' || r.behavior === 'slow') && r.outcome === 'rejected').length;
  return {
    intents: intents.length,
    landed,
    verified: finalStatus.verified ?? 0,
    finalStatus,
    needsReplan,
    makespanMs: lastVerified ? lastVerified - t0 : null,
    landingSpanMs: lastLand - t0,
    landingsPerMin: spanMin > 0 ? +(landTs.length / spanMin).toFixed(1) : null,
    verifiedPerMin: lastVerified && lastVerified > t0 ? +(((finalStatus.verified ?? 0) * 60_000) / (lastVerified - t0)).toFixed(1) : null,
    steadyLandingsPerMin: steady,
    peak30sLandingsPerMin: lastLand - t0 >= 30_000 ? peak30 * 2 : null, // undefined for runs shorter than the window
    latencyMs: {
      claimToPush: quantiles(claimToPush),
      pushToVerdict: quantiles(pushToVerdict),
      pushToLive: quantiles(pushToLive),
      winToLive: quantiles(winToLive),
      liveToVerified: quantiles(liveToVerified),
      pushToVerified: quantiles(pushToVerified),
      evaluation: quantiles(evalMs),
      evaluationTotal: quantiles(evalTotalMs),
      stage1: quantiles(stage1Ms),
      rederive: quantiles(rederiveMs),
      batchFullChecks: quantiles(verifyChecksMs),
      pushEvent: quantiles(eventLatency),
    },
    batchSize: quantiles(batchCommits),
    counts: { ...c, honestAgentRejections: honestRejections },
    conflictReasons,
    rederiveFailReasons,
    needsReplanReasons,
    reopenCauses,
    culpritKinds,
    agent: {
      attempts: ag.length,
      claimMs: agentClaim,
      performMs: agentPerform,
      fetchMs: tim('fetchMs'),
      snapshotMs: tim('snapshotMs'),
      recipeMs: tim('recipeMs'),
      commitMs: tim('commitMs'),
      pushMs: tim('pushMs'),
      verdictPolls: quantiles(ag.map((r) => r.verdictPolls).filter((x) => x != null)),
      outcomes: ag.reduce((m, r) => ((m[r.outcome ?? 'none'] = (m[r.outcome ?? 'none'] ?? 0) + 1), m), {}),
    },
  };
}
