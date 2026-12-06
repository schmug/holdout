// CPU profile of the Worker's main isolate (all Durable Objects) through wrangler's inspector,
// summarized by function and by code area. Dynamic Workers run in their own isolates and are not
// in this profile: while they run, the main isolate shows as idle.
//
//   const r = await profileWorker({ inspectorPort: 8829, ms: 8000, out: 'results/tmp/x.cpuprofile' });
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function openSocket(url) {
  let WS = null;
  try {
    WS = require('ws'); // wrangler's dependency (core/worker/node_modules/ws)
  } catch {
    WS = null;
  }
  return new Promise((resolve, reject) => {
    const ws = WS ? new WS(url, { headers: { Origin: 'http://127.0.0.1' } }) : new WebSocket(url);
    const t = setTimeout(() => reject(new Error('inspector connect timeout')), 5000);
    const onOpen = () => {
      clearTimeout(t);
      resolve(ws);
    };
    if (WS) {
      ws.on('open', onOpen);
      ws.on('error', (e) => reject(e));
      ws.on('unexpected-response', (_q, res) => reject(new Error(`inspector HTTP ${res.statusCode}`)));
    } else {
      ws.onopen = onOpen;
      ws.onerror = (e) => reject(new Error(String(e?.message ?? 'websocket error')));
    }
  });
}

async function targets(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) return await r.json();
  } catch {
    /* fall back to /ws */
  }
  return [];
}

/** esbuild bundles mark each module with a "// <path>" line: map bundle lines to source modules. */
export function moduleMap(bundleText) {
  const marks = [];
  const lines = bundleText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^\/\/ ((?:\.\.\/|node_modules\/|src\/|\.\/)[^\s]+\.(?:m?[jt]s|json|html))$/.exec(lines[i]);
    if (m) marks.push({ line: i, module: m[1] });
  }
  return (line) => {
    let lo = 0;
    let hi = marks.length - 1;
    let best = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (marks[mid].line <= line) {
        best = marks[mid].module;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return best;
  };
}

function newestBundle(dir) {
  try {
    let best = null;
    for (const d of fs.readdirSync(dir)) {
      const f = `${dir}/${d}/index.js`;
      if (!fs.existsSync(f)) continue;
      const t = fs.statSync(f).mtimeMs;
      if (!best || t > best.t) best = { f, t };
    }
    return best ? fs.readFileSync(best.f, 'utf8') : null;
  } catch {
    return null;
  }
}

