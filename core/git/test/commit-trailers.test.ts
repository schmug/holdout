import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { appendTrailers, formatMessage, GitEngine, GitEngineError, parseTrailerList, parseTrailers, ZERO_OID } from "../src/index.ts";
import { type Ctx, createRepo, type RepoHandle, setup, teardown, WorkTree } from "./helpers.ts";

/** `git interpret-trailers --parse` as [key, value] pairs. */
async function gitParse(wt: WorkTree, message: string): Promise<[string, string][]> {
  const out = await wt.git(["interpret-trailers", "--parse"], {}, message);
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf(":");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()] as [string, string];
    });
}

const CORPUS: string[] = [
  "Subject only\n",
  "Subject: looks like a trailer\n",
  "Subject\n\nIntent-Id: int_1\n",
  "Subject\n\nBody line one.\nBody line two.\n\nIntent-Id: int_7f3a\nAttempt-Id: att_19c2\nAgent-Id: agent:alice\nModel: model:trusted-1\nKey-Id: key:alice-2026\n",
  "Subject\n\nBody\n\nIntent-Id: a\nIntent-Id: b\n\n\n",
  "Subject\n\nNot a trailer paragraph\nIntent-Id: x\n",
  "Subject\n\nfree text line\nSigned-off-by: A <a@b>\nIntent-Id: x\nAnother free line\n",
  "Subject\n\nfree 1\nfree 2\nfree 3\nfree 4\nSigned-off-by: A <a@b>\n",
  "Subject\n\nKey: value\n  continued here\n\tand here\nOther: 1\n",
  "Subject\n\nBody\n# a comment line\nKey: v\n",
  "Subject\n\nKey: v\n---\npatch text: not a trailer\n",
  "Subject\n\nKey : spaced\nTab-Key\t: tabbed\n",
  "Subject\n\nBody paragraph\n\nNot: a trailer block\nbecause this line is not\n",
  "Subject\n\nRederived-From: 0123456789abcdef0123456789abcdef01234567\nBase: 89abcdef0123456789abcdef0123456789abcdef\nLanded-By: trunk/app\n",
  "Subject\n\nEvidence: sha256:abc\nRecipe: sha256:def\n",
  "Subject\n\n(cherry picked from commit 0123456789abcdef0123456789abcdef01234567)\n",
  "Subject\n\nKey: value with: colons: inside\nURL: http://x.y/z?a=b\n",
  "\n\nLeading blank lines\n\nKey: v\n",
  "Subject\n\nKey:\n  folded value\n",
  "Subject\n\nBody\n\n\n\nKey: after many blanks\n   \n",
];

