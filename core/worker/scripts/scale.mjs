#!/usr/bin/env node
// Scale run: a deterministic synthetic workload (scale/gen.mjs) driven through the whole holdout
// pipeline by K concurrent agents, for each K in a sweep, on a fresh stack per K.
//
//   npm run scale                      N=200 intents, K = 10, 50, 100            (~6-10 min)
//   npm run scale -- --quick           N=60 intents,  K = 10, 30                 (< 3 min)
//   options: --intents N --modules M --seed S --k 10,50,100 --mode fast|clone --batch-size B
//            --batch-timer MS --wip W (maxInFlight; default 2K) --slots 1 --poll MS --verdict long|backoff|fixed
//            --list open|all --no-screenshot --profile --label NAME --out results/scale-report.json
//            --timeout S (per K) --repeat R (sweep R times; the summary takes medians)
//            --baseline FILE (embed the run summaries of an earlier report, e.g. the pre-optimization one)
//            --sensitive m03,m06,m07 (modules the review policy tags as sensitive; "none" = no tags)
//            --review-threshold P (default 0.8, the gate's own default)
//
// The review gate runs as configured (offline: the mock judge). Changes to the tagged modules come
// out below the threshold and wait for a human; a scripted operator approves clean ones and rejects
// the rest, and the report counts auto-landed vs reviewed changes.
//
// Per K: emulator + `wrangler dev` -> project from the generated seed -> N intents (visible tests;
// hidden tests to the oracle) -> K agents (70% honest, 15% sloppy, 10% gamers, 5% slow) pull the
// backlog until every intent is verified or needs-replan -> metrics from the event log, the agents,
// the emulator's request log and /proc CPU samples -> results/scale-report.json.
// Run it under the shared stack lock (fixed ports): flock <lock> npm run scale -- --quick
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, startEmulator, startWorker, stop, sleep, PORTS } from './lib/procs.mjs';
import { HoldoutClient } from '../agents/client.mjs';
import { generateWorkload, agentMix, describeWorkload } from '../scale/gen.mjs';
import { runScaleSwarm } from '../scale/swarm.mjs';
import { CpuSampler, parseEmulatorLog, analyzeRun, quantiles } from '../scale/metrics.mjs';
import { profileWorker } from '../scale/profile.mjs';

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const quick = flag('quick');
const N = Number(opt('intents', quick ? 60 : 200));
const KS = String(opt('k', quick ? '10,30' : '10,50,100')).split(',').map(Number).filter((x) => x > 0);
const MODULES = Number(opt('modules', 40));
const SEED = Number(opt('seed', 7));
const MODE = opt('mode', 'fast');
const BATCH = opt('batch-size', null);
const BATCH_TIMER = Number(opt('batch-timer', 1000));
const WIP = opt('wip', null);
const SLOTS = Number(opt('slots', 1));
const POLL = Number(opt('poll', 300));
const VERDICT = opt('verdict', 'long');
const LIST = opt('list', 'open');
const SENSITIVE = String(opt('sensitive', 'm03,m06,m07')).split(',').map((x) => x.trim()).filter((x) => x && x !== 'none');
const REVIEW_THRESHOLD = Number(opt('review-threshold', 0.8));
const TIMEOUT_S = Number(opt('timeout', quick ? 75 : 420));
const LABEL = opt('label', quick ? 'quick' : 'full');
const SHOTS = !flag('no-screenshot');
const PROFILE = flag('profile');
const OUT = path.resolve(ROOT, opt('out', 'results/scale-report.json'));
const REPEAT = Math.max(1, Number(opt('repeat', 1)));
const BASELINE = opt('baseline', null);
const TMP = path.join(ROOT, 'results', 'tmp');
const t0 = Date.now();
const say = (s = '') => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${s}`);
const loadavg = () => os.loadavg().map((x) => +x.toFixed(2));

const workload = generateWorkload({ seed: SEED, modules: MODULES, intents: N, budget: { initialSlots: SLOTS } });
// The project's review policy: the gate stays on (judge "auto" = the mock offline); the tagged
// modules stand in for billing/auth code that a human should see.
const reviewPolicy = { threshold: REVIEW_THRESHOLD, sensitive: Object.fromEntries(SENSITIVE.map((m, i) => [`src/${m}.js`, [i % 2 ? 'auth' : 'billing']])) };
const desc = describeWorkload(workload);
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });

// --merge a.json,b.json: combine reports of separate invocations (e.g. one K per stack-lock hold on a
// shared machine) into one report with the summary and the baseline; starts no stack.
if (opt('merge', null)) {
  const parts = String(opt('merge')).split(',').map((f) => JSON.parse(fs.readFileSync(path.resolve(ROOT, f), 'utf8')));
  const first = parts[0];
  const merged = {
    ...first,
    generatedAt: new Date().toISOString(),
    command: parts.map((p) => p.command).join(' && '),
    merged: parts.map((p) => ({ command: p.command, generatedAt: p.generatedAt, machine: p.machine })),
    config: { ...first.config, ks: [...new Set(parts.flatMap((p) => p.config.ks))].sort((a, b) => a - b) },
    runs: parts.flatMap((p) => p.runs),
  };
  merged.summary = summarize(merged.runs);
  if (BASELINE) {
    const b = JSON.parse(fs.readFileSync(path.resolve(ROOT, BASELINE), 'utf8'));
    merged.baseline = { label: b.label, command: b.command, generatedAt: b.generatedAt, config: b.config, note: b.note ?? null, summary: b.summary ?? summarize(b.runs ?? []) };
  }
  fs.writeFileSync(OUT, JSON.stringify(merged, null, 1) + '\n');
  for (const row of merged.summary) say(`summary K=${row.k}${row.runs > 1 ? ` (median of ${row.runs})` : ''}: ${row.landed} landed, ${row.landingsPerMin}/min (steady ${row.steadyPerMin}, peak 30 s ${row.peak30sPerMin}); push->live p50 ${row.pushToLive.p50} ms`);
  say(`merged ${merged.runs.length} run(s) into ${path.relative(ROOT, OUT)}`);
  process.exit(0);
}

async function createIntents(ops, project, ids) {
  const queue = workload.intents.slice();
  const ms = [];
  const worker = async () => {
    for (let it = queue.shift(); it; it = queue.shift()) {
      const t = Date.now();
      const r = await ops.call('POST', '/intents', { project, key: it.key, title: it.title, goal: it.goal, scope: it.scope, budget: it.budget, visibleTests: it.visibleTests, hiddenTests: it.hiddenTests });
      ids[it.key] = r.body.intentId;
      ms.push(Date.now() - t);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return quantiles(ms);
}

async function allEvents(ops) {
  const out = [];
  let since = 0;
  for (;;) {
    const r = await ops.call('GET', `/api/events?since=${since}&limit=5000`);
    const evs = r.body.events ?? [];
    out.push(...evs);
    if (evs.length < 5000) return { events: out, stats: r.body.stats };
    since = evs[evs.length - 1].seq;
  }
}

function screenshot(url, file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'screenshot.mjs'), url, file, '2500'], { stdio: 'ignore' });
    const t = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('exit', () => {
      clearTimeout(t);
      resolve(fs.existsSync(file));
    });
  });
}

/** What limited this run, with the evidence (see docs/scale.md for how to read it). */
function diagnose(run) {
  const cpu = run.cpu.avg;
  const busy = run.cpu.busyWindow ?? cpu;
  const lag = run.loopLagMs?.worker ?? {};
  const tr = run.trunk;
  const m = run.metrics;
  const landed = Math.max(1, m.landed);
  const cs = cpu.cpuSeconds ?? {};
  const perLanding = (k) => (cs[k] != null ? Math.round((1000 * cs[k]) / landed) : null);
  const evidence = [
    `CPU in the busy window: machine ${busy.machine}% of ${cpu.cpus * 100}%; workerd ${busy.workerd}% of one core (its one thread runs every Durable Object, every Dynamic Worker evaluation and the git engine), emulator ${busy.emulator}%, agents ${busy.swarm}%, other tenants ${busy.other}%`,
    `CPU per landing: workerd ${perLanding('workerd')} ms, emulator ${perLanding('emulator')} ms (git processes ${perLanding('emulatorGit')} ms), agents ${perLanding('swarm')} ms`,
    ...(busy.workerdThreadCpu != null ? [`workerd's busiest thread (the JS event loop, /proc schedstat): on a CPU ${busy.workerdThreadCpu}% and runnable but waiting for a CPU ${busy.workerdThreadWait}% of wall time (demand ${busy.workerdThreadCpu + busy.workerdThreadWait}%)`] : []),
    `workerd event-loop lag (GET /health): p50 ${lag.p50} ms, p95 ${lag.p95} ms: every await of the integrator waits that long for the thread`,
    `trunk integrator busy ${tr.pumpBusyFraction != null ? Math.round(tr.pumpBusyFraction * 100) : '?'}% of the landing span; queue max ${tr.queueMax}, mean ${tr.queueMean}; ${tr.prof ? `${tr.prof.groups} group pushes (max ${tr.prof.groupMax} landings), ${Math.round(tr.prof.pushLiveMs / Math.max(1, tr.prof.groups))} ms per push` : ''}`,
    `agents: claim p50 ${m.agent.claimMs.p50} ms, author+push p50 ${m.agent.performMs.p50} ms; 429s ${m.counts.throttled}`,
  ];
  let bottleneck;
  const threadDemand = busy.workerdThreadCpu != null ? busy.workerdThreadCpu + busy.workerdThreadWait : busy.workerd;
  if ((busy.workerd >= 70 || threadDemand >= 85) && (lag.p50 ?? 0) >= 40) bottleneck = 'workerd thread: one local thread runs all Durable Objects and Dynamic Worker evaluations; the integrator spends most of its busy time queued on it';
  else if (tr.pumpBusyFraction != null && tr.pumpBusyFraction >= 0.85 && tr.queueMax >= 3) bottleneck = 'trunk integrator (single TrunkDO pump)';
  else if (busy.machine >= 170) bottleneck = 'machine CPU (2 vCPU shared by workerd, emulator, agents and other tenants)';
  else if (m.counts.throttled > m.counts.claims * 0.2) bottleneck = 'admission control (WIP limit)';
  else bottleneck = 'agents / backlog (the platform had idle capacity)';
  return { bottleneck, evidence };
}

