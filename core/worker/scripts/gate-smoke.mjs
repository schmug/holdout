// Offline smoke of the gate Worker in workerd (wrangler dev --local) against the emulator: bootstrap,
// an intake push event, status. Check reports go over a service binding and are covered by
// test/gate.test.mjs; this only proves the DO + git wiring runs in workerd. Stops everything it starts.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ROOT, WRANGLER, cleanEnv, OFFLINE_ENV, sleep } from './lib/procs.mjs';
import { restClient, startEmulatorProcess } from '../../../emulator/harness.mjs';

const NS = 'holdout';
const PORT = 8841;
const emu = await startEmulatorProcess();
let wr = null;
const fail = (m) => { console.error(`FAIL ${m}`); process.exitCode = 1; };
try {
  const rest = restClient(emu, NS);
  const canon = (await rest('POST', '/repos', { name: 'holdout' })).json.result;
  const intake = (await rest('POST', '/repos', { name: 'holdout-work' })).json.result;
  const { load } = await import('../test/_bundle.mjs');
  const engine = await load('src/git-engine.ts');
  const toks = { holdout: canon.token, 'holdout-work': intake.token };
  const dev = engine.createEngineGitOps({ env: { EMULATOR_URL: emu.baseUrl, NAMESPACE: NS }, tokens: { get: async (r) => toks[r] }, readScope: 'write' });
  const author = { name: 'dev', email: 'dev@holdout.invalid' };
  const root = await dev.commitFiles({ files: { 'a.txt': 'a\n' }, parents: [], message: 'root', author });
  await dev.push('holdout', 'main', root, null);
  await dev.push('holdout-work', 'main', root, null);
  const c = await dev.commitFiles({ files: { 'a.txt': 'b\n' }, parents: [root], message: 'change', author });
  await dev.push('holdout-work', 'refs/heads/land/feat', c, null);

  // local config: the gate config minus the remote-only bindings (Artifacts, queue)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-gate-smoke-'));
  const cfg = path.join(ROOT, '.wrangler-gate-smoke.jsonc');
  fs.writeFileSync(cfg, JSON.stringify({
    name: 'holdout-gate-smoke', main: 'src/gate-worker.ts', compatibility_date: '2026-09-30', compatibility_flags: ['nodejs_compat'],
    durable_objects: { bindings: [{ name: 'GATE', class_name: 'GateDO' }] }, migrations: [{ tag: 'v1', new_sqlite_classes: ['GateDO'] }],
    vars: { NAMESPACE: NS, ACCOUNT_ID: '0123456789abcdef0123456789abcdef', EMULATOR_URL: emu.baseUrl, REPO_PREFIX: 'holdout', GATE_CANONICAL_REPO: 'holdout', GATE_INTAKE_REPO: 'holdout-work', GATE_REQUIRED_CHECKS: 'unit', GATE_PIPELINE: 'p@1', MAX_OPS: '200' },
  }));
  wr = spawn(process.execPath, [WRANGLER, 'dev', '--local', '--config', cfg, '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', dir, '--inspector-port', '8849'], { cwd: ROOT, env: cleanEnv(OFFLINE_ENV), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  wr.stdout.on('data', (d) => (out += d)); wr.stderr.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await sleep(250); }
  const st0 = await (await fetch(`${base}/gate`)).json();
  if (st0.main !== root) fail(`bootstrap main ${st0.main} != ${root}`);
  const ev = { type: 'cf.artifacts.repo.pushed', source: { type: 'artifacts.repo', namespace: NS, repoName: 'holdout-work' }, payload: { ref: 'refs/heads/land/feat', before: '0'.repeat(40), after: c }, metadata: { accountId: '0123456789abcdef0123456789abcdef' } };
  const r = await (await fetch(`${base}/events`, { method: 'POST', body: JSON.stringify(ev) })).json();
  if (r.routed !== 'intake') fail(`routed ${JSON.stringify(r)}`);
  const st1 = await (await fetch(`${base}/gate`)).json();
  const req = st1.requests?.feat;
  if (!req || req.sha !== c || req.status !== 'waiting' || req.missing?.[0] !== 'unit') fail(`request ${JSON.stringify(req)}`);
  const leaked = Object.values(toks).some((t) => out.includes(String(t).split('?')[0]) || JSON.stringify(st1).includes(String(t).split('?')[0]));
  if (leaked) fail('token in wrangler output or status');
  if ((await (await fetch(`${base}/nope`)).json()).error !== 'not found') fail('unknown route');
  console.log(JSON.stringify({ bootstrapMain: st0.main === root, routed: r.routed, request: req, tokenLeak: leaked }));
  fs.rmSync(cfg, { force: true });
} finally {
  if (wr) { wr.kill('SIGINT'); await sleep(1500); if (wr.exitCode === null) wr.kill('SIGKILL'); }
  await emu.stop();
}
