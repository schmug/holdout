// Optional: runs client.mjs inside a real workerd isolate against the emulator.
// Skipped unless a workerd binary is found: $WORKERD_BIN, ./node_modules/.bin/workerd,
// or `workerd` on PATH. (npm i -D workerd   or   WORKERD_BIN=/path/to/workerd node --test)
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PORT_RANGE,
  bearerEnv,
  commitFiles,
  gitOk,
  isPortFree,
  makeGitEnv,
  restClient,
  startEmulatorProcess,
  waitFor,
} from '../harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function findWorkerd() {
  const candidates = [process.env.WORKERD_BIN, path.join(ROOT, 'node_modules', '.bin', 'workerd')].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const which = spawnSync('sh', ['-c', 'command -v workerd'], { encoding: 'utf8' });
  return which.status === 0 ? which.stdout.trim() : null;
}

const WORKERD = findWorkerd();

describe('client.mjs inside workerd', { skip: WORKERD ? false : 'no workerd binary (set WORKERD_BIN)' }, () => {
  let work;
  let emu;
  let wd;
  let wdPort;
  let wdOutput = '';
  const NS = 'workerd';

  before(async () => {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), 'emu-workerd-'));
    emu = await startEmulatorProcess();
    for (const p of PORT_RANGE) {
      if (p !== emu.port && (await isPortFree(p))) {
        wdPort = p;
        break;
      }
    }
    assert.ok(wdPort, 'free port for workerd');
    await fsp.copyFile(path.join(ROOT, 'client.mjs'), path.join(work, 'client.mjs'));
    await fsp.copyFile(path.join(ROOT, 'workerd-smoke', 'worker.mjs'), path.join(work, 'worker.mjs'));
    const config = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .smoke),
    (name = "internet", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:${wdPort}", http = (), service = "main") ],
);

const smoke :Workerd.Worker = (
  modules = [
    (name = "worker.mjs", esModule = embed "worker.mjs"),
    (name = "client.mjs", esModule = embed "client.mjs"),
  ],
  compatibilityDate = "2025-09-01",
  bindings = [
    (name = "EMU_BASE", text = "${emu.baseUrl}"),
    (name = "EMU_ACCOUNT", text = "${emu.account}"),
    (name = "EMU_NAMESPACE", text = "${NS}"),
    (name = "EMU_TOKEN", text = "${emu.apiToken}"),
  ],
);
`;
    await fsp.writeFile(path.join(work, 'config.capnp'), config);
    wd = spawn(WORKERD, ['serve', path.join(work, 'config.capnp')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
    wd.stdout.on('data', (d) => (wdOutput += d));
    wd.stderr.on('data', (d) => (wdOutput += d));
    await waitFor(
      async () => {
        if (wd.exitCode !== null) throw new Error(`workerd exited: ${wdOutput}`);
        return !(await isPortFree(wdPort));
      },
      { timeoutMs: 20_000, message: 'workerd to listen' },
    );
  });

  after(async () => {
    if (wd && wd.exitCode === null) {
      wd.kill('SIGTERM');
      await new Promise((r) => wd.once('exit', r));
    }
    await emu?.stop();
    if (work) await fsp.rm(work, { recursive: true, force: true });
  });

  it('runs the binding surface (create/get/info/tokens/list/fork/read*/delete) in workerd', async (t) => {
    // Seed a repo with content using the git CLI so the worker can read files.
    const genv = makeGitEnv(work);
    const api = restClient(emu, NS);
    const created = (await api('POST', '/repos', { name: 'content' })).json.result;
    const wt = path.join(work, 'wt');
    await gitOk(['init', '-q', '-b', 'main', wt], { env: genv });
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const head = await commitFiles(wt, genv, { 'README.md': 'hello from git\n', 'logo.png': png }, 'seed content');
    await gitOk(['push', '-q', created.remote, 'main'], { cwd: wt, env: { ...genv, ...bearerEnv(created.token) } });

    const res = await fetch(`http://127.0.0.1:${wdPort}/?content=content`);
    const out = await res.json();
    t.diagnostic(`workerd ${spawnSync(WORKERD, ['--version'], { encoding: 'utf8' }).stdout.trim()}`);
    assert.equal(res.status, 200, JSON.stringify(out, null, 2) + wdOutput);
    assert.equal(out.ok, true, JSON.stringify(out.results));
    assert.equal(out.created.tokenShape, true);
    assert.equal(out.created.defaultBranch, 'main');
    assert.equal(out.info.description, 'from workerd');
    assert.equal(out.info.readOnly, false);
    assert.equal(out.tokenListed, true);
    assert.equal(out.revokedByPlaintext, true, 'crypto.subtle token-id derivation works in workerd');
    assert.equal(out.revokedState, 'revoked');
    assert.ok(out.listTotal >= 2);
    assert.deepEqual(out.emptyLog, []);
    assert.equal(out.missingFile, null);
    assert.ok(out.forkObjects >= 0);
    assert.equal(out.duplicateCode, 'ALREADY_EXISTS');
    assert.equal(out.duplicateName, 'ArtifactsError');
    assert.equal(out.ttlCode, 'INVALID_TTL');
    assert.equal(out.hasDispose, true);
    assert.equal(out.deleted, true);
    assert.equal(out.deletedAgain, false);
    assert.equal(out.content.readmeType, 'text/markdown;charset=utf-8');
    assert.equal(out.content.readmeText, 'hello from git\n');
    assert.equal(out.content.pngType, 'image/png');
    assert.deepEqual(out.content.pngBytes, [...png]);
    assert.deepEqual(out.content.logHashes, [head]);
    assert.equal(out.content.commitMessage, 'seed content\n');
    assert.deepEqual(out.content.treeNames, ['README.md', 'logo.png']);
    assert.equal(out.content.blobText, 'hello from git\n');
  });
});
