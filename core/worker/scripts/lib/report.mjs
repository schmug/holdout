// Timing report from the RadarDO event log: time-to-live / time-to-verified per intent, evaluation,
// re-derive and bisection latency, revoke -> clean verified, and push-event latency.

export function stats(xs) {
  const a = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return { n: 0, p50: null, p95: null, min: null, max: null, mean: null };
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  return { n: a.length, p50: q(0.5), p95: q(0.95), min: a[0], max: a[a.length - 1], mean: Math.round(a.reduce((s, x) => s + x, 0) / a.length) };
}

export function buildTimings(events, { intents = [] } = {}) {
  const byIntent = new Map();
  const get = (id) => {
    if (!byIntent.has(id)) byIntent.set(id, { intentId: id, created: null, firstClaim: null, won: null, firstWon: null, live: null, verified: null, firstLive: null, firstVerified: null, rounds: 1, attempts: 0, rejected: 0, rederived: false, key: null, title: null });
    return byIntent.get(id);
  };
  for (const i of intents) Object.assign(get(i.id), { key: i.key, title: i.title });
  const evalMs = [], rederiveMs = [], bisectMs = [], revokeMs = [], latency = [], stage1Ms = [], verifyLag = [];
  const forkMs = [], forkReadyMs = [], receiptMs = [], verifyMs = [], evalTotalMs = [], winToLandMs = [];
  const pushVia = {};
  let forkPolls = 0;
  for (const e of events) {
    const d = e.data || {};
    const it = d.intentId ? get(d.intentId) : null;
    if (it && d.title && !it.title) it.title = d.title;
    if (it && d.intentKey && !it.key) it.key = d.intentKey;
    switch (e.type) {
      case 'intent.created': it.created = e.ts; break;
      case 'attempt.claimed':
        it.attempts++; it.firstClaim ??= e.ts;
        if (d.forkMs != null) forkMs.push(d.forkMs);
        if (d.forkReadyMs != null) forkReadyMs.push(d.forkReadyMs);
        forkPolls += d.forkPolls ?? 0;
        break;
      case 'attempt.pushed':
        if (d.eventLatencyMs != null) latency.push(d.eventLatencyMs);
        if (d.receiptLatencyMs != null) receiptMs.push(d.receiptLatencyMs);
        if (d.verifyMs != null) verifyMs.push(d.verifyMs);
        pushVia[d.via ?? 'webhook'] = (pushVia[d.via ?? 'webhook'] ?? 0) + 1;
        break;
      case 'attempt.evaluated': if (d.evalMs != null) evalMs.push(d.evalMs); if (d.totalMs != null) evalTotalMs.push(d.totalMs); break;
      case 'attempt.rejected': it.rejected++; break;
      case 'intent.won': it.won = e.ts; it.firstWon ??= e.ts; break;
      case 'intent.reopened': it.rounds = d.round ?? it.rounds + 1; it.live = null; it.verified = null; break;
      case 'land.live': it.live = e.ts; it.verified = null; it.firstLive ??= e.ts; if (d.stage1Ms != null) stage1Ms.push(d.stage1Ms); if (d.msFromWin != null) winToLandMs.push(d.msFromWin); break;
      case 'land.rederived': it.live = e.ts; it.verified = null; it.firstLive ??= e.ts; it.rederived = true; if (d.rederiveMs != null) rederiveMs.push(d.rederiveMs); if (d.stage1Ms != null) stage1Ms.push(d.stage1Ms); break;
      case 'verified.advanced':
        for (const id of d.intents || []) {
          const x = get(id);
          if (x.live && !x.verified) x.verified = e.ts;
          if (x.firstLive && !x.firstVerified) x.firstVerified = e.ts;
        }
        if (d.lagMs != null) verifyLag.push(d.lagMs);
        break;
      case 'bisect.culprit': if (d.ms != null) bisectMs.push(d.ms); break;
      case 'revoke.clean': if (d.msToCleanVerified != null) revokeMs.push(d.msToCleanVerified); break;
    }
  }
  // First landing = the speed of the pipeline; final = after evictions, re-races and revocations.
  const perIntent = [...byIntent.values()].map((x) => ({
    ...x,
    timeToLiveMs: x.firstLive && x.created ? x.firstLive - x.created : null,
    timeToVerifiedMs: x.firstVerified && x.created ? x.firstVerified - x.created : null,
    winToLiveMs: x.firstLive && x.firstWon ? x.firstLive - x.firstWon : null,
    liveToVerifiedMs: x.firstVerified && x.firstLive ? x.firstVerified - x.firstLive : null,
    finalLiveMs: x.live && x.created ? x.live - x.created : null,
    finalVerifiedMs: x.verified && x.created ? x.verified - x.created : null,
  }));
  return {
    perIntent,
    evalMs: stats(evalMs),
    stage1Ms: stats(stage1Ms),
    rederiveMs: stats(rederiveMs),
    bisectMs: stats(bisectMs),
    revokeToCleanVerifiedMs: stats(revokeMs),
    eventLatencyMs: stats(latency),
    verifiedLagMs: stats(verifyLag),
    timeToLiveMs: stats(perIntent.map((x) => x.timeToLiveMs)),
    timeToVerifiedMs: stats(perIntent.map((x) => x.timeToVerifiedMs)),
    // claim -> fork usable (real forks are asynchronous), push -> verified receipt, evaluation incl. fetch, win -> live
    forkMs: stats(forkMs),
    forkReadyMs: stats(forkReadyMs),
    forkInProgressAnswers: forkPolls,
    receiptLatencyMs: stats(receiptMs),
    receiptVerifyMs: stats(verifyMs),
    evalTotalMs: stats(evalTotalMs),
    winToLiveMs: stats(winToLandMs),
    pushVia,
  };
}

