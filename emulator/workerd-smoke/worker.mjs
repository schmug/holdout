// Runs inside workerd: drives client.mjs against the emulator and reports what happened.
// Used by test/workerd.test.mjs (skipped when no workerd binary is available).
import { ArtifactsError, EmulatorArtifacts } from './client.mjs';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const contentRepo = url.searchParams.get('content');
    const results = [];
    const step = async (name, fn) => {
      try {
        const value = await fn();
        results.push({ name, ok: true });
        return value;
      } catch (e) {
        results.push({ name, ok: false, error: `${e?.name} ${e?.code ?? ''} ${e?.message}` });
        throw e;
      }
    };
    const artifacts = new EmulatorArtifacts({
      baseUrl: env.EMU_BASE,
      accountId: env.EMU_ACCOUNT,
      namespace: env.EMU_NAMESPACE,
      apiToken: env.EMU_TOKEN,
    });
    const out = { results };
    try {
      const name = `wd-${Date.now().toString(36)}`;
      const created = await step('create', () => artifacts.create(name, { description: 'from workerd' }));
      out.created = { name: created.name, defaultBranch: created.defaultBranch, remote: created.remote, tokenShape: /^art_v1_[0-9a-f]{40}\?expires=\d+$/.test(created.token) };
      const repo = await step('get', () => artifacts.get(name));
      out.info = await step('info', () => repo.info());
      const tok = await step('createToken', () => repo.createToken('read', 600));
      out.tokenListed = (await step('listTokens', () => repo.listTokens())).some((t) => t.id === tok.id);
      out.revokedByPlaintext = await step('revokeToken', () => repo.revokeToken(tok.plaintext));
      out.revokedState = (await repo.listTokens('revoked')).find((t) => t.id === tok.id)?.state;
      out.listTotal = (await step('list', () => artifacts.list({ limit: 1 }))).total;
      out.emptyLog = await step('log', () => repo.log());
      out.missingFile = await step('readFile(missing)', () => repo.readFile({ path: 'nope.txt' }));
      const fork = await step('fork', () => repo.fork(`${name}-fork`, { description: 'fork' }));
      out.forkObjects = fork.objects;
      try {
        await artifacts.create(name);
        out.duplicateCode = 'no error';
      } catch (e) {
        out.duplicateCode = e instanceof ArtifactsError ? e.code : String(e);
        out.duplicateName = e.name;
      }
      try {
        await repo.createToken('read', 5);
      } catch (e) {
        out.ttlCode = e.code;
      }
      out.hasDispose = typeof repo[Symbol.dispose] === 'function';
      repo[Symbol.dispose]();
      if (contentRepo) {
        const c = await step('get(content)', () => artifacts.get(contentRepo));
        const readme = await step('readFile', () => c.readFile({ path: 'README.md' }));
        const png = await step('readFile(png)', () => c.readFile({ path: 'logo.png' }));
        const log = await step('log(content)', () => c.log({ limit: 5 }));
        const commit = await step('readCommit', () => c.readCommit(log[0].hash));
        const tree = await step('readTree', () => c.readTree(commit.treeHash));
        const blob = await step('readBlob', () => c.readBlob(tree.entries.find((e) => e.name === 'README.md').hash));
        out.content = {
          readmeType: readme.type,
          readmeText: await readme.text(),
          pngType: png.type,
          pngBytes: [...new Uint8Array(await png.arrayBuffer())],
          logHashes: log.map((x) => x.hash),
          commitMessage: commit.message,
          treeNames: tree.entries.map((e) => e.name).sort(),
          blobText: await blob.text(),
        };
      }
      out.deleted = await step('delete', () => artifacts.delete(`${name}-fork`));
      out.deletedAgain = await step('delete again', () => artifacts.delete(`${name}-fork`));
      await artifacts.delete(name);
      out.ok = results.every((r) => r.ok);
      return Response.json(out);
    } catch (e) {
      out.ok = false;
      out.error = String(e?.stack || e);
      return Response.json(out, { status: 500 });
    }
  },
};
