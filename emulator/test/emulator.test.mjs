// End-to-end: git CLI + control-plane REST + events against a real emulator process.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  ACCOUNT_ID,
  DELIM,
  FLUSH,
  ZERO_OID,
  basicUrl,
  bearerEnv,
  commitFiles,
  findProcessesWithEnv,
  git,
  gitOk,
  isPortFree,
  makeGitEnv,
  parsePktLines,
  pkt,
  restClient,
  startEmulatorProcess,
  startWebhookReceiver,
  tokenSecret,
  waitFor,
  PORT_RANGE,
} from '../harness.mjs';

const NS = 'holdout';
const TOKEN_RE = /^art_v1_[0-9a-f]{40}\?expires=\d+$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PUSHED = 'cf.artifacts.repo.pushed';

describe('Artifacts emulator end-to-end (git CLI + REST + events)', () => {
  let work;
  let receiver;
  let emu;
  let api;
  let genv;
  const issued = []; // every plaintext token handed out, for the log/state leak checks
  const remember = (t) => {
    issued.push(t);
    return t;
  };
  const s = {}; // state shared by the ordered tests below
  const head = async (repo = 'app') => (await api('GET', `/repos/${repo}/log?limit=1`)).json.result[0]?.hash;
  const emuJson = async (p, init) => (await fetch(`${emu.baseUrl}${p}`, init)).json();

  before(async () => {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), 'emu-e2e-'));
    genv = makeGitEnv(work);
    receiver = await startWebhookReceiver();
    emu = await startEmulatorProcess({ webhooks: [receiver.url], extraArgs: ['--webhook-backoff-ms', '100', '--fork-default-branch-only'] });
    api = restClient(emu, NS);
  });

  after(async () => {
    await emu?.stop();
    await receiver?.close();
    await fsp.rm(work, { recursive: true, force: true });
  });

  it('REST: rejects missing/invalid API tokens and foreign accounts', async () => {
    let r = await api('GET', '/repos', undefined, { auth: false });
    assert.equal(r.status, 401);
    assert.equal(r.json.success, false);
    assert.equal(r.json.errors[0].code, 10000);
    r = await api('GET', '/repos', undefined, { auth: false, headers: { authorization: 'Bearer wrong' } });
    assert.equal(r.status, 401);
    const res = await fetch(
      `${emu.baseUrl}/client/v4/accounts/ffffffffffffffffffffffffffffffff/artifacts/namespaces/${NS}/repos`,
      { headers: { authorization: `Bearer ${emu.apiToken}` } },
    );
    assert.equal(res.status, 403);
    await res.text();
    r = await api('GET', '/repos');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.result, []);
    assert.deepEqual(r.json.errors, []);
    assert.equal(r.json.success, true);
    r = await api('GET', '/nope');
    assert.equal(r.status, 404);
    assert.equal(r.json.errors[0].code, 7000);
  });

  it('REST: creates a repo (namespace auto-created) and validates input', async () => {
    const r = await api('POST', '/repos', { name: 'app', description: 'the app' });
    assert.equal(r.status, 200, r.text);
    const res = r.json.result;
    assert.deepEqual(Object.keys(res).sort(), ['default_branch', 'description', 'id', 'name', 'remote', 'token']);
    assert.match(res.id, /^[0-9a-f]{32}$/);
    assert.equal(res.name, 'app');
    assert.equal(res.description, 'the app');
    assert.equal(res.default_branch, 'main');
    assert.equal(res.remote, `${emu.baseUrl}/git/${NS}/app.git`);
    assert.match(res.token, TOKEN_RE);
    const exp = Number(res.token.split('?expires=')[1]);
    assert.ok(Math.abs(exp - (Date.now() / 1000 + 86400)) < 120, 'default TTL is 86400s');
    s.app = res;
    remember(res.token);

    let d = await api('POST', '/repos', { name: 'app' });
    assert.equal(d.status, 409);
    assert.equal(d.json.errors[0].code, 10005);
    for (const bad of ['-x', '.x', '_x', 'a/b', 'a b', '', 'ü', 'x'.repeat(101), 42]) {
      d = await api('POST', '/repos', { name: bad });
      assert.equal(d.status, 400, `name ${JSON.stringify(bad)}`);
      assert.equal(d.json.errors[0].code, 10002, `name ${JSON.stringify(bad)}`);
    }
    d = await api('POST', '/repos', { name: 'okname', default_branch: 'bad..branch' });
    assert.equal(d.status, 400);
    assert.equal(d.json.errors[0].code, 10001);
    d = await api('POST', '/repos', { name: 'okname', read_only: 'yes' });
    assert.equal(d.status, 400);

    const dev = await api('POST', '/repos', { name: 'dev.repo_1-x', default_branch: 'trunk' });
    assert.equal(dev.status, 200, dev.text);
    assert.equal(dev.json.result.default_branch, 'trunk');
    remember(dev.json.result.token);

    const g = await api('GET', '/repos/app');
    assert.equal(g.status, 200);
    assert.deepEqual(Object.keys(g.json.result).sort(), [
      'created_at', 'default_branch', 'description', 'id', 'last_push_at', 'name', 'read_only', 'remote', 'source', 'updated_at',
    ]);
    assert.equal(g.json.result.last_push_at, null);
    assert.equal(g.json.result.source, null);
    assert.equal(g.json.result.read_only, false);
    assert.match(g.json.result.created_at, ISO_RE);
    assert.equal((await api('GET', '/repos/missing')).status, 404);

    const ev = await receiver.waitForEvent((e) => e.type === 'cf.artifacts.repo.created' && e.source.repoName === 'app');
    assert.deepEqual(ev.source, { type: 'artifacts.repo', namespace: NS, repoName: 'app' });
    assert.deepEqual(Object.keys(ev.payload).sort(), ['createdAt', 'defaultBranch', 'description', 'lastPushAt', 'readOnly', 'repoId', 'updatedAt']);
    assert.equal(ev.payload.repoId, res.id);
    assert.equal(ev.payload.defaultBranch, 'main');
    assert.equal(ev.payload.lastPushAt, null);
    assert.equal(ev.metadata.accountId, ACCOUNT_ID);
  });

  it('git: pushes with Bearer auth supplied via GIT_CONFIG_COUNT env (http.extraHeader)', async () => {
    s.wt = path.join(work, 'wt');
    await gitOk(['init', '-q', '-b', 'main', s.wt], { env: genv });
    s.c1 = await commitFiles(s.wt, genv, { 'README.md': '# app\n' }, 'first commit');
    s.c2 = await commitFiles(s.wt, genv, { 'src/index.js': 'export default 1;\n' }, 'second commit\n\nwith a body');
    const r = await git(['push', s.app.remote, 'main'], { cwd: s.wt, env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(r.code, 0, r.stderr);
    const info = (await api('GET', '/repos/app')).json.result;
    assert.match(info.last_push_at, ISO_RE);
  });

  it('events: pushed event carries ref/before/after/commits and is delivered asynchronously', async () => {
    const ev = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.after === s.c2);
    assert.deepEqual(Object.keys(ev).sort(), ['metadata', 'payload', 'source', 'type']);
    assert.deepEqual(ev.source, { type: 'artifacts.repo', namespace: NS, repoName: 'app' });
    assert.deepEqual(Object.keys(ev.payload).sort(), ['after', 'before', 'commits', 'commitsTruncated', 'ref', 'totalCommitsCount']);
    assert.equal(ev.payload.ref, 'refs/heads/main');
    assert.equal(ev.payload.before, ZERO_OID);
    assert.deepEqual(ev.payload.commits.map((c) => c.id), [s.c1, s.c2], 'oldest first');
    assert.equal(ev.payload.totalCommitsCount, 2);
    assert.equal(ev.payload.commitsTruncated, false);
    const [first, second] = ev.payload.commits;
    assert.deepEqual(Object.keys(first).sort(), ['author', 'committer', 'id', 'message', 'messageTruncated', 'parents', 'timestamp']);
    assert.equal(first.message, 'first commit\n');
    assert.equal(second.message, 'second commit\n\nwith a body\n');
    assert.equal(first.messageTruncated, false);
    assert.match(first.timestamp, ISO_RE);
    assert.deepEqual(first.author, { name: 'Test Agent', email: 'agent@example.com' });
    assert.deepEqual(first.committer, { name: 'Test Agent', email: 'agent@example.com' });
    assert.deepEqual(first.parents, []);
    assert.deepEqual(second.parents, [s.c1]);
    assert.deepEqual(ev.metadata, {
      accountId: ACCOUNT_ID,
      eventSubscriptionId: 'local',
      eventSchemaVersion: 1,
      eventTimestamp: ev.metadata.eventTimestamp,
    });
    assert.match(ev.metadata.eventTimestamp, ISO_RE);

    const log = await emuJson(`/__emulator/events?type=${PUSHED}&repo=app`);
    const rec = log.events.find((r) => r.event.payload.after === s.c2);
    assert.ok(rec, 'event is in the emulator delivery log');
    assert.equal(rec.deliveries.length, 1);
    assert.equal(rec.deliveries[0].url, receiver.url);
    assert.equal(rec.deliveries[0].status, 'delivered');
    const attempt = receiver.attempts.find((a) => a.event?.payload?.after === s.c2);
    assert.equal(attempt.headers['content-type'], 'application/json');
  });

  it('git: pushes with HTTP Basic (token secret as URL password, and via a credential helper)', async () => {
    s.c3 = await commitFiles(s.wt, genv, { 'CHANGELOG.md': 'v1\n' }, 'third commit');
    let r = await git(['push', basicUrl(s.app.remote, s.app.token), 'main'], { cwd: s.wt, env: genv });
    assert.equal(r.code, 0, r.stderr);
    s.c4 = await commitFiles(s.wt, genv, { 'CHANGELOG.md': 'v2\n' }, 'fourth commit');
    // credential helper + explicit protocol v1 for the push
    const helper = '!f() { test "$1" = get && echo username=agent && echo "password=$ARTIFACTS_SECRET"; }; f';
    r = await git(['-c', `credential.helper=${helper}`, '-c', 'protocol.version=1', 'push', s.app.remote, 'main'], {
      cwd: s.wt,
      env: { ...genv, ARTIFACTS_SECRET: tokenSecret(s.app.token) },
    });
    assert.equal(r.code, 0, r.stderr);
    // Header variants: Basic with the full token (incl. ?expires=), Bearer with the bare secret.
    for (const authorization of [
      `Basic ${Buffer.from(`x:${s.app.token}`).toString('base64')}`,
      `Bearer ${tokenSecret(s.app.token)}`,
    ]) {
      const res = await fetch(`${s.app.remote}/info/refs?service=git-receive-pack`, { headers: { authorization } });
      assert.equal(res.status, 200, authorization.split(' ')[0]);
      await res.text();
    }
    // The remote also answers without the .git suffix.
    const bare = s.app.remote.replace(/\.git$/, '');
    const ls = await git(['ls-remote', bare], { env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(ls.code, 0, ls.stderr);
    assert.match(ls.stdout, new RegExp(`^${s.c4}\\trefs/heads/main$`, 'm'));
    const ev4 = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.after === s.c4);
    assert.equal(ev4.payload.before, s.c3);
    assert.deepEqual(ev4.payload.commits.map((c) => c.id), [s.c4]);
    assert.equal(ev4.payload.totalCommitsCount, 1);
    const ev3 = receiver.events.find((e) => e.type === PUSHED && e.payload.after === s.c3);
    assert.equal(ev3.payload.before, s.c2);
  });

  it('git: unauthenticated or bad credentials get 401 + WWW-Authenticate: Basic realm="artifacts"', async () => {
    for (const init of [
      {},
      { headers: { authorization: `Bearer art_v1_${'0'.repeat(40)}` } },
      { headers: { authorization: `Basic ${Buffer.from('agent:not-a-token').toString('base64')}` } },
      { headers: { authorization: 'Token abc' } },
    ]) {
      const res = await fetch(`${s.app.remote}/info/refs?service=git-upload-pack`, init);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), 'Basic realm="artifacts"');
      await res.text();
    }
    const post = await fetch(`${s.app.remote}/git-receive-pack`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-git-receive-pack-request' },
      body: FLUSH,
    });
    assert.equal(post.status, 401);
    await post.text();
    const r = await git(['ls-remote', s.app.remote], { env: genv });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /terminal prompts disabled|Authentication failed|401/);
    const missing = await fetch(`${emu.baseUrl}/git/${NS}/nope.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Bearer ${s.app.token}` },
    });
    assert.equal(missing.status, 404);
    await missing.text();
    const dumb = await fetch(`${s.app.remote}/info/refs`, { headers: { authorization: `Bearer ${s.app.token}` } });
    assert.equal(dumb.status, 403, 'dumb HTTP is refused');
    await dumb.text();
  });

  it('git: clones with a read token over protocol v2, v1 and v0', async () => {
    const r = await api('POST', '/tokens', { repo: 'app', scope: 'read', ttl: 3600 });
    assert.equal(r.status, 200, r.text);
    const t = r.json.result;
    remember(t.plaintext);
    assert.deepEqual(Object.keys(t).sort(), ['expires_at', 'id', 'plaintext', 'scope']);
    assert.match(t.id, /^[0-9a-z]{16}$/);
    assert.equal(t.scope, 'read');
    assert.match(t.plaintext, TOKEN_RE);
    assert.match(t.expires_at, ISO_RE);
    assert.equal(Number(t.plaintext.split('?expires=')[1]) * 1000, Date.parse(t.expires_at));
    s.read = t;
    for (const v of ['2', '1', '0']) {
      const dest = path.join(work, `clone-v${v}`);
      const c = await git(['-c', `protocol.version=${v}`, 'clone', '-q', s.app.remote, dest], {
        env: { ...genv, ...bearerEnv(t.plaintext) },
      });
      assert.equal(c.code, 0, c.stderr);
      assert.equal((await gitOk(['rev-parse', 'HEAD'], { cwd: dest, env: genv })).stdout.trim(), s.c4);
      assert.equal(await fsp.readFile(path.join(dest, 'README.md'), 'utf8'), '# app\n');
    }
    const shallow = path.join(work, 'clone-shallow');
    const c = await git(['clone', '-q', '--depth', '1', basicUrl(s.app.remote, t.plaintext), shallow], { env: genv });
    assert.equal(c.code, 0, c.stderr);
    assert.equal((await gitOk(['rev-list', '--count', 'HEAD'], { cwd: shallow, env: genv })).stdout.trim(), '1');
    const res = await fetch(`${s.app.remote}/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Bearer ${t.plaintext}`, 'git-protocol': 'version=2' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/x-git-upload-pack-advertisement');
    assert.match(await res.text(), /version 2/);
  });

  it('git: a read token cannot push (403)', async () => {
    const doomed = await commitFiles(s.wt, genv, { 'x.txt': 'x\n' }, 'should not land');
    const r = await git(['push', s.app.remote, 'main'], { cwd: s.wt, env: { ...genv, ...bearerEnv(s.read.plaintext) } });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /403/);
    const adv = await fetch(`${s.app.remote}/info/refs?service=git-receive-pack`, {
      headers: { authorization: `Bearer ${s.read.plaintext}` },
    });
    assert.equal(adv.status, 403);
    await adv.text();
    const post = await fetch(`${s.app.remote}/git-receive-pack`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.read.plaintext}`, 'content-type': 'application/x-git-receive-pack-request' },
      body: FLUSH,
    });
    assert.equal(post.status, 403);
    await post.text();
    assert.equal(await head(), s.c4);
    assert.notEqual(await head(), doomed);
    await gitOk(['reset', '-q', '--hard', 'HEAD~1'], { cwd: s.wt, env: genv });
  });

  it('git: accepts gzip Content-Encoding on upload-pack requests (protocol v2 ls-refs)', async () => {
    const body = Buffer.concat([pkt('command=ls-refs\n'), pkt('agent=emu-test\n'), DELIM, pkt('symrefs\n'), pkt('ref-prefix refs/heads/\n'), FLUSH]);
    const res = await fetch(`${s.app.remote}/git-upload-pack`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.read.plaintext}`,
        'content-type': 'application/x-git-upload-pack-request',
        'content-encoding': 'gzip',
        'git-protocol': 'version=2',
      },
      body: zlib.gzipSync(body),
    });
    assert.equal(res.status, 200);
    const lines = parsePktLines(Buffer.from(await res.arrayBuffer()))
      .filter((l) => l.data)
      .map((l) => l.data.toString());
    assert.ok(lines.some((l) => l.startsWith(`${s.c4} refs/heads/main`)), lines.join(' | '));
  });

  it('tokens: TTL bounds, expiry (emulator clock hook) and state filters', async () => {
    for (const ttl of [59, 31536001, 1.5, '3600']) {
      const r = await api('POST', '/tokens', { repo: 'app', ttl });
      assert.equal(r.status, 400, `ttl ${ttl}`);
      assert.equal(r.json.errors[0].code, 10003, `ttl ${ttl}`);
    }
    for (const ttl of [60, 31536000]) {
      const r = await api('POST', '/tokens', { repo: 'app', scope: 'read', ttl });
      assert.equal(r.status, 200, `ttl ${ttl}`);
      remember(r.json.result.plaintext);
    }
    let r = await api('POST', '/tokens', { repo: 'app', scope: 'admin' });
    assert.equal(r.status, 400);
    assert.equal(r.json.errors[0].code, 10001);
    r = await api('POST', '/tokens', { repo: 'nope' });
    assert.equal(r.status, 404);
    assert.equal(r.json.errors[0].code, 10004);

    r = await api('POST', '/tokens', { repo: 'app', scope: 'read', ttl: 60 });
    const short = r.json.result;
    remember(short.plaintext);
    let ls = await git(['ls-remote', s.app.remote], { env: { ...genv, ...bearerEnv(short.plaintext) } });
    assert.equal(ls.code, 0, ls.stderr);
    const clock = (body) =>
      emuJson('/__emulator/clock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await clock({ advanceSeconds: 61 });
    try {
      ls = await git(['ls-remote', s.app.remote], { env: { ...genv, ...bearerEnv(short.plaintext) } });
      assert.notEqual(ls.code, 0, 'expired token must be rejected');
      const res = await fetch(`${s.app.remote}/info/refs?service=git-upload-pack`, {
        headers: { authorization: `Bearer ${short.plaintext}` },
      });
      assert.equal(res.status, 401);
      await res.text();
      const expired = (await api('GET', '/repos/app/tokens?state=expired')).json.result;
      assert.ok(expired.some((t) => t.id === short.id && t.state === 'expired'));
      const active = (await api('GET', '/repos/app/tokens')).json.result;
      assert.ok(!active.some((t) => t.id === short.id), 'default listing is active tokens');
      assert.ok(active.some((t) => t.id === s.read.id));
    } finally {
      await clock({ offsetSeconds: 0 });
    }
    const all = (await api('GET', '/repos/app/tokens?state=all')).json.result;
    assert.ok(all.length >= 5);
    for (const t of all) {
      assert.deepEqual(Object.keys(t).sort(), ['created_at', 'expires_at', 'id', 'repo', 'revoked_at', 'scope', 'state']);
      assert.equal(t.plaintext, undefined);
    }
    assert.equal((await api('GET', '/repos/app/tokens?state=bogus')).status, 400);
  });

  it('fork: defaultBranchOnly (default) copies only the default branch; full forks copy all', async () => {
    await gitOk(['checkout', '-q', '-b', 'feature'], { cwd: s.wt, env: genv });
    s.feat = await commitFiles(s.wt, genv, { 'feature.txt': 'f\n' }, 'feature work');
    let r = await git(['push', s.app.remote, 'feature'], { cwd: s.wt, env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(r.code, 0, r.stderr);
    await gitOk(['checkout', '-q', 'main'], { cwd: s.wt, env: genv });

    const f = await api('POST', '/repos/app/fork', { name: 'app-fork', description: 'agent attempt' });
    assert.equal(f.status, 200, f.text);
    const fork = f.json.result;
    remember(fork.token);
    assert.deepEqual(Object.keys(fork).sort(), ['default_branch', 'description', 'id', 'name', 'objects', 'remote', 'token']);
    assert.equal(fork.name, 'app-fork');
    assert.equal(fork.default_branch, 'main');
    assert.equal(fork.remote, `${emu.baseUrl}/git/${NS}/app-fork.git`);
    assert.ok(Number.isInteger(fork.objects) && fork.objects > 0);
    const info = (await api('GET', '/repos/app-fork')).json.result;
    assert.equal(info.source, `artifacts:${NS}/app`);
    assert.equal(info.description, 'agent attempt');

    const refs = await gitOk(['ls-remote', fork.remote], { env: { ...genv, ...bearerEnv(fork.token) } });
    assert.match(refs.stdout, new RegExp(`^${s.c4}\\trefs/heads/main$`, 'm'));
    assert.doesNotMatch(refs.stdout, /refs\/heads\/feature/);
    const dest = path.join(work, 'fork-clone');
    await gitOk(['clone', '-q', fork.remote, dest], { env: { ...genv, ...bearerEnv(fork.token) } });
    assert.equal((await gitOk(['rev-parse', 'HEAD'], { cwd: dest, env: genv })).stdout.trim(), s.c4);
    const forkFeature = await git(['cat-file', '-e', s.feat], { cwd: dest, env: genv });
    assert.notEqual(forkFeature.code, 0, 'feature-only objects are not in a defaultBranchOnly fork');

    r = await git(['ls-remote', fork.remote], { env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.notEqual(r.code, 0, "the source repo's token does not open the fork");

    const f2 = await api('POST', '/repos/app/fork', { name: 'app-fork-all', default_branch_only: false });
    assert.equal(f2.status, 200, f2.text);
    remember(f2.json.result.token);
    s.forkAll = f2.json.result;
    const refs2 = await gitOk(['ls-remote', s.forkAll.remote], { env: { ...genv, ...bearerEnv(s.forkAll.token) } });
    assert.match(refs2.stdout, new RegExp(`^${s.feat}\\trefs/heads/feature$`, 'm'));
    assert.ok(s.forkAll.objects > fork.objects);

    let e = await api('POST', '/repos/app/fork', { name: 'app-fork' });
    assert.equal(e.status, 409);
    e = await api('POST', '/repos/nope/fork', { name: 'x' });
    assert.equal(e.status, 404);
    e = await api('POST', '/repos/app/fork', { name: '..' });
    assert.equal(e.status, 400);
    assert.equal(e.json.errors[0].code, 10002);

    const ev = await receiver.waitForEvent((x) => x.type === 'cf.artifacts.repo.forked' && x.source.repoName === 'app-fork');
    assert.equal(ev.payload.repoId, fork.id);
    assert.equal(ev.payload.description, 'agent attempt');

    // Pushing to the fork works and does not touch the source.
    const fwt = dest;
    const fc = await commitFiles(fwt, genv, { 'attempt.txt': 'a\n' }, 'attempt');
    r = await git(['push', 'origin', 'main'], { cwd: fwt, env: { ...genv, ...bearerEnv(fork.token) } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(await head('app-fork'), fc);
    assert.equal(await head('app'), s.c4);
  });

  it('tokens: revoking a token makes git fail with 401', async () => {
    const t = (await api('POST', '/tokens', { repo: 'app', scope: 'write' })).json.result;
    remember(t.plaintext);
    s.c5 = await commitFiles(s.wt, genv, { 'y.txt': 'y\n' }, 'fifth commit');
    let p = await git(['push', s.app.remote, 'main'], { cwd: s.wt, env: { ...genv, ...bearerEnv(t.plaintext) } });
    assert.equal(p.code, 0, p.stderr);
    const d = await api('DELETE', `/tokens/${t.id}`);
    assert.equal(d.status, 200, d.text);
    assert.equal(d.json.result.id, t.id);
    assert.equal(d.json.result.revoked, true);
    s.c6 = await commitFiles(s.wt, genv, { 'y.txt': 'yy\n' }, 'sixth commit');
    p = await git(['push', s.app.remote, 'main'], { cwd: s.wt, env: { ...genv, ...bearerEnv(t.plaintext) } });
    assert.notEqual(p.code, 0, 'push with a revoked token must fail');
    const res = await fetch(`${s.app.remote}/info/refs?service=git-receive-pack`, { headers: { authorization: `Bearer ${t.plaintext}` } });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Basic realm="artifacts"');
    await res.text();
    const revoked = (await api('GET', '/repos/app/tokens?state=revoked')).json.result;
    assert.ok(revoked.some((x) => x.id === t.id && ISO_RE.test(x.revoked_at)));
    assert.equal((await api('DELETE', `/tokens/${t.id}`)).status, 200, 'revoke is idempotent');
    assert.equal((await api('DELETE', `/tokens/${'z'.repeat(16)}`)).status, 404);
    assert.equal(await head(), s.c5);
    p = await git(['push', s.app.remote, 'main'], { cwd: s.wt, env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(p.code, 0, p.stderr);
  });

  it('REST: log (first-parent, newest first) / file / commit / tree / blob', async () => {
    const wt = s.wt;
    await fsp.writeFile(path.join(wt, 'run.sh'), '#!/bin/sh\necho hi\n');
    await fsp.chmod(path.join(wt, 'run.sh'), 0o755);
    await fsp.symlink('README.md', path.join(wt, 'link.md'));
    await gitOk(['update-index', '--add', '--cacheinfo', `160000,${s.c1},vendor/sub`], { cwd: wt, env: genv });
    await gitOk(['add', 'run.sh', 'link.md'], { cwd: wt, env: genv });
    await gitOk(['commit', '-q', '-m', 'tree types'], { cwd: wt, env: genv });
    s.c7 = (await gitOk(['rev-parse', 'HEAD'], { cwd: wt, env: genv })).stdout.trim();
    await gitOk(['merge', '-q', '--no-ff', '-m', 'merge feature', 'feature'], { cwd: wt, env: genv });
    s.merge = (await gitOk(['rev-parse', 'HEAD'], { cwd: wt, env: genv })).stdout.trim();
    const p = await git(['push', s.app.remote, 'main'], { cwd: wt, env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(p.code, 0, p.stderr);

    const log = await api('GET', '/repos/app/log?ref=main&limit=3');
    assert.equal(log.status, 200, log.text);
    assert.deepEqual(log.json.result.map((c) => c.hash), [s.merge, s.c7, s.c6]);
    const m = log.json.result[0];
    assert.deepEqual(Object.keys(m).sort(), ['author', 'authoredAt', 'committedAt', 'committer', 'hash', 'message', 'parents', 'treeHash']);
    assert.deepEqual(m.parents, [s.c7, s.feat]);
    assert.equal(m.message, 'merge feature\n');
    assert.deepEqual(m.author, { name: 'Test Agent', email: 'agent@example.com' });
    assert.match(m.authoredAt, ISO_RE);
    assert.match(m.committedAt, ISO_RE);
    assert.match(m.treeHash, /^[0-9a-f]{40}$/);
    const page = await api('GET', '/repos/app/log?ref=main&limit=2&offset=1');
    assert.deepEqual(page.json.result.map((c) => c.hash), [s.c7, s.c6]);
    const full = (await api('GET', '/repos/app/log?limit=1000')).json.result;
    assert.ok(!full.some((c) => c.hash === s.feat), 'first-parent history skips merged-in commits');
    assert.equal(full.at(-1).hash, s.c1);
    let l = await api('GET', `/repos/app/log?ref=${s.c2}&limit=1`);
    assert.equal(l.json.result[0].hash, s.c2);
    l = await api('GET', `/repos/app/log?ref=${s.c2.slice(0, 10)}&limit=1`);
    assert.equal(l.json.result[0].hash, s.c2);
    l = await api('GET', '/repos/app/log?ref=refs/heads/feature&limit=1');
    assert.equal(l.json.result[0].hash, s.feat);
    l = await api('GET', '/repos/app/log?ref=feature&limit=1');
    assert.equal(l.json.result[0].hash, s.feat);
    l = await api('GET', '/repos/app/log?ref=does-not-exist');
    assert.equal(l.status, 404);
    assert.equal(l.json.errors[0].code, 10004);
    assert.equal((await api('GET', '/repos/app/log?ref=--all')).status, 400);
    assert.equal((await api('GET', '/repos/app/log?limit=0')).status, 400);
    const emptyLog = await api('GET', '/repos/dev.repo_1-x/log');
    assert.equal(emptyLog.status, 200);
    assert.deepEqual(emptyLog.json.result, []);

    let res = await api('GET', '/repos/app/file?ref=main&path=README.md', undefined, { raw: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(await res.text(), '# app\n');
    res = await api('GET', `/repos/app/file?ref=${s.c1}&path=/README.md`, undefined, { raw: true });
    assert.equal(await res.text(), '# app\n');
    res = await api('GET', '/repos/app/file?path=src/index.js', undefined, { raw: true });
    assert.equal(await res.text(), 'export default 1;\n');
    res = await api('GET', '/repos/app/file?ref=main&path=CHANGELOG.md', undefined, { raw: true });
    assert.equal(await res.text(), 'v2\n');
    for (const [q, status] of [
      ['ref=main&path=nope.txt', 404],
      ['ref=main&path=src', 404],
      ['ref=nope&path=README.md', 404],
      ['ref=main&path=../etc/passwd', 400],
      ['ref=main', 400],
    ]) {
      const miss = await api('GET', `/repos/app/file?${q}`);
      assert.equal(miss.status, status, q);
      assert.equal(miss.json.success, false, q);
    }
    const nf = await api('GET', '/repos/app/file?ref=main&path=nope.txt');
    assert.equal(nf.json.errors[0].code, 10004);

    const c = await api('GET', `/repos/app/commit/${s.c2}`);
    assert.equal(c.status, 200);
    assert.equal(c.json.result.hash, s.c2);
    assert.equal(c.json.result.message, 'second commit\n\nwith a body\n');
    assert.deepEqual(c.json.result.parents, [s.c1]);

    const t = await api('GET', `/repos/app/tree/${m.treeHash}`);
    assert.equal(t.status, 200);
    assert.equal(t.json.result.hash, m.treeHash);
    const byName = Object.fromEntries(t.json.result.entries.map((e) => [e.name, e]));
    assert.deepEqual(byName['README.md'], { name: 'README.md', mode: '100644', hash: byName['README.md'].hash, type: 'blob' });
    assert.equal(byName.src.type, 'tree');
    assert.equal(byName.src.mode, '040000');
    assert.equal(byName['run.sh'].type, 'exec');
    assert.equal(byName['run.sh'].mode, '100755');
    assert.equal(byName['link.md'].type, 'symlink');
    assert.equal(byName['link.md'].mode, '120000');
    assert.equal(byName.vendor.type, 'tree');
    const vendor = await api('GET', `/repos/app/tree/${byName.vendor.hash}`);
    assert.deepEqual(vendor.json.result.entries, [{ name: 'sub', mode: '160000', hash: s.c1, type: 'gitlink' }]);
    const viaCommit = await api('GET', `/repos/app/tree/${s.merge}`);
    assert.equal(viaCommit.json.result.hash, m.treeHash);

    let b = await api('GET', `/repos/app/blob/${byName['README.md'].hash}`, undefined, { raw: true });
    assert.equal(b.status, 200);
    assert.equal(await b.text(), '# app\n');
    b = await api('GET', `/repos/app/blob/${byName['link.md'].hash}`, undefined, { raw: true });
    assert.equal(await b.text(), 'README.md');
    assert.equal((await api('GET', `/repos/app/blob/${'0'.repeat(40)}`)).status, 404);
    assert.equal((await api('GET', `/repos/app/blob/${m.treeHash}`)).status, 404);
    assert.equal((await api('GET', `/repos/app/commit/${m.treeHash}`)).status, 404);
    assert.equal((await api('GET', `/repos/app/tree/${byName['README.md'].hash}`)).status, 404);
    assert.equal((await api('GET', '/repos/app/commit/xyz')).status, 400);
    assert.equal((await api('GET', `/repos/nope/commit/${s.c1}`)).status, 404);
  });

  it('events: commit lists cap at 20 (newest kept, oldest first) with totals', async () => {
    const before = await head();
    for (let i = 0; i < 25; i++) await gitOk(['commit', '-q', '--allow-empty', '-m', `bulk ${i}`], { cwd: s.wt, env: genv });
    const after = (await gitOk(['rev-parse', 'HEAD'], { cwd: s.wt, env: genv })).stdout.trim();
    const p = await git(['push', s.app.remote, 'main'], { cwd: s.wt, env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(p.code, 0, p.stderr);
    const ev = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.after === after);
    assert.equal(ev.payload.before, before);
    assert.equal(ev.payload.commits.length, 20);
    assert.equal(ev.payload.totalCommitsCount, 25);
    assert.equal(ev.payload.commitsTruncated, true);
    assert.equal(ev.payload.commits.at(-1).id, after);
    assert.equal(ev.payload.commits[0].message, 'bulk 5\n');

    // New branch pointing at existing history: no "new" commits.
    const r = await git(['push', s.app.remote, `${s.c1}:refs/heads/old-start`], { cwd: s.wt, env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(r.code, 0, r.stderr);
    const nb = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.ref === 'refs/heads/old-start');
    assert.equal(nb.payload.before, ZERO_OID);
    assert.equal(nb.payload.after, s.c1);
    assert.equal(nb.payload.totalCommitsCount, 0);
    assert.deepEqual(nb.payload.commits, []);

    // Branch deletion is one event with after = zero oid; tags are refs like any other.
    const del = await git(['push', s.app.remote, ':refs/heads/old-start', `${s.c2}:refs/tags/v0.1`], {
      cwd: s.wt,
      env: { ...genv, ...bearerEnv(s.app.token) },
    });
    assert.equal(del.code, 0, del.stderr);
    const delEv = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.ref === 'refs/heads/old-start' && e.payload.after === ZERO_OID);
    assert.equal(delEv.payload.before, s.c1);
    assert.equal(delEv.payload.totalCommitsCount, 0);
    const tagEv = await receiver.waitForEvent((e) => e.type === PUSHED && e.payload.ref === 'refs/tags/v0.1');
    assert.equal(tagEv.payload.after, s.c2);
  });

  it('events: failed deliveries are retried with backoff, then marked failed after 3 retries', async () => {
    receiver.failNext((e) => e?.type === 'cf.artifacts.repo.created' && e.source.repoName === 'retry-me', 2, 503);
    const r = await api('POST', '/repos', { name: 'retry-me' });
    assert.equal(r.status, 200, r.text);
    remember(r.json.result.token);
    await receiver.waitForEvent((e) => e.type === 'cf.artifacts.repo.created' && e.source.repoName === 'retry-me');
    const attempts = receiver.attempts.filter((a) => a.event?.type === 'cf.artifacts.repo.created' && a.event.source.repoName === 'retry-me');
    assert.deepEqual(attempts.map((a) => a.status), [503, 503, 200]);
    assert.deepEqual(attempts.map((a) => a.headers['x-emulator-delivery-attempt']), ['1', '2', '3']);
    assert.ok(attempts[1].at - attempts[0].at >= 80, 'first backoff ~100ms');
    assert.ok(attempts[2].at - attempts[1].at >= 160, 'second backoff ~200ms');
    assert.equal(new Set(attempts.map((a) => a.headers['x-emulator-event-id'])).size, 1, 'same event id on every attempt');
    const rec = (await emuJson('/__emulator/events?repo=retry-me')).events[0];
    assert.equal(rec.deliveries[0].attempts, 3);
    assert.equal(rec.deliveries[0].status, 'delivered');

    // A dead receiver: 1 attempt + 3 retries, then "failed".
    let dead = null;
    for (const p of PORT_RANGE) {
      if (p !== emu.port && p !== receiver.port && (await isPortFree(p))) {
        dead = `http://127.0.0.1:${p}/never`;
        break;
      }
    }
    assert.ok(dead, 'need one closed port in range for the dead receiver');
    const put = (urls) => emuJson('/__emulator/webhooks', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ urls }) });
    assert.deepEqual((await put([receiver.url, dead])).urls, [receiver.url, dead]);
    try {
      const r2 = await api('POST', '/repos', { name: 'dead-letter' });
      remember(r2.json.result.token);
      const final = await waitFor(
        async () => {
          const e = (await emuJson('/__emulator/events?repo=dead-letter')).events[0];
          const d = e?.deliveries.find((x) => x.url === dead);
          return d && d.status !== 'pending' ? e : null;
        },
        { timeoutMs: 10_000, message: 'dead delivery to give up' },
      );
      const d = final.deliveries.find((x) => x.url === dead);
      assert.equal(d.status, 'failed');
      assert.equal(d.attempts, 4);
      assert.ok(d.lastError);
      assert.equal(final.deliveries.find((x) => x.url === receiver.url).status, 'delivered', 'healthy receiver is unaffected');
    } finally {
      await put([receiver.url]);
    }
  });

  it('git: large pushes (chunked request bodies) and large blobs work', async () => {
    const big = crypto.randomBytes(3 * 1024 * 1024);
    const after = await commitFiles(s.wt, genv, { 'assets/big.bin': big }, 'big file');
    const p = await git(['push', s.app.remote, 'main'], { cwd: s.wt, env: { ...genv, ...bearerEnv(s.app.token) } });
    assert.equal(p.code, 0, p.stderr);
    assert.equal(await head(), after);
    const res = await api('GET', '/repos/app/file?path=assets/big.bin', undefined, { raw: true });
    assert.equal(res.status, 200);
    const got = Buffer.from(await res.arrayBuffer());
    assert.equal(got.length, big.length);
    assert.ok(got.equals(big));
  });

  it('read-only repos refuse pushes even with a write token, but allow fetch', async () => {
    const r = await api('POST', '/repos', { name: 'frozen', read_only: true });
    assert.equal(r.status, 200, r.text);
    const t = remember(r.json.result.token);
    assert.equal((await api('GET', '/repos/frozen')).json.result.read_only, true);
    const push = await fetch(`${r.json.result.remote}/info/refs?service=git-receive-pack`, { headers: { authorization: `Bearer ${t}` } });
    assert.equal(push.status, 403);
    await push.text();
    const fetchAdv = await fetch(`${r.json.result.remote}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${t}` } });
    assert.equal(fetchAdv.status, 200);
    await fetchAdv.text();
  });

  it('REST: list repos with limit/cursor pagination', async () => {
    const names = [];
    let cursor;
    let total;
    let pages = 0;
    do {
      const q = cursor ? `/repos?limit=2&cursor=${encodeURIComponent(cursor)}` : '/repos?limit=2';
      const r = await api('GET', q);
      assert.equal(r.status, 200, r.text);
      assert.ok(r.json.result.length <= 2);
      for (const repo of r.json.result) assert.equal(repo.remote, `${emu.baseUrl}/git/${NS}/${repo.name}.git`);
      names.push(...r.json.result.map((x) => x.name));
      total = r.json.result_info.total_count;
      cursor = r.json.result_info.cursor;
      pages++;
    } while (cursor && pages < 50);
    assert.equal(names.length, total);
    assert.deepEqual(names, [...names].sort());
    assert.ok(names.includes('app') && names.includes('app-fork'));
    assert.equal((await api('GET', '/repos?cursor=garbage')).status, 400);
    assert.equal((await api('GET', '/repos?limit=100000')).status, 400);
  });

  it('REST: delete removes repo, tokens and git access; emits deleted; recreated names get fresh tokens', async () => {
    const d = await api('DELETE', '/repos/app-fork-all');
    assert.equal(d.status, 200, d.text);
    assert.equal(d.json.result.id, s.forkAll.id);
    assert.equal((await api('GET', '/repos/app-fork-all')).status, 404);
    assert.equal((await api('DELETE', '/repos/app-fork-all')).status, 404);
    const r = await git(['ls-remote', s.forkAll.remote], { env: { ...genv, ...bearerEnv(s.forkAll.token) } });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /not found|404/);
    const ev = await receiver.waitForEvent((e) => e.type === 'cf.artifacts.repo.deleted' && e.source.repoName === 'app-fork-all');
    assert.equal(ev.payload.repoId, s.forkAll.id);
    const again = await api('POST', '/repos', { name: 'app-fork-all' });
    assert.equal(again.status, 200);
    remember(again.json.result.token);
    assert.notEqual(again.json.result.id, s.forkAll.id);
    const old = await fetch(`${s.forkAll.remote}/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${s.forkAll.token}` } });
    assert.equal(old.status, 401, 'tokens of a deleted repo never come back');
    await old.text();
    assert.equal((await api('GET', '/repos/app-fork-all/tokens?state=all')).json.result.length, 1);
  });

  it('never writes token values to logs or to the state file', async () => {
    const logs = emu.output;
    assert.match(logs, /token=[0-9a-z]{16}/, 'token ids are logged');
    assert.ok(issued.length >= 10);
    const stateFile = await fsp.readFile(path.join(emu.dataDir, '.emulator', 'state.json'), 'utf8');
    for (const t of issued) {
      const hex = tokenSecret(t).slice('art_v1_'.length);
      assert.ok(!logs.includes(hex), 'a token secret appeared in the server log');
      assert.ok(!stateFile.includes(hex), 'a token secret appeared in state.json');
    }
    assert.ok(!logs.includes(emu.apiToken), 'the API token appeared in the server log');
  });

  it('shuts down cleanly on SIGTERM: exit 0, port released, no orphan git processes', async () => {
    // Leave an upload-pack in flight while shutting down.
    const dest = path.join(work, 'inflight');
    const inflight = git(['clone', '-q', s.app.remote, dest], { env: { ...genv, ...bearerEnv(s.app.token) } });
    await new Promise((r) => setTimeout(r, 30));
    const exit = await emu.stop({ removeData: false });
    assert.deepEqual(exit, { code: 0, signal: null });
    await inflight; // finishes or fails; must not hang
    assert.ok(await isPortFree(emu.port), 'port is free after shutdown');
    const marker = `GIT_CONFIG_GLOBAL=${path.join(emu.dataDir, '.emulator', 'gitconfig')}`;
    const orphans = await waitFor(async () => ((await findProcessesWithEnv(marker)).length === 0 ? [] : null), {
      timeoutMs: 3000,
      message: 'no git processes from the emulator',
    }).catch(async () => findProcessesWithEnv(marker));
    assert.deepEqual(orphans, []);
    assert.match(emu.output, /stopped/);
  });
});