const pad = (s, n) => String(s ?? '—').padEnd(n);
const ms = (v) => (v == null ? '—' : v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);

export function formatTimings(t) {
  const lines = [];
  lines.push('per intent (first landing)          rounds attempts  to live    to verified  win->live  live->verified  final verified');
  for (const x of t.perIntent) {
    const final = x.finalVerifiedMs !== x.timeToVerifiedMs ? ms(x.finalVerifiedMs) : '';
    lines.push(`  ${pad((x.key ?? x.intentId) + (x.rederived ? ' (re-derived)' : ''), 33)} ${pad(x.rounds, 6)} ${pad(x.attempts, 9)} ${pad(ms(x.timeToLiveMs), 10)} ${pad(ms(x.timeToVerifiedMs), 12)} ${pad(ms(x.winToLiveMs), 10)} ${pad(ms(x.liveToVerifiedMs), 15)} ${final}`);
  }
  const row = (name, s) => `  ${pad(name, 28)} n=${pad(s.n, 4)} p50 ${pad(ms(s.p50), 9)} p95 ${pad(ms(s.p95), 9)} max ${ms(s.max)}`;
  lines.push('');
  lines.push('latency');
  lines.push(row('evaluation (Dynamic Worker)', t.evalMs));
  lines.push(row('stage 1 (merge+checks+push)', t.stage1Ms));
  lines.push(row('re-derive (recipe replay)', t.rederiveMs));
  lines.push(row('bisection', t.bisectMs));
  lines.push(row('revoke -> clean verified', t.revokeToCleanVerifiedMs));
  lines.push(row('push event latency', t.eventLatencyMs));
  lines.push(row('verified lag (batch)', t.verifiedLagMs));
  lines.push(row('time to live (from intent)', t.timeToLiveMs));
  lines.push(row('time to verified', t.timeToVerifiedMs));
  if (t.forkReadyMs?.n) lines.push(row('fork usable (claim)', t.forkReadyMs));
  if (t.receiptLatencyMs?.n) lines.push(row('push -> verified receipt', t.receiptLatencyMs));
  if (t.receiptVerifyMs?.n) lines.push(row('receipt check (ls-refs)', t.receiptVerifyMs));
  if (t.evalTotalMs?.n) lines.push(row('evaluation incl. fetch', t.evalTotalMs));
  if (t.winToLiveMs?.n) lines.push(row('win -> live', t.winToLiveMs));
  if (t.pushVia && Object.keys(t.pushVia).length) lines.push(`  pushes seen via: ${Object.entries(t.pushVia).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return lines.join('\n');
}