function area(url, fn, mod) {
  if (mod) {
    if (/isomorphic-git/.test(mod)) return 'isomorphic-git (objects, packs)';
    if (/pako/.test(mod)) return 'zlib (pako)';
    if (/diff3|xdiff|git\/src\/(merge|blame|xdiff)/.test(mod)) return 'git engine: merge/diff/blame';
    if (/git\/src\//.test(mod)) return 'git engine (transport, store, memfs)';
    if (/emulator\/client/.test(mod)) return 'Artifacts client';
    if (/src\/eval\//.test(mod)) return 'evaluation driver (suites, evidence)';
    if (/recipes\//.test(mod) || /recipe-runner|recipes\.ts/.test(mod)) return 'recipe runner';
    if (/src\/do\/trunk/.test(mod)) return 'TrunkDO';
    if (/src\/do\/intent/.test(mod)) return 'IntentDO';
    if (/src\/do\/ledger/.test(mod)) return 'LedgerDO';
    if (/src\/do\/radar/.test(mod)) return 'RadarDO';
    if (/src\/index|src\/lib|src\/git|src\/artifacts|src\/mcp/.test(mod)) return 'router, util, adapters';
    if (/node_modules/.test(mod)) return `deps: ${mod.split('node_modules/').pop().split('/')[0]}`;
    return mod;
  }
  const u = String(url);
  if (/isomorphic-git/.test(u)) return 'isomorphic-git (objects, packs)';
  if (/diff3|xdiff|merge\.ts|blame\.ts/.test(u)) return 'git engine: merge/diff/blame';
  if (/core\/git\/src|git\/src\//.test(u)) return 'git engine (transport, store)';
  if (/pako|inflate|deflate|zlib/.test(u + fn)) return 'zlib (pako)';
  if (/sha1|sha-1|hash/.test(u + fn)) return 'hashing';
  if (/eval\/|evaluator|harness/.test(u)) return 'evaluation driver';
  if (/do\/trunk/.test(u)) return 'TrunkDO';
  if (/do\/intent/.test(u)) return 'IntentDO';
  if (/do\/ledger/.test(u)) return 'LedgerDO';
  if (/do\/radar/.test(u)) return 'RadarDO';
  if (/recipes|runner/.test(u)) return 'recipe runner';
  if (/emulator\/client/.test(u)) return 'Artifacts client';
  if (!u) return fn === '(idle)' ? '(idle: waiting, or a Dynamic Worker running)' : fn === '(garbage collector)' ? 'garbage collector' : fn === '(program)' ? '(program: runtime, I/O, structured clone)' : '(native/runtime)';
  return 'other worker code';
}

export function summarize(prof, top = 25, lineToModule = null) {
  const nodes = new Map(prof.nodes.map((n) => [n.id, n]));
  const self = new Map();
  for (let i = 0; i < prof.samples.length; i++) self.set(prof.samples[i], (self.get(prof.samples[i]) ?? 0) + (prof.timeDeltas[i] ?? 0));
  const byFn = new Map();
  const byArea = new Map();
  let total = 0;
  for (const [id, us] of self) {
    const n = nodes.get(id);
    const fn = n.callFrame.functionName || '(anonymous)';
    const url = n.callFrame.url || '';
    const mod = lineToModule && url ? lineToModule(n.callFrame.lineNumber) : null;
    const key = `${fn} ${mod ?? url.split('/').slice(-2).join('/')}:${n.callFrame.lineNumber + 1}`;
    byFn.set(key, (byFn.get(key) ?? 0) + us);
    const a = area(url, fn, mod);
    byArea.set(a, (byArea.get(a) ?? 0) + us);
    total += us;
  }
  const pct = (us) => +((100 * us) / Math.max(1, total)).toFixed(1);
  return {
    totalMs: Math.round(total / 1000),
    byArea: [...byArea].sort((a, b) => b[1] - a[1]).map(([k, us]) => ({ area: k, ms: Math.round(us / 1000), pct: pct(us) })),
    topFunctions: [...byFn].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, us]) => ({ fn: k, ms: Math.round(us / 1000), pct: pct(us) })),
  };
}

export async function profileWorker({ inspectorPort = 8829, ms = 8000, out = null, intervalUs = 500, bundleDir = null } = {}) {
  const bundle = bundleDir ? newestBundle(bundleDir) : null;
  const lineToModule = bundle ? moduleMap(bundle) : null;
  const list = await targets(inspectorPort);
  const url = list.find((t) => t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? `ws://127.0.0.1:${inspectorPort}/ws`;
  const ws = await openSocket(url);
  let id = 0;
  const pending = new Map();
  const onMsg = (data) => {
    const m = JSON.parse(String(data));
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  if (ws.on) ws.on('message', onMsg);
  else ws.onmessage = (ev) => onMsg(ev.data);
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const i = ++id;
      const t = setTimeout(() => reject(new Error(`${method} timed out`)), 30_000);
      pending.set(i, (m) => {
        clearTimeout(t);
        if (m.error) reject(new Error(`${method}: ${m.error.message}`));
        else resolve(m.result);
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  try {
    await call('Profiler.enable');
    await call('Profiler.setSamplingInterval', { interval: intervalUs }).catch(() => {});
    await call('Profiler.start');
    await new Promise((r) => setTimeout(r, ms));
    const { profile } = await call('Profiler.stop');
    if (out) fs.writeFileSync(out, JSON.stringify(profile));
    return { ms, file: out, ...summarize(profile, 25, lineToModule) };
  } finally {
    try {
      ws.close();
    } catch {
      /* closed */
    }
  }
}
