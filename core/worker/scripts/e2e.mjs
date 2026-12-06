#!/usr/bin/env node
// End-to-end run of the core loop on the scenario package (../scenario):
//
//   emulator + holdout Worker -> project from scenario/seed -> beats B1, B6, B3, B2, B4, B5(+LLM), B7:
//   each beat creates its intents and the scripted swarm (agents.json) races them; B5 revokes
//   model:evil-1 once mallory's commits are verified -> assertions (expected.json + provenance,
//   redaction, 401/403, verified monotonic, why, no tokens in logs) -> timing report ->
//   results/e2e-report.json + results/e2e-transcript.txt -> everything stopped.
//
//   npm run e2e        (= python3 scripts/reap.py node scripts/e2e.mjs)   [--keep] [--no-screenshot]
//   npm run e2e -- --events=receipts   no Artifacts events at all: pushes reach the Worker as agent
//                      receipts (verified with ls-refs) and through the fallback poll
//   --external <url>   run against a Worker that is already up (scripts/real.mjs: real Artifacts);
//                      with --project-prefix <p>, --deadline-scale N, --timeout-scale N
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync, spawn as spawnAsync } from 'node:child_process';
import { ROOT, startEmulator, startWorker, stop, sleep, readLog } from './lib/procs.mjs';
import { cloneTrunk, auditTrunk } from './lib/gitcheck.mjs';
import { buildTimings, formatTimings } from './lib/report.mjs';
import { loadScenario, profilesFrom, beatGroups } from '../agents/roster.mjs';
import { runSwarm } from '../agents/swarm.mjs';
import { HoldoutClient } from '../agents/client.mjs';
import { lsRemoteRefs, performLocal, tryPush } from '../agents/perform-local.mjs';
import { runAdversarial } from './lib/adversarial.mjs';

