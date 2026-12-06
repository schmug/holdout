import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GitEngine, GitEngineError } from "../src/index.ts";
import { type Ctx, createRepo, type RepoHandle, setup, teardown, WorkTree } from "./helpers.ts";

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** What readFiles should return, computed with the git CLI. */
async function gitTextFiles(wt: WorkTree, rev: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ls = await wt.git(["ls-tree", "-r", "-z", rev]);
  for (const rec of ls.split("\0").filter(Boolean)) {
    const [meta, path] = rec.split("\t");
    const [mode, type, oid] = meta.split(" ");
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) continue;
    const buf = (await wt.gitRaw(["cat-file", "blob", oid])).stdoutBuf as Buffer;
    if (buf.subarray(0, 8000).includes(0)) continue;
    try {
      out[path] = strict.decode(buf);
    } catch {
      /* not UTF-8: skipped */
    }
  }
  return out;
}

describe("fetch, lsRemote, readFiles, readFile, changedPaths", () => {
  let ctx: Ctx;
  let repo: RepoHandle;
  let wt: WorkTree;
  const commits: string[] = [];

  before(async () => {
    ctx = await setup();
    repo = await createRepo(ctx, "app");
    wt = await WorkTree.init(ctx, "seed");
    commits.push(
      await wt.commit(
        {
          "README.md": "# app\n",
          "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
          "src/util/str.js": "export const up = (s) => s.toUpperCase();\n",
          "test/math.test.js": "import { add } from '../src/math.js';\n",
          "bin/run.sh": "#!/bin/sh\necho run\n",
          "assets/logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
          "docs/latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), // "café" in latin-1: not UTF-8
          "docs/bom.txt": "﻿bom first\n",
          "docs/crlf.txt": "a\r\nb\r\n",
          "docs/nonl.txt": "no newline at end",
          "docs/unicode.txt": "日本語 ✓ émoji 🎉\n",
          ".holdout/meta.json": '{"x":1}\n',
        },
        "seed",
      ),
    );
    await (await import("node:fs/promises")).chmod(`${wt.dir}/bin/run.sh`, 0o755);
    commits.push(await wt.commit({}, "exec bit"));
    await (await import("node:fs/promises")).symlink("src/math.js", `${wt.dir}/link.js`);
    commits.push(await wt.commit({ "src/math.js": "export function add(a, b) {\n  return a + b; // sum\n}\n", "src/new.js": "export {};\n", "test/math.test.js": null }, "edit"));
    commits.push(await wt.commit({ "src/util/str.js": null, "src/util": null, "src/util.js": "export const x = 1;\n" }, "dir to file"));
    await wt.push(repo, "live");
    await wt.git(["branch", "verified", commits[1]]);
    await wt.push(repo, "verified");
  });
  after(() => teardown(ctx));

  it("lsRemote lists the same refs as git ls-remote", async () => {
    const eng = await GitEngine.create();
    const refs = await eng.lsRemote(repo.remote);
    const out = await wt.gitRaw(["ls-remote", repo.remote.url], repo.authEnv);
    const expected: Record<string, string> = {};
    for (const line of out.stdout.trim().split("\n")) {
      const [oid, name] = line.split("\t");
      expected[name] = oid;
    }
    assert.deepEqual(refs, expected);
    assert.equal(refs["refs/heads/live"], commits[3]);
  });

  it("fetch returns oids of existing refs (missing refs omitted) and readFiles matches git", async () => {
    const eng = await GitEngine.create();
    const refs = await eng.fetch(repo.remote, ["refs/heads/live", "refs/heads/verified", "refs/notes/evidence"]);
    assert.deepEqual(refs, { "refs/heads/live": commits[3], "refs/heads/verified": commits[1] });
    for (const c of commits) {
      const files = await eng.readFiles(c);
      assert.deepEqual(files, await gitTextFiles(wt, c), `readFiles(${c})`);
    }
    const files = await eng.readFiles(commits[0]);
    assert.equal(files["docs/bom.txt"], "﻿bom first\n", "BOM preserved");
    assert.equal(files["docs/crlf.txt"], "a\r\nb\r\n", "CRLF preserved");
    assert.ok(!("assets/logo.png" in files), "binary skipped");
    assert.ok(!("docs/latin1.txt" in files), "non-UTF-8 skipped");
    assert.ok(!("link.js" in (await eng.readFiles(commits[2]))), "symlink skipped");
    // tree oids work too
    const tree = await wt.treeOf(commits[3]);
    assert.deepEqual(await eng.readFiles(tree), await gitTextFiles(wt, commits[3]));
  });

  it("readFiles include/exclude prefixes", async () => {
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/live"]);
    const all = await eng.readFiles(commits[0]);
    const pick = (pred: (p: string) => boolean) => Object.fromEntries(Object.entries(all).filter(([p]) => pred(p)));
    assert.deepEqual(await eng.readFiles(commits[0], { include: ["src/"] }), pick((p) => p.startsWith("src/")));
    assert.deepEqual(await eng.readFiles(commits[0], { exclude: [".holdout/"] }), pick((p) => !p.startsWith(".holdout/")));
    assert.deepEqual(await eng.readFiles(commits[0], { include: ["src/", "docs/"], exclude: ["src/util/"] }), pick((p) => (p.startsWith("src/") || p.startsWith("docs/")) && !p.startsWith("src/util/")));
    assert.deepEqual(await eng.readFiles(commits[0], { include: ["src/util/str.js"] }), pick((p) => p === "src/util/str.js"));
  });

  it("readFile / readFileBytes / listFiles", async () => {
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/live"]);
    assert.equal(await eng.readFile(commits[0], "src/math.js"), "export function add(a, b) {\n  return a + b;\n}\n");
    assert.equal(await eng.readFile(commits[0], "nope.txt"), null);
    assert.equal(await eng.readFile(commits[0], "src"), null, "a directory is not a file");
    assert.equal(await eng.readFile(commits[0], "assets/logo.png"), null, "binary -> null");
    assert.equal((await eng.readFileBytes(commits[0], "assets/logo.png"))?.length, 12);
    const listed = await eng.listFiles(commits[2]);
    const exec = listed.find((f) => f.path === "bin/run.sh");
    assert.equal(exec?.mode, "100755");
    assert.equal(listed.find((f) => f.path === "link.js")?.mode, "120000");
  });

  it("changedPaths matches git diff --name-status (incl. dir->file)", async () => {
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/live"]);
    for (const [a, b] of [
      [commits[0], commits[2]],
      [commits[2], commits[3]],
      [commits[0], commits[3]],
      [commits[3], commits[0]],
    ]) {
      const got = await eng.changedPaths(a, b);
      const out = await wt.git(["diff", "--name-status", "--no-renames", "-z", a, b]);
      const parts = out.split("\0").filter(Boolean);
      const expected: { path: string; status: string }[] = [];
      for (let i = 0; i < parts.length; i += 2) {
        const st = parts[i][0];
        expected.push({ path: parts[i + 1], status: st === "A" ? "added" : st === "D" ? "deleted" : "modified" });
      }
      expected.sort((x, y) => (x.path < y.path ? -1 : 1));
      assert.deepEqual(got, expected, `${a}..${b}`);
    }
  });

  it("incremental fetch downloads only new objects; refs are mirrored locally", async () => {
    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/verified"]);
    const before = eng.stats();
    assert.equal(await eng.resolveRef("refs/heads/verified"), commits[1]);
    await eng.fetch(repo.remote, ["refs/heads/live"]);
    const afterStats = eng.stats();
    assert.equal(afterStats.packs, before.packs + 1);
    assert.ok(afterStats.objects - before.objects < 15, `only new objects (${afterStats.objects - before.objects})`);
    assert.equal(await eng.resolveRef("refs/heads/live"), commits[3]);
    // nothing new: no pack at all
    await eng.fetch(repo.remote, ["refs/heads/live", "refs/heads/verified"]);
    assert.equal(eng.stats().packs, afterStats.packs);
    // requested refs missing on the remote are deleted locally (mirror)
    await eng.setRef("refs/notes/evidence", commits[0]);
    await eng.fetch(repo.remote, ["refs/notes/evidence"]);
    assert.equal(await eng.resolveRef("refs/notes/evidence"), null);
    // updateRefs: false leaves local refs alone
    await eng.setRef("refs/heads/live", commits[0]);
    const r = await eng.fetch(repo.remote, ["refs/heads/live"], { updateRefs: false });
    assert.equal(r["refs/heads/live"], commits[3]);
    assert.equal(await eng.resolveRef("refs/heads/live"), commits[0]);
  });

  it("negotiation finds a fork point behind our tips (fork fetch downloads only the attempt)", async () => {
    // fork the trunk, then move the trunk on, so the fork lacks our newest tip
    const fr = await ctx.api("POST", "/repos/app/fork", { name: "app--att_neg" });
    assert.equal(fr.status, 200, fr.text);
    const fork = { url: fr.json.result.remote, token: fr.json.result.token };
    const attemptWt = await WorkTree.init(ctx, "attempt-neg");
    const forkAuth = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${fork.token}` };
    await attemptWt.git(["fetch", "-q", fork.url, "live:refs/remotes/fork/live"], forkAuth);
    await attemptWt.git(["checkout", "-q", "-b", "work", "refs/remotes/fork/live"]);
    const attempt = await attemptWt.commit({ "src/attempt.js": "export const a = 1;\n" }, "attempt");
    await attemptWt.git(["push", "-q", fork.url, "work:refs/heads/live"], forkAuth);
    await wt.git(["checkout", "-q", "live"]);
    const newer = await wt.commit({ "src/later.js": "later\n" }, "trunk moves on");
    await wt.push(repo, "live");

    const eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/live"]);
    const before = eng.stats().objects;
    const r = await eng.fetch(fork, ["refs/heads/live"], { updateRefs: false });
    assert.equal(r["refs/heads/live"], attempt);
    assert.equal(await eng.resolveRef("refs/heads/live"), newer, "trunk ref untouched");
    // attempt commit + root tree + src tree + 1 blob
    assert.equal(eng.stats().objects - before, 4);
  });

  it("shallow fetch (depth) and log stops at the boundary", async () => {
    const eng = await GitEngine.create();
    const refs = await eng.fetch(repo.remote, ["refs/heads/live"], { depth: 1 });
    const tip = refs["refs/heads/live"];
    const log = await eng.log(tip);
    assert.equal(log.length, 1);
    assert.equal(eng.stats().shallow, 1);
    assert.deepEqual(await eng.readFiles(tip), await gitTextFiles(wt, tip));
    // blame on a shallow history attributes everything to the boundary commit
    const blame = await eng.blame(tip, "src/math.js");
    assert.ok(blame.length > 0 && blame.every((l) => l.commit === tip));
    // a later fetch of another ref keeps working on top of the shallow history
    const v = await eng.fetch(repo.remote, ["refs/heads/verified"], { depth: 1 });
    assert.equal(v["refs/heads/verified"], commits[1]);
    assert.deepEqual(await eng.readFiles(commits[1]), await gitTextFiles(wt, commits[1]));
  });

  it("errors: bad URL credentials, unknown repo (404), missing objects", async () => {
    const eng = await GitEngine.create();
    await assert.rejects(eng.fetch({ url: repo.remote.url.replace("http://", "http://u:p@") }, ["refs/heads/live"]), (e: unknown) => e instanceof GitEngineError && e.code === "INVALID_ARGUMENT");
    await assert.rejects(eng.fetch({ url: ctx.emu.gitUrl("holdout", "does-not-exist"), token: repo.remote.token }, ["refs/heads/live"]), (e: unknown) => e instanceof GitEngineError && (e.code === "NOT_FOUND" || e.code === "UNAUTHORIZED"));
    await assert.rejects(eng.readFiles(commits[0]), (e: unknown) => e instanceof GitEngineError && e.code === "MISSING_OBJECT");
    await assert.rejects(eng.fetch(repo.remote, ["live"]), (e: unknown) => e instanceof GitEngineError && e.code === "INVALID_ARGUMENT");
  });
});
