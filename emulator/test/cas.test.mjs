// Compare-and-swap semantics for concurrent pushes (what holdout's integrator relies on).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  FLUSH,
  bearerEnv,
  commitFiles,
  git,
  gitOk,
  makeGitEnv,
  parsePktLines,
  pkt,
  restClient,
  startEmulatorProcess,
  startWebhookReceiver,
  waitFor,
} from '../harness.mjs';

const NS = 'cas';
const PUSHED = 'cf.artifacts.repo.pushed';
const REJECTED = /\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|stale info|failed to update ref|cannot lock ref/;

describe('CAS: concurrent pushes to one branch', () => {
  let work;
  let receiver;
  let emu;
  let api;
  let genv;
  let repo;
  let authEnv;
  const clones = {};

  const head = async () => (await api('GET', '/repos/race/log?limit=1')).json.result[0]?.hash;
  const setFaults = (faults) =>
    fetch(`${emu.baseUrl}/__emulator/faults`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(faults),
    }).then((r) => r.json());

  // Brings a clone to `base` (the current remote head) and commits one file on top.
  async function commitOn(dir, base, file) {
    await gitOk(['fetch', '-q', 'origin'], { cwd: dir, env: authEnv });
    await gitOk(['reset', '-q', '--hard', base], { cwd: dir, env: genv });
    return commitFiles(dir, genv, { [file]: `${file}\n` }, `add ${file}`);
  }

  async function race(label, pushArgs) {
    const base = await head();
    const [ca, cb] = await Promise.all([commitOn(clones.a, base, `${label}-a.txt`), commitOn(clones.b, base, `${label}-b.txt`)]);
    const [ra, rb] = await Promise.all([
      git(['push', '--porcelain', ...pushArgs(base), 'origin', 'main'], { cwd: clones.a, env: authEnv }),
      git(['push', '--porcelain', ...pushArgs(base), 'origin', 'main'], { cwd: clones.b, env: authEnv }),
    ]);
    const results = [
      { who: 'a', r: ra, commit: ca },
      { who: 'b', r: rb, commit: cb },
    ];
    const winners = results.filter((x) => x.r.code === 0);
    const losers = results.filter((x) => x.r.code !== 0);
    const dump = results.map((x) => `[${x.who}] code=${x.r.code}\n${x.r.stdout}${x.r.stderr}`).join('\n');
    assert.equal(winners.length, 1, `exactly one push must win:\n${dump}`);
    assert.equal(losers.length, 1, dump);
    const loserOut = losers[0].r.stdout + losers[0].r.stderr;
    assert.match(loserOut, REJECTED, dump);
    assert.equal(await head(), winners[0].commit, 'branch points at the winner');
    const ev = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.after === winners[0].commit);
    assert.equal(ev.payload.before, base);
    assert.deepEqual(ev.payload.commits.map((c) => c.id), [winners[0].commit]);
    return {
      base,
      winner: winners[0],
      loser: losers[0],
      serverSide: /\[remote rejected\]/.test(loserOut),
      loserOut,
    };
  }

  before(async () => {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), 'emu-cas-'));
    genv = makeGitEnv(work);
    receiver = await startWebhookReceiver();
    emu = await startEmulatorProcess({ webhooks: [receiver.url], extraArgs: ['--atomic'] });
    api = restClient(emu, NS);
    const r = await api('POST', '/repos', { name: 'race' });
    assert.equal(r.status, 200, r.text);
    repo = r.json.result;
    authEnv = { ...genv, ...bearerEnv(repo.token) };
    const seed = path.join(work, 'seed');
    await gitOk(['init', '-q', '-b', 'main', seed], { env: genv });
    await commitFiles(seed, genv, { 'README.md': 'race\n' }, 'seed');
    await gitOk(['push', '-q', repo.remote, 'main'], { cwd: seed, env: authEnv });
    for (const n of ['a', 'b']) {
      clones[n] = path.join(work, n);
      await gitOk(['clone', '-q', repo.remote, clones[n]], { env: authEnv });
    }
  });

  after(async () => {
    await emu?.stop();
    await receiver?.close();
    await fsp.rm(work, { recursive: true, force: true });
  });

  it('natural races: exactly one of two concurrent fast-forward pushes wins (10 rounds)', async (t) => {
    let serverSide = 0;
    for (let round = 0; round < 10; round++) {
      const res = await race(`ff${round}`, () => []);
      if (res.serverSide) serverSide++;
      assert.ok(!receiver.events.some((e) => e.type === PUSHED && e.payload.after === res.loser.commit), 'loser produced no event');
    }
    t.diagnostic(`server-side rejections: ${serverSide}/10; client-side (fresh advertisement): ${10 - serverSide}/10`);
  });

  it('forced overlap (receivePackDelayMs): the stale push is rejected by the server, not the client', async (t) => {
    await setFaults({ receivePackDelayMs: 400 });
    try {
      for (let round = 0; round < 3; round++) {
        const res = await race(`slow${round}`, () => []);
        assert.ok(res.serverSide, `expected a server-side rejection, got:\n${res.loserOut}`);
        assert.match(res.loserOut, /failed to update ref|cannot lock ref/);
        if (round === 0) t.diagnostic(`loser output:\n${res.loserOut.trim()}`);
      }
    } finally {
      await setFaults({ receivePackDelayMs: 0 });
    }
  });

  it('--force-with-lease=<ref>:<expected> races: exactly one wins, server enforces the lease', async () => {
    await setFaults({ receivePackDelayMs: 400 });
    try {
      for (let round = 0; round < 2; round++) {
        const res = await race(`lease${round}`, (base) => [`--force-with-lease=main:${base}`]);
        assert.ok(res.serverSide, res.loserOut);
      }
    } finally {
      await setFaults({ receivePackDelayMs: 0 });
    }
  });

  async function rawReceivePack(commands, packStdin, cwd, caps = 'report-status') {
    const pack = packStdin
      ? (await gitOk(['pack-objects', '--stdout', '--revs', '-q'], { cwd, env: genv, input: packStdin })).stdoutBuf
      : Buffer.alloc(0);
    const lines = commands.map((c, i) => pkt(i === 0 ? `${c}\0${caps} agent=cas-test\n` : `${c}\n`));
    const res = await fetch(`${repo.remote}/git-receive-pack`, {
      method: 'POST',
      headers: { authorization: `Bearer ${repo.token}`, 'content-type': 'application/x-git-receive-pack-request' },
      body: Buffer.concat([...lines, FLUSH, pack]),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/x-git-receive-pack-result');
    return parsePktLines(Buffer.from(await res.arrayBuffer()))
      .filter((l) => l.data)
      .map((l) => l.data.toString().replace(/\n$/, ''));
  }

  it('server-side CAS: a receive-pack command whose old-oid is stale is rejected; ref unchanged', async (t) => {
    const H = await head();
    const c1 = await commitOn(clones.a, H, 'raw-winner.txt');
    await gitOk(['push', '-q', 'origin', 'main'], { cwd: clones.a, env: authEnv });
    assert.equal(await head(), c1);

    // Clone b builds a commit on H (stale) and sends "H -> c2" directly, bypassing client checks.
    await gitOk(['fetch', '-q', 'origin'], { cwd: clones.b, env: authEnv });
    await gitOk(['reset', '-q', '--hard', H], { cwd: clones.b, env: genv });
    const c2 = await commitFiles(clones.b, genv, { 'raw-loser.txt': 'x\n' }, 'raw loser');
    const report = await rawReceivePack([`${H} ${c2} refs/heads/main`], `${c2}\n^${H}\n`, clones.b);
    t.diagnostic(`report-status: ${JSON.stringify(report)}`);
    assert.equal(report[0], 'unpack ok');
    assert.match(report[1], /^ng refs\/heads\/main .+/);
    assert.equal(await head(), c1, 'ref unchanged after CAS failure');

    // Same request with the correct old-oid succeeds.
    const c3 = await commitOn(clones.b, c1, 'raw-ok.txt');
    const ok = await rawReceivePack([`${c1} ${c3} refs/heads/main`], `${c3}\n^${c1}\n`, clones.b);
    assert.deepEqual(ok, ['unpack ok', `ok refs/heads/main`]);
    assert.equal(await head(), c3);
    const ev = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.after === c3);
    assert.equal(ev.payload.before, c1);
  });

  it('atomic multi-ref push: one stale command rejects the whole push', async () => {
    const H = await head();
    await gitOk(['fetch', '-q', 'origin'], { cwd: clones.b, env: authEnv });
    await gitOk(['reset', '-q', '--hard', H], { cwd: clones.b, env: genv });
    const c = await commitFiles(clones.b, genv, { 'atomic.txt': 'a\n' }, 'atomic');
    const stale = '1'.repeat(40);
    const report = await rawReceivePack(
      [`${'0'.repeat(40)} ${c} refs/heads/side`, `${stale} ${c} refs/heads/main`],
      `${c}\n^${H}\n`,
      clones.b,
      'report-status atomic',
    );
    assert.equal(report[0], 'unpack ok');
    assert.ok(report.slice(1).every((l) => l.startsWith('ng ')), JSON.stringify(report));
    assert.equal(await head(), H);
    const refs = await gitOk(['ls-remote', repo.remote], { env: authEnv });
    assert.doesNotMatch(refs.stdout, /refs\/heads\/side/);
  });

  it('pushes to different repos are not serialized against each other', async () => {
    const other = (await api('POST', '/repos', { name: 'other' })).json.result;
    const seedOther = path.join(work, 'seed-other');
    await gitOk(['init', '-q', '-b', 'main', seedOther], { env: genv });
    await commitFiles(seedOther, genv, { 'o.txt': 'o\n' }, 'other seed');
    await setFaults({ receivePackDelayMs: 600 });
    try {
      const H = await head();
      const c = await commitOn(clones.a, H, 'parallel.txt');
      const t0 = Date.now();
      const [r1, r2] = await Promise.all([
        git(['push', '-q', 'origin', 'main'], { cwd: clones.a, env: authEnv }),
        git(['push', '-q', other.remote, 'main'], { cwd: seedOther, env: { ...genv, ...bearerEnv(other.token) } }),
      ]);
      const elapsed = Date.now() - t0;
      assert.equal(r1.code, 0, r1.stderr);
      assert.equal(r2.code, 0, r2.stderr);
      assert.ok(elapsed < 1150, `two delayed pushes to different repos ran in parallel (${elapsed}ms)`);
      assert.equal(await head(), c);
    } finally {
      await setFaults({ receivePackDelayMs: 0 });
    }
    await waitFor(() => receiver.events.some((e) => e.type === PUSHED && e.source.repoName === 'other'), { message: 'other push event' });
  });
});
