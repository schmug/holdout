import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GitEngine, ZERO_OID } from "../src/index.ts";
import { type Ctx, createRepo, remoteRef, type RepoHandle, setup, teardown, WorkTree } from "./helpers.ts";

describe("git notes (refs/notes/evidence)", () => {
  let ctx: Ctx;
  let repo: RepoHandle;
  let wt: WorkTree;
  const commits: string[] = [];

  before(async () => {
    ctx = await setup();
    repo = await createRepo(ctx, "app");
    wt = await WorkTree.init(ctx, "seed");
    for (let i = 0; i < 3; i++) commits.push(await wt.commit({ [`f${i}.txt`]: `${i}\n` }, `c${i}`));
    await wt.push(repo, "live");
  });
  after(() => teardown(ctx));

  it("notes written by the engine are readable with `git notes --ref=evidence show`", async () => {
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/live", "refs/notes/evidence"]);
    const evidence = (i: number) => JSON.stringify({ attemptId: `att_${i}`, visible: { passed: 3, total: 3 }, ok: true }, null, 2) + "\n";
    let notesTip = ZERO_OID;
    for (let i = 0; i < commits.length; i++) {
      const n = await eng.addNote("refs/notes/evidence", commits[i], evidence(i));
      const r = await eng.push(repo.remote, [{ ref: "refs/notes/evidence", oid: n, expectedOld: notesTip }]);
      assert.equal(r.ok, true, JSON.stringify(r));
      notesTip = n;
    }
    // replace one note
    const n = await eng.addNote("refs/notes/evidence", commits[1], "replaced\n", { author: { name: "Auditor", email: "audit@x" } });
    assert.equal((await eng.push(repo.remote, [{ ref: "refs/notes/evidence", oid: n, expectedOld: notesTip }])).ok, true);

    await wt.fetch(repo, ["refs/notes/evidence:refs/notes/evidence"]);
    assert.equal(await wt.git(["notes", "--ref=evidence", "show", commits[0]]), evidence(0));
    assert.equal(await wt.git(["notes", "--ref=evidence", "show", commits[1]]), "replaced\n");
    assert.equal(await wt.git(["notes", "--ref=evidence", "show", commits[2]]), evidence(2));
    const list = (await wt.git(["notes", "--ref=evidence", "list"])).trim().split("\n");
    assert.equal(list.length, 3);
    assert.equal((await wt.git(["log", "-1", "--format=%an", "refs/notes/evidence"])).trim(), "Auditor");
    assert.equal((await wt.git(["log", "--format=%s", "refs/notes/evidence"])).trim().split("\n").length, 4, "one notes commit per addNote");
    // `git log --notes` shows them too
    assert.match(await wt.git(["log", "-1", "--notes=evidence", commits[2]]), /att_2/);
    // and the engine reads them back
    assert.equal(await eng.readNote("refs/notes/evidence", commits[0]), evidence(0));
    assert.equal(await eng.readNote("refs/notes/evidence", commits[1]), "replaced\n");
    assert.equal(await eng.readNote("refs/notes/evidence", "1".repeat(40)), null);
    assert.equal(await eng.readNote("refs/notes/other", commits[0]), null);
  });

  it("notes added by the git CLI on top of ours are readable by a fresh engine", async () => {
    await wt.git(["notes", "--ref=evidence", "add", "-f", "-m", "from git cli", commits[2]]);
    await wt.push(repo, "refs/notes/evidence:refs/notes/evidence");
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/notes/evidence"]);
    assert.equal(await eng.readNote("refs/notes/evidence", commits[2]), "from git cli\n");
    assert.equal(await eng.readNote("refs/notes/evidence", commits[1]), "replaced\n");
  });

  it("fanout notes trees (2/38) written by git are read and extended correctly", async () => {
    // 300 commits plus a note on each, in one fast-import stream: fast-import fans out at >= 256 notes
    const lines: string[] = [];
    for (let i = 1; i <= 300; i++) {
      const msg = `many ${i}\n`;
      lines.push(`commit refs/heads/many`, `mark :${i}`, `committer T <t@x> ${1_700_000_000 + i} +0000`, `data ${Buffer.byteLength(msg)}`, msg.slice(0, -1));
      if (i === 1) lines.push(`M 644 inline many.txt`, `data 2`, `1`);
      lines.push("");
    }
    lines.push(`commit refs/notes/fanout`, `committer T <t@x> 1700001000 +0000`, `data 6`, `notes`);
    for (let i = 1; i <= 300; i++) {
      const note = `note ${i}`;
      lines.push(`N inline :${i}`, `data ${Buffer.byteLength(note)}`, note);
    }
    lines.push("");
    await wt.git(["fast-import", "--quiet"], {}, lines.join("\n") + "\n");
    const top = await wt.git(["ls-tree", "refs/notes/fanout"]);
    assert.ok(top.split("\n").filter(Boolean).every((l) => /^040000 tree [0-9a-f]{40}\t[0-9a-f]{2}$/.test(l)), `git wrote a 2/38 fanout tree:\n${top.slice(0, 300)}`);
    await wt.push(repo, "refs/notes/fanout:refs/notes/fanout");
    await wt.push(repo, "refs/heads/many:refs/heads/many");
    const targets = (await wt.git(["rev-list", "refs/heads/many"])).trim().split("\n");

    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/many", "refs/notes/fanout"]);
    for (const k of [0, 17, 150, 299]) {
      const expected = await wt.git(["notes", "--ref=fanout", "show", targets[k]]);
      assert.equal(await eng.readNote("refs/notes/fanout", targets[k]), expected);
    }
    // replace a note that lives in a fanout subtree, and add one for a new target
    const before = await remoteRef(repo, "refs/notes/fanout", ctx);
    await eng.addNote("refs/notes/fanout", targets[5], "replaced in fanout\n");
    const n = await eng.addNote("refs/notes/fanout", commits[0], "new note\n");
    const r = await eng.push(repo.remote, [{ ref: "refs/notes/fanout", oid: n, expectedOld: before! }]);
    assert.equal(r.ok, true, JSON.stringify(r));
    await wt.fetch(repo, ["+refs/notes/fanout:refs/notes/fanout"]);
    // no flat duplicate next to the fanout entry; the new note goes into a 2-hex subtree like git does
    assert.equal((await wt.gitRaw(["cat-file", "-e", `${n}:${targets[5].slice(0, 2)}/${targets[5].slice(2)}`])).code, 0);
    assert.notEqual((await wt.gitRaw(["cat-file", "-e", `${n}:${targets[5]}`])).code, 0, "replacement stays inside the fanout subtree");
    assert.equal((await wt.gitRaw(["cat-file", "-e", `${n}:${commits[0].slice(0, 2)}/${commits[0].slice(2)}`])).code, 0, "new note placed in a fanout subtree");
    assert.equal(await wt.git(["notes", "--ref=fanout", "show", targets[5]]), "replaced in fanout\n");
    assert.equal(await wt.git(["notes", "--ref=fanout", "show", commits[0]]), "new note\n");
    assert.equal(await wt.git(["notes", "--ref=fanout", "show", targets[6]]), await eng.readNote("refs/notes/fanout", targets[6]));
    assert.equal((await wt.git(["notes", "--ref=fanout", "list"])).trim().split("\n").length, 301);
    const fsck = await wt.gitRaw(["fsck", "--strict", "--no-dangling"]);
    assert.equal(fsck.code, 0, fsck.stderr);
  });
});
