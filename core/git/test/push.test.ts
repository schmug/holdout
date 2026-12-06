import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GitEngine, GitEngineError, ZERO_OID } from "../src/index.ts";
import { type Ctx, createRepo, createToken, remoteRef, type RepoHandle, revokeToken, setup, teardown, WorkTree } from "./helpers.ts";

/** Wraps fetch to record the object count of every pack sent to git-receive-pack. */
function recordingFetch(packs: number[]) {
  return async (input: string, init?: RequestInit) => {
    if (init?.method === "POST" && input.endsWith("/git-receive-pack") && init.body instanceof Uint8Array) {
      const buf = Buffer.from(init.body);
      const i = buf.indexOf("PACK");
      packs.push(i >= 0 ? buf.readUInt32BE(i + 8) : -1);
    }
    return fetch(input, init);
  };
}

describe("push: compare-and-swap over receive-pack", () => {
  let ctx: Ctx;
  let repo: RepoHandle;
  let wt: WorkTree;
  let base: string;

  const setFaults = (faults: Record<string, number>) =>
    fetch(`${ctx.emu.baseUrl}/__emulator/faults`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(faults) }).then((r) => r.json());

  async function engineAt(ref = "refs/heads/live") {
    const eng = await GitEngine.create({ defaultAuthor: { name: "T", email: "t@x", timestamp: 1_700_000_000 } });
    const refs = await eng.fetch(repo.remote, [ref]);
    return { eng, tip: refs[ref] };
  }

  async function commitOn(eng: GitEngine, parent: string, file: string, content = `${file}\n`) {
    const tree = await eng.writeTree(parent, { set: { [file]: content } });
    return eng.commit({ tree, parents: [parent], message: `add ${file}` });
  }

  before(async () => {
    ctx = await setup("holdout", { atomic: true }); // the atomic test needs it; real Artifacts does not advertise it
    repo = await createRepo(ctx, "app");
    wt = await WorkTree.init(ctx, "seed");
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) files[`src/mod${i}/file${i}.js`] = `export const v${i} = ${i};\n`;
    base = await wt.commit({ "README.md": "# app\n", ...files }, "seed");
    await wt.push(repo, "live");
  });
  after(() => teardown(ctx));

  it("a stale expectedOld is rejected by the server and the ref is unchanged", async () => {
    const a = await engineAt();
    const b = await engineAt();
    const ca = await commitOn(a.eng, a.tip, "a.txt");
    const cb = await commitOn(b.eng, b.tip, "b.txt");
    const ra = await a.eng.push(repo.remote, [{ ref: "refs/heads/live", oid: ca, expectedOld: a.tip }]);
    assert.equal(ra.ok, true, JSON.stringify(ra));
    const rb = await b.eng.push(repo.remote, [{ ref: "refs/heads/live", oid: cb, expectedOld: b.tip }]);
    assert.equal(rb.ok, false);
    assert.equal(rb.results[0].ok, false);
    assert.match(rb.results[0].reason ?? "", /failed|lock|stale|reject|incorrect old value/i); // git >= 2.5x: "incorrect old value provided"
    assert.equal(rb.results[0].observed, ca, "advertisement showed the winner");
    assert.match(rb.remoteMessages ?? "", /expected/, "the server (not the client) rejected the stale old-oid");
    assert.equal(await remoteRef(repo, "refs/heads/live", ctx), ca);
    // local ref mirrors only successful pushes
    assert.equal(await a.eng.resolveRef("refs/heads/live"), ca);
    assert.equal(await b.eng.resolveRef("refs/heads/live"), b.tip);
    // retry after refetch succeeds
    const re = await b.eng.fetch(repo.remote, ["refs/heads/live"]);
    const merged = await b.eng.mergeTrees(b.tip, re["refs/heads/live"], cb);
    assert.ok(merged.clean);
    if (merged.clean) {
      const c2 = await b.eng.commit({ tree: merged.tree, parents: [re["refs/heads/live"]], message: "retry" });
      const r2 = await b.eng.push(repo.remote, [{ ref: "refs/heads/live", oid: c2, expectedOld: re["refs/heads/live"] }]);
      assert.equal(r2.ok, true, JSON.stringify(r2));
    }
  });

  it("two concurrent pushes from the same base: exactly one wins (10 rounds, 5 with forced overlap)", async (t) => {
    let serverSideOverlaps = 0;
    for (let round = 0; round < 10; round++) {
      const overlap = round >= 5;
      if (overlap) await setFaults({ receivePackDelayMs: 300 });
      try {
        const a = await engineAt();
        const b = await engineAt();
        assert.equal(a.tip, b.tip);
        const ca = await commitOn(a.eng, a.tip, `race${round}-a.txt`);
        const cb = await commitOn(b.eng, b.tip, `race${round}-b.txt`);
        const [ra, rb] = await Promise.all([
          a.eng.push(repo.remote, [{ ref: "refs/heads/live", oid: ca, expectedOld: a.tip }]),
          b.eng.push(repo.remote, [{ ref: "refs/heads/live", oid: cb, expectedOld: b.tip }]),
        ]);
        const winners = [ra, rb].filter((r) => r.ok);
        assert.equal(winners.length, 1, `round ${round}: ${JSON.stringify([ra, rb])}`);
        const winner = ra.ok ? ca : cb;
        const loser = ra.ok ? rb : ra;
        assert.equal(await remoteRef(repo, "refs/heads/live", ctx), winner);
        if (loser.results[0].observed === a.tip) serverSideOverlaps++; // both saw the same advertisement
      } finally {
        if (overlap) await setFaults({ receivePackDelayMs: 0 });
      }
    }
    t.diagnostic(`rounds where both pushes saw the same advertisement (pure server-side CAS): ${serverSideOverlaps}/10`);
    assert.ok(serverSideOverlaps >= 5, "forced-overlap rounds must be decided by the server");
  });

  it("atomic push of refs/heads/live + refs/notes/evidence: all or nothing", async () => {
    const { eng, tip } = await engineAt();
    await eng.fetch(repo.remote, ["refs/notes/evidence"]);
    const c = await commitOn(eng, tip, "atomic.txt");
    const notes = await eng.addNote("refs/notes/evidence", c, '{"evidence":1}\n');
    const ok = await eng.push(
      repo.remote,
      [
        { ref: "refs/heads/live", oid: c, expectedOld: tip },
        { ref: "refs/notes/evidence", oid: notes, expectedOld: ZERO_OID },
      ],
      { atomic: true },
    );
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(await remoteRef(repo, "refs/heads/live", ctx), c);
    assert.equal(await remoteRef(repo, "refs/notes/evidence", ctx), notes);

    // one stale command fails the whole atomic push
    const c2 = await commitOn(eng, c, "atomic2.txt");
    const notes2 = await eng.addNote("refs/notes/evidence", c2, '{"evidence":2}\n');
    const bad = await eng.push(
      repo.remote,
      [
        { ref: "refs/heads/live", oid: c2, expectedOld: c },
        { ref: "refs/notes/evidence", oid: notes2, expectedOld: ZERO_OID }, // stale: notes exist now
      ],
      { atomic: true },
    );
    assert.equal(bad.ok, false);
    assert.ok(bad.results.every((r) => !r.ok), JSON.stringify(bad));
    assert.equal(await remoteRef(repo, "refs/heads/live", ctx), c, "live unchanged");
    assert.equal(await remoteRef(repo, "refs/notes/evidence", ctx), notes, "notes unchanged");

    // the same two updates without atomic: live lands, notes are rejected
    const partial = await eng.push(repo.remote, [
      { ref: "refs/heads/live", oid: c2, expectedOld: c },
      { ref: "refs/notes/evidence", oid: notes2, expectedOld: ZERO_OID },
    ]);
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.results.map((r) => r.ok), [true, false]);
  });

  it("create (old = zeros), delete (new = zeros), and CAS on both", async () => {
    const { eng, tip } = await engineAt();
    const created = await eng.push(repo.remote, [{ ref: "refs/heads/feature", oid: tip, expectedOld: ZERO_OID }]);
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(await remoteRef(repo, "refs/heads/feature", ctx), tip);
    const again = await eng.push(repo.remote, [{ ref: "refs/heads/feature", oid: tip, expectedOld: ZERO_OID }]);
    assert.equal(again.ok, false, "create fails when the ref exists");
    const c = await commitOn(eng, tip, "f.txt");
    const staleDelete = await eng.push(repo.remote, [{ ref: "refs/heads/feature", oid: ZERO_OID, expectedOld: c }]);
    assert.equal(staleDelete.ok, false, "delete with a stale old-oid fails");
    assert.equal(await remoteRef(repo, "refs/heads/feature", ctx), tip);
    const deleted = await eng.push(repo.remote, [{ ref: "refs/heads/feature", oid: ZERO_OID, expectedOld: tip }]);
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(await remoteRef(repo, "refs/heads/feature", ctx), null);
    assert.equal(await eng.resolveRef("refs/heads/feature"), null);
  });

  it("an update whose expectedOld the server has never seen is rejected server-side", async () => {
    const { eng, tip } = await engineAt();
    const c = await commitOn(eng, tip, "unknown-old.txt");
    const bogus = "1234567890abcdef1234567890abcdef12345678";
    const r = await eng.push(repo.remote, [{ ref: "refs/heads/live", oid: c, expectedOld: bogus }]);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(r.remoteMessages ?? "", /expected/);
    assert.equal(await remoteRef(repo, "refs/heads/live", ctx), tip);
  });

  it("CAS, not fast-forward: a non-descendant with the right expectedOld is accepted (live may be rewritten)", async () => {
    const { eng, tip } = await engineAt();
    const parent = (await eng.readCommit(tip)).parents[0] ?? tip;
    const sibling = await commitOn(eng, parent, "rewrite.txt");
    const r = await eng.push(repo.remote, [{ ref: "refs/heads/live", oid: sibling, expectedOld: tip }]);
    assert.equal(r.ok, true, JSON.stringify(r));
  });

  it("packs contain only objects the remote lacks", async () => {
    const packs: number[] = [];
    const eng = await GitEngine.create({ fetch: recordingFetch(packs) });
    const tip = (await eng.fetch(repo.remote, ["refs/heads/live"]))["refs/heads/live"];
    // one new file in an existing subdirectory: commit + root tree + src tree + src/mod7 tree + blob
    const c = await commitOn(eng, tip, "src/mod7/extra.js");
    const r = await eng.push(repo.remote, [{ ref: "refs/heads/live", oid: c, expectedOld: tip }]);
    assert.equal(r.ok, true);
    assert.equal(packs.at(-1), 5);
    // two commits in a row, the second reverting a file to an older (remote-known) version
    const c1 = await commitOn(eng, c, "src/mod1/file1.js", "changed\n");
    const c2 = await commitOn(eng, c1, "src/mod1/file1.js", "export const v1 = 1;\n");
    const r2 = await eng.push(repo.remote, [{ ref: "refs/heads/live", oid: c2, expectedOld: c }]);
    assert.equal(r2.ok, true, JSON.stringify(r2));
    // c1: commit + 3 trees + blob; c2: commit only (its tree equals the remote tip's tree)
    assert.equal(packs.at(-1), 6);
    // pushing an existing commit to a new ref sends an empty pack
    const r3 = await eng.push(repo.remote, [{ ref: "refs/heads/copy", oid: c2, expectedOld: ZERO_OID }]);
    assert.equal(r3.ok, true);
    assert.equal(packs.at(-1), 0);
    // the remote repository is consistent
    const clone = await WorkTree.clone(ctx, repo, "verify-clone");
    const fsck = await clone.gitRaw(["fsck", "--strict", "--no-dangling"]);
    assert.equal(fsck.code, 0, fsck.stderr);
  });

  it("HTTP errors surface clearly: 401 bad/revoked token, 403 read token, no token in messages", async () => {
    const { eng, tip } = await engineAt();
    const c = await commitOn(eng, tip, "auth.txt");
    const fake = "art_v1_" + "f".repeat(40) + "?expires=9999999999";
    const err = await eng.push({ url: repo.remote.url, token: fake }, [{ ref: "refs/heads/live", oid: c, expectedOld: tip }]).catch((e) => e);
    assert.ok(err instanceof GitEngineError, String(err));
    assert.equal(err.code, "UNAUTHORIZED");
    assert.equal(err.status, 401);
    assert.match(err.message, /401/);
    assert.ok(!err.message.includes("ffffffff"), "token not in the message");
    const noToken = await eng.fetch({ url: repo.remote.url }, ["refs/heads/live"]).catch((e) => e);
    assert.equal(noToken.code, "UNAUTHORIZED");

    const read = await createToken(ctx, repo.name, "read");
    const forbidden = await eng.push({ url: repo.remote.url, token: read.plaintext }, [{ ref: "refs/heads/live", oid: c, expectedOld: tip }]).catch((e) => e);
    assert.equal(forbidden.code, "FORBIDDEN");
    assert.equal(forbidden.status, 403);
    // a read token can fetch
    const reader = await GitEngine.create();
    assert.equal((await reader.fetch({ url: repo.remote.url, token: read.plaintext }, ["refs/heads/live"]))["refs/heads/live"], tip);

    const write = await createToken(ctx, repo.name, "write");
    await revokeToken(ctx, write.id);
    const revoked = await eng.push({ url: repo.remote.url, token: write.plaintext }, [{ ref: "refs/heads/live", oid: c, expectedOld: tip }]).catch((e) => e);
    assert.equal(revoked.code, "UNAUTHORIZED");
    assert.equal(await remoteRef(repo, "refs/heads/live", ctx), tip, "nothing pushed");
  });

  it("timeoutMs bounds a hanging request", async () => {
    const eng = await GitEngine.create({ timeoutMs: 300 });
    const tip = (await eng.fetch(repo.remote, ["refs/heads/live"]))["refs/heads/live"];
    const c = await commitOn(eng, tip, "timeout.txt");
    await setFaults({ receivePackDelayMs: 1500 });
    try {
      const t0 = Date.now();
      const err = await eng.push(repo.remote, [{ ref: "refs/heads/timeout-test", oid: c, expectedOld: ZERO_OID }]).catch((e) => e);
      assert.ok(err instanceof GitEngineError && err.code === "HTTP_ERROR" && /timed out/.test(err.message), String(err));
      assert.ok(Date.now() - t0 < 1400, "gave up before the server answered");
    } finally {
      await setFaults({ receivePackDelayMs: 0 });
    }
  });

  it("validates updates before touching the network", async () => {
    const { eng, tip } = await engineAt();
    const bad = async (u: { ref: string; oid: string; expectedOld: string }[]) =>
      assert.rejects(eng.push(repo.remote, u), (e: unknown) => e instanceof GitEngineError && (e.code === "INVALID_ARGUMENT" || e.code === "MISSING_OBJECT"));
    await bad([]);
    await bad([{ ref: "live", oid: tip, expectedOld: tip }]);
    await bad([{ ref: "refs/heads/live", oid: "abc", expectedOld: tip }]);
    await bad([{ ref: "refs/heads/live", oid: "1".repeat(40), expectedOld: tip }]); // not local
    await bad([
      { ref: "refs/heads/x", oid: tip, expectedOld: ZERO_OID },
      { ref: "refs/heads/x", oid: tip, expectedOld: ZERO_OID },
    ]);
  });
});
