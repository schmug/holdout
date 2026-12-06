import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GitEngine } from "../src/index.ts";
import { type Ctx, createRepo, type RepoHandle, setup, teardown, WorkTree } from "./helpers.ts";
import { fastImportStream, type HistoryCommit, joinLines, lineFactory, randomEdit, rng } from "../bench/history.ts";

/** `git blame --first-parent --porcelain` -> commit per final line (1-based index - 1). */
async function gitBlame(wt: WorkTree, rev: string, path: string): Promise<string[]> {
  const out = await wt.git(["blame", "--first-parent", "--porcelain", rev, "--", path]);
  const owner: string[] = [];
  for (const line of out.split("\n")) {
    const m = /^([0-9a-f]{40}) (\d+) (\d+)/.exec(line);
    if (m) owner[Number(m[3]) - 1] = m[1];
  }
  return owner;
}

describe("log and blame", () => {
  let ctx: Ctx;
  let repo: RepoHandle;
  let wt: WorkTree;
  let eng: GitEngine;

  before(async () => {
    ctx = await setup();
    repo = await createRepo(ctx, "app");
    wt = await WorkTree.init(ctx, "seed", "main");
  });
  after(() => teardown(ctx));

  async function importAndFetch(commits: HistoryCommit[], branches: string[]): Promise<void> {
    await wt.git(["fast-import", "--quiet", "--force"], {}, fastImportStream(commits));
    for (const b of branches) await wt.push(repo, `+refs/heads/${b}:refs/heads/${b}`);
    eng = await GitEngine.create();
    await eng.fetch(repo.remote, branches.map((b) => `refs/heads/${b}`));
  }

  it("log (date order) and log --first-parent match git on a history with merges", async () => {
    const C: HistoryCommit[] = [];
    C.push({ message: "root", files: { "a.txt": "1\n" } }); // 0
    C.push({ message: "m1", files: { "a.txt": "1\n2\n" } }); // 1
    C.push({ message: "f1", parent: 1, branch: "feature", files: { "f.txt": "f1\n" } }); // 2
    C.push({ message: "m2", parent: 1, files: { "a.txt": "1\n2\n3\n" } }); // 3
    C.push({ message: "f2", parent: 2, branch: "feature", files: { "f.txt": "f1\nf2\n" } }); // 4
    C.push({ message: "Merge feature\n\nIntent-Id: int_9\nLanded-By: trunk/app", parent: 3, merge: 4, files: { "f.txt": "f1\nf2\n" } }); // 5
    C.push({ message: "m3", parent: 5, files: { "a.txt": "0\n1\n2\n3\n" } }); // 6
    C.push({ message: "g1", parent: 3, branch: "g", files: { "g.txt": "g\n" } }); // 7
    C.push({ message: "Merge g", parent: 6, merge: 7, files: { "g.txt": "g\n" } }); // 8
    await importAndFetch(C, ["main", "feature", "g"]);
    const tip = (await wt.git(["rev-parse", "main"])).trim();
    const gitLog = (await wt.git(["log", "--format=%H", tip])).trim().split("\n");
    const gitFirst = (await wt.git(["log", "--first-parent", "--format=%H", tip])).trim().split("\n");
    assert.deepEqual((await eng.log(tip)).map((c) => c.oid), gitLog);
    assert.deepEqual((await eng.log(tip, { firstParent: true })).map((c) => c.oid), gitFirst);
    assert.deepEqual((await eng.log(tip, { limit: 3 })).map((c) => c.oid), gitLog.slice(0, 3));
    assert.deepEqual((await eng.log(tip, { firstParent: true, limit: 2 })).map((c) => c.oid), gitFirst.slice(0, 2));
    const merge = (await eng.log(tip, { firstParent: true })).find((c) => c.message.startsWith("Merge feature"))!;
    assert.equal(merge.parents.length, 2);
    assert.deepEqual(merge.trailers, { "Intent-Id": ["int_9"], "Landed-By": ["trunk/app"] });
    assert.equal(merge.author.name, "Dev 0");
    assert.equal(merge.committer.timestamp, 1_700_000_000 + 5 * 60);
  });

  it("blame matches `git blame --first-parent` on a hand-written multi-commit history (incl. merges)", async () => {
    const v = (lines: string[]) => joinLines(lines);
    const C: HistoryCommit[] = [];
    let cur = ["function add(a, b) {", "  return a + b;", "}", "", "function sub(a, b) {", "  return a - b;", "}", ""];
    C.push({ message: "c0", files: { "src/math.js": v(cur) } });
    cur = ["// math helpers", ...cur];
    C.push({ message: "c1 header", files: { "src/math.js": v(cur) } });
    cur = [...cur, "function mul(a, b) {", "  return a * b;", "}", ""];
    C.push({ message: "c2 mul", files: { "src/math.js": v(cur) } });
    cur = cur.map((l) => (l === "  return a + b;" ? "  return Number(a) + Number(b);" : l));
    C.push({ message: "c3 coerce", files: { "src/math.js": v(cur) } });
    const featureStart = C.length - 1;
    // feature branch inserts a function in the middle; main changes the header meanwhile
    const feat = [...cur.slice(0, 5), "function neg(a) {", "  return -a;", "}", "", ...cur.slice(5)];
    C.push({ message: "f1 neg", parent: featureStart, branch: "feature", files: { "src/math.js": v(feat) } });
    const mainHeader = ["// math helpers (v2)", ...cur.slice(1)];
    C.push({ message: "c4 header v2", parent: featureStart, files: { "src/math.js": v(mainHeader) } });
    const merged = ["// math helpers (v2)", ...feat.slice(1)];
    C.push({ message: "merge feature", parent: C.length - 1, merge: C.length - 2, files: { "src/math.js": v(merged) } });
    cur = merged.filter((l) => l !== "function sub(a, b) {" && l !== "  return a - b;");
    cur.splice(cur.indexOf("}") + 1, 0, "", "// end of add");
    C.push({ message: "c5 delete sub body", files: { "src/math.js": v(cur) } });
    cur = [...cur.slice(0, -1), "export { add, mul, neg };"];
    C.push({ message: "c6 exports, no final newline", files: { "src/math.js": joinLines(cur, false) } });
    await importAndFetch(C, ["main", "feature"]);
    const tip = (await wt.git(["rev-parse", "main"])).trim();
    const ours = await eng.blame(tip, "src/math.js");
    const expected = await gitBlame(wt, tip, "src/math.js");
    assert.equal(ours.length, expected.length);
    assert.deepEqual(ours.map((l) => l.commit), expected);
    const text = await wt.git(["show", `${tip}:src/math.js`]);
    assert.deepEqual(ours.map((l) => l.text), text.split("\n").slice(0, ours.length));
    assert.deepEqual(ours.map((l) => l.line), ours.map((_, i) => i + 1));
  });

  it("blame matches git on randomized code-like histories (repeated lines, moves, duplicates)", async (t) => {
    let compared = 0;
    let lines = 0;
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const r = rng(seed);
      const gen = lineFactory(r);
      let cur = Array.from({ length: 30 + Math.floor(r() * 40) }, gen);
      const C: HistoryCommit[] = [{ message: `seed ${seed}`, files: { "file.js": joinLines(cur) }, branch: `r${seed}` }];
      for (let i = 1; i < 40; i++) {
        cur = randomEdit(cur, r, gen);
        C.push({ message: `edit ${i}`, files: { "file.js": joinLines(cur, r() > 0.1) }, branch: `r${seed}` });
      }
      await importAndFetch(C, [`r${seed}`]);
      const tip = (await wt.git(["rev-parse", `r${seed}`])).trim();
      // compare at the tip and at a few intermediate commits
      const revs = (await wt.git(["rev-list", "--first-parent", tip])).trim().split("\n");
      for (const rev of [revs[0], revs[5], revs[13], revs[25]]) {
        const ours = (await eng.blame(rev, "file.js")).map((l) => l.commit);
        const expected = await gitBlame(wt, rev, "file.js");
        assert.deepEqual(ours, expected, `seed ${seed} at ${rev}`);
        compared++;
        lines += ours.length;
      }
    }
    t.diagnostic(`compared ${compared} blames (${lines} lines) with git blame --first-parent: identical`);
  });

  it("blame errors and edge cases", async () => {
    const tip = (await wt.git(["rev-parse", "main"])).trim();
    eng = await GitEngine.create();
    await eng.fetch(repo.remote, ["refs/heads/main"]);
    await assert.rejects(eng.blame(tip, "nope.js"), /not a file/);
    await assert.rejects(eng.blame(tip, "src"), /not a file/);
  });
});