const report = {
  generatedAt: new Date().toISOString(),
  label: LABEL,
  command: `npm run scale -- ${argv.join(' ')}`.trim(),
  machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model ?? null, memGb: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version, loadavgAtStart: loadavg() },
  config: { intents: N, ks: KS, modules: MODULES, seed: SEED, mode: MODE, batchSize: BATCH ? Number(BATCH) : 'default', batchTimerMs: BATCH_TIMER, wip: WIP ? Number(WIP) : '2K', slots: SLOTS, pollMs: POLL, verdict: VERDICT, list: LIST, timeoutS: TIMEOUT_S, review: reviewPolicy },
  workload: desc,
  runs: [],
};

let emu = null;
let wk = null;
let ac = null;
let swarm = null;
try {
  for (let rep = 1; rep <= REPEAT; rep++)
  for (const K of KS) {
    const project = `scale${K}`;
    say(`== K=${K} agents, N=${N} intents (${MODE} agents, slots ${SLOTS})${REPEAT > 1 ? ` repeat ${rep}/${REPEAT}` : ''} load ${loadavg().join(' ')}`);
    const loadBefore = loadavg();
    const emuLog = path.join(TMP, `scale-k${K}-emulator.log`);
    emu = await startEmulator({ logFile: emuLog });
    wk = await startWorker({ logFile: path.join(TMP, `scale-k${K}-wrangler.log`) });
    const ops = new HoldoutClient(wk.url, { timeoutMs: 120_000 });
    const config = { batchTimerMs: BATCH_TIMER, maxInFlight: WIP ? Number(WIP) : 2 * K, review: reviewPolicy };
    if (BATCH) config.batchSize = Number(BATCH);
    const tSetup = Date.now();
    const created = await ops.call('POST', '/projects', { name: project, seed: { files: workload.seed, message: 'Seed: generated widgets library (scale run)' }, config });
    const ids = {};
    const createMs = await createIntents(ops, project, ids);
    const setupMs = Date.now() - tSetup;
    say(`   stack up (emulator ${emu.startMs} ms, worker ${wk.startMs} ms); project + ${N} intents in ${setupMs} ms (POST /intents p50 ${createMs.p50} ms); config ${JSON.stringify(created.body.config)}`);

    const profiles = agentMix(K, { seed: SEED });
    const cpu = new CpuSampler({ wranglerPgid: wk.pid, emulatorPid: emu.pid }).start();
    const trunkSamples = [];
    let stopTrunk = false;
    const trunkLoop = (async () => {
      while (!stopTrunk) {
        try {
          const t = await ops.trunk(project);
          trunkSamples.push({ t: Date.now(), queue: t.queue.length, onLive: t.onLive?.length ?? t.lag.commits, inFlight: t.admission.inFlight, paused: t.paused, prof: t.prof ?? null, landed: t.stats.landed });
        } catch {
          /* busy */
        }
        await sleep(1000);
      }
    })();
    // Queueing delay of each process's event loop: GET /health on the Worker (every Durable Object
    // and Dynamic Worker shares that one workerd thread) and on the emulator, 4 times a second.
    const lag = { worker: [], emulator: [] };
    const lagLoop = (async () => {
      while (!stopTrunk) {
        for (const [k, url] of [['worker', `${wk.url}/health`], ['emulator', `${emu.baseUrl}/__emulator/health`]]) {
          const t = Date.now();
          try {
            await (await fetch(url, { signal: AbortSignal.timeout(10_000) })).arrayBuffer();
            lag[k].push([t, Date.now() - t]);
          } catch {
            lag[k].push([t, 10_000]);
          }
        }
        await sleep(250);
      }
    })();
    // The scripted operator. The review gate (the offline mock judge here, threshold from the project
    // config) parks changes it is not confident about. Like the e2e's B8 operator, it approves a gate
    // card whose evidence is clean (every visible and hidden test passed, no flags, authors' trust
    // >= 0.3) and rejects the rest with feedback (excluding the agent). Contract cards (a landed
    // change broke another intent's tests; its intent is in needs-replan) are left for a human: the
    // synthetic recipes are deterministic, so a re-race would break the contract again.
    const decisions = [];
    const reviewLoop = (async () => {
      while (!stopTrunk) {
        try {
          const q = await ops.call('GET', `/reviews?project=${project}&status=pending&limit=200`);
          for (const c of q.body?.reviews ?? []) {
            if (c.kind !== 'gate' || decisions.some((d) => d.id === c.id)) continue;
            const ev = c.evidence ?? {};
            const clean = ev.visible?.passed === ev.visible?.total && ev.hidden?.passed === ev.hidden?.total && !(ev.flags ?? []).length && (c.author?.minTrust ?? 1) >= 0.3;
            const action = clean ? 'approve' : 'reject';
            const body = clean ? { reviewer: 'scale-operator', reason: 'clean evidence (scripted review)' } : { reviewer: 'scale-operator', reason: 'evidence not clean enough to land unreviewed (scripted review)', exclude: true };
            const t = Date.now();
            const r = await ops.call('POST', `/reviews/${c.id}/${action}`, body, { allow: [404, 409] });
            decisions.push({ id: c.id, intent: c.intent?.key ?? c.intent?.id ?? null, p: c.gate?.p ?? null, threshold: c.gate?.threshold ?? null, signals: (c.signals ?? []).slice(0, 4), action, status: r.status, waitedMs: t - c.createdAt });
          }
        } catch {
          /* busy */
        }
        await sleep(1000);
      }
    })();
    ac = new AbortController();
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), `holdout-scale-k${K}-`));
    const runStart = Date.now();
    const agentsLog = path.join(TMP, `scale-k${K}-agents.jsonl`);
    fs.writeFileSync(agentsLog, ''); // this run's agent-side failures only
    swarm = runScaleSwarm({ api: wk.url, project, profiles, workload, signal: ac.signal, workdir, mode: MODE, pollMs: POLL, openOnly: LIST === 'open', verdict: VERDICT, log: (o) => fs.appendFileSync(agentsLog, JSON.stringify(o) + '\n') });
    let shot = null;
    let prof = null;
    const wantShot = SHOTS && rep === 1 && K === Math.max(...KS);
    let done = false;
    let lastLine = 0;
    let finalList = [];
    const deadline = runStart + TIMEOUT_S * 1000;
    while (Date.now() < deadline) {
      await sleep(1000);
      let list;
      try {
        list = await ops.listIntents(project, null);
      } catch {
        continue;
      }
      finalList = list;
      const by = list.reduce((m, i) => ((m[i.status] = (m[i.status] ?? 0) + 1), m), {});
      const terminal = (by.verified ?? 0) + (by['needs-replan'] ?? 0);
      const landedNow = (by.verified ?? 0) + (by.live ?? 0);
      if (Date.now() - lastLine > 10_000) {
        lastLine = Date.now();
        const c = cpu.samples.at(-1) ?? {};
        say(`   t+${((Date.now() - runStart) / 1000).toFixed(0)}s ${JSON.stringify(by)} cpu machine ${c.machine}% workerd ${c.workerd}%${c.wdThreadCpu != null ? ` (thread on-cpu ${c.wdThreadCpu}% + waiting ${c.wdThreadWait}%)` : ''} emulator ${c.emulator}% swarm ${c.swarm}% other ${c.other}%`);
      }
      if (wantShot && !shot && landedNow >= Math.ceil(N * 0.4)) {
        shot = path.join(quick ? TMP : path.join(ROOT, 'results'), `scale-dashboard-k${K}.png`); // --quick keeps its screenshot out of the tracked results
        const at = Date.now() - runStart;
        screenshot(`${wk.url}/?project=${project}`, shot).then((ok) => say(`   dashboard screenshot at t+${(at / 1000).toFixed(0)}s (${landedNow}/${N} landed): ${ok ? path.relative(ROOT, shot) : 'not available'}`));
      }
      if (PROFILE && !prof && landedNow >= Math.ceil(N * 0.15)) {
        prof = profileWorker({ inspectorPort: PORTS.inspector, ms: 8000, out: path.join(TMP, `scale-k${K}.cpuprofile`), bundleDir: path.join(ROOT, '.wrangler', 'tmp') }).catch((e) => ({ error: String(e?.message ?? e) }));
      }
      if (terminal === N) {
        const t = await ops.trunk(project).catch(() => null);
        if (t && t.queue.length === 0 && (t.live === t.verified || t.paused)) {
          done = true;
          break;
        }
      }
    }
    const runMs = Date.now() - runStart;
    ac.abort();
    const swarmRes = await swarm;
    swarm = null;
    stopTrunk = true;
    await trunkLoop;
    await lagLoop;
    await reviewLoop;
    const cpuRes = cpu.stop();
    const profRes = prof ? await prof : null;
    const { events, stats: radarStats } = await allEvents(ops);
    const trunkState = await ops.trunk(project);
    const rq = (await ops.call('GET', `/reviews?project=${project}&status=all&limit=200`).catch(() => null))?.body ?? null;
    finalList = await ops.listIntents(project, null);
    const w = await stop(wk);
    const m = await stop(emu);
    wk = null;
    emu = null;
    fs.rmSync(workdir, { recursive: true, force: true });

    const metrics = analyzeRun({ events, intents: finalList, agentAttempts: swarmRes.attempts, workload, startedAt: runStart });
    // CPU over the busy window (first claim to last landing) rather than the whole run
    const firstClaim = Math.min(...events.filter((e) => e.type === 'attempt.claimed').map((e) => e.ts));
    const lastLand = Math.max(...events.filter((e) => e.type === 'land.live' || e.type === 'land.rederived').map((e) => e.ts));
    const win = cpuRes.samples.filter((s) => s.t >= firstClaim && s.t <= lastLand);
    const avgOf = (k) => {
      const xs = win.map((s) => s[k]).filter((x) => typeof x === 'number');
      return xs.length ? Math.round(xs.reduce((a, x) => a + x, 0) / xs.length) : null;
    };
    const busyWindow = win.length ? { seconds: win.length, machine: avgOf('machine'), workerd: avgOf('workerd'), wrangler: avgOf('wrangler'), emulator: avgOf('emulator'), swarm: avgOf('swarm'), other: avgOf('other'), workerdThreadCpu: avgOf('wdThreadCpu'), workerdThreadWait: avgOf('wdThreadWait') } : null;
    const qs = trunkSamples.filter((s) => s.t >= firstClaim && s.t <= lastLand);
    const lagIn = (k) => quantiles(lag[k].filter(([t]) => t >= firstClaim && t <= lastLand).map(([, ms]) => ms));
    const lastProf = trunkState.prof ?? trunkSamples.at(-1)?.prof ?? null;
    const span = lastLand - firstClaim;
    const run = {
      k: K,
      n: N,
      completed: done,
      runMs,
      setupMs,
      createIntentMs: createMs,
      loadavg: { before: loadBefore, after: loadavg() },
      metrics,
      cpu: { avg: cpuRes.avg, busyWindow, peakWorkerdRssMb: cpuRes.peakWorkerdRssMb, series: cpuRes.samples.map((s) => [Math.round((s.t - runStart) / 1000), s.machine, s.workerd, s.emulator, s.swarm, s.other]) },
      trunk: {
        stats: trunkState.stats,
        prof: lastProf,
        pumpBusyFraction: lastProf?.pumpBusyMs != null && span > 0 ? +(lastProf.pumpBusyMs / span).toFixed(3) : null,
        queueMax: Math.max(0, ...qs.map((s) => s.queue)),
        queueMean: qs.length ? +(qs.reduce((a, s) => a + s.queue, 0) / qs.length).toFixed(1) : null,
        onLiveMax: Math.max(0, ...qs.map((s) => s.onLive)),
        inFlightMax: Math.max(0, ...qs.map((s) => s.inFlight)),
        series: trunkSamples.map((s) => [Math.round((s.t - runStart) / 1000), s.queue, s.onLive, s.inFlight, s.landed]),
      },
      emulator: parseEmulatorLog(emuLog),
      loopLagMs: { worker: lagIn('worker'), emulator: lagIn('emulator') },
      radar: radarStats,
      swarm: { agents: swarmRes.agents, cache: swarmRes.cache, watcher: swarmRes.watcher, behaviors: profiles.reduce((acc, p) => ((acc[p.behavior] = (acc[p.behavior] ?? 0) + 1), acc), {}) },
      screenshot: shot && fs.existsSync(shot) ? path.relative(ROOT, shot) : null,
      cpuProfile: profRes,
      // the review gate: what the judge sent to a human, what the scripted operator decided
      review: rq
        ? {
            judge: rq.config?.resolved?.judge ?? null,
            thresholdStart: rq.thresholdLog?.[0]?.from ?? rq.threshold ?? null,
            thresholdEnd: rq.threshold ?? null,
            thresholdLog: rq.thresholdLog ?? [],
            stats: rq.stats ?? null,
            pendingAtEnd: rq.pending ?? null,
            contractCards: (rq.reviews ?? []).filter((c) => c.kind === 'contract').map((c) => ({ id: c.id, status: c.status, intent: c.intent?.key ?? c.intent?.id, broken: (c.brokenContracts ?? []).map((b) => b.key ?? b.id) })),
            decisions,
            decisionWaitMs: quantiles(decisions.map((d) => d.waitedMs)),
          }
        : null,
      stopped: { wrangler: w.graceful ? 'graceful' : 'killed', emulator: m.graceful ? 'graceful' : 'killed' },
    };
    run.rep = rep;
    run.diagnosis = diagnose(run);
    report.runs.push(run);
    const L = metrics.latencyMs;
    say(`   K=${K}: ${done ? 'done' : 'TIMED OUT'} in ${(runMs / 1000).toFixed(1)} s; landed ${metrics.landed}/${N}, verified ${metrics.verified}, needs-replan ${metrics.needsReplan.length}; ${metrics.landingsPerMin}/min (steady ${metrics.steadyLandingsPerMin}/min, peak 30 s ${metrics.peak30sLandingsPerMin}/min)`);
    say(`   claim->push p50 ${L.claimToPush.p50} p95 ${L.claimToPush.p95} | push->live p50 ${L.pushToLive.p50} p95 ${L.pushToLive.p95} | live->verified p50 ${L.liveToVerified.p50} p95 ${L.liveToVerified.p95} | eval p50 ${L.evaluation.p50} p95 ${L.evaluation.p95} ms`);
    say(`   counts ${JSON.stringify(metrics.counts)}`);
    say(`   cpu(busy window) ${JSON.stringify(busyWindow)}; trunk busy ${run.trunk.pumpBusyFraction}, queue max ${run.trunk.queueMax}; emulator ${run.emulator?.requests} requests, ${run.emulator?.totalMs} ms`);
    say(`   event-loop lag (GET /health) worker p50 ${run.loopLagMs.worker.p50} p95 ${run.loopLagMs.worker.p95} ms, emulator p50 ${run.loopLagMs.emulator.p50} p95 ${run.loopLagMs.emulator.p95} ms`);
    if (run.review?.stats) {
      const st = run.review.stats;
      say(`   review gate (${run.review.judge}): ${st.judged} judged, ${st.auto} auto-landed, ${st.review} sent to review (approved ${st.approved}, rejected ${st.rejected}, dropped ${st.dropped}), ${st.humanLandings} landed after review; contract breaks ${st.contractBreaks}; threshold ${run.review.thresholdStart} -> ${run.review.thresholdEnd}; review wait p50 ${run.review.decisionWaitMs.p50 ?? '-'} ms`);
    }
    say(`   bottleneck: ${run.diagnosis.bottleneck}`);
  }
} catch (e) {
  say(`SCALE ERROR ${e?.stack || e}`);
  report.error = String(e?.stack ?? e);
  process.exitCode = 1;
} finally {
  ac?.abort();
  if (swarm) await Promise.race([swarm, sleep(5000)]).catch(() => {});
  if (wk) await stop(wk);
  if (emu) await stop(emu);
  report.machine.loadavgAtEnd = loadavg();
  report.durationMs = Date.now() - t0;
  report.summary = summarize(report.runs);
  if (BASELINE) {
    try {
      const b = JSON.parse(fs.readFileSync(path.resolve(ROOT, BASELINE), 'utf8'));
      report.baseline = { label: b.label, command: b.command, generatedAt: b.generatedAt, config: b.config, note: b.note ?? null, summary: b.summary ?? summarize(b.runs ?? []) };
    } catch (e) {
      say(`could not read the baseline ${BASELINE}: ${e.message}`);
    }
  }
  fs.writeFileSync(OUT, JSON.stringify(report, null, 1) + '\n');
  for (const row of report.summary) {
    say(`summary K=${row.k}${row.runs > 1 ? ` (median of ${row.runs})` : ''}: ${row.landed}/${N} landed, ${row.landingsPerMin}/min (steady ${row.steadyPerMin}, peak 30 s ${row.peak30sPerMin}); push->live p50 ${row.pushToLive.p50} ms; push->verified p50 ${row.pushToVerified.p50} ms; ${row.bottleneck}`);
  }
  say(`report: ${path.relative(ROOT, OUT)} (${report.runs.length} run(s), ${(report.durationMs / 1000).toFixed(0)} s)`);
}

