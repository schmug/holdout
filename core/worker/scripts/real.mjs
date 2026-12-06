#!/usr/bin/env node
// npm run demo:real: the paced holdout demo against REAL Cloudflare Artifacts, from your Mac.
// It never deploys anything and never touches billing settings.
//
//   npm run demo:real                      preflight -> budget -> confirm -> run -> cleanup -> audit -> summary
//   npm run demo:real -- --yes             don't ask before starting
//   npm run demo:real -- --plan-only       print the operation budget and exit (touches nothing)
//   npm run demo:real -- --cleanup-stale   delete holdout-run-* repos left by earlier runs (lists them, asks first)
//   npm run demo:real -- --emulator        the same flow offline against ../../emulator (numbers are NOT real)
//   --keep               keep the dashboard (http://127.0.0.1:8788) up after the run; Ctrl-C cleans up and stops
//   --max-ops N          hard cap on Artifacts operations (default: from the budget)
//   --no-conformance     skip the adapter contract check against the real binding
//   --conformance-only   run only the adapter contract check (about 55 operations), then clean up
//   --auth wrangler      remote binding auth from wrangler's own login (or CLOUDFLARE_API_TOKEN) instead of `cf auth login`
//   --pace MS            pause between acts (default 4000); --deadline-scale N (default 4)
//   CLOUDFLARE_ACCOUNT_ID=<id>   pick the account when your login sees several
//
// What runs where. `wrangler dev -c wrangler.real.jsonc` (no --local: it would disable remote
// bindings) serves the Worker on 127.0.0.1:8788 in local workerd: Durable Objects, Dynamic Workers
// and the dashboard are local; only the ARTIFACTS binding is proxied to the real service through
// wrangler's short-lived remote-binding session, authenticated with your `cf auth login`
// (CLOUDFLARE_CF_AUTH=true). The scripted agents run git on this machine against
// https://<account>.artifacts.cloudflare.net. Every repo is named holdout-run-<UTC>-<hex>-..., recorded
// in a ledger before it is created, and deleted at the end (also after a failure or Ctrl-C).
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { ROOT, SPIKE, startEmulator, startWorker, stop, sleep, PORTS, cleanEnv, OFFLINE_ENV } from './lib/procs.mjs';
import { estimate, formatBudget, loadMeasured } from './lib/budget.mjs';