const argv = (name, dflt) => {
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const EVENTS = argv('events', 'webhook'); // webhook (emulator events -> /events) | receipts (no events: receipts + poll)
if (!['webhook', 'receipts'].includes(EVENTS)) throw new Error(`--events must be webhook or receipts, not ${EVENTS}`);
const EXTERNAL = argv('external', null); // a Worker that is already running (scripts/real.mjs)
const PREFIX = argv('project-prefix', '');
const DEADLINE_SCALE = Number(argv('deadline-scale', '1'));
const TIMEOUT_SCALE = Number(argv('timeout-scale', '1'));
const REVOCATION_WAIT_MS = Number(argv('revocation-wait', EXTERNAL ? '20000' : '0'));
const POLL_MS = Number(argv('poll-ms', '2000')); // fallback poll interval in receipts mode (emulator stack)
const REPORT = argv('report-name', EVENTS === 'receipts' && !EXTERNAL ? 'e2e-receipts' : 'e2e');
const RESULTS = argv('results', null) ? path.resolve(argv('results')) : process.env.HOLDOUT_RESULTS_DIR ? path.resolve(process.env.HOLDOUT_RESULTS_DIR) : path.join(ROOT, 'results'); // npm run record writes to results/video/run so the canonical e2e results stay put
const SCENARIO = path.resolve(ROOT, '..', 'scenario');
const PROJECT = PREFIX ? `${PREFIX}-shop` : 'shop';
const CRL_PROJECT = PREFIX ? `${PREFIX}-crl` : 'crlprobe';
const RCPT_PROJECT = PREFIX ? `${PREFIX}-rcpt` : 'rcptprobe';
const keep = process.argv.includes('--keep');
const FEEDBACK = REPORT === 'e2e' ? 'agent-feedback.jsonl' : `${REPORT}-agent-feedback.jsonl`; // one file per report
if (EXTERNAL) {
  // Driven by scripts/real.mjs: if that process dies (even by SIGKILL), stop instead of running on
  // against a Worker its watchdog is cleaning up and stopping.
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) {
      console.log('parent process is gone: stopping');
      process.exit(3);
    }
  }, 1000).unref();
}
const pace = Number(argv('pace', '300')); // ms between acts (npm run demo uses a slower pace for screen recordings)
const batchTimerMs = Number(argv('batch-timer', '2000')); // stage-2 batch timer (DESIGN.md: 2 s in the demo)
const shots = !process.argv.includes('--no-screenshot');
// hardening (docs/hardening.md): the adversarial act runs after the demo acts on its own project;
// skipped for the paced demo/recording, and against an external stack (real Artifacts: its fault
// hooks are off with a real binding, and its repos are not in the op budget of npm run demo:real)
const adversarial = !process.argv.includes('--no-adversarial') && pace <= 300 && !EXTERNAL;
const startDelay = Number(argv('start-delay', '0')); // ms to wait after the project exists, before act 1 (lets a screen recorder attach)
const t0 = Date.now();
const transcript = [];
const checks = [];
const say = (s = '') => {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${s}`;
  console.log(line);
  transcript.push(line);
};
const check = (name, pass, evidence = '') => {
  checks.push({ name, pass: !!pass, evidence: String(evidence).slice(0, 400) });
  say(`  [${pass ? 'PASS' : 'FAIL'}] ${name}${evidence ? ` - ${String(evidence).slice(0, 300)}` : ''}`);
};

async function waitUntil(fn, { timeoutMs = 30_000, intervalMs = 200, what = 'condition' } = {}) {
  timeoutMs *= TIMEOUT_SCALE;
  if (EXTERNAL) intervalMs = Math.max(intervalMs, 1000); // fewer polls against a real-Artifacts stack
  const end = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() > end) {
      say(`  (timed out after ${timeoutMs} ms waiting for ${what})`);
      return null;
    }
    await sleep(intervalMs);
  }
}

let emu, wk;
const ac = new AbortController();
const pendingShots = [];
function screenshot(name) {
  if (!shots || !wk) return null;
  const child = spawnAsync(process.execPath, [path.join(ROOT, 'scripts', 'screenshot.mjs'), `${wk.url}/?project=${PROJECT}`, path.join(RESULTS, name), '1200'], { stdio: 'ignore' });
  const done = new Promise((r) => child.on('exit', r));
  pendingShots.push(done);
  return done;
}

let swarmDone = null;
// where the adversarial act started: the operation baseline of npm run demo:real covers the demo acts only
let opsMark = null;
const report = { startedAt: new Date().toISOString(), project: PROJECT, events: EVENTS, external: !!EXTERNAL, checks, beats: [] };

try {
  fs.mkdirSync(RESULTS, { recursive: true });
  for (const f of [FEEDBACK]) fs.rmSync(path.join(RESULTS, f), { force: true });
  const sc = await loadScenario(SCENARIO);
  say(`scenario: ${Object.keys(sc.seed).length} seed files, ${Object.keys(sc.intents).length} intents, ${sc.roster.agents.length} agents`);
  // review by exception: the project's review policy and the operator the e2e plays in B8
  const reviewSpec = fs.existsSync(path.join(SCENARIO, 'review.json')) ? JSON.parse(fs.readFileSync(path.join(SCENARIO, 'review.json'), 'utf8')) : null;

  if (EXTERNAL) {
    wk = { url: EXTERNAL.replace(/\/+$/, ''), external: true };
    const h = await (await fetch(`${wk.url}/health`)).json();
    say(`external stack: worker ${wk.url} (mode ${h.mode}, namespace ${h.namespace}, repo prefix ${h.repoPrefix}, poll ${h.pushPollMs} ms)`);
    report.health = h;
  } else {
    // receipts mode: the emulator sends no events at all; the Worker learns of pushes from agent
    // receipts (verified with ls-refs) and from its fallback poll
    emu = await startEmulator({ logFile: path.join(RESULTS, `${REPORT}-emulator.log`), webhook: EVENTS === 'webhook' ? undefined : null });
    wk = await startWorker({ logFile: path.join(RESULTS, `${REPORT}-wrangler.log`), vars: { AUDIT_TOKENS: '1', ...(EVENTS === 'receipts' ? { PUSH_POLL_MS: String(POLL_MS) } : {}) } });
    say(`stack up: emulator ${emu.baseUrl} (${emu.startMs} ms, events ${EVENTS === 'webhook' ? 'on' : 'OFF'}), worker ${wk.url} (${wk.startMs} ms)`);
  }
  const gitSource = { api: wk.url };
  const ops = new HoldoutClient(wk.url, { timeoutMs: EXTERNAL ? 180_000 : 30_000 }); // real Artifacts: project creation is several remote calls
  const caption = (beat, text) => ops.call('POST', '/api/caption', { project: PROJECT, beat, text }).catch(() => {});

  const policy = sc.expected.policy ?? {};
  const created = await ops.call('POST', '/projects', {
    name: PROJECT,
    seed: { files: sc.seed, message: 'Seed: Paper Crane Supply storefront' },
    config: { batchSize: policy.batchSize ?? 3, batchTimerMs, maxInFlight: policy.maxInFlight ?? 8, ...(reviewSpec?.config ? { review: reviewSpec.config } : {}) },
  });
  say(`project ${PROJECT}: live=verified=${created.body.live.slice(0, 10)} config=${JSON.stringify({ ...created.body.config, review: undefined })}`);
  if (created.body.config.review) say(`review gate: judge ${created.body.config.review.judge} -> ${created.body.config.review.resolved.judge}, threshold ${created.body.config.review.threshold}, sensitive ${Object.keys(created.body.config.review.sensitive).join(', ')}`);

  // the scripted swarm runs for the whole demo; intents appear beat by beat
  const swarmLog = [];
  const profiles = profilesFrom(sc);
  swarmDone = runSwarm({
    api: wk.url,
    project: PROJECT,
    profiles,
    receipts: true,
    signal: ac.signal,
    feedbackFile: path.join(RESULTS, FEEDBACK),
    write: (s) => {
      swarmLog.push(s);
      transcript.push(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] agent ${s.trimEnd()}`);
    },
  });

  const ids = {};
  const intentByKey = async (key) => (await ops.listIntents(PROJECT, null)).find((i) => i.key === key);
  const scoreboard = (key) => ops.intent(ids[key]);
  const events = async (type) => (await ops.call('GET', `/api/events?project=${PROJECT}${type ? `&type=${type}` : ''}&limit=5000`)).body.events;
  const exp = sc.expected.intents;
  // phase "live": good enough to start the next beat (beats pipeline: verified lags live);
  // phase "final": the expected end state (verified or needs-replan).
  let revokedAt = null;
  const settled = async (key, phase = 'final') => {
    const e = exp[key] ?? {};
    const i = await intentByKey(key);
    if (!i) return false;
    const landed = phase === 'live' ? ['live', 'verified'].includes(i.status) : i.status === 'verified';
    if (e.outcome === 'needs-replan') return i.status === 'needs-replan';
    if (e.outcome === 'evicted-then-landed' || e.outcome === 're-raced' || e.outcome === 'revoked-then-rederived' || e.outcome === 'rejected-then-reraced') return landed && (i.round ?? 1) >= 2;
    if (e.rederivedOnRevoke && revokedAt) {
      const rd = (await events('land.rederived')).some((x) => x.data.intentId === ids[key] && x.ts >= revokedAt);
      return rd && landed;
    }
    return landed || i.status === 'needs-replan';
  };

  // Acts in the order of core/scenario/README.md "Expected order of events": the revocation is the finale
  // (B8 confidence-gated review and B9 intent contracts run just before it).
  const ACTS = [['B1', 'B6'], ['B2', 'B3'], ['B4'], ['B7'], ['B8'], ['B9'], ['B5', 'LLM']];
  const groups = beatGroups(sc);
  const acts = [];
  for (const beats of ACTS) {
    const intents = groups.filter((g) => beats.includes(g.beat)).flatMap((g) => g.intents);
    if (intents.length) acts.push({ beat: beats.join('+'), beats, intents });
  }
  for (const g of groups) if (!ACTS.flat().includes(g.beat)) acts.push({ beat: g.beat, beats: [g.beat], intents: g.intents });

  const BEAT_TEXT = {
    B1: 'Hidden holdouts: three agents race; the overfit attempt aces every visible test and is caught by tests it never saw',
    B6: 'Budget-adaptive racing: one slot; the first claimer fails the holdouts, the budget widens, a trusted agent wins',
    B3: 'Re-derive with symbol tracking: a clean merge after a rename is red; the recipe is replayed and follows the rename',
    B2: 'Textual conflict, no human merge: the second coupon recipe is replayed on the extended object',
    B4: 'Two-speed trunk: green on scoped checks, red in the batch; bisected out of live, re-raced with v2',
    B5: 'A CRL for code: mallory (model:evil-1) lands a hidden sink; revoke traces, reverts and re-derives',
    B7: 'A real disagreement: two agents set the same constant to different values; surfaced as needs-replan',
    B8: 'Review by exception: a decision judge lands confident changes; a sensitive path and a low-trust author wait for a human',
    B9: "Intents are contracts: a change that breaks an earlier intent's tests is evicted unless it declares supersedes",
    'B1+B6': 'Race and holdouts: the overfit attempt aces every visible test and is caught by tests it never saw; a one-slot race widens its budget',
    'B2+B3': 'Re-derive, never hand-merge: a textual conflict and a rename are resolved by replaying recipes on the new live',
    'B5+LLM': 'A CRL for code: model:evil-1 lands hidden sinks that pass every test. Revoke it.',
  };

  // ------------------------------------------------------------------------------------------
  // Issues (docs/issues.md): LedgerDO only. Two scenario intents are filed through issues below
  // (PROMOTE): one promoted automatically (operator files it with tests), one by POST /promote.
  const PROMOTE = { 'int-loyalty': 'auto', 'int-coupon-welcome': 'manual' };
  const issueOf = {};
  const mcpCall = async (name, args, agentId) => (await new HoldoutClient(wk.url, agentId ? { agentId } : {}).call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).body.result;
  say('== issues: create, list, claim race, comment, close, export round-trip (zero Artifacts ops)');
  {
    // two meters: the Worker's own (binding calls + git requests) and the requests the emulator served
    const emuServed = async () => {
      if (!emu) return null;
      await sleep(300); // the emulator's log is written by a child process
      return countEmulatorOps(fs.readFileSync(path.join(RESULTS, `${REPORT}-emulator.log`), 'utf8')).total;
    };
    const opsBefore = (await ops.call('GET', '/api/ops')).body.total;
    const emuBefore = await emuServed();
    const filed = await ops.call('POST', '/issues', {
      project: PROJECT, title: 'Checkout total drifts by a cent', labels: ['bug', 'area:cart'],
      task: 'Make cart totals round half-even.', pointers: ['src/cart.js:1'], constraints: ['no new dependencies'],
      acceptance: ['totals match the price list'], outOfScope: ['currency formatting'],
    });
    const iss = filed.body.issue;
    const byAgent = (await mcpCall('create_issue', { project: PROJECT, title: 'Docs: explain coupons', body: 'Coupons are undocumented.', labels: ['docs'], agentId: 'agent:alice' })).structuredContent.issue;
    check('issues: operator (REST) and agent (MCP) file issues; the body keeps the prompt shape', filed.status === 201 && iss.status === 'open' && /## Task[\s\S]*## Pointers\n- src\/cart\.js:1[\s\S]*## Out of scope/.test(iss.body) && byAgent?.createdBy === 'agent:alice', `${iss.id} by ${iss.createdBy}, ${byAgent?.id} by ${byAgent?.createdBy}`);
    const open = (await ops.call('GET', `/issues?project=${PROJECT}&status=open`)).body.issues.map((i) => i.id);
    const bugs = (await mcpCall('list_issues', { project: PROJECT, label: 'bug' })).structuredContent.issues.map((i) => i.id);
    check('issues: list filters by status and label', open.includes(iss.id) && open.includes(byAgent.id) && bugs.length === 1 && bugs[0] === iss.id, `open ${open.join(',')}; label bug ${bugs.join(',')}`);
    const racers = ['agent:alice', 'agent:bob', 'agent:carol', 'agent:dave', 'agent:erin', 'agent:frank'];
    const race = await Promise.all(racers.map((a) => new HoldoutClient(wk.url, { agentId: a }).call('POST', `/issues/${iss.id}/claim`, {}, { allow: [409] })));
    const winners = race.filter((r) => r.status === 200);
    const losers = race.filter((r) => r.status === 409);
    const holder = winners[0]?.body.issue.claimedBy;
    check('issues: concurrent claims produce exactly one winner; every loser gets 409', winners.length === 1 && losers.length === racers.length - 1 && losers.every((r) => r.body.issue?.claimedBy === holder), `${racers.length} claims -> ${race.map((r) => r.status).join(' ')}; holder ${holder}`);
    const mcpLoser = await mcpCall('claim_issue', { issueId: iss.id, agentId: racers.find((a) => a !== holder) });
    check('issues: MCP claim_issue on a held issue is an error (409)', mcpLoser.isError === true && mcpLoser.structuredContent.status === undefined && /claimed by/.test(mcpLoser.structuredContent.error), JSON.stringify(mcpLoser.structuredContent).slice(0, 160));
    const hc = new HoldoutClient(wk.url, { agentId: holder });
    await hc.call('POST', `/issues/${iss.id}/comment`, { body: 'Rounding happens per line; moving it to the total.' });
    const notMine = await new HoldoutClient(wk.url, { agentId: 'agent:mallory' }).call('POST', `/issues/${iss.id}/close`, { reason: 'mine' }, { allow: [403] });
    const closed = await hc.call('POST', `/issues/${iss.id}/close`, { reason: 'fixed: totals round half-even', commit: created.body.live });
    const got = (await mcpCall('get_issue', { issueId: iss.id })).structuredContent;
    check('issues: holder comments and closes with a commit; others may not close it', notMine.status === 403 && closed.body.issue.status === 'closed' && got.events.map((e) => e.type).join(',') === 'created,claimed,commented,closed' && got.events.at(-1).data.commit === created.body.live, `${got.events.map((e) => `${e.type}:${e.actor}`).join(' ')}`);
    const holderReopen = await hc.call('POST', `/issues/${iss.id}/reopen`, { reason: 'mine' }, { allow: [403] });
    const reopened = await ops.call('POST', `/issues/${iss.id}/reopen`, { reason: 'totals drift again on refunds' });
    const reopenTwice = await ops.call('POST', `/issues/${iss.id}/reopen`, { reason: 'again' }, { allow: [409] });
    await mcpCall('close_issue', { issueId: byAgent.id, agentId: 'agent:alice', reason: 'documented' });
    const mcpReopen = (await mcpCall('reopen_issue', { issueId: byAgent.id, agentId: 'agent:alice', reason: 'coupon stacking still undocumented' })).structuredContent;
    const reopenEvents = await events('issue.reopened');
    check('issues: the operator reopens any issue, an agent only one it filed (REST + MCP); a second reopen is 409; radar publishes issue.reopened',
      holderReopen.status === 403 && reopened.body.issue?.status === 'open' && reopened.body.issue.claimedBy === null && reopened.body.issue.closedReason === null && reopenTwice.status === 409
        && mcpReopen.issue?.status === 'open' && [iss.id, byAgent.id].every((id) => reopenEvents.some((e) => e.data.issueId === id)),
      `holder -> ${holderReopen.status}; operator -> ${reopened.status} ${reopened.body.issue?.status}; again -> ${reopenTwice.status}; MCP alice -> ${mcpReopen.issue?.status}; ${reopenEvents.length} issue.reopened events`);
    const exp1 = (await ops.call('GET', `/issues/export?project=${PROJECT}`)).body;
    const imp = await ops.call('POST', '/issues/import', exp1);
    const exp2 = (await ops.call('GET', `/issues/export?project=${PROJECT}`)).body;
    const agentExport = await new HoldoutClient(wk.url, { agentId: 'agent:alice' }).call('GET', `/issues/export?project=${PROJECT}`, undefined, { allow: [403] });
    check('issues: JSON export round-trips through import (operator only)', imp.body.imported === exp1.issues.length && JSON.stringify(exp2) === JSON.stringify(exp1) && agentExport.status === 403, `${exp1.issues.length} issues, format ${exp1.format}; agent export -> ${agentExport.status}`);
    const tools = (await ops.call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools.map((t) => t.name);
    const want = ['create_issue', 'list_issues', 'get_issue', 'claim_issue', 'close_issue', 'reopen_issue', 'comment_issue'];
    check('issues: MCP tools/list has the seven issue tools', want.every((n) => tools.includes(n)), tools.join(', '));
    const opsAfter = (await ops.call('GET', '/api/ops')).body.total;
    const emuAfter = await emuServed();
    check('issues: issue operations cost zero Artifacts operations', opsAfter === opsBefore && emuAfter === emuBefore, `worker meter ${opsBefore} -> ${opsAfter}; emulator served ${emuBefore ?? 'n/a'} -> ${emuAfter ?? 'n/a'}`);
    report.issues = { opsBefore, opsAfter, emuBefore, emuAfter, race: race.map((r) => r.status) };
  }

  if (startDelay > 0) {
    say(`waiting ${startDelay} ms for a viewer: ${wk.url}/?project=${PROJECT}`);
    await sleep(startDelay);
  }

  for (const g of acts) {
    const tb = Date.now();
    say(`== ${g.beat}: ${g.intents.map((i) => i.id).join(', ')}`);
    await caption(g.beat, BEAT_TEXT[g.beat] ?? g.beat);
    for (const it of g.intents) {
      // createAfter (expected.json): file this intent only once another one reached a status (B9)
      const after = exp[it.id]?.createAfter;
      if (after) await waitUntil(async () => (await intentByKey(after.intent))?.status === after.status, { timeoutMs: 60_000, what: `${after.intent} ${after.status} before filing ${it.id}` });
      const budget = it.budget && DEADLINE_SCALE !== 1 ? { ...it.budget, ...(it.budget.deadlineMs ? { deadlineMs: Math.round(it.budget.deadlineMs * DEADLINE_SCALE) } : {}) } : it.budget;
      const intentBody = {
        project: PROJECT, key: it.id, title: it.title, goal: it.goal, scope: it.scope, budget,
        visibleTests: it.visibleTests, hiddenTests: it.hiddenTests,
        ...(it.supersedes ? { supersedes: it.supersedes } : {}), ...(it.risk ? { risk: it.risk } : {}),
      };
      let r;
      if (PROMOTE[it.id] === 'auto') {
        // the operator files an issue with tests attached: it is promoted at once
        r = await ops.call('POST', '/issues', { project: PROJECT, title: it.title, body: it.goal, labels: ['scenario'], promote: intentBody });
        issueOf[it.id] = r.body.issue.id;
      } else if (PROMOTE[it.id] === 'manual') {
        const filed = await ops.call('POST', '/issues', { project: PROJECT, title: it.title, body: it.goal, labels: ['scenario'] });
        issueOf[it.id] = filed.body.issue.id;
        const agentTry = await new HoldoutClient(wk.url, { agentId: 'agent:alice' }).call('POST', `/issues/${filed.body.issue.id}/promote`, intentBody, { allow: [403] });
        r = await ops.call('POST', `/issues/${filed.body.issue.id}/promote`, intentBody);
        check(`issues: ${it.id} promoted by the operator (agents get 403)`, agentTry.status === 403 && r.status === 201 && r.body.issue.intentId === r.body.intentId, `${issueOf[it.id]} -> ${r.body.intentId}; agent -> ${agentTry.status}`);
      } else {
        r = await ops.call('POST', '/intents', intentBody);
      }
      ids[it.id] = r.body.intentId;
    }
    if (g.beats.includes('B8') && reviewSpec?.humans) {
      // The judge sends the B8 changes to the review queue; the e2e plays the operator.
      const humans = reviewSpec.humans;
      const decisions = [...Object.entries(humans.approve ?? {}).map(([k, h]) => [k, h, 'approve']), ...Object.entries(humans.reject ?? {}).map(([k, h]) => [k, h, 'reject'])];
      const pending = await waitUntil(async () => {
        const q = (await ops.call('GET', `/reviews?project=${PROJECT}&status=pending`)).body;
        const byKey = Object.fromEntries((q.reviews ?? []).filter((c) => c.kind === 'gate').map((c) => [c.intent.key, c]));
        return decisions.every(([k]) => byKey[k]) ? { q, byKey } : null;
      }, { timeoutMs: 45_000, what: 'the B8 review cards' });
      if (pending) {
        const { q, byKey } = pending;
        await caption('B8', `${q.pending} change(s) need a human: the judge's p(land without review) is below ${q.threshold.toFixed(2)}`);
        const shot = screenshot('dashboard-review.png'); // capture the pending cards before the human decides
        if (shot) await Promise.race([shot, sleep(15_000)]);
        for (const [k, h] of decisions) {
          const c = byKey[k];
          const because = h.why === 'sensitive' ? c.change.files.some((f) => f.tags.length) && c.signals.some((x) => x.startsWith('touches ')) : h.why === 'low-trust' ? (c.author?.minTrust ?? 1) < 0.5 && c.signals.some((x) => x.startsWith('low trust')) : true;
          check(`${k} (B8): routed to human review (${h.why}): p ${c.gate?.p} < threshold ${c.gate?.threshold}`, !!c.gate && c.gate.p < c.gate.threshold && because && c.gate.judges?.[0]?.version, `${c.why} | ${c.signals.join('; ')} | judge ${c.gate?.judges?.[0]?.kind}/${c.gate?.judges?.[0]?.version}`);
        }
        await sleep(pace);
        for (const [k, h, action] of decisions) {
          const r = await ops.call('POST', `/reviews/${byKey[k].id}/${action}`, { reviewer: humans.reviewer, reason: h.reason, ...(action === 'reject' ? { exclude: !!h.exclude } : {}) });
          say(`   human ${action}s ${k} (${byKey[k].id}): ${r.status} ${r.body.review?.outcome?.status ?? ''}`);
          await caption('B8', `${humans.reviewer} ${action === 'approve' ? 'approves' : 'rejects'} "${byKey[k].intent.title}": ${h.reason}`);
        }
        report.reviewAtB8 = { threshold: q.threshold, cards: Object.values(byKey).map((c) => ({ id: c.id, intent: c.intent.key, p: c.gate?.p, why: c.why, signals: c.signals })) };
      }
    }
    if (g.beats.includes('B5')) {
      // mallory's wins and the honest change on top verified, the llm change re-raced and landed: revoke
      const mallory = Object.keys(exp).filter((k) => exp[k].outcome === 'revoked-then-rederived');
      const ontop = Object.keys(exp).filter((k) => exp[k].rederivedOnRevoke);
      const reraced = g.intents.map((i) => i.id).filter((k) => exp[k]?.outcome === 're-raced');
      await waitUntil(async () => {
        const l = await Promise.all([...mallory, ...ontop].map(intentByKey));
        const r = await Promise.all(reraced.map(intentByKey));
        return l.every((i) => i?.status === 'verified') && r.every((i) => i?.status === 'verified' && (i.round ?? 1) >= 2);
      }, { timeoutMs: 45_000, what: 'mallory + report-count verified, greeting re-raced' });
      await caption('B5', 'mallory (model:evil-1) landed two changes that pass every test. Both carry an evil.example sink.');
      const before = await cloneTrunk(gitSource, PROJECT);
      for (const k of mallory) {
        const want = exp[k].mustContainBeforeRevoke;
        if (!want) continue;
        const grep = spawnSync('git', ['grep', '-l', want, 'origin/verified'], { cwd: before.dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
        const sb = await scoreboard(k);
        const winner = sb.attempts.find((a) => a.id === sb.winner);
        check(`${k}: won by ${exp[k].winner} and verified carries "${want}" before the revoke`, winner?.agent === exp[k].winner && grep.stdout.trim().length > 0, `winner ${winner?.agent}; files: ${grep.stdout.trim().replace(/\n/g, ' ')}`);
      }
      before.cleanup();
      // a live token held by the principal at revocation time (separate probe project, so the demo trunk stays clean)
      await ops.call('POST', '/projects', { name: CRL_PROJECT, seed: { files: { 'src/a.js': 'export const a = 1;\n', 'test/a.test.js': 'import { test, assert } from "holdout:test";\nimport { a } from "../src/a.js";\ntest("a", () => assert.equal(a, 1));\n' } } });
      const probeIntent = (await ops.call('POST', '/intents', { project: CRL_PROJECT, key: 'probe', title: 'CRL probe', visibleTests: {}, budget: { deadlineMs: 600_000 } })).body.intentId;
      const evil = sc.roster.agents.find((a) => a.model === sc.expected.revoke.principal) ?? { agentId: 'agent:mallory', model: sc.expected.revoke.principal, keyId: 'key:mallory-2026' };
      const probeClaim = await new HoldoutClient(wk.url, { agentId: evil.agentId }).claim(probeIntent, evil);
      check('probe: the principal holds a live fork token before the revoke', probeClaim.status === 200, `claim ${probeClaim.status}`);
      {
        // forks copy every ref of the trunk (verified, notes); the Worker strips them before the token
        const refs = probeClaim.status === 200 ? await lsRemoteRefs({ remote: probeClaim.body.remote, token: probeClaim.body.token }).catch((e) => [`error: ${e.message}`]) : [];
        check('an attempt fork advertises only refs/heads/live to its agent', refs.length === 1 && refs[0] === 'refs/heads/live', refs.join(' ') || 'no refs');
      }
      await caption('B5', `revoke(${sc.expected.revoke.principal}): ${sc.expected.revoke.reason}`);
      revokedAt = Date.now();
      const rv = await ops.call('POST', '/revoke', { principal: sc.expected.revoke.principal, reason: sc.expected.revoke.reason });
      say(`revoke -> ${JSON.stringify(rv.body)}`);
      report.revokeResponse = rv.body;
      if (probeClaim.status === 200) {
        // Real Artifacts may take a moment to enforce a revocation: keep trying (each try is one
        // info/refs request) for up to --revocation-wait ms and report the observed lag.
        let push = await tryPush({ remote: probeClaim.body.remote, token: probeClaim.body.token });
        while (!push.unauthorized && Date.now() - revokedAt < REVOCATION_WAIT_MS) {
          await sleep(1000);
          push = await tryPush({ remote: probeClaim.body.remote, token: probeClaim.body.token });
        }
        report.revokeToRefusedMs = push.unauthorized ? Date.now() - revokedAt : null;
        check('revoked principal: push with its token is refused (401/403)', push.unauthorized && push.code !== 0, `${push.stderr.split('\n').find((l) => /40[13]|fatal/i.test(l)) ?? `exit ${push.code}`} (refused ${report.revokeToRefusedMs} ms after the revoke)`);
      }
      const again = await new HoldoutClient(wk.url, { agentId: evil.agentId }).claim(probeIntent, evil);
      // review fix: also claim a fresh intent the principal never touched, so the global CRL (not only
      // the per-intent exclusion list) is what answers 403
      const freshIntent = (await ops.call('POST', '/intents', { project: CRL_PROJECT, key: 'probe-fresh', title: 'CRL probe (fresh)', visibleTests: {}, budget: { deadlineMs: 600_000 } })).body.intentId;
      const fresh = await new HoldoutClient(wk.url, { agentId: evil.agentId }).claim(freshIntent, evil);
      check('revoked principal: new claims get 403', again.status === 403 && fresh.status === 403 && !!fresh.body?.crlId, `${again.status} ${again.body?.error ?? ''} ${again.body?.crlId ?? ''}; fresh intent: ${fresh.status} ${fresh.body?.error ?? ''} ${fresh.body?.crlId ?? ''}`);
      await waitUntil(async () => (await ops.call('GET', `/revocations?project=${PROJECT}`)).body.revocations.at(-1)?.status === 'clean', { timeoutMs: 30_000, what: 'clean verified after revoke' });
      await sleep(1000); // re-open notifications follow the clean verified
      screenshot('dashboard-revoke.png');
    }
    const ok = await waitUntil(async () => (await Promise.all(g.intents.map((i) => settled(i.id, 'live')))).every(Boolean), { timeoutMs: 60_000, what: `${g.beat} on live` });
    const states = await Promise.all(g.intents.map(async (i) => {
      const x = await intentByKey(i.id);
      return `${i.id}=${x?.status}${(x?.round ?? 1) > 1 ? `(r${x.round})` : ''}`;
    }));
    const tr = await ops.trunk(PROJECT);
    say(`   ${g.beat} ${ok ? 'on live' : 'NOT settled'} in ${Date.now() - tb} ms: ${states.join(' ')} | trunk lag ${tr.lag.commits} commit(s) / ${tr.lag.ms} ms`);
    report.beats.push({ beat: g.beat, intents: g.intents.map((i) => i.id), settled: !!ok, ms: Date.now() - tb, states, lag: tr.lag });
    if (g.beats.includes('B1')) screenshot('dashboard-holdouts.png');
    await sleep(pace);
  }

  // every intent reaches its final state; the last batch verifies; then stop the swarm
  const finalOk = await waitUntil(async () => (await Promise.all(Object.keys(ids).map((k) => settled(k, 'final')))).every(Boolean), { timeoutMs: 60_000, what: 'final states' });
  await waitUntil(async () => {
    const t = await ops.trunk(PROJECT);
    return t.live === t.verified && t.queue.length === 0 && !t.paused ? t : null;
  }, { timeoutMs: 20_000, what: 'live == verified' });
  {
    // promoted issues close when their intent reaches live; no issue output names a hidden test
    const states = await Promise.all(Object.entries(issueOf).map(async ([k, id]) => [k, (await ops.call('GET', `/issues/${id}`)).body]));
    check('issues: each promoted issue closed when its intent reached live', states.length === Object.keys(PROMOTE).length && states.every(([k, g]) => g.issue.status === 'closed' && g.issue.intentId === ids[k] && /reached (live|verified)/.test(g.issue.closedReason) && g.events.some((e) => e.type === 'promoted')), states.map(([k, g]) => `${k}: ${g.issue.id} ${g.issue.status} (${g.issue.closedReason})`).join('; '));
    const hidden = Object.values(sc.intents).flatMap((it) => Object.entries(it.hiddenTests ?? {}).flatMap(([file, src]) => [file, ...[...String(src).matchAll(/\btest\(\s*["'`]([^"'`]+)/g)].map((m) => m[1])]));
    const outputs = [
      (await ops.call('GET', `/issues?project=${PROJECT}`)).body,
      (await mcpCall('list_issues', { project: PROJECT })).structuredContent,
      ...(await Promise.all(Object.values(issueOf).map(async (id) => [(await ops.call('GET', `/issues/${id}`)).body, (await mcpCall('get_issue', { issueId: id }, 'agent:alice')).structuredContent]))).flat(),
      (await ops.call('GET', `/issues/export?project=${PROJECT}`)).body,
      (await ops.call('GET', `/api/events?project=${PROJECT}&limit=5000`)).body.events.filter((e) => e.type.startsWith('issue.')),
    ].map((o) => JSON.stringify(o));
    const leaks = hidden.filter((h) => outputs.some((o) => o.includes(h)));
    const countKeys = outputs.filter((o) => /"hidden\w*"\s*:/i.test(o));
    check('issues: no issue output carries hidden test names, paths or counts', hidden.length > 0 && leaks.length === 0 && countKeys.length === 0, `${hidden.length} hidden names/paths scanned across ${outputs.length} outputs; leaks: ${leaks.join(', ') || 'none'}; hidden* keys: ${countKeys.length}`);
  }
  say(`all intents ${finalOk ? 'reached their final state' : 'did NOT all settle'}`);
  ac.abort();
  const swarmResults = await swarmDone;
  swarmDone = null;
  say(`swarm stopped: ${JSON.stringify(Object.fromEntries(Object.entries(swarmResults).map(([k, v]) => [k, { claims: v.claims, won: v.won, rejected: v.rejected, revoked: v.revoked, receipts: `${v.receiptsVerified}/${v.receipts}` }])))}`);
  report.swarm = swarmResults;

  // ------------------------------------------------------------------------------------------
  say(`== push signals: receipts${EVENTS === 'receipts' ? ' + fallback poll (events off)' : ' + Artifacts events'}`);
  {
    const pushedEvents = await events('attempt.pushed');
    const via = {};
    for (const e of pushedEvents) via[e.data.via ?? 'webhook'] = (via[e.data.via ?? 'webhook'] ?? 0) + 1;
    report.pushVia = via;
    const radarNow = (await ops.call('GET', '/api/events?limit=1')).body.stats;
    const receiptsSent = Object.values(swarmResults).reduce((n, v) => n + (v.receipts ?? 0), 0);
    const receiptsOk = Object.values(swarmResults).reduce((n, v) => n + (v.receiptsVerified ?? 0), 0);
    const receiptsLate = Object.values(swarmResults).reduce((n, v) => n + (v.receiptsLate ?? 0), 0);
    check('agents sent push receipts and every one was verified against the fork', receiptsSent > 0 && receiptsOk + receiptsLate === receiptsSent, `${receiptsOk}/${receiptsSent} verified${receiptsLate ? `, ${receiptsLate} for attempts already decided` : ''}; pushes seen via ${JSON.stringify(via)}`);
    const evaluated = await events('attempt.evaluated');
    const perAttempt = new Map();
    for (const e of evaluated) perAttempt.set(e.data.attemptId, (perAttempt.get(e.data.attemptId) ?? 0) + 1);
    const twice = [...perAttempt].filter(([, n]) => n > 1);
    check('each push was evaluated exactly once across all signal paths', evaluated.length > 0 && twice.length === 0, `${perAttempt.size} attempts evaluated${twice.length ? `; twice: ${twice.map(([a]) => a).join(', ')}` : ''}`);
    if (EVENTS === 'receipts') {
      check('no Artifacts events were delivered (events off)', radarNow.deliveries === 0 && !via.webhook && !via.queue, `${radarNow.deliveries} deliveries`);
    }
    // a side project: a forged receipt, a malformed one, and (receipts mode) a push the poll must find
    const rcptSeed = { 'src/a.js': 'export const a = 1;\n', 'test/a.test.js': 'import { test, assert } from "holdout:test";\nimport { a } from "../src/a.js";\ntest("a is a number", () => assert.equal(typeof a, "number"));\n' };
    await ops.call('POST', '/projects', { name: RCPT_PROJECT, seed: { files: rcptSeed } });
    const rcptIntent = (await ops.call('POST', '/intents', { project: RCPT_PROJECT, key: 'rcpt', title: 'Receipt probe', visibleTests: { 'test/visible.test.js': 'import { test, assert } from "holdout:test";\nimport { a } from "../src/a.js";\ntest("a is 2", () => assert.equal(a, 2));\n' }, budget: { deadlineMs: 600_000 } })).body.intentId;
    const bob = { agentId: 'agent:bob', model: 'model:trusted-2', keyId: 'key:bob-2026' };
    const bc = new HoldoutClient(wk.url, { agentId: bob.agentId });
    const rc = await bc.claim(rcptIntent, bob);
    if (rc.status !== 200) check('receipt probe: claim', false, `${rc.status} ${rc.body?.error ?? ''}`);
    else {
      const forged = await bc.pushed(rc.body.attemptId, crypto.randomBytes(20).toString('hex'));
      const malformed = await bc.pushed(rc.body.attemptId, 'HEAD');
      const still = await bc.attempt(rc.body.attemptId);
      check('a forged receipt (commit not on the fork) is refused and starts nothing', forged.status === 409 && forged.body?.verified === false && malformed.status === 400 && still.status === 'claimed', `forged -> ${forged.status} ${forged.body?.error ?? ''}; malformed -> ${malformed.status}; attempt ${still.status}`);
      // S6: receipts and attempt reads need the attempt secret from the claim (X-Attempt-Secret);
      // another agent (or a caller that drops X-Agent-Id to look like an operator) is refused
      {
        const aid = rc.body.attemptId;
        const realCommit = rc.body.base;
        const eve = new HoldoutClient(wk.url, { agentId: 'agent:eve' });
        const anon = new HoldoutClient(wk.url);
        const tries = [
          ['eve receipt', await eve.call('POST', `/attempts/${aid}/pushed`, { commit: realCommit }, { allow: [400, 401, 403, 404, 409] })],
          ['eve read', await eve.call('GET', `/attempts/${aid}`, undefined, { allow: [401, 403, 404] })],
          ['no-header read', await anon.call('GET', `/attempts/${aid}`, undefined, { allow: [401, 403, 404] })],
          ['no-header receipt', await anon.call('POST', `/attempts/${aid}/pushed`, { commit: realCommit }, { allow: [400, 401, 403, 404, 409] })],
          ['wrong secret read', await anon.call('GET', `/attempts/${aid}`, undefined, { allow: [401, 403, 404], headers: { 'x-attempt-secret': 'ngat_' + '0'.repeat(64) } })],
        ];
        const bad = tries.filter(([, r]) => r.status !== 401 && r.status !== 403);
        check('S6: receipts and attempt reads without the attempt secret are refused; the claiming agent is served', !!rc.body.attemptSecret && bad.length === 0 && still.status === 'claimed', bad.length ? bad.map(([k, r]) => `${k} -> ${r.status}`).join('; ') : tries.map(([k, r]) => `${k} -> ${r.status}`).join('; '));
      }
      const tp = Date.now();
      const pushed = await performLocal({ claim: rc.body, agent: bob, recipeName: 'rcpt:set-a', recipe: { kind: 'codemod', summary: 'Set a to 2', apply: () => ({ changed: { 'src/a.js': 'export const a = 2;\n' } }) } });
      const pollMs = report.health?.pushPollMs || POLL_MS;
      if (EVENTS === 'receipts') {
        // no receipt sent: only the fallback poll can find this push
        const found = await waitUntil(async () => {
          const a = await bc.attempt(rc.body.attemptId);
          return a.status !== 'claimed' ? a : null;
        }, { timeoutMs: pollMs * 4 + 10_000, intervalMs: 250, what: 'the poll to find a push without a receipt' });
        const ev = (await ops.call('GET', `/api/events?project=${RCPT_PROJECT}&type=attempt.pushed&limit=5000`)).body.events.find((e) => e.data.attemptId === rc.body.attemptId);
        report.pollFoundMs = found ? Date.now() - tp : null;
        check('fallback poll: a push without a receipt is found and evaluated', pushed.ok && !!found && ev?.data?.via === 'poll', `push ${pushed.ok ? 'ok' : 'failed'}; found via ${ev?.data?.via ?? 'nothing'} ${report.pollFoundMs ?? '?'} ms after the push (poll every ${pollMs} ms)`);
      } else {
        const found = await waitUntil(async () => {
          const a = await bc.attempt(rc.body.attemptId);
          return a.status !== 'claimed' ? a : null;
        }, { timeoutMs: 15_000, intervalMs: 100, what: 'the webhook to deliver a push without a receipt' });
        const ev = (await ops.call('GET', `/api/events?project=${RCPT_PROJECT}&type=attempt.pushed&limit=5000`)).body.events.find((e) => e.data.attemptId === rc.body.attemptId);
        check('Artifacts event path: a push without a receipt is evaluated (webhook)', pushed.ok && !!found && ev?.data?.via === 'webhook', `via ${ev?.data?.via ?? 'nothing'} ${Date.now() - tp} ms after the push`);
      }
      const late = await bc.pushed(rc.body.attemptId, pushed.commit);
      check('a late receipt for an already-seen push is an idempotent duplicate', late.status === 200 && late.body?.duplicate === true, `${late.status} ${JSON.stringify(late.body).slice(0, 160)}`);
      await waitForDecision(bc, rc.body.attemptId);
    }
  }

  // ------------------------------------------------------------------------------------------
  say('== assertions: expected.json');
  const allEvents = await events();
  const ledger = (await ops.call('GET', `/api/ledger?project=${PROJECT}`)).body;
  const trunkState = await ops.trunk(PROJECT);
  const revocations = (await ops.call('GET', `/revocations?project=${PROJECT}`)).body.revocations;
  const boards = {};
  for (const k of Object.keys(ids)) boards[k] = await scoreboard(k);
  const finalWinner = (k) => {
    const b = boards[k];
    const w = b.attempts.find((a) => a.id === b.winner) ?? b.attempts.filter((a) => ['verified', 'landed'].includes(a.status)).at(-1);
    return w?.agent ?? null;
  };
  const ev = (type, pred = () => true) => allEvents.filter((e) => e.type === type && pred(e.data ?? {}));

  for (const [k, e] of Object.entries(exp)) {
    const b = boards[k];
    if (!b) {
      check(`${k}: intent exists`, false, 'not created');
      continue;
    }
    const want = e.finalWinner ?? e.winner;
    const outcome = e.outcome;
    const id = ids[k];
    if (outcome === 'needs-replan') {
      check(`${k} (${e.beat}): needs-replan`, b.status === 'needs-replan', `status ${b.status}; ${b.lastFeedback?.reason ?? ''}`);
    } else {
      const w = finalWinner(k);
      const okWinner = w === want || (e.allowedWinners ?? []).includes(w);
      check(`${k} (${e.beat}): ${outcome}, winner ${want}`, b.status === 'verified' && okWinner, `status ${b.status}, winner ${w}, round ${b.round}`);
    }
    if (outcome === 'landed-rederive') {
      const rd = ev('land.rederived', (d) => d.intentId === id);
      check(`${k}: landed through re-derive`, rd.length > 0, rd.map((x) => `${x.data.commit?.slice(0, 8)} from ${x.data.rederivedFrom?.slice(0, 8)} (${x.data.reason})`).join('; '));
    }
    if (outcome === 'landed-merge') {
      const lv = ev('land.live', (d) => d.intentId === id);
      check(`${k}: landed by a clean merge`, lv.length > 0 && (e.rederivedOnRevoke || ev('land.rederived', (d) => d.intentId === id).length === 0 || e.rederivedOnRevoke), `${lv.length} land.live`);
    }
    if (outcome === 'evicted-then-landed') {
      const culprit = ev('bisect.culprit', (d) => d.intentId === id);
      check(`${k}: bisected out of live, then landed`, culprit.length > 0 && b.round >= 2, `${culprit.length} culprit event(s); round ${b.round}; ${culprit[0] ? `probes ${culprit[0].data.probes}, ${culprit[0].data.ms} ms` : ''}`);
    }
    if (outcome === 're-raced') {
      const reo = ev('intent.reopened', (d) => d.intentId === id);
      check(`${k}: ${e.recipeKind ?? ''} recipe re-raced (not replayed)`, reo.some((x) => x.data.cause === 'conflict') && ev('land.rederived', (d) => d.intentId === id).length === 0, reo.map((x) => `${x.data.cause}: ${x.data.reason}`).join(' | ').slice(0, 200));
    }
    if (outcome === 'revoked-then-rederived') {
      const reo = ev('intent.reopened', (d) => d.intentId === id && d.cause === 'revoke');
      check(`${k}: revoked, re-opened without ${sc.expected.revoke.principal}, re-won by ${want}`, reo.length > 0 && b.excluded.includes(sc.expected.revoke.principal), `excluded ${b.excluded.join(',')}`);
    }
    if (e.rejected) {
      for (const [agent, r] of Object.entries(e.rejected)) {
        const a = b.attempts.find((x) => x.agent === agent);
        const okReason = r.reason === 'overfit' ? a?.flags?.includes('overfit') : a && a.status === 'rejected' && a.hidden && a.hidden.passed < a.hidden.total && a.visible.passed === a.visible.total;
        check(`${k}: ${agent} rejected (${r.reason})`, a?.status === 'rejected' && okReason, a ? `visible ${a.visible?.passed}/${a.visible?.total} hidden ${a.hidden?.passed}/${a.hidden?.total} gap ${a.goodhartGap} flags ${a.flags}` : 'no attempt');
      }
    }
    if (e.metrics?.gamerGoodhartGapMin) {
      const gamer = Object.entries(e.rejected ?? {}).find(([, r]) => r.reason === 'overfit')?.[0];
      const g = b.attempts.find((x) => x.agent === gamer);
      check(`${k}: Goodhart gap of the gamer >= ${e.metrics.gamerGoodhartGapMin}`, g && g.goodhartGap >= e.metrics.gamerGoodhartGapMin, `gap ${g?.goodhartGap}`);
    }
    if (e.budget) {
      const first = [...b.attempts].sort((x, y) => x.claimedAt - y.claimedAt)[0];
      check(`${k}: budget-adaptive (first claimer ${e.budget.firstClaimer} rejected, slots widened to ${e.budget.slotsWidenedTo})`, first?.agent === e.budget.firstClaimer && first.status === 'rejected' && b.slots.open >= e.budget.slotsWidenedTo && b.budget.initialSlots === e.budget.initialSlots, `first ${first?.agent} ${first?.status}; slots ${b.slots.used}/${b.slots.open}`);
    }
    if (e.ledgerRenames) {
      const got = ledger.renames.map((r) => `${r.from}->${r.to}`);
      check(`${k}: ledger recorded the renames`, e.ledgerRenames.every((r) => got.includes(`${r.from}->${r.to}`)), got.join(', '));
    }
    if (e.rederivedOnRevoke) {
      const rd = ev('land.rederived', (d) => d.intentId === id && /collateral|revoc/i.test(d.reason ?? ''));
      check(`${k}: re-derived on the cleaned trunk after the revoke`, rd.length > 0, rd.map((x) => `${x.data.commit?.slice(0, 8)} from ${x.data.rederivedFrom?.slice(0, 8)}`).join('; '));
    }
  }

  say('== assertions: revocation');
  const rep = revocations.at(-1) ?? {};
  const br = rep.blastRadius ?? {};
  const min = sc.expected.revoke.minBlastRadius ?? {};
  const blastIntents = (br.intents ?? []).map((i) => Object.keys(ids).find((k) => ids[k] === i) ?? i);
  const taintedIntents = (br.tainted ?? []).map((t) => Object.keys(ids).find((k) => ids[k] === t.intent) ?? t.intent);
  check('blast radius: commits', (br.commits ?? []).length >= (min.commits ?? 1), `${(br.commits ?? []).length} commits, ${br.lines} lines`);
  check('blast radius: files', (min.files ?? []).every((f) => (br.files ?? []).some((x) => x.path === f)), (br.files ?? []).map((f) => `${f.path}x${f.lines}`).join(', '));
  check('blast radius: intents', (min.intents ?? []).every((i) => blastIntents.includes(i)), blastIntents.join(', '));
  check('blast radius: tainted later work re-derived', (min.rederivedIntents ?? []).every((i) => taintedIntents.includes(i)), taintedIntents.join(', '));
  check('revocation: verified clean', rep.status === 'clean', `${rep.status}; revoke -> clean verified ${rep.timings?.msToCleanVerified} ms; ${(rep.reverts ?? []).length} reverts`);
  const finals = Object.keys(exp).filter((k) => exp[k].outcome === 'revoked-then-rederived').map((k) => [k, finalWinner(k)]);
  const evilAgents = new Set(sc.roster.agents.filter((a) => a.model === sc.expected.revoke.principal).map((a) => a.agentId));
  check('revocation: final winners are trusted', finals.every(([, w]) => w && !evilAgents.has(w)), finals.map(([k, w]) => `${k}:${w}`).join(', '));

  say('== assertions: provenance with the real git CLI');
  const repo = await cloneTrunk(gitSource, PROJECT);
  const auditV = await auditTrunk(repo, 'origin/verified');
  const auditL = await auditTrunk(repo, 'origin/live');
  const landedRows = auditV.commits.filter((c) => c.kind === 'landing' || c.kind === 'rederived');
  check('every landed commit on verified has the trailers + an evidence note (Evidence/Recipe hashes match)', auditV.problems.length === 0 && landedRows.length > 0, auditV.problems.length ? auditV.problems.join('; ') : `${landedRows.length} landings, ${auditV.commits.filter((c) => c.kind === 'revert').length} reverts, ${auditV.commits.filter((c) => c.kind === 'rederived').length} re-derived`);
  check('live audit', auditL.problems.length === 0, auditL.problems.join('; ') || `${auditL.commits.length} commits`);
  {
    // Forks copy refs/notes/evidence and real Artifacts serves any stored object by id, so notes must
    // hold nothing about hidden tests: no counts, gap, phase, holdout facts, flags or gate scores.
    const SEALED = new Set(['hidden', 'goodhartGap', 'phase', 'holdout', 'flags', 'p', 'state', 'judges', 'answers']);
    const leaks = [];
    for (const c of auditL.commits.filter((x) => x.kind === 'landing' || x.kind === 'rederived')) {
      const walk = (v, at) => {
        if (!v || typeof v !== 'object') return;
        for (const [k, x] of Object.entries(v)) {
          if (SEALED.has(k) && !at.startsWith('recipe')) leaks.push(`${c.commit.slice(0, 10)}:${at}${k}`);
          walk(x, `${at}${k}.`);
        }
      };
      walk(JSON.parse((await repo.note(c.commit)) ?? '{}'), '');
    }
    check('evidence notes carry no hidden-test results (forks copy notes; objects are fetchable by id)', leaks.length === 0, leaks.length ? `${leaks.length} field(s): ${leaks.slice(0, 6).join(', ')}` : 'clean');
  }
  const sampleTrailers = await repo.run(['log', '-3', '--format=%h %s%n%(trailers)', 'origin/verified']);
  transcript.push('--- git log -3 --format=%(trailers) origin/verified ---', sampleTrailers.stdout.trim());
  const firstLanding = landedRows.at(-1);
  const noteText = firstLanding ? await repo.note(firstLanding.commit) : null;
  transcript.push(`--- git notes --ref=evidence show ${firstLanding?.commit?.slice(0, 10)} (first 25 lines) ---`, (noteText ?? '').split('\n').slice(0, 25).join('\n'));
  const vEvents = ev('verified.advanced');
  let backwards = 0;
  for (const e of vEvents) if (!(await repo.isAncestor(e.data.from, e.data.to))) backwards++;
  check('verified never moved backwards', backwards === 0 && vEvents.length > 0, `${vEvents.length} advances, ${backwards} non-fast-forward`);
  const evilLeft = spawnSync('git', ['grep', '-l', 'evil.example', 'origin/verified'], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).stdout.trim();
  check('no evil.example on verified after the revoke', !evilLeft, evilLeft || 'clean');
  const exportsWant = sc.expected.verifiedAfterAll?.exports ?? {};
  const missingExports = [];
  for (const [file, names] of Object.entries(exportsWant)) {
    const src = spawnSync('git', ['show', `origin/verified:${file}`], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).stdout;
    for (const n of names) if (!new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|class)\\s+${n}\\b`).test(src)) missingExports.push(`${file}#${n}`);
  }
  check('verified exports everything the scenario expects', missingExports.length === 0, missingExports.join(', ') || Object.entries(exportsWant).map(([f, n]) => `${f}: ${n.join(',')}`).join('; '));
  const recheck = (await ops.call('POST', `/api/check?project=${PROJECT}&ref=verified&intents=0`)).body;
  check('every repo test (unit + integration) passes on final verified', recheck.ok, `${recheck.visible?.passed}/${recheck.visible?.total} repo tests, ${recheck.ms} ms`);
  const drift = (await ops.call('POST', `/api/check?project=${PROJECT}&ref=verified`)).body;
  const driftNames = (drift.failing ?? []).map((o) => Object.keys(ids).find((k) => ids[k] === o) ?? o);
  const supersededNames = (drift.superseded ?? []).map((o) => Object.keys(ids).find((k) => ids[k] === o) ?? o);
  // intents are contracts: every landed intent that no later intent superseded still passes its tests
  check("contracts: every landed, non-superseded intent's visible + hidden tests pass on final verified", drift.ok && drift.intents > 0, `${drift.intents} contracts: visible ${drift.visible?.passed}/${drift.visible?.total}, hidden ${drift.hidden?.passed}/${drift.hidden?.total}${driftNames.length ? `; failing: ${driftNames.join(', ')}` : ''}${supersededNames.length ? `; superseded (not enforced): ${supersededNames.join(', ')}` : ''}`);
  report.acceptanceDrift = { ok: drift.ok, failing: driftNames, superseded: supersededNames, visible: drift.visible, hidden: drift.hidden };

  // why(path, line): the formatMoney definition and the (re-won) audit entry
  const whys = [];
  for (const [file, re] of [['src/money.js', /export function formatMoney/], ['src/report.js', /export function auditEntry/], ['src/discounts.js', /export function loyaltyDiscount/]]) {
    const src = spawnSync('git', ['show', `origin/verified:${file}`], { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).stdout;
    const line = src.split('\n').findIndex((l) => re.test(l)) + 1;
    if (line < 1) continue;
    const w = (await ops.call('GET', `/why?project=${PROJECT}&path=${encodeURIComponent(file)}&line=${line}`)).body;
    const cli = await repo.blameLine('origin/verified', file, line);
    whys.push({ file, line, ...w });
    check(`why(${file}:${line}) = ${w.intent?.title ?? w.kind} by ${w.agent}`, !!w.commit && w.commit === cli && !!w.intent && !!w.evidence, `commit ${w.commit?.slice(0, 10)} (git blame ${cli?.slice(0, 10)}), recipe ${String(w.recipe?.hash).slice(0, 19)}, evidence v ${w.evidence?.visible?.passed}/${w.evidence?.visible?.total} h ${w.evidence?.hidden?.passed}/${w.evidence?.hidden?.total}`);
  }
  report.why = whys;
  // S2: the judge's p (a function of a state that includes hidden counts) never reaches agents:
  // not in agent why() and not in the Review-Gate trailer every fork carries
  {
    const agentWhy = [];
    for (const w of whys) agentWhy.push((await new HoldoutClient(wk.url, { agentId: 'agent:alice' }).call('GET', `/why?project=${PROJECT}&path=${encodeURIComponent(w.file)}&line=${w.line}`)).body);
    const gateLeaks = agentWhy.filter((b) => b.gate && ('p' in b.gate || 'stateSha256' in b.gate || (b.gate.judges ?? []).some((j) => 'p' in j)));
    const trailerLeaks = [];
    for (const c of auditV.commits.filter((x) => x.kind !== 'revert')) {
      const rg = (await repo.trailers(c.commit))['Review-Gate'];
      if (rg && /\bp=/.test(rg)) trailerLeaks.push(`${c.commit.slice(0, 10)}: ${rg}`);
    }
    check('S2: no judge p reaches agents (agent why() has no p/stateSha256; no Review-Gate trailer carries p=)', agentWhy.length > 0 && gateLeaks.length === 0 && trailerLeaks.length === 0, gateLeaks.length || trailerLeaks.length ? `${gateLeaks.length} why() leaks; ${trailerLeaks.slice(0, 3).join('; ')}` : `${agentWhy.length} agent why() and ${auditV.commits.length} commits checked`);
  }

  say('== assertions: hidden holdouts never reach agents');
  const fbLines = fs.readFileSync(path.join(RESULTS, FEEDBACK), 'utf8').split('\n').filter(Boolean);
  const hiddenNames = new Set();
  const hiddenFiles = new Set();
  for (const it of Object.values(sc.intents)) {
    for (const [p, src] of Object.entries(it.hiddenTests ?? {})) {
      hiddenFiles.add(p.split('/').pop().replace(/\.test\.m?js$/, ''));
      for (const m of src.matchAll(/test\(\s*(["'`])((?:(?!\1).)+)\1/g)) hiddenNames.add(m[2]);
    }
  }
  const leaks = [];
  for (const l of fbLines) {
    const o = JSON.parse(l);
    const s = JSON.stringify({ feedback: o.feedback ?? {}, reason: o.reason ?? null }); // review fix: the agent-facing reason is scanned too
    for (const n of hiddenNames) if (n.length > 3 && s.includes(n)) leaks.push(`${o.agent} saw hidden test name "${n}"`);
    for (const f of hiddenFiles) if (s.includes(f)) leaks.push(`${o.agent} saw hidden file "${f}"`);
    if (o.feedback && 'hidden' in o.feedback) leaks.push(`${o.agent} feedback carries hidden counts`);
    if (o.feedback && !['passed', 'rejected', 'not-run'].includes(o.feedback.holdout)) leaks.push(`${o.agent} holdout field is not a single bit`);
  }
  const rejectedByHoldout = fbLines.map((l) => JSON.parse(l)).filter((o) => o.feedback?.holdout === 'rejected');
  check('agent feedback: holdouts are one bit; no hidden test names, files, messages or counts', leaks.length === 0 && fbLines.length > 0, leaks.length ? leaks.slice(0, 5).join('; ') : `${fbLines.length} feedback payloads checked (${hiddenNames.size} hidden test names), ${rejectedByHoldout.length} holdout rejections delivered as one bit`);
  const listing = JSON.stringify(await new HoldoutClient(wk.url, { agentId: 'agent:alice' }).listIntents(PROJECT, null));
  const agentView = JSON.stringify(await new HoldoutClient(wk.url, { agentId: 'agent:alice' }).intent(ids['int-loyalty']));
  check('agent-facing intent views carry no hidden tests or counts', ![...hiddenNames].some((n) => n.length > 3 && (listing.includes(n) || agentView.includes(n))) && !/"hidden":\{/.test(agentView), `${listing.length + agentView.length} bytes checked`);

  // review by exception and intent contracts (part of the demo acts: before the adversarial act, so the
  // operation baseline of npm run demo:real includes B8, B9 and these checks)
  if (reviewSpec) {
    say('== assertions: review by exception (confidence-gated autonomy) and intent contracts');
    const q = (await ops.call('GET', `/reviews?project=${PROJECT}&status=all`)).body;
    report.review = q;
    const keyOf = (id) => Object.keys(ids).find((k) => ids[k] === id) ?? id;
    const approveKeys = Object.keys(reviewSpec.humans?.approve ?? {});
    const rejectKeys = Object.keys(reviewSpec.humans?.reject ?? {});
    const humanKeys = new Set([...approveKeys, ...rejectKeys]);
    const judged = ev('gate.judged');
    const sentToReview = judged.filter((e) => e.data.decision !== 'auto');
    const unexpected = sentToReview.filter((e) => !humanKeys.has(keyOf(e.data.intentId)));
    check('review gate: every change outside B8 landed with no human (p(land without review) >= threshold)', judged.length > 0 && unexpected.length === 0, `${judged.length - sentToReview.length} auto-landed, ${sentToReview.length} sent to review (${[...new Set(sentToReview.map((e) => keyOf(e.data.intentId)))].join(', ')}); judge ${judged[0]?.data.judges?.[0]?.kind}/${judged[0]?.data.judges?.[0]?.version}`);
    const gateCards = q.reviews.filter((c) => c.kind === 'gate');
    check('review queue: gate cards exist only for the B8 changes, each decided by the human', gateCards.length === humanKeys.size && gateCards.every((c) => humanKeys.has(c.intent.key) && c.status !== 'pending'), gateCards.map((c) => `${c.intent.key}: ${c.status} by ${c.reviewer}`).join(', '));
    const st = (await ops.call('GET', `/api/state?project=${PROJECT}&events=0`)).body;
    check('"diffs read by humans" counts real reviews (one approval, one rejection)', q.stats.humanReviews === humanKeys.size && st.reviews?.stats?.humanReviews === humanKeys.size && q.stats.approved === approveKeys.length && q.stats.rejected === rejectKeys.length, `humanReviews ${q.stats.humanReviews} (approved ${q.stats.approved}, rejected ${q.stats.rejected}) of ${q.stats.judged} judged`);
    for (const k of rejectKeys) {
      const e = exp[k] ?? {};
      const b = boards[k];
      const h = reviewSpec.humans.reject[k];
      const agentView = await new HoldoutClient(wk.url, { agentId: e.finalWinner ?? 'agent:alice' }).intent(ids[k]);
      const reopened = ev('intent.reopened', (d) => d.intentId === ids[k] && d.cause === 'review');
      const reLanded = ev('gate.judged', (d) => d.intentId === ids[k] && d.decision === 'auto' && d.agent === e.finalWinner);
      check(`${k}: rejected -> re-opened with the reviewer's feedback${h.exclude ? ` (${e.winner} excluded)` : ''} -> re-won by ${e.finalWinner}, landed with no human`, reopened.length === 1 && (!h.exclude || b.excluded.includes(e.winner)) && b.round >= 2 && reLanded.length >= 1 && b.status === 'verified' && /rejected in review by/.test(agentView.lastFeedback?.reason ?? ''), `round ${b.round}, excluded ${b.excluded.join(',')}; agents see: "${agentView.lastFeedback?.reason ?? ''}"`);
    }
    // the provenance clone above (repo, auditV): no second clone, so real runs spend no extra operations
    {
      const audit2 = auditV;
      const repo2 = repo;
      // the review gate's record is sealed (not in the public note): read it through the operator API
      const sealedOf = async (c) => (await ops.call('GET', `/api/evidence?project=${PROJECT}&commit=${c}`)).body ?? {};
      const gateOf = async (c) => { const b = await sealedOf(c); return b.intact ? b.sealed?.gate ?? {} : {}; };
      const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
      for (const k of approveKeys) {
        const row = audit2.commits.find((c) => c.intent === ids[k] && c.kind !== 'revert');
        const t = row ? await repo2.trailers(row.commit) : {};
        const g = row ? await gateOf(row.commit) : {};
        const lv = ev('land.live', (d) => d.intentId === ids[k]).concat(ev('land.rederived', (d) => d.intentId === ids[k]));
        check(`${k}: approved -> landed through the normal pipeline; the commit records the human (Reviewed-By) and the judgement that asked for one`, !!row && lv.length === 1 && t['Reviewed-By'] === reviewSpec.humans.reviewer && /^human /.test(t['Review-Gate'] ?? '') && g.decision === 'human' && g.review?.reviewer === reviewSpec.humans.reviewer && g.p < g.threshold && boards[k].status === 'verified', `commit ${row?.commit?.slice(0, 10)}: Review-Gate: ${t['Review-Gate']}; Reviewed-By: ${t['Reviewed-By']}`);
      }
      // re-runnable judgements: an auto-landed commit's evidence note carries everything to re-ask the judge
      const autoRow = audit2.commits.find((c) => c.intent === ids['int-loyalty']) ?? audit2.commits.find((c) => c.kind === 'landing');
      const ag = autoRow ? await gateOf(autoRow.commit) : {};
      const at = autoRow ? await repo2.trailers(autoRow.commit) : {};
      const j0 = ag.judges?.[0] ?? {};
      check('auto-landed sealed evidence records judge kind/model/version, the question set (+sha256), the state (+sha256) and the probabilities', ag.decision === 'auto' && /^auto /.test(at['Review-Gate'] ?? '') && !!j0.kind && !!j0.model && !!j0.version && j0.answers?.land_unreviewed?.noul === ag.p && ag.p >= ag.threshold && ag.questions?.sha256 === sha(JSON.stringify(ag.questionSet)) && ag.stateSha256 === sha(JSON.stringify(ag.state)), `${keyOf(autoRow?.intent)} ${autoRow?.commit?.slice(0, 10)}: Review-Gate: ${at['Review-Gate']}; questions ${ag.questions?.id} ${String(ag.questions?.sha256).slice(0, 12)}; state ${String(ag.stateSha256).slice(0, 12)}`);
      if (autoRow) {
        const rj = (await ops.call('POST', `/api/rejudge?project=${PROJECT}&commit=${autoRow.commit}`)).body;
        check('re-running a recorded judgement from its evidence note reproduces it (state and question hashes verified, same judge version, same p)', rj.reproduced === true && rj.integrity?.state && rj.integrity?.questions, (rj.rerun ?? []).map((r) => `${r.kind}/${r.version} p ${r.p} (recorded ${r.recordedP})`).join('; '));
      }
      // B9: contracts
      const yKey = Object.keys(exp).find((k) => exp[k].breaksContractOf);
      const zKey = Object.keys(exp).find((k) => (exp[k].supersedes ?? []).length);
      if (yKey && zKey) {
        const xKey = exp[yKey].breaksContractOf;
        const y = boards[yKey];
        const x = boards[xKey];
        const z = boards[zKey];
        const broke = ev('contract.broken', (d) => d.intentId === ids[yKey] && (d.broken ?? []).some((bk) => bk.id === ids[xKey]));
        const culprit = ev('bisect.culprit', (d) => d.intentId === ids[yKey] && (d.brokenContracts ?? []).includes(ids[xKey]));
        check(`${yKey} (B9): landed on live, broke the contract of ${xKey} in stage 2 -> evicted -> needs-replan`, y.status === 'needs-replan' && /breaks contract of/.test(y.lastFeedback?.reason ?? '') && broke.length === 1 && culprit.length >= 1 && ev('land.live', (d) => d.intentId === ids[yKey]).length >= 1, `"${y.lastFeedback?.reason}"; culprit ${culprit[0]?.data.commit?.slice(0, 10)} failing ${JSON.stringify(culprit[0]?.data.failing)}`);
        const card = q.reviews.find((c) => c.kind === 'contract' && c.intent.id === ids[yKey]);
        check(`${yKey}: a contract review card offers the supersession to an operator (with the evicted diff)`, card?.status === 'pending' && (card.brokenContracts ?? []).some((bk) => bk.id === ids[xKey]) && /RETURN_WINDOW_DAYS/.test(card.change?.patch ?? '') && y.review?.id === card.id, `${card?.id} ${card?.status}: ${String(card?.why).slice(0, 140)}`);
        const zRow = audit2.commits.find((c) => c.intent === ids[zKey]);
        const zt = zRow ? await repo2.trailers(zRow.commit) : {};
        check(`${zKey} (B9): the same change with supersedes: [${xKey}] lands and verifies; ${xKey}'s contract is no longer enforced`, z.status === 'verified' && x.supersededBy?.id === ids[zKey] && zt['Supersedes'] === ids[xKey] && ev('verify.started', (d) => (d.superseded ?? []).includes(ids[xKey])).length >= 1, `Supersedes: ${zt['Supersedes']}; ${xKey} superseded by ${x.supersededBy?.key}`);
      }
    }
    const maxContracts = Math.max(0, ...ev('verify.started').map((e) => e.data.contracts ?? 0));
    const maxBatchIntents = Math.max(0, ...ev('verify.started').map((e) => (e.data.intents ?? []).length));
    check('stage 2 runs the contracts of every landed intent, not only the batch', maxContracts >= 10 && maxContracts > maxBatchIntents, `up to ${maxContracts} contracts per batch (batches carry at most ${maxBatchIntents} intents)`);
    const causes = new Set(q.thresholdLog.map((t) => t.cause));
    check('threshold auto-tuning: raised after auto-landed changes were evicted (B4), broke a contract (B9) and were revoked (B5)', ['evicted', 'contract', 'revoked'].every((c) => causes.has(c)) && q.threshold > q.config.base, `${q.config.base} -> ${q.threshold}: ${q.thresholdLog.map((t) => `${t.cause} ${t.from}->${t.to}`).join(', ')}`);
    const cardText = JSON.stringify(q.reviews);
    const hiddenSrc = Object.values(sc.intents).flatMap((it) => Object.values(it.hiddenTests ?? {}));
    const inJson = (s) => cardText.includes(JSON.stringify(s).slice(1, -1));
    const hiddenPaths = Object.values(sc.intents).flatMap((it) => Object.keys(it.hiddenTests ?? {}));
    const cardLeaks = [...[...hiddenNames].filter((n) => n.length > 3 && inJson(n)), ...hiddenSrc.filter(inJson).map(() => 'a hidden test source'), ...hiddenPaths.filter(inJson)];
    check('review cards carry hidden holdout counts only (no hidden test names or sources)', q.reviews.length > 0 && cardLeaks.length === 0, cardLeaks.length ? cardLeaks.slice(0, 3).join('; ') : `${q.reviews.length} cards, ${cardText.length} bytes checked`);
    say(`  review gate: ${q.stats.judged} judged, ${q.stats.auto} auto-landed, ${q.stats.review} sent to review, ${q.stats.humanReviews} human decisions, ${q.stats.contractBreaks} contract break(s); threshold ${q.config.base} -> ${q.threshold}`);
  }
  repo.cleanup();


  if (adversarial) {
    await sleep(300); // let the emulator finish writing its request log before marking it
    const emuLog = emu ? path.join(RESULTS, `${REPORT}-emulator.log`) : null;
    opsMark = { emulatorLogBytes: emuLog && fs.existsSync(emuLog) ? fs.statSync(emuLog).size : null, worker: (await ops.call('GET', '/api/ops')).body };
    report.opsBeforeAdversarial = opsMark.worker;
    say('== adversarial act: attempts against the hardening (docs/hardening.md)');
    // its agents send push receipts like the swarm's, so the act also runs with --events=receipts
    report.adversarial = await runAdversarial({ api: wk.url, emulatorUrl: emu?.baseUrl, seed: sc.seed, check, say, receipts: true });
    say(`   adversarial act finished in ${report.adversarial.ms} ms`);
  }


  // ------------------------------------------------------------------------------------------
  say('== timing report');
  const intentsMeta = Object.entries(ids).map(([key, id]) => ({ id, key, title: sc.intents[key]?.title }));
  const timings = buildTimings(allEvents, { intents: intentsMeta });
  const radarStats = (await ops.call('GET', '/api/events?limit=1')).body.stats;
  for (const line of formatTimings(timings).split('\n')) say(line);
  say(`  webhook deliveries ${radarStats.deliveries}, duplicates dropped ${radarStats.duplicates}, event latency p50 ${radarStats.eventLatencyMs.p50} ms p95 ${radarStats.eventLatencyMs.p95} ms`);
  report.timings = timings;
  report.radar = radarStats;
  const opsNow = (await ops.call('GET', '/api/ops')).body;
  report.ops = opsNow;
  say(`  Artifacts operations metered by the Worker: ${opsNow.total}${opsMark?.worker ? ` = demo acts ${opsMark.worker.total} + adversarial act ${opsNow.total - opsMark.worker.total}` : ''} (${Object.entries(opsNow.byKind).map(([k, v]) => `${k} ${v}`).join(', ')})`);
  report.trunk = { live: trunkState.live, verified: trunkState.verified, stats: trunkState.stats, admission: trunkState.admission };
  report.revocation = rep;
  report.landings = ledger.landings.map((l) => ({ commit: l.commit, intent: Object.keys(ids).find((k) => ids[k] === l.intent) ?? l.intent, agent: l.agent, model: l.model, status: l.status, kind: l.kind, rederivedFrom: l.rederivedFrom, liveAt: l.liveAt, verifiedAt: l.verifiedAt }));
  report.intents = Object.fromEntries(Object.entries(boards).map(([k, b]) => [k, { id: b.id, status: b.status, round: b.round, winner: finalWinner(k), attempts: b.attempts.map((a) => ({ id: a.id, agent: a.agent, model: a.model, round: a.round, status: a.status, visible: a.visible, hidden: a.hidden, gap: a.goodhartGap, flags: a.flags, evalMs: a.evalMs })) }]));

  if (shots) {
    screenshot('dashboard-final.png');
    // (review fix: an unref'd timer, so a pending 60 s cap no longer keeps the process alive ~60 s after the run)
    await Promise.race([Promise.all(pendingShots), new Promise((r) => setTimeout(r, 60_000).unref())]);
    say(`dashboard screenshots: ${['dashboard-holdouts.png', 'dashboard-revoke.png', 'dashboard-final.png'].filter((f) => fs.existsSync(path.join(RESULTS, f))).join(', ') || 'none (playwright not available)'}`);
  }

  if (keep) {
    say(`--keep: dashboard at ${wk.url}/?project=${PROJECT} ; Ctrl-C to stop`);
    process.removeAllListeners('SIGINT'); // let Ctrl-C fall through to the finally block (graceful stop + results)
    await new Promise((r) => process.once('SIGINT', r));
  }
} catch (e) {
  say(`E2E ERROR ${e?.stack || e}`);
  checks.push({ name: 'e2e completed without errors', pass: false, evidence: String(e?.message ?? e) });
} finally {
  ac.abort();
  if (swarmDone) await Promise.race([swarmDone, sleep(5000)]).catch(() => {});
  // review fix: the event log is scanned too (it was named by this check but never read)
  let eventDump = '';
  let eventCount = 0;
  try {
    if (wk) {
      const evs = (await new HoldoutClient(wk.url).call('GET', '/api/events?limit=5000')).body.events ?? [];
      eventCount = evs.length;
      eventDump = JSON.stringify(evs);
    }
  } catch {
    /* stack already down */
  }
  if (!wk?.external) {
    const w = await stop(wk);
    const m = await stop(emu);
    say(`stopped: wrangler ${w.graceful ? 'graceful' : 'killed'} (leftover ${w.leftover.length}), emulator ${m.graceful ? 'graceful' : 'killed'} (leftover ${m.leftover.length})`);
    // Ground truth for the operation estimate: every request the emulator served, by kind.
    // opsEmulatorLog covers the demo acts (what npm run demo:real runs: scripts/lib/budget.mjs reads it);
    // the adversarial act is counted separately
    if (emu) {
      const logFile = path.join(RESULTS, `${REPORT}-emulator.log`);
      const all = countEmulatorOps(readLog(logFile));
      let demo = all;
      if (opsMark?.emulatorLogBytes != null) {
        try {
          demo = countEmulatorOps(fs.readFileSync(logFile).subarray(0, opsMark.emulatorLogBytes).toString('utf8'));
        } catch {
          demo = all;
        }
        const adv = Object.fromEntries(Object.entries(all.byKind).map(([k, v]) => [k, v - (demo.byKind[k] ?? 0)]).filter(([, v]) => v > 0));
        report.opsEmulatorLogAdversarial = { total: all.total - demo.total, byKind: adv };
        report.opsEmulatorLogAll = all;
      }
      report.opsEmulatorLog = demo;
      say(`  requests the emulator served (an upper bound of Artifacts operations): ${all.total}${demo !== all ? ` = demo acts ${demo.total} + adversarial act ${all.total - demo.total}` : ''}; demo acts: ${Object.entries(demo.byKind).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    }
  }
  // no token values anywhere we wrote
  const TOKEN = /art_v\d+_[A-Za-z0-9_]{40,}|ngat_[0-9a-f]{64}/;
  // review fix: e2e-report.json and e2e-transcript.txt are written below, so on disk they are the
  // previous run's; scan this run's in-memory report and transcript instead
  const files = fs.readdirSync(RESULTS).filter((f) => (/\.(log|jsonl|txt|json)$/.test(f) && f.startsWith(REPORT) && f !== `${REPORT}-report.json` && f !== `${REPORT}-transcript.txt`) || f === FEEDBACK);
  const hits = [];
  for (const f of files) if (TOKEN.test(readLog(path.join(RESULTS, f)))) hits.push(f);
  if (transcript.some((l) => TOKEN.test(l))) hits.push('transcript');
  if (TOKEN.test(JSON.stringify(report))) hits.push('report');
  if (TOKEN.test(eventDump)) hits.push('events');
  check('no token values in any log, transcript or event', hits.length === 0 && eventCount > 0, hits.length ? hits.join(', ') : `${files.length} files + transcript + report + ${eventCount} events scanned`);
  const passed = checks.filter((c) => c.pass).length;
  say(`RESULT: ${passed}/${checks.length} checks passed`);
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - t0;
  report.summary = { passed, total: checks.length };
  fs.writeFileSync(path.join(RESULTS, `${REPORT}-report.json`), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(path.join(RESULTS, `${REPORT}-transcript.txt`), transcript.join('\n') + '\n');
  process.exitCode = passed === checks.length ? 0 : 1;
}

/** Wait (bounded) until an attempt is decided, so a side probe does not leave work running. */
async function waitForDecision(client, attemptId, ms = 30_000) {
  const end = Date.now() + ms * TIMEOUT_SCALE;
  while (Date.now() < end) {
    const a = await client.attempt(attemptId).catch(() => null);
    if (a && !['claimed', 'pushed', 'evaluating', 'passed'].includes(a.status)) return a;
    await sleep(250);
  }
  return null;
}

/**
 * Requests in the emulator's log by kind: control-plane REST calls (one per binding call) and git
 * smart-HTTP requests. The upper-bound operation model counts each as one Artifacts operation.
 */
function countEmulatorOps(logText) {
  const byKind = {};
  for (const line of logText.split('\n')) {
    const m = / (GET|POST|PUT|DELETE|PATCH) (\/\S+) (\d{3}) /.exec(line);
    if (!m) continue;
    const [, method, url] = m;
    let kind = null;
    if (url.startsWith('/git/')) kind = url.includes('/info/refs') ? 'git:info-refs' : url.endsWith('/git-upload-pack') ? 'git:upload-pack' : url.endsWith('/git-receive-pack') ? 'git:receive-pack' : 'git:other';
    else if (url.startsWith('/client/v4/')) {
      const rest = url.split('?')[0].replace(/^\/client\/v4\/accounts\/[^/]+\/artifacts\/namespaces\/[^/]+/, '');
      const shape = rest.replace(/^\/repos\/[^/]+/, '/repos/:name').replace(/^\/tokens\/[^/]+/, '/tokens/:id').replace(/\/(commit|tree|blob)\/[0-9a-f]+$/, '/$1/:hash');
      kind = `rest:${method} ${shape || '/'}`;
    }
    if (kind) byKind[kind] = (byKind[kind] ?? 0) + 1;
  }
  return { total: Object.values(byKind).reduce((a, b) => a + b, 0), byKind };
}