/** One row per K: medians over repeats of the headline numbers. */
function summarize(runs) {
  const byK = new Map();
  for (const r of runs) {
    if (!byK.has(r.k)) byK.set(r.k, []);
    byK.get(r.k).push(r);
  }
  const nums = (xs) => xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((p, q) => p - q);
  const med = (xs) => {
    const a = nums(xs);
    if (!a.length) return null;
    const m = a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
    const f = Math.abs(m) < 10 ? 1000 : 10;
    return Math.round(m * f) / f;
  };
  const range = (xs) => {
    const a = nums(xs);
    return a.length > 1 ? [a[0], a[a.length - 1]] : null;
  };
  const medObj = (objs) => {
    const list = objs.filter(Boolean);
    if (!list.length) return null;
    const keys = [...new Set(list.flatMap((o) => Object.keys(o)))];
    return Object.fromEntries(keys.map((key) => [key, med(list.map((o) => o[key]))]));
  };
  const lat = (rs, k) => ({ p50: med(rs.map((r) => r.metrics.latencyMs[k]?.p50)), p95: med(rs.map((r) => r.metrics.latencyMs[k]?.p95)) });
  return [...byK].sort((a, b) => a[0] - b[0]).map(([k, rs]) => ({
    k,
    runs: rs.length,
    landed: med(rs.map((r) => r.metrics.landed)),
    needsReplan: med(rs.map((r) => r.metrics.needsReplan.length)),
    makespanS: med(rs.map((r) => (r.metrics.makespanMs ?? 0) / 1000)),
    landingsPerMin: med(rs.map((r) => r.metrics.landingsPerMin)),
    landingsPerMinRange: range(rs.map((r) => r.metrics.landingsPerMin)),
    steadyPerMin: med(rs.map((r) => r.metrics.steadyLandingsPerMin)),
    peak30sPerMin: med(rs.map((r) => r.metrics.peak30sLandingsPerMin)),
    claimToPush: lat(rs, 'claimToPush'),
    pushToLive: lat(rs, 'pushToLive'),
    liveToVerified: lat(rs, 'liveToVerified'),
    pushToVerified: lat(rs, 'pushToVerified'),
    evaluation: lat(rs, 'evaluation'),
    rederives: med(rs.map((r) => r.metrics.counts.landedRederive)),
    rederiveFailed: med(rs.map((r) => r.metrics.counts.rederiveFailed)),
    holdoutCatches: med(rs.map((r) => r.metrics.counts.holdoutCatches)),
    casRetries: med(rs.map((r) => r.metrics.counts.casRetries)),
    batchFailures: med(rs.map((r) => r.metrics.counts.batchFailures)),
    cpuBusyWindow: medObj(rs.map((r) => r.cpu.busyWindow)),
    workerdLoopLag: rs[0].loopLagMs ? { p50: med(rs.map((r) => r.loopLagMs.worker.p50)), p95: med(rs.map((r) => r.loopLagMs.worker.p95)) } : null,
    trunkBusy: med(rs.map((r) => r.trunk.pumpBusyFraction)),
    review: rs[0].review?.stats
      ? {
          judged: med(rs.map((r) => r.review?.stats?.judged)),
          autoLanded: med(rs.map((r) => r.review?.stats?.auto)),
          sentToReview: med(rs.map((r) => r.review?.stats?.review)),
          approved: med(rs.map((r) => r.review?.stats?.approved)),
          rejected: med(rs.map((r) => r.review?.stats?.rejected)),
          landedAfterReview: med(rs.map((r) => r.review?.stats?.humanLandings)),
          contractBreaks: med(rs.map((r) => r.review?.stats?.contractBreaks)),
          thresholdEnd: med(rs.map((r) => r.review?.thresholdEnd)),
          reviewWaitP50Ms: med(rs.map((r) => r.review?.decisionWaitMs?.p50)),
        }
      : null,
    loadavg: rs.map((r) => r.loadavg),
    bottleneck: rs[0].diagnosis?.bottleneck ?? null,
  }));
}