// ------------------------------------------------------------------------------------------ args
const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => {
  const eq = args.find((a) => a.startsWith(`--${n}=`));
  if (eq) return eq.slice(n.length + 3);
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const MODE = flag('emulator') ? 'emulator' : 'real';
const YES = flag('yes') || flag('y');
const PLAN_ONLY = flag('plan-only');
const CLEANUP_STALE = flag('cleanup-stale');
const KEEP = flag('keep');
const CONFORMANCE = !flag('no-conformance');
const CONFORMANCE_ONLY = flag('conformance-only');
const AUTH = opt('auth', 'cf');
const PACE = Number(opt('pace', '4000'));
const DEADLINE_SCALE = Number(opt('deadline-scale', MODE === 'real' ? '4' : '1'));
const NAMESPACE = 'default';
const STALE_PREFIX = 'holdout-run-';

const LOGS = path.join(ROOT, 'logs');
const t0 = Date.now();
const UTC = new Date().toISOString().replace(/[-:]/g, '').replace(/T/, 't').slice(2, 13); // yymmddthhmm
const RUN = `${STALE_PREFIX}${UTC}-${crypto.randomBytes(2).toString('hex')}`; // 2-39 chars with -shop etc.
const RESULTS = path.join(ROOT, 'results', 'real', `${RUN}${MODE === 'emulator' ? '-EMULATOR' : ''}`);
const LEDGER = path.join(LOGS, `${RUN}-ledger.json`);
const WRANGLER_LOG = path.join(LOGS, `${RUN}-wrangler.log`);
const API = `http://127.0.0.1:${PORTS.worker}`;

// ---------------------------------------------------------------------------------------- output
const isTTY = process.stdout.isTTY;
const B = (s) => (isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const lines = [];
let accountId = '';
/** Never print a credential: token-shaped strings, Authorization values, URL userinfo. */
function redact(s) {
  let out = String(s)
    .replace(/art_v\d+_[A-Za-z0-9_]{8,}(\?expires=\d+)?/g, 'art_v1_<redacted>')
    .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1<redacted>')
    .replace(/(https?:\/\/)[^/@\s]+@/g, '$1<redacted>@');
  if (accountId) out = out.split(accountId).join('<account-id>');
  return out;
}
const say = (s = '') => {
  const line = redact(s);
  lines.push(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${line}`);
  console.log(line);
};
const step = (s) => say(`\n${B(`==> ${s}`)}`);
const ok = (s) => say(`    ok  ${s}`);
const warn = (s) => say(`    !!  ${s}`);
class Blocked extends Error {}
const blocked = (msg) => {
  throw new Blocked(msg);
};

// ----------------------------------------------------------------------------------------- tools
function run(cmd, argv, { env, timeoutMs = 60_000, cwd } = {}) {
  const r = spawnSync(cmd, argv, { env: env ?? process.env, timeout: timeoutMs, encoding: 'utf8', cwd, maxBuffer: 32 << 20 });
  return { code: r.status ?? (r.error ? -1 : 0), stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}
const cmp = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
};
const ver = (s) => String(s).match(/(\d+)\.(\d+)(?:\.(\d+))?/)?.slice(1).map((x) => Number(x ?? 0)) ?? [0, 0, 0];

function findCf() {
  const cands = [process.env.CF_BIN, 'cf', path.join(os.homedir(), 'Projects', 'artifacts-worker', 'node_modules', '.bin', 'cf'), path.join(SPIKE, '..', 'artifacts-worker', 'node_modules', '.bin', 'cf'), path.join(SPIKE, 'probes', 'real-artifacts', 'node_modules', '.bin', 'cf')].filter(Boolean);
  for (const c of cands) {
    const r = run(c, ['--version'], { timeoutMs: 20_000 });
    if (r.code === 0) return { bin: c, version: (r.stdout.match(/v?\d+\.\d+\.\d+[^\s]*/) ?? ['?'])[0] };
  }
  return null;
}

function cfJson(cf, argv, what) {
  const r = run(cf, argv, { timeoutMs: 60_000, env: { ...process.env, CF_SEND_TELEMETRY: 'false', DO_NOT_TRACK: '1' } });
  if (r.code !== 0) blocked(`${what} failed (exit ${r.code}): ${redact((r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | '))}`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    blocked(`${what} did not print JSON: ${redact(r.stdout.slice(0, 200))}`);
  }
}

async function ask(question) {
  if (YES) return true;
  if (!process.stdin.isTTY) blocked('not running in a terminal, so the plan cannot be confirmed: re-run with --yes');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise((r) => rl.question(`\n    ${question} [y/N] `, r));
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

async function http(method, p, body, { timeoutMs = 120_000 } = {}) {
  const res = await fetch(API + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {
    j = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body: j };
}

// ----------------------------------------------------------------------------------- preflight
function preflightLocal() {
  step('Checking local tools');
  const nodeV = ver(process.versions.node);
  const needNode = MODE === 'real' ? [22, 18] : [22, 0];
  if (cmp(nodeV, needNode) < 0) blocked(`Node ${process.versions.node} is too old: ${needNode.join('.')} or newer is needed`);
  const g = run('git', ['--version']);
  if (g.code !== 0) blocked('git is not installed');
  if (cmp(ver(g.stdout), [2, 31]) < 0) blocked(`${g.stdout.trim()} is too old: 2.31+ is needed (per-command auth through GIT_CONFIG_COUNT)`);
  const wr = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'wrangler', 'package.json'), 'utf8'));
  if (cmp(ver(wr.version), [4, 145, 0]) < 0) blocked(`wrangler ${wr.version} is too old: the Artifacts binding needs 4.145.0+ (run npm ci in core/worker)`);
  const plat = `${process.platform === 'darwin' ? 'darwin' : process.platform}-${process.arch === 'x64' ? '64' : process.arch}`;
  if (!fs.existsSync(path.join(ROOT, 'node_modules', '@cloudflare', `workerd-${plat}`))) {
    blocked(`core/worker/node_modules has no workerd for ${plat} (installed on another OS?): run \`npm ci\` in core/worker, core/git, core/recipes and core/scenario`);
  }
  for (const [pkg, dep] of [['git', 'isomorphic-git'], ['recipes', 'acorn']]) {
    if (!fs.existsSync(path.join(ROOT, '..', pkg, 'node_modules', dep))) blocked(`core/${pkg} dependencies are missing: run \`npm ci\` in core/${pkg}`);
  }
  ok(`node ${process.versions.node}, ${g.stdout.trim()}, wrangler ${wr.version}, workerd for ${plat}`);
}

function pickAccount(who) {
  const list = (who.accounts ?? []).map((a) => ({ id: a.id ?? a.account?.id ?? a.account_id, name: a.name ?? a.account?.name ?? a.account_name ?? '' })).filter((a) => a.id);
  if (!list.length) blocked('no Cloudflare accounts are visible to this login');
  const want = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (want) {
    const a = list.find((x) => x.id === want);
    if (!a) blocked(`CLOUDFLARE_ACCOUNT_ID=${want} is not one of the ${list.length} accounts this login can see`);
    return a;
  }
  if (list.length > 1) blocked(`this login sees ${list.length} accounts (${list.map((a) => `${a.name || '?'} ${a.id}`).join('; ')}): re-run with CLOUDFLARE_ACCOUNT_ID=<id>`);
  return list[0];
}

function preflightCloudflare() {
  step('Checking your Cloudflare login and Artifacts access');
  const cf = findCf();
  if (!cf) blocked('the cf CLI was not found (PATH, ~/Projects/artifacts-worker, probes/real-artifacts). Install it with `npm install --global cf` and run `cf auth login`');
  const who = cfJson(cf.bin, ['auth', 'whoami'], '`cf auth whoami`');
  if (who.authenticated !== true) blocked('cf is not signed in: run `cf auth login`');
  if (who.tokenValid === false) blocked('cf has stored credentials but Cloudflare rejected them: run `cf auth login --force`');
  const account = pickAccount(who);
  if (!/^[0-9a-f]{32}$/.test(account.id)) blocked(`unexpected account id format: ${account.id}`);
  ok(`cf ${cf.version}: signed in as ${who.email ?? '<unknown>'}; account ${account.name || '<unnamed>'}`);
  accountId = account.id; // masked as <account-id> in everything this script writes from here on
  const ns = cfJson(cf.bin, ['artifacts', 'namespaces', 'list'], '`cf artifacts namespaces list` (Artifacts access, Workers Paid)');
  const names = (Array.isArray(ns) ? ns : ns.result ?? ns.namespaces ?? []).map((n) => (typeof n === 'string' ? n : n.namespace ?? n.name ?? '')).filter(Boolean);
  ok(`Artifacts reachable; namespaces: ${names.join(', ') || '(none yet)'}${names.includes(NAMESPACE) ? '' : ` (\`${NAMESPACE}\` is created with the first repo)`}`);
  return { cf, account };
}

// -------------------------------------------------------------------------------- cleanup-stale
async function cleanupStale(ctx) {
  step(`Looking for ${STALE_PREFIX}* repos in namespace ${NAMESPACE}`);
  if (MODE === 'emulator') {
    ok('emulator mode: emulator data lives in a temporary directory and disappears with it; nothing to do');
    return 0;
  }
  const list = () => {
    const v = cfJson(ctx.cf.bin, ['artifacts', 'namespaces', 'repos', 'list', '--namespace', NAMESPACE, '--search', STALE_PREFIX, '--limit', '200'], '`cf artifacts namespaces repos list`');
    return (Array.isArray(v) ? v : v.result ?? v.repos ?? []).map((r) => r.name).filter((n) => typeof n === 'string' && n.startsWith(STALE_PREFIX));
  };
  const names = list();
  if (!names.length) {
    ok('none found');
    return 0;
  }
  for (const n of names) say(`      ${n}`);
  if (!(await ask(`Delete these ${names.length} repos?`))) {
    say('    Nothing was deleted.');
    return 0;
  }
  let failed = 0;
  for (const n of names.sort((a, b) => b.length - a.length)) {
    const r = run(ctx.cf.bin, ['artifacts', 'namespaces', 'repos', 'delete', n, '--namespace', NAMESPACE], { timeoutMs: 60_000 });
    if (r.code === 0) ok(`deleted ${n}`);
    else {
      failed++;
      warn(`could not delete ${n}: ${redact(r.stderr.trim().split('\n').slice(-1)[0] ?? '')}`);
    }
  }
  await sleep(3000);
  const left = list();
  if (left.length) warn(`${left.length} still listed (deletes are asynchronous; re-run in a minute): ${left.join(', ')}`);
  else ok(`no ${STALE_PREFIX}* repos are left`);
  return failed || left.length ? 3 : 0;
}

// ----------------------------------------------------------------------------------------- audit
async function auditCredentials(dirs, files) {
  step('Auditing for leaked credentials');
  const pattern = /art_v\d+_[A-Za-z0-9_]{8,}|[Aa]uthorization:\s*(Bearer|Basic)\s+[A-Za-z0-9]/;
  const hits = [];
  let scanned = 0;
  const scan = (f) => {
    try {
      const st = fs.statSync(f);
      if (!st.isFile() || st.size > 64 << 20) return;
      scanned++;
      if (pattern.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(ROOT, f));
    } catch {
      /* gone */
    }
  };
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d, { recursive: true })) scan(path.join(d, String(f)));
  }
  for (const f of files) scan(f);
  if (lines.some((l) => pattern.test(l))) hits.push('(console transcript)');
  const g = run('git', ['config', '--global', '--get-regexp', '^http\\..*extraheader']);
  const globalHeader = g.code === 0 && /bearer|art_v\d+_/i.test(g.stdout);
  if (globalHeader) hits.push('your global git config has an Authorization extraHeader (this script never writes one)');
  // the repo's own git config and remotes
  const rc = run('git', ['config', '--local', '--list'], { cwd: ROOT });
  if (rc.code === 0 && /art_v\d+_|bearer|:\/\/[^/\s]+@/i.test(rc.stdout)) hits.push('the holdout-spike git config carries a credential');
  if (hits.length) warn(`token-like text found in: ${hits.join(', ')}`);
  else ok(`clean: no tokens in ${scanned} files (logs, results), the transcript, the repo's git config or your global git config`);
  return hits;
}

// -------------------------------------------------------------------------------------- summary
function fmt(v) {
  return v == null ? '—' : v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`;
}

function summary({ est, report, base, conf, ops, clean, audit, startedAt, exitReason }) {
  const T = report?.timings ?? {};
  const E = base?.timings ?? {};
  const row = (name, key, extra = '') => `| ${name} | ${fmt(T[key]?.p50)} / ${fmt(T[key]?.p95)} (n=${T[key]?.n ?? 0}) | ${fmt(E[key]?.p50)} / ${fmt(E[key]?.p95)} | ${extra} |`;
  const m = conf?.measurements ?? {};
  const out = [];
  out.push(`# holdout on ${MODE === 'real' ? 'REAL Cloudflare Artifacts' : 'the EMULATOR (dry run: numbers are NOT real)'}: ${RUN}`);
  out.push('');
  out.push(`Started ${startedAt}, ${((Date.now() - t0) / 1000).toFixed(0)} s in total. Namespace \`${MODE === 'real' ? NAMESPACE : 'holdout'}\`, repos \`${RUN}-*\`. Nothing was deployed.`);
  if (exitReason) out.push(`\n**Stopped early:** ${exitReason}`);
  out.push('');
  out.push('## Result');
  out.push('');
  out.push(`- Scenario checks: ${report?.summary ? `${report.summary.passed}/${report.summary.total}` : 'not run'}`);
  if (report?.checks?.some((c) => !c.pass)) for (const c of report.checks.filter((x) => !x.pass)) out.push(`  - FAILED: ${c.name}: ${c.evidence}`);
  out.push(`- Adapter conformance against the ${MODE === 'real' ? 'real binding' : 'emulator'}: ${conf ? `${conf.passed}/${conf.passed + conf.failed} steps${conf.warnings ? `, ${conf.warnings} with findings` : ''}` : 'skipped'}`);
  if (conf) for (const s of conf.steps.filter((x) => !x.ok || x.warn)) out.push(`  - ${s.ok ? 'finding' : 'FAILED'} \`${s.id}\`: ${s.detail}`);
  out.push(`- Cleanup: ${clean ? `${clean.deleted?.length ?? 0} repos deleted, ${clean.alreadyGone?.length ?? 0} already gone, ${clean.failed?.length ?? 0} failed, ${clean.pending?.length ?? 0} still listed right after; ${clean.tokensRevoked ?? 0} open tokens revoked` : 'not run'}`);
  out.push(`- Credential audit: ${audit?.length ? `PROBLEMS: ${audit.join(', ')}` : 'clean'}`);
  out.push('');
  out.push('## Timings: real vs emulator (p50 / p95)');
  out.push('');
  out.push(`| | ${MODE === 'real' ? 'real Artifacts' : 'this run'} | emulator (receipts mode) | notes |`);
  out.push('|---|---|---|---|');
  out.push(row('fork usable at claim', 'forkReadyMs', `fork() + waiting out FORK_IN_PROGRESS; ${T.forkInProgressAnswers ?? 0} in-progress answers in total`));
  out.push(row('push -> verified receipt', 'receiptLatencyMs', 'agent push done -> ls-refs on the fork confirms the commit'));
  out.push(row('receipt check (ls-refs)', 'receiptVerifyMs', 'one info/refs request from the Worker'));
  out.push(row('evaluation incl. fetch', 'evalTotalMs', 'fetch the attempt + run every test in a Dynamic Worker'));
  out.push(row('evaluation (Dynamic Worker only)', 'evalMs', 'local in both runs'));
  out.push(row('win -> live (landing)', 'winToLiveMs', 'merge, scoped checks, CAS push, evidence note'));
  out.push(row('time to live (from intent)', 'timeToLiveMs', ''));
  out.push(row('time to verified', 'timeToVerifiedMs', 'paced run: 4 s batch timer (the emulator baseline uses 2 s)'));
  out.push(row('revoke -> clean verified', 'revokeToCleanVerifiedMs', ''));
  out.push(`| revoke -> push refused (401) | ${fmt(report?.revokeToRefusedMs)} | immediate | token revocation lag as an agent sees it |`);
  out.push(`| fallback poll found an unreported push | ${fmt(report?.pollFoundMs)} | ${fmt(base?.pollFoundMs)} | poll interval: ${report?.health?.pushPollMs ?? '?'} ms here |`);
  if (conf) {
    out.push('');
    out.push('Conformance measurements: ' + Object.entries(m).map(([k, v]) => `${k} ${v}`).join(', '));
  }
  out.push('');
  out.push('## Artifacts operations');
  out.push('');
  out.push(`- Estimated before the run: ${est.total} (hard cap ${est.cap}; the Worker's own cap ${est.workerCap}).`);
  if (ops) out.push(`- Metered by the Worker: ${ops.total}${ops.beforeCleanup != null ? ` (${ops.beforeCleanup} before cleanup)` : ''}: ${Object.entries(ops.byKind).map(([k, v]) => `${k} ${v}`).join(', ')}${Object.keys(ops.refused ?? {}).length ? `; refused by the cap: ${JSON.stringify(ops.refused)}` : ''}.`);
  out.push(`- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about ${est.outsideWorker} at most.`);
  out.push(`- Check the real count later with the GraphQL dataset \`artifactsEventsAdaptiveGroups\` (docs: artifacts/observability/metrics).`);
  out.push('');
  out.push('Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).');
  return out.join('\n') + '\n';
}

// ------------------------------------------------------------------------------------------ main
let emu = null;
let wk = null;
let e2eChild = null;
let watchdog = null;
let interrupted = 0;
let cleanupDone = false;
let stackCtx = null;

async function doCleanup(reason) {
  if (cleanupDone || !wk) return null;
  cleanupDone = true;
  step(`Cleanup (${reason}): revoke open tokens, delete every ${RUN}-* repo`);
  try {
    let r = await http('POST', '/api/cleanup', { prefix: `${RUN}-` }, { timeoutMs: 300_000 });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.body?.error ?? ''}`);
    const res = r.body;
    ok(`${res.deleted.length} deleted, ${res.alreadyGone.length} already gone, ${res.failed.length} failed; ${res.tokensRevoked} tokens revoked`);
    for (const f of res.failed) warn(`could not delete ${f.name}: ${f.error}`);
    for (let i = 0; i < 4 && res.pending.length; i++) {
      await sleep(3000);
      r = await http('POST', '/api/cleanup', { prefix: `${RUN}-`, dryRun: true });
      res.pending = r.body?.names ?? [];
    }
    if (res.pending.length) warn(`still listed after ~12 s (deletes are asynchronous): ${res.pending.join(', ')}. Check with --cleanup-stale later.`);
    else ok(`no ${RUN}-* repos are listed any more`);
    await writeLedger({ cleanup: { ...res, at: new Date().toISOString() } });
    return res;
  } catch (e) {
    warn(`cleanup through the Worker failed: ${redact(e.message)}`);
    if (MODE === 'real' && stackCtx?.cf) {
      warn('falling back to the cf CLI');
      const v = cfJson(stackCtx.cf.bin, ['artifacts', 'namespaces', 'repos', 'list', '--namespace', NAMESPACE, '--search', `${RUN}-`, '--limit', '200'], 'cf repos list');
      const names = (Array.isArray(v) ? v : v.result ?? v.repos ?? []).map((x) => x.name).filter((n) => typeof n === 'string' && n.startsWith(`${RUN}-`));
      const res = { deleted: [], alreadyGone: [], failed: [], pending: [], tokensRevoked: 0 };
      for (const n of names) (run(stackCtx.cf.bin, ['artifacts', 'namespaces', 'repos', 'delete', n, '--namespace', NAMESPACE]).code === 0 ? res.deleted : res.failed).push(n);
      ok(`cf CLI: ${res.deleted.length} deleted, ${res.failed.length} failed`);
      return res;
    }
    return null;
  }
}

async function writeLedger(extra = {}) {
  let cur = {};
  try {
    cur = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  } catch {
    /* new */
  }
  const next = { ...cur, ...extra, run: RUN, mode: MODE, namespace: NAMESPACE, prefix: `${RUN}-`, updatedAt: new Date().toISOString() };
  await fsp.mkdir(LOGS, { recursive: true, mode: 0o700 });
  await fsp.writeFile(LEDGER, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
}

async function main() {
  const startedAt = new Date().toISOString();
  say(B(`holdout demo:real (${MODE === 'real' ? 'REAL Cloudflare Artifacts' : 'EMULATOR dry run'})`));
  const measured = loadMeasured(path.join(ROOT, 'results', 'e2e-receipts-report.json'));
  const est = estimate({ measured, cap: opt('max-ops') ? Number(opt('max-ops')) : undefined });
  if (PLAN_ONLY) {
    step('Plan');
    say(formatBudget(est));
    return 0;
  }
  preflightLocal();
  const ctx = MODE === 'real' ? preflightCloudflare() : { cf: null, account: { id: '0123456789abcdef0123456789abcdef', name: 'emulator' } };
  stackCtx = ctx;
  if (CLEANUP_STALE) return cleanupStale(ctx);

  step('Plan');
  say(formatBudget(est));
  say('');
  say(`    Target: ${MODE === 'real' ? `REAL Artifacts, namespace "${NAMESPACE}" (your account)` : 'the local emulator (offline; numbers are not real)'}`);
  say(`    Repos: ${RUN}-* (shop, crl and rcpt trunks + oracles, one fork per attempt, the conformance pair); all deleted at the end.`);
  say(`    Dashboard: ${API}/?project=${RUN}-shop   Nothing is deployed; billing settings are not touched.`);
  if (!(await ask('Proceed?'))) {
    say('    Nothing was done.');
    return 0;
  }

  // the ledger exists before anything is created
  await writeLedger({ startedAt, planned: ['shop', 'crl', 'rcpt', 'conf', 'conf-fork'].map((p) => `${RUN}-${p}`), pattern: `${RUN}-*`, estimate: est.total, cap: est.cap });
  await fsp.mkdir(RESULTS, { recursive: true });

  for (const [port, what] of [[PORTS.worker, 'the dashboard/Worker'], [PORTS.inspector, 'the wrangler inspector'], ...(MODE === 'emulator' ? [[PORTS.emulator, 'the emulator']] : [])]) {
    if (!(await portFree(port))) blocked(`port ${port} (${what}) is in use. Stop whatever listens there (artifacts-worker's \`cf dev\` uses 8788) and re-run.`);
  }
  step(`Starting the stack (${MODE === 'real' ? 'wrangler dev with the remote ARTIFACTS binding' : 'emulator + wrangler dev --local'})`);
  const vars = {
    REPO_PREFIX: `${RUN}-`,
    MAX_OPS: String(est.workerCap),
    OPS_RESERVE: String(Math.max(est.cleanupRepos + 15, Math.ceil(est.workerCap * 0.1))),
    AUDIT_TOKENS: '1',
  };
  let agentOrigin;
  if (MODE === 'real') {
    agentOrigin = `https://${ctx.account.id}.artifacts.cloudflare.net`;
    wk = await startWorker({
      logFile: WRANGLER_LOG,
      config: 'wrangler.real.jsonc',
      local: false, // --local disables remote bindings
      vars: { ...vars, ACCOUNT_ID: ctx.account.id, PUSH_POLL_MS: '15000' },
      extraEnv: { CLOUDFLARE_ACCOUNT_ID: ctx.account.id, ...(AUTH === 'cf' ? { CLOUDFLARE_CF_AUTH: 'true' } : {}) },
      timeoutMs: 180_000,
    }).catch((e) => blocked(`wrangler dev did not start: ${redact(e.message.split('\n').slice(0, 1).join(''))}\n    (log: ${path.relative(ROOT, WRANGLER_LOG)}; if it asks for CLOUDFLARE_API_TOKEN, run \`cf auth login --force\`, or pass --auth wrangler after \`npx wrangler login\`)`));
  } else {
    emu = await startEmulator({ logFile: path.join(LOGS, `${RUN}-emulator.log`), webhook: null });
    agentOrigin = emu.baseUrl;
    wk = await startWorker({ logFile: WRANGLER_LOG, vars: { ...vars, PUSH_POLL_MS: '3000' } });
  }
  // If this process is killed outright (SIGKILL), the watchdog still cleans up through the Worker
  // and stops the wrangler/emulator process groups.
  watchdog = spawn(process.execPath, [path.join(ROOT, 'scripts', 'lib', 'watchdog.mjs'), String(process.pid), API, `${RUN}-`, path.join(LOGS, `${RUN}-watchdog.log`), String(wk.pid), ...(emu ? [String(emu.pid)] : [])], { detached: true, stdio: 'ignore' });
  watchdog.unref();
  // procs.mjs kills its children on Ctrl-C; this script cleans up first
  for (const sig of ['SIGINT', 'SIGTERM']) process.removeAllListeners(sig);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const health = (await http('GET', '/health')).body;
  if (health.mode !== MODE) blocked(`the Worker reports mode ${health.mode}, expected ${MODE}`);
  ok(`Worker up in ${wk.startMs} ms: mode ${health.mode}, namespace ${health.namespace}, repo prefix ${health.repoPrefix}, fallback poll ${health.pushPollMs} ms, Worker op cap ${est.workerCap}`);

  let conf = null;
  if (CONFORMANCE && !interrupted) {
    step('Adapter conformance: the contract the Worker relies on, against the bound Artifacts');
    const r = await http('POST', '/api/conformance', { prefix: RUN }, { timeoutMs: 300_000 });
    if (r.status !== 200) {
      warn(`conformance endpoint: HTTP ${r.status} ${redact(JSON.stringify(r.body).slice(0, 300))}`);
      if (/REPO_NOT_ALLOWED|budget|auth|connect|502|fetch failed/i.test(JSON.stringify(r.body))) blocked('the real binding could not be used (see above); nothing else was run');
    } else {
      conf = r.body;
      for (const s of conf.steps) say(`    ${s.ok ? (s.warn ? 'note' : 'ok  ') : 'FAIL'} ${s.id.padEnd(20)} ${redact(s.detail).slice(0, 150)}`);
      fs.writeFileSync(path.join(RESULTS, 'conformance.json'), redact(JSON.stringify(conf, null, 2)) + '\n');
      if (!conf.steps.find((s) => s.id === 'create')?.ok) blocked('create() failed against Artifacts: the binding or the account is not usable (details above); cleanup still runs');
    }
  }

  let report = null;
  if (!interrupted && !CONFORMANCE_ONLY) {
    step(`Running the paced scenario (dashboard: ${API}/?project=${RUN}-shop)`);
    const e2eArgs = [
      path.join(ROOT, 'scripts', 'e2e.mjs'), '--external', API, '--project-prefix', RUN, '--events', 'receipts',
      '--pace', String(PACE), '--batch-timer', '4000', '--deadline-scale', String(DEADLINE_SCALE), '--timeout-scale', String(MODE === 'real' ? 4 : 1),
      '--revocation-wait', MODE === 'real' ? '20000' : '0', '--results', RESULTS, '--report-name', 'e2e', '--no-screenshot', '--no-adversarial',
    ];
    const opsTimer = setInterval(async () => {
      const o = await http('GET', '/api/ops', undefined, { timeoutMs: 5000 }).catch(() => null);
      if (o?.status === 200) say(`    .. Artifacts operations so far: ${o.body.total} / ${o.body.cap || 'no cap'}${Object.keys(o.body.refused ?? {}).length ? ` (REFUSED: ${JSON.stringify(o.body.refused)})` : ''}`);
    }, 30_000);
    const code = await new Promise((resolve) => {
      e2eChild = spawn(process.execPath, e2eArgs, { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv({ ...OFFLINE_ENV, HOLDOUT_ARTIFACTS_ORIGIN: agentOrigin }) });
      const onData = (d) => {
        for (const l of String(d).split('\n')) if (l.trim()) say(`    ${l}`);
      };
      e2eChild.stdout.on('data', onData);
      e2eChild.stderr.on('data', onData);
      e2eChild.on('exit', (c, s) => resolve(c ?? (s ? 130 : 1)));
    });
    clearInterval(opsTimer);
    e2eChild = null;
    try {
      report = JSON.parse(fs.readFileSync(path.join(RESULTS, 'e2e-report.json'), 'utf8'));
    } catch {
      report = null;
    }
    if (code !== 0) warn(`the scenario exited with code ${code}`);
  }

  if (KEEP && !interrupted) {
    say(`\n    --keep: the dashboard stays up at ${API}/?project=${RUN}-shop ; press Ctrl-C to clean up and stop.`);
    await new Promise((r) => process.once('SIGINT', r));
    interrupted = 0; // the expected way to end a --keep run
  }
  return finish({ est, report, conf, startedAt });
}

async function finish({ est, report, conf, startedAt, exitReason = null }) {
  const opsRun = wk ? (await http('GET', '/api/ops').catch(() => null))?.body ?? null : null;
  const clean = await doCleanup(exitReason ? 'after a failure' : interrupted ? 'interrupted' : 'end of run');
  const opsAll = wk ? (await http('GET', '/api/ops').catch(() => null))?.body ?? null : null;
  const ops = opsAll ? { ...opsAll, beforeCleanup: opsRun?.total ?? null } : opsRun;
  step('Stopping local servers');
  if (wk) {
    const w = await stop(wk);
    ok(`wrangler ${w.graceful ? 'stopped' : 'killed'}${w.leftover.length ? `; LEFTOVER processes: ${w.leftover.join(', ')}` : ''}; port ${PORTS.worker} ${await portFree(PORTS.worker) ? 'is free' : 'IS STILL IN USE'}`);
    wk = null;
  }
  if (emu) {
    const m = await stop(emu);
    ok(`emulator ${m.graceful ? 'stopped' : 'killed'}`);
    emu = null;
  }
  if (watchdog?.pid) {
    try {
      process.kill(watchdog.pid, 'SIGTERM'); // cleanup is done; the watchdog has nothing left to guard
    } catch {
      /* gone */
    }
    watchdog = null;
  }
  // results: mask the account id in what the scenario wrote, then audit everything this run wrote
  if (fs.existsSync(RESULTS)) for (const f of fs.readdirSync(RESULTS)) {
    const p = path.join(RESULTS, f);
    if (fs.statSync(p).isFile() && accountId) fs.writeFileSync(p, fs.readFileSync(p, 'utf8').split(accountId).join('<account-id>'));
  }
  const audit = await auditCredentials([RESULTS], fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.startsWith(RUN)).map((f) => path.join(LOGS, f)) : []);
  let base = null;
  try {
    base = JSON.parse(fs.readFileSync(path.join(ROOT, 'results', 'e2e-receipts-report.json'), 'utf8'));
  } catch {
    /* no emulator baseline */
  }
  const md = summary({ est, report, base, conf, ops, clean, audit, startedAt, exitReason });
  if (fs.existsSync(RESULTS)) {
    fs.writeFileSync(path.join(RESULTS, 'summary.md'), redact(md));
    fs.writeFileSync(path.join(RESULTS, 'summary.json'), redact(JSON.stringify({ run: RUN, mode: MODE, estimate: est, ops, conformance: conf ? { ok: conf.ok, passed: conf.passed, failed: conf.failed, measurements: conf.measurements } : null, scenario: report?.summary ?? null, timings: report?.timings ?? null, revokeToRefusedMs: report?.revokeToRefusedMs ?? null, cleanup: clean, audit }, null, 2)) + '\n');
    fs.writeFileSync(path.join(LOGS, `${RUN}-transcript.txt`), lines.join('\n') + '\n', { mode: 0o600 });
  }
  step('Summary');
  for (const l of md.split('\n')) say(`  ${l}`);
  say(`\n  Files: ${path.relative(ROOT, RESULTS)}/summary.md (and .json, the e2e report and transcript${conf ? ', conformance.json' : ''}); logs/${RUN}-*`);
  const scenarioOk = report?.summary && report.summary.passed === report.summary.total;
  const cleanOk = clean && !clean.failed?.length;
  if (exitReason) return 4;
  if (interrupted) return 130;
  if (!cleanOk || audit.length) return 3;
  return scenarioOk ? 0 : 1;
}

async function portFree(port) {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

function onSignal() {
  interrupted++;
  if (interrupted === 1) {
    say('\n    Interrupted: stopping the scenario, then cleaning up (Ctrl-C twice more to abandon cleanup).');
    if (e2eChild?.pid) {
      try {
        process.kill(-e2eChild.pid, 'SIGTERM');
      } catch {
        /* gone */
      }
      setTimeout(() => {
        try {
          if (e2eChild?.pid) process.kill(-e2eChild.pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }, 5000).unref();
    }
  } else if (interrupted >= 3) {
    console.error(`\n    Abandoning cleanup. Leftover repos: npm run demo:real -- --cleanup-stale (ledger: ${path.relative(ROOT, LEDGER)})`);
    process.exit(130);
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch(async (e) => {
    if (e instanceof Blocked) say(`\n${B('BLOCKED:')} ${redact(e.message)}`);
    else say(`\n${B('ERROR:')} ${redact(e?.stack ?? e)}`);
    if (wk || emu) {
      process.exitCode = await finish({ est: estimate({ measured: loadMeasured(path.join(ROOT, 'results', 'e2e-receipts-report.json')) }), report: null, conf: null, startedAt: new Date(t0).toISOString(), exitReason: redact(e.message) }).catch(() => 4);
    } else {
      process.exitCode = e instanceof Blocked ? 2 : 4;
      if (fs.existsSync(LEDGER)) say(`    Nothing was left running. Ledger: ${path.relative(ROOT, LEDGER)}`);
    }
  });
