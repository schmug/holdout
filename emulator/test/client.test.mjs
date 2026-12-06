// client.mjs (binding look-alike) exercised under Node against a real emulator process.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ArtifactsError, EmulatorArtifacts, EmulatorRepo, deriveTokenId, guessMimeType, parseToken } from '../client.mjs';
import { deriveTokenId as serverDeriveTokenId } from '../server.mjs';
import {
  basicUrl,
  bearerEnv,
  commitFiles,
  git,
  gitOk,
  makeGitEnv,
  startEmulatorProcess,
  startWebhookReceiver,
  tokenSecret,
} from '../harness.mjs';

const TOKEN_RE = /^art_v1_[0-9a-f]{40}\?expires=\d+$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isArtifactsError = (code) => (e) => {
  assert.ok(e instanceof ArtifactsError, `expected ArtifactsError, got ${e}`);
  assert.equal(e.name, 'ArtifactsError');
  assert.equal(e.code, code, e.message);
  return true;
};

describe('client.mjs EmulatorArtifacts / EmulatorRepo (Node)', () => {
  let work;
  let receiver;
  let emu;
  let genv;
  let artifacts;
  const issued = [];
  const s = {};

  before(async () => {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), 'emu-client-'));
    genv = makeGitEnv(work);
    receiver = await startWebhookReceiver();
    emu = await startEmulatorProcess({ webhooks: [receiver.url], extraArgs: ['--fork-default-branch-only'] });
    artifacts = new EmulatorArtifacts({ baseUrl: emu.baseUrl, accountId: emu.account, namespace: 'client', apiToken: emu.apiToken });
  });

  after(async () => {
    await emu?.stop();
    await receiver?.close();
    await fsp.rm(work, { recursive: true, force: true });
  });

  it('create / get / info / list / delete and error mapping', async () => {
    const created = await artifacts.create('alpha', { description: 'first', setDefaultBranch: 'main' });
    issued.push(created.token);
    assert.deepEqual(Object.keys(created).sort(), ['defaultBranch', 'description', 'id', 'name', 'remote', 'token']);
    assert.equal(created.name, 'alpha');
    assert.equal(created.description, 'first');
    assert.equal(created.defaultBranch, 'main');
    assert.equal(created.remote, `${emu.baseUrl}/git/client/alpha.git`);
    assert.match(created.token, TOKEN_RE);

    const repo = await artifacts.get('alpha');
    assert.ok(repo instanceof EmulatorRepo);
    assert.equal(repo.name, 'alpha');
    assert.equal(repo.remote, created.remote);
    const info = await repo.info();
    assert.deepEqual(Object.keys(info).sort(), [
      'createdAt', 'defaultBranch', 'description', 'id', 'lastPushAt', 'name', 'readOnly', 'remote', 'source', 'updatedAt',
    ]);
    assert.equal(info.id, created.id);
    assert.equal(info.lastPushAt, null);
    assert.equal(info.readOnly, false);
    assert.equal(info.source, null);
    assert.match(info.createdAt, ISO_RE);

    await assert.rejects(artifacts.create('alpha'), isArtifactsError('ALREADY_EXISTS'));
    await assert.rejects(artifacts.create('bad name'), isArtifactsError('INVALID_REPO_NAME'));
    await assert.rejects(artifacts.create('ok', { setDefaultBranch: 'a..b' }), isArtifactsError('INVALID_INPUT'));
    await assert.rejects(artifacts.get('missing'), isArtifactsError('NOT_FOUND'));
    const bad = new EmulatorArtifacts({ baseUrl: emu.baseUrl, accountId: emu.account, namespace: 'client', apiToken: 'nope' });
    await assert.rejects(bad.list(), isArtifactsError('UNAUTHORIZED'));
    const wrongAcct = new EmulatorArtifacts({ baseUrl: emu.baseUrl, accountId: 'f'.repeat(32), namespace: 'client', apiToken: emu.apiToken });
    await assert.rejects(wrongAcct.list(), isArtifactsError('FORBIDDEN'));

    const ro = await artifacts.create('frozen', { readOnly: true, setDefaultBranch: 'trunk' });
    issued.push(ro.token);
    assert.equal(ro.defaultBranch, 'trunk');
    assert.equal((await (await artifacts.get('frozen')).info()).readOnly, true);
    issued.push((await artifacts.create('beta')).token);

    const p1 = await artifacts.list({ limit: 2 });
    assert.deepEqual(Object.keys(p1).sort(), ['cursor', 'repos', 'total']);
    assert.equal(p1.total, 3);
    assert.deepEqual(p1.repos.map((r) => r.name), ['alpha', 'beta']);
    assert.equal(p1.repos[0].defaultBranch, 'main');
    assert.ok(p1.cursor);
    const p2 = await artifacts.list({ limit: 2, cursor: p1.cursor });
    assert.deepEqual(p2.repos.map((r) => r.name), ['frozen']);
    assert.equal(p2.cursor, null);
    assert.equal((await artifacts.list()).repos.length, 3);

    assert.equal(await artifacts.delete('beta'), true);
    assert.equal(await artifacts.delete('beta'), false);
    await assert.rejects(artifacts.get('beta'), isArtifactsError('NOT_FOUND'));
    await receiver.waitForEvent((e) => e.type === 'cf.artifacts.repo.deleted' && e.source.repoName === 'beta');
  });

  it('tokens: createToken / listTokens / revokeToken (by plaintext and by id)', async () => {
    const repo = await artifacts.get('alpha');
    const w = await repo.createToken();
    const r = await repo.createToken('read', 120);
    issued.push(w.plaintext, r.plaintext);
    assert.deepEqual(Object.keys(w).sort(), ['expiresAt', 'id', 'plaintext', 'scope']);
    assert.equal(w.scope, 'write');
    assert.equal(r.scope, 'read');
    assert.match(w.plaintext, TOKEN_RE);
    assert.match(w.id, /^[0-9a-z]{16}$/);
    assert.match(w.expiresAt, ISO_RE);
    assert.ok(Math.abs(Date.parse(w.expiresAt) - (Date.now() + 86400_000)) < 120_000);
    assert.ok(Math.abs(Date.parse(r.expiresAt) - (Date.now() + 120_000)) < 60_000);
    assert.equal(parseToken(w.plaintext).secret, tokenSecret(w.plaintext));
    assert.equal(await deriveTokenId(tokenSecret(w.plaintext)), w.id, 'client id derivation matches the server');
    assert.equal(serverDeriveTokenId(tokenSecret(w.plaintext)), w.id);

    await assert.rejects(repo.createToken('read', 59), isArtifactsError('INVALID_TTL'));
    await assert.rejects(repo.createToken('read', 31536001), isArtifactsError('INVALID_TTL'));
    await assert.rejects(repo.createToken('admin'), isArtifactsError('INVALID_INPUT'));

    const active = await repo.listTokens();
    assert.ok(active.some((t) => t.id === w.id) && active.some((t) => t.id === r.id));
    for (const t of active) assert.deepEqual(Object.keys(t).sort(), ['createdAt', 'expiresAt', 'id', 'repo', 'revokedAt', 'scope', 'state']);

    const ls = await git(['ls-remote', repo.remote], { env: { ...genv, ...bearerEnv(r.plaintext) } });
    assert.equal(ls.code, 0, ls.stderr);
    assert.equal(await repo.revokeToken(r.plaintext), true, 'revoke by plaintext');
    assert.equal(await repo.revokeToken(w.id), true, 'revoke by id');
    assert.equal(await repo.revokeToken('zzzzzzzzzzzzzzzz'), false);
    const after = await git(['ls-remote', repo.remote], { env: { ...genv, ...bearerEnv(r.plaintext) } });
    assert.notEqual(after.code, 0, 'revoked token no longer works');
    const revoked = await repo.listTokens('revoked');
    assert.deepEqual(revoked.map((t) => t.id).sort(), [w.id, r.id].sort());
    assert.ok(revoked.every((t) => t.state === 'revoked' && ISO_RE.test(t.revokedAt)));
    assert.ok((await repo.listTokens({ state: 'all' })).length >= 3);
    const frozen = await artifacts.get('frozen');
    assert.equal(await frozen.revokeToken(w.id), false, "a repo cannot revoke another repo's token");
  });

  it('push via git, then log / readFile / readCommit / readTree / readBlob', async () => {
    const created = await artifacts.create('content');
    issued.push(created.token);
    const wt = path.join(work, 'content');
    await gitOk(['init', '-q', '-b', 'main', wt], { env: genv });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    s.c1 = await commitFiles(wt, genv, { 'README.md': '# content\n', 'data.json': '{"a":1}\n' }, 'one');
    s.c2 = await commitFiles(wt, genv, { 'img/logo.png': png, LICENSE: 'MIT\n', 'raw.dat': Buffer.from([0, 1, 2, 255]) }, 'two');
    const p = await git(['push', created.remote, 'main'], { cwd: wt, env: { ...genv, ...bearerEnv(created.token) } });
    assert.equal(p.code, 0, p.stderr);

    const repo = await artifacts.get('content');
    assert.match((await repo.info()).lastPushAt, ISO_RE);
    const log = await repo.log();
    assert.deepEqual(log.map((c) => c.hash), [s.c2, s.c1]);
    assert.deepEqual(Object.keys(log[0]).sort(), ['author', 'authoredAt', 'committedAt', 'committer', 'hash', 'message', 'parents', 'treeHash']);
    assert.deepEqual((await repo.log({ limit: 1, offset: 1 })).map((c) => c.hash), [s.c1]);
    assert.deepEqual((await repo.log({ ref: s.c1 })).map((c) => c.hash), [s.c1]);
    await assert.rejects(repo.log({ ref: 'nope' }), isArtifactsError('NOT_FOUND'));

    const readme = await repo.readFile({ path: 'README.md' });
    assert.ok(readme instanceof Blob);
    assert.equal(readme.type, 'text/markdown;charset=utf-8');
    assert.equal(await readme.text(), '# content\n');
    const json = await repo.readFile({ ref: 'main', path: 'data.json' });
    assert.equal(json.type, 'application/json');
    assert.deepEqual(JSON.parse(await json.text()), { a: 1 });
    const img = await repo.readFile({ path: 'img/logo.png' });
    assert.equal(img.type, 'image/png');
    assert.ok(Buffer.from(await img.arrayBuffer()).equals(png));
    assert.equal((await repo.readFile({ path: 'LICENSE' })).type, 'text/plain;charset=utf-8');
    assert.equal((await repo.readFile({ path: 'raw.dat' })).type, 'application/octet-stream');
    assert.equal(await repo.readFile({ path: 'missing.txt' }), null);
    assert.equal(await repo.readFile({ ref: s.c1, path: 'img/logo.png' }), null, 'file did not exist at c1');
    await assert.rejects(repo.readFile({ path: '../x' }), isArtifactsError('INVALID_INPUT'));

    const commit = await repo.readCommit(s.c2);
    assert.equal(commit.hash, s.c2);
    assert.deepEqual(commit.parents, [s.c1]);
    assert.equal(commit.message, 'two\n');
    const tree = await repo.readTree(commit.treeHash);
    assert.equal(tree.hash, commit.treeHash);
    const names = tree.entries.map((e) => `${e.type}:${e.name}`).sort();
    assert.deepEqual(names, ['blob:LICENSE', 'blob:README.md', 'blob:data.json', 'blob:raw.dat', 'tree:img']);
    const blob = await repo.readBlob(tree.entries.find((e) => e.name === 'README.md').hash);
    assert.equal(blob.type, 'application/octet-stream');
    assert.equal(await blob.text(), '# content\n');
    await assert.rejects(repo.readCommit('0'.repeat(40)), isArtifactsError('NOT_FOUND'));
    await assert.rejects(repo.readTree('0'.repeat(40)), isArtifactsError('NOT_FOUND'));
    await assert.rejects(repo.readBlob('0'.repeat(40)), isArtifactsError('NOT_FOUND'));
    await assert.rejects(repo.readCommit('not-hex'), isArtifactsError('INVALID_INPUT'));
  });

  it('fork: defaults, readOnly and defaultBranchOnly=false', async () => {
    const wt = path.join(work, 'content');
    await gitOk(['checkout', '-q', '-b', 'dev'], { cwd: wt, env: genv });
    const dev = await commitFiles(wt, genv, { 'dev.txt': 'dev\n' }, 'dev work');
    const src = await artifacts.get('content');
    const tok = await src.createToken('write', 600);
    issued.push(tok.plaintext);
    await gitOk(['push', '-q', src.remote, 'dev'], { cwd: wt, env: { ...genv, ...bearerEnv(tok.plaintext) } });

    const f = await src.fork('content-fork', { description: 'attempt 1' });
    issued.push(f.token);
    assert.deepEqual(Object.keys(f).sort(), ['defaultBranch', 'description', 'id', 'name', 'objects', 'remote', 'token']);
    assert.equal(f.defaultBranch, 'main');
    assert.ok(f.objects > 0);
    const fi = await (await artifacts.get('content-fork')).info();
    assert.equal(fi.source, 'artifacts:client/content');
    assert.equal(fi.description, 'attempt 1');
    const refs = (await gitOk(['ls-remote', f.remote], { env: { ...genv, ...bearerEnv(f.token) } })).stdout;
    assert.match(refs, new RegExp(`^${s.c2}\\trefs/heads/main$`, 'm'));
    assert.doesNotMatch(refs, /refs\/heads\/dev/);

    const all = await src.fork('content-all', { defaultBranchOnly: false, readOnly: true });
    issued.push(all.token);
    const allRefs = (await gitOk(['ls-remote', all.remote], { env: { ...genv, ...bearerEnv(all.token) } })).stdout;
    assert.match(allRefs, new RegExp(`^${dev}\\trefs/heads/dev$`, 'm'));
    assert.equal((await (await artifacts.get('content-all')).info()).readOnly, true);
    await assert.rejects(src.fork('content-fork'), isArtifactsError('ALREADY_EXISTS'));
    await assert.rejects(src.fork('bad/name'), isArtifactsError('INVALID_REPO_NAME'));
    await receiver.waitForEvent((e) => e.type === 'cf.artifacts.repo.forked' && e.source.repoName === 'content-all');
  });

  it('import: file:// (all branches) and http:// from the emulator itself (branch + depth)', async () => {
    const srcDir = path.join(work, 'import-src');
    await gitOk(['init', '-q', '-b', 'main', srcDir], { env: genv });
    await commitFiles(srcDir, genv, { 'a.txt': 'a\n' }, 'a');
    const srcHead = await commitFiles(srcDir, genv, { 'b.txt': 'b\n' }, 'b');
    await gitOk(['branch', 'topic'], { cwd: srcDir, env: genv });
    const fileUrl = pathToFileURL(srcDir).href;

    const imp = await artifacts.import({ source: { url: fileUrl }, target: { name: 'imported', opts: { description: 'from disk' } } });
    issued.push(imp.token);
    assert.deepEqual(Object.keys(imp).sort(), ['defaultBranch', 'description', 'id', 'name', 'remote', 'token']);
    assert.equal(imp.defaultBranch, 'main');
    const repo = await artifacts.get('imported');
    const info = await repo.info();
    assert.equal(info.source, fileUrl);
    assert.equal(info.description, 'from disk');
    assert.equal((await repo.log())[0].hash, srcHead);
    const refs = (await gitOk(['ls-remote', imp.remote], { env: { ...genv, ...bearerEnv(imp.token) } })).stdout;
    assert.match(refs, /refs\/heads\/topic/);
    await receiver.waitForEvent((e) => e.type === 'cf.artifacts.repo.imported' && e.source.repoName === 'imported');

    // Import over http from the emulator itself, single branch, shallow.
    const content = await artifacts.get('content');
    const rt = await content.createToken('read', 600);
    issued.push(rt.plaintext);
    const url = basicUrl(content.remote, rt.plaintext);
    const shallow = await artifacts.import({ source: { url, branch: 'main', depth: 1 }, target: { name: 'shallow' } });
    issued.push(shallow.token);
    const sr = await artifacts.get('shallow');
    const sinfo = await sr.info();
    assert.ok(!sinfo.source.includes(tokenSecret(rt.plaintext)), 'credentials are stripped from source');
    assert.equal(sinfo.source, content.remote);
    const slog = await sr.log();
    assert.equal(slog.length, 1);
    assert.equal(slog[0].hash, s.c2);
    const srefs = (await gitOk(['ls-remote', shallow.remote], { env: { ...genv, ...bearerEnv(shallow.token) } })).stdout;
    assert.doesNotMatch(srefs, /refs\/heads\/dev/);

    await assert.rejects(artifacts.import({ source: { url: 'ssh://example.com/x.git' }, target: { name: 'nope1' } }), isArtifactsError('INVALID_INPUT'));
    await assert.rejects(artifacts.import({ source: { url: 'ext::sh -c touch% /tmp/pwned' }, target: { name: 'nope2' } }), isArtifactsError('INVALID_INPUT'));
    await assert.rejects(artifacts.import({ source: { url: pathToFileURL(path.join(work, 'missing')).href }, target: { name: 'nope3' } }), isArtifactsError('IMPORT_FAILED'));
    await assert.rejects(artifacts.import({ source: { url: fileUrl, depth: 0 }, target: { name: 'nope4' } }), isArtifactsError('INVALID_INPUT'));
    await assert.rejects(artifacts.import({ source: { url: fileUrl }, target: { name: 'imported' } }), isArtifactsError('ALREADY_EXISTS'));
    await assert.rejects(artifacts.get('nope3'), isArtifactsError('NOT_FOUND'), 'failed import leaves nothing behind');
  });

  it('Symbol.dispose is implemented (using-declaration compatible)', async () => {
    const repo = await artifacts.get('alpha');
    assert.equal(typeof repo[Symbol.dispose], 'function');
    assert.doesNotThrow(() => repo[Symbol.dispose]());
  });

  it('client.mjs is fetch-only (no node: imports, Buffer or process)', async () => {
    const src = await fsp.readFile(new URL('../client.mjs', import.meta.url), 'utf8');
    const code = src.replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /from\s+['"]node:|require\(|\bBuffer\b|\bprocess\./);
  });

  it('guessMimeType covers common cases', () => {
    assert.equal(guessMimeType('a/b/c.ts', null), 'text/typescript;charset=utf-8');
    assert.equal(guessMimeType('Makefile', null), 'text/plain;charset=utf-8');
    assert.equal(guessMimeType('x.unknown', new TextEncoder().encode('hello')), 'text/plain;charset=utf-8');
    assert.equal(guessMimeType('x.unknown', new Uint8Array([0, 159, 146, 150])), 'application/octet-stream');
    assert.equal(guessMimeType('pic.SVG', null), 'image/svg+xml');
  });

  it('never writes token values to logs', () => {
    for (const t of issued) assert.ok(!emu.output.includes(tokenSecret(t).slice(7)), 'token secret leaked into logs');
  });
});
