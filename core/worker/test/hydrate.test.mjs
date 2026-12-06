// Task 3 (RESULTS.md "Also seen"): the git engine is memory-only. After a Durable Object eviction or
// a wrangler reload, TrunkDO's stored tips (live, notes) survive but the objects are gone; the pump
// looped 13,852 times on "cannot set refs/notes/evidence: <oid> is not in the local store". A fresh
// engine that is told which trunk refs to track must re-fetch them instead of failing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './_bundle.mjs';
import { restClient, startEmulatorProcess } from '../../../emulator/harness.mjs';

const engine = await load('src/git-engine.ts');
const NS = 'holdout';
const NOTES = 'refs/notes/evidence';
const BOT = { name: 'holdout trunk', email: 'trunk@holdout.invalid' };

const emu = await startEmulatorProcess();
after(() => emu.stop());

test('a fresh engine re-fetches tracked trunk refs on a missing object (eviction)', async () => {
  const created = (await restClient(emu, NS)('POST', '/repos', { name: 'hyd' })).json.result;
  const env = { EMULATOR_URL: emu.baseUrl, NAMESPACE: NS };
  const tokens = { get: async () => created.token };

  // before the eviction: live and the evidence notes exist on the remote
  const g1 = engine.createEngineGitOps({ env, tokens, readScope: 'write' });
  const live = await g1.commitFiles({ files: { 'a.txt': 'a\n' }, parents: [], message: 'seed', author: BOT });
  assert.equal((await g1.push('hyd', 'live', live, null)).ok, true);
  const notesTip = await g1.addNote({ notesRef: NOTES, target: live, text: '{"n":1}', parent: null, author: BOT });
  assert.equal((await g1.push('hyd', NOTES, notesTip, null)).ok, true);

  // after the eviction: an empty engine; only the stored tips survive
  const g2 = engine.createEngineGitOps({ env, tokens, readScope: 'write' });
  g2.track?.('hyd', ['refs/heads/live', 'refs/heads/verified', NOTES]);
  const next = await g2.commitFiles({ files: { 'a.txt': 'b\n' }, parents: [live], message: 'landing', author: BOT });
  const notes2 = await g2.addNote({ notesRef: NOTES, target: next, text: '{"n":2}', parent: notesTip, author: BOT });
  const pushed = await g2.pushRefs('hyd', [
    { ref: 'refs/heads/live', oid: next, expectedOld: live },
    { ref: NOTES, oid: notes2, expectedOld: notesTip },
  ]);
  assert.equal(pushed.ok, true, pushed.error);
  assert.equal(await g2.readNote(NOTES, live), '{"n":1}');
});