describe("commit, trailers, writeTree", () => {
  let ctx: Ctx;
  let repo: RepoHandle;
  let wt: WorkTree;
  let base: string;

  before(async () => {
    ctx = await setup();
    repo = await createRepo(ctx, "app");
    wt = await WorkTree.init(ctx, "seed");
    await wt.write({ "bin/tool": "#!/bin/sh\n" });
    await (await import("node:fs/promises")).chmod(`${wt.dir}/bin/tool`, 0o755);
    base = await wt.commit({ "README.md": "# app\n", "src/a.js": "a\n", "src/old/x.js": "x\n", "src/old/y.js": "y\n" }, "seed");
    await wt.push(repo, "live");
  });
  after(() => teardown(ctx));

  it("parseTrailers matches `git interpret-trailers --parse` on a corpus", async () => {
    for (const msg of CORPUS) {
      assert.deepEqual(parseTrailerList(msg), await gitParse(wt, msg), `message: ${JSON.stringify(msg)}`);
    }
    assert.deepEqual(parseTrailers(CORPUS[4]), { "Intent-Id": ["a", "b"] });
  });

  it("formatMessage output parses back (ours and git's)", async () => {
    const trailers: [string, string][] = [
      ["Intent-Id", "int_7f3a"],
      ["Attempt-Id", "att_19c2"],
      ["Agent-Id", "agent:alice"],
      ["Base", "0123456789abcdef0123456789abcdef01234567"],
      ["Landed-By", "trunk/app"],
    ];
    for (const body of [undefined, "", "One line summary", "Para 1\n\nPara 2 with Key: inside"]) {
      const msg = formatMessage("Rename add to sum (int_7f3a)", body, trailers);
      assert.deepEqual(parseTrailerList(msg), trailers);
      assert.deepEqual(await gitParse(wt, msg), trailers);
    }
    assert.equal(formatMessage("Multi\nline subject", undefined, []), "Multi line subject\n");
    assert.throws(() => formatMessage("s", undefined, [["Bad Key", "v"]]), TypeError);
    assert.throws(() => formatMessage("s", undefined, [["K", "two\nlines"]]), TypeError);
  });

  it("appendTrailers joins an existing trailer block like git interpret-trailers --trailer", async () => {
    const msg = "Subject\n\nBody\n\nIntent-Id: int_1\n";
    const ours = appendTrailers(msg, [["Agent-Id", "agent:bob"]]);
    const theirs = await wt.git(["interpret-trailers", "--trailer", "Agent-Id: agent:bob"], {}, msg);
    assert.equal(ours, theirs);
    const plain = appendTrailers("Subject\n\nBody\n", [["Intent-Id", "int_2"]]);
    assert.equal(plain, await wt.git(["interpret-trailers", "--trailer", "Intent-Id: int_2"], {}, "Subject\n\nBody\n"));
  });

  it("writeTree + commit with trailers: git sees the tree, message and trailers; fsck is clean", async () => {
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/live"]);
    const tree = await eng.writeTree(base, {
      set: { "src/a.js": "a2\n", "src/new/deep/file.js": "deep\n", "bin/tool": "#!/bin/sh\necho v2\n", "docs/ünï.md": "unicode name\n" },
      delete: ["src/old", "README.md", "does/not/exist.txt"],
    });
    const trailers: [string, string][] = [
      ["Intent-Id", "int_7f3a"],
      ["Attempt-Id", "att_19c2"],
      ["Agent-Id", "agent:alice"],
      ["Model", "model:trusted-1"],
      ["Key-Id", "key:alice-2026"],
    ];
    const author = { name: "Agent Alice", email: "alice@agents.local", timestamp: 1_800_000_000, timezoneOffset: -120 };
    const committer = { name: "Integrator", email: "trunk@holdout.local", timestamp: 1_800_000_100, timezoneOffset: 300 };
    const commit = await eng.commit({ tree, parents: [base], message: "Rename add to sum (int_7f3a)\n\nOne line summary", trailers, author, committer });
    const info = await eng.readCommit(commit);
    assert.deepEqual(info.trailers, Object.fromEntries(trailers.map(([k, v]) => [k, [v]])));
    assert.deepEqual(info.author, author);
    assert.deepEqual(info.committer, committer);
    const res = await eng.push(repo.remote, [{ ref: "refs/heads/live", oid: commit, expectedOld: base }]);
    assert.equal(res.ok, true, JSON.stringify(res));

    await wt.fetch(repo, ["live:refs/remotes/origin/live"]);
    assert.equal((await wt.git(["rev-parse", "origin/live"])).trim(), commit);
    const ls = await wt.git(["-c", "core.quotePath=false", "ls-tree", "-r", "--format=%(objectmode) %(path)", commit]);
    assert.deepEqual(ls.trim().split("\n").sort(), ["100644 docs/ünï.md", "100644 src/a.js", "100644 src/new/deep/file.js", "100755 bin/tool"].sort());
    assert.equal(await wt.git(["show", `${commit}:src/a.js`]), "a2\n");
    const body = await wt.git(["log", "-1", "--format=%B", commit]);
    assert.deepEqual(await gitParse(wt, body), trailers);
    assert.equal((await wt.git(["log", "-1", "--format=%(trailers:key=Intent-Id,valueonly)", commit])).trim(), "int_7f3a");
    assert.equal((await wt.git(["log", "-1", "--format=%an|%ae|%at|%ai|%cn|%ce|%ct|%ci", commit])).trim(),
      "Agent Alice|alice@agents.local|1800000000|2027-01-15 10:00:00 +0200|Integrator|trunk@holdout.local|1800000100|2027-01-15 03:01:40 -0500");
    const fsck = await wt.gitRaw(["fsck", "--strict", "--no-dangling"]);
    assert.equal(fsck.code, 0, fsck.stderr);
  });

  it("editTree writes binary blobs, symlinks and modes that git reads back", async () => {
    const eng = await GitEngine.create();
    const tip = (await eng.fetch(repo.remote, ["refs/heads/live"]))["refs/heads/live"];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0xff, 0x10]);
    const tree = await eng.editTree(base, {
      "assets/logo.png": { content: png },
      "link": { mode: "120000", content: new TextEncoder().encode("src/a.js") },
      "bin/tool": { mode: "100644", oid: await eng.writeBlob("#!/bin/sh\n") },
      "src/old": null,
    });
    const c = await eng.commit({ tree, parents: [base], message: "binary + symlink" });
    const r = await eng.push(repo.remote, [{ ref: "refs/heads/edit-tree", oid: c, expectedOld: ZERO_OID }]);
    assert.equal(r.ok, true, JSON.stringify(r));
    await wt.fetch(repo, ["refs/heads/edit-tree:refs/remotes/origin/edit-tree"]);
    const ls = await wt.git(["ls-tree", "-r", "--format=%(objectmode) %(path)", c]);
    assert.deepEqual(ls.trim().split("\n").sort(), ["100644 README.md", "100644 assets/logo.png", "100644 bin/tool", "100644 src/a.js", "120000 link"].sort());
    assert.deepEqual([...((await wt.gitRaw(["cat-file", "blob", `${c}:assets/logo.png`])).stdoutBuf as Buffer)], [...png]);
    assert.deepEqual([...((await eng.readFileBytes(c, "assets/logo.png")) ?? [])], [...png]);
    assert.equal(await eng.readFile(c, "assets/logo.png"), null);
    assert.equal(await eng.readFile(c, "link"), null, "symlinks are not regular files");
    assert.ok(!("assets/logo.png" in (await eng.readFiles(c))));
    // writeTree on top keeps the binary file and the symlink untouched
    const t2 = await eng.writeTree(c, { set: { "src/a.js": "a3\n" } });
    const kept = await eng.listFiles(t2);
    assert.equal(kept.find((f) => f.path === "link")?.mode, "120000");
    assert.equal(kept.find((f) => f.path === "assets/logo.png")?.oid, (await eng.listFiles(c)).find((f) => f.path === "assets/logo.png")?.oid);
    await assert.rejects(eng.editTree(tip, { x: { mode: "100666", content: png } }), GitEngineError);
    assert.deepEqual(eng.listRefs("refs/heads/"), { "refs/heads/edit-tree": c, "refs/heads/live": tip });
    await eng.deleteRef("refs/heads/edit-tree");
    assert.equal(await eng.resolveRef("refs/heads/edit-tree"), null);
    assert.equal(await eng.resolveRef(c), c);
    assert.equal(eng.hasObject(c), true);
  });

  it("writeTree edge cases", async () => {
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/live"]);
    // no-op edits return the same tree
    const baseTree = await wt.treeOf(base);
    assert.equal(await eng.writeTree(base, {}), baseTree);
    assert.equal(await eng.writeTree(base, { set: { "src/a.js": "a\n" } }), baseTree);
    assert.equal(await eng.writeTree(base, { delete: ["missing/dir/x"] }), baseTree);
    // deleting a whole directory, deleting everything
    const t1 = await eng.writeTree(base, { delete: ["src"] });
    assert.deepEqual(Object.keys(await eng.readFiles(t1)).sort(), ["README.md", "bin/tool"]);
    const empty = await eng.writeTree(base, { delete: ["src", "README.md", "bin"] });
    assert.equal(empty, "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    // from scratch
    const fresh = await eng.writeTree(null, { set: { "a/b/c.txt": "c\n", "a/d.txt": "d\n" } });
    assert.deepEqual(await eng.readFiles(fresh), { "a/b/c.txt": "c\n", "a/d.txt": "d\n" });
    // file -> directory and directory -> file
    const t2 = await eng.writeTree(base, { delete: ["README.md"], set: { "README.md/inner.txt": "now a dir\n" } });
    assert.equal(await eng.readFile(t2, "README.md/inner.txt"), "now a dir\n");
    const t3 = await eng.writeTree(base, { delete: ["src/old/x.js", "src/old/y.js"], set: { "src/old": "now a file\n" } });
    assert.equal(await eng.readFile(t3, "src/old"), "now a file\n");
    // invalid input
    for (const bad of ["", "/abs", "a//b", "a/../b", ".git/config", "a/./b", "trailing/"]) {
      await assert.rejects(eng.writeTree(base, { set: { [bad]: "x" } }), (e: unknown) => e instanceof GitEngineError && e.code === "INVALID_ARGUMENT", bad);
    }
    await assert.rejects(eng.writeTree(base, { set: { "x/y": "1" }, delete: ["x/y"] }), GitEngineError);
    await assert.rejects(eng.writeTree(base, { set: { x: "1", "x/y": "2" } }), GitEngineError);
    // commits need valid parents and a message
    await assert.rejects(eng.commit({ tree: t1, parents: ["nope"], message: "m" }), GitEngineError);
    await assert.rejects(eng.commit({ tree: t1, parents: [], message: "   " }), GitEngineError);
    await assert.rejects(eng.commit({ tree: t1, parents: [], message: "m", trailers: [["bad key", "v"]] }), GitEngineError);
    // root commit
    const root = await eng.commit({ tree: fresh, parents: [], message: "root" });
    assert.deepEqual((await eng.readCommit(root)).parents, []);
    assert.equal(ZERO_OID.length, 40);
  });
});
