import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { EMPTY_TREE, GitEngine } from "../src/index.ts";
import { type Ctx, createRepo, type RepoHandle, setup, teardown, WorkTree } from "./helpers.ts";

const lines = (n: number, tag = "") => Array.from({ length: n }, (_, i) => `line ${i + 1}${tag}`).join("\n") + "\n";
const edit = (text: string, lineNo: number, repl: string) => {
  const ls = text.split("\n");
  ls[lineNo - 1] = repl;
  return ls.join("\n");
};

/** git merge-tree --write-tree with an explicit base, rename detection off. */
async function gitMergeTree(wt: WorkTree, base: string, ours: string, theirs: string): Promise<{ clean: boolean; tree: string; conflicted: string[] }> {
  const r = await wt.gitRaw(["merge-tree", "--write-tree", "--name-only", "-X", "no-renames", "--no-messages", `--merge-base=${base}`, ours, theirs]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-tree failed: ${r.stderr}`);
  const out = r.stdout.trim().split("\n");
  // for file/directory conflicts git moves the file aside as "<path>~<oid>"
  const conflicted = out.slice(1).filter(Boolean).map((p) => p.replace(/~[0-9a-f]{40}$/, ""));
  return { clean: r.code === 0, tree: out[0], conflicted: [...new Set(conflicted)].sort() };
}

describe("mergeTrees / cherryPick / revert", () => {
  let ctx: Ctx;
  let repo: RepoHandle;
  let wt: WorkTree;
  let eng: GitEngine;
  let base: string;
  const A = lines(20);

  /** Creates branch `name` from `from` with the given file changes; returns the commit. */
  async function branch(name: string, from: string, files: Record<string, string | Buffer | null>, msg = name): Promise<string> {
    await wt.git(["checkout", "-q", "-B", name, from]);
    return wt.commit(files, msg);
  }

  async function scenario(name: string, ours: Record<string, string | Buffer | null>, theirs: Record<string, string | Buffer | null>, from = base) {
    const o = await branch(`${name}-ours`, from, ours);
    const t = await branch(`${name}-theirs`, from, theirs);
    return { o, t };
  }

  before(async () => {
    ctx = await setup();
    repo = await createRepo(ctx, "app");
    wt = await WorkTree.init(ctx, "seed");
    base = await wt.commit(
      {
        "src/a.js": A,
        "src/b.js": lines(10, " b"),
        "src/c.js": lines(5, " c"),
        "docs/x.md": "x\n",
        "docs/y.md": "y\n",
        "bin/tool.sh": "#!/bin/sh\necho 1\n",
        "assets/img.bin": Buffer.from([0, 1, 2, 3, 4]),
      },
      "base",
    );
  });
  after(() => teardown(ctx));

  async function pushAllAndFetch(): Promise<void> {
    await wt.git(["checkout", "-q", "--detach"]);
    const branches = (await wt.git(["for-each-ref", "--format=%(refname:short)", "refs/heads/"])).trim().split("\n");
    await wt.gitRaw(["push", "-q", "--force", repo.remote.url, ...branches.map((b) => `${b}:refs/heads/${b}`)], repo.authEnv).then((r) => {
      if (r.code !== 0) throw new Error(r.stderr);
    });
    eng = await GitEngine.create();
    await eng.fetch(repo.remote, branches.map((b) => `refs/heads/${b}`));
  }

  async function check(name: string, o: string, t: string, expect: { clean: boolean; conflicts?: { path: string; kind: string }[] }, opts: { exclude?: string[] } = {}) {
    const ours = await eng.mergeTrees(base, o, t, opts);
    const git = await gitMergeTree(wt, base, o, t);
    if (expect.clean) {
      assert.equal(ours.clean, true, `${name}: expected clean, got ${JSON.stringify(ours)}`);
      assert.equal(git.clean, true, `${name}: git should be clean too`);
      if (ours.clean) assert.equal(ours.tree, git.tree, `${name}: tree differs from git merge-tree`);
    } else {
      assert.equal(ours.clean, false, `${name}: expected conflicts`);
      assert.equal(git.clean, false, `${name}: git should conflict too`);
      if (!ours.clean) {
        assert.deepEqual(ours.conflicts, expect.conflicts, name);
        // git may name a more specific path (e.g. both sides of a file/directory conflict)
        const covers = (a: string, b: string) => a === b || b.startsWith(a + "/") || a.startsWith(b + "/");
        for (const c of ours.conflicts) assert.ok(git.conflicted.some((p) => covers(c.path, p)), `${name}: git did not flag ${c.path} (${git.conflicted})`);
        for (const p of git.conflicted) assert.ok(ours.conflicts.some((c) => covers(c.path, p)), `${name}: we did not flag ${p}`);
      }
    }
    return ours;
  }

  const S: Record<string, { o: string; t: string }> = {};

  it("builds scenarios with the git CLI", async () => {
    S.disjoint = await scenario("disjoint", { "src/a.js": edit(A, 3, "ours 3"), "docs/x.md": null, "src/new-ours.js": "o\n" }, { "src/b.js": edit(lines(10, " b"), 2, "theirs 2"), "src/new-theirs.js": "t\n", "docs/z/deep.md": "z\n" });
    S.sameFile = await scenario("samefile", { "src/a.js": edit(A, 3, "ours 3") }, { "src/a.js": edit(edit(A, 12, "theirs 12"), 18, "theirs 18") + "appended by theirs\n" });
    S.overlap = await scenario("overlap", { "src/a.js": edit(A, 5, "ours 5") }, { "src/a.js": edit(A, 5, "theirs 5") });
    S.adjacent = await scenario("adjacent", { "src/a.js": edit(A, 5, "ours 5") }, { "src/a.js": edit(A, 6, "theirs 6") });
    S.identical = await scenario("identical", { "src/a.js": edit(A, 5, "same 5"), "src/both.js": "same\n" }, { "src/a.js": edit(A, 5, "same 5"), "src/both.js": "same\n" });
    S.addadd = await scenario("addadd", { "src/z.js": "ours z\n" }, { "src/z.js": "theirs z\n" });
    S.moddel = await scenario("moddel", { "src/c.js": lines(5, " c") + "more\n" }, { "src/c.js": null });
    S.delmod = await scenario("delmod", { "docs/y.md": null }, { "docs/y.md": "y changed\n" });
    S.dirfile = await scenario("dirfile", { "docs/x.md": null, "docs/x.md/inner.md": "now a dir\n" }, { "docs/x.md": "x modified\n" });
    S.binary = await scenario("binary", { "assets/img.bin": Buffer.from([0, 9, 9]) }, { "assets/img.bin": Buffer.from([0, 8, 8]) });
    S.binaryOne = await scenario("binaryone", { "assets/img.bin": Buffer.from([0, 7, 7]) }, { "src/b.js": lines(10, " b") + "x\n" });
    S.exclude = await scenario("exclude", { "src/a.js": edit(A, 1, "ours 1") }, { "src/b.js": edit(lines(10, " b"), 9, "theirs 9"), ".holdout/recipe.mjs": "export default () => {}\n", ".holdout/meta.json": "{}\n" });
    // the same change as `exclude` without .holdout/, for the git comparison
    S.excludeRef = await scenario("excluderef", { "src/a.js": edit(A, 1, "ours 1") }, { "src/b.js": edit(lines(10, " b"), 9, "theirs 9") });
    S.deleteDirVsEdit = await scenario("deldir", { "docs/x.md": null, "docs/y.md": null }, { "docs/y.md": "y2\n" });
    S.nonl = await scenario("nonl", { "src/c.js": lines(5, " c").slice(0, -1) }, { "src/c.js": edit(lines(5, " c"), 1, "first") });
    await pushAllAndFetch();
  });

  it("clean: disjoint changes", async () => {
    await check("disjoint", S.disjoint.o, S.disjoint.t, { clean: true });
  });

  it("clean: same file, non-overlapping edits (line-level diff3)", async () => {
    const r = await check("samefile", S.sameFile.o, S.sameFile.t, { clean: true });
    if (r.clean) {
      const text = await eng.readFile(r.tree, "src/a.js");
      assert.match(text!, /ours 3[\s\S]*theirs 12[\s\S]*theirs 18[\s\S]*appended by theirs/);
    }
  });

  it("clean: identical changes on both sides; one-sided binary change; missing final newline", async () => {
    await check("identical", S.identical.o, S.identical.t, { clean: true });
    await check("binaryone", S.binaryOne.o, S.binaryOne.t, { clean: true });
    await check("nonl", S.nonl.o, S.nonl.t, { clean: true });
  });

  it("conflict: overlapping and adjacent edits", async () => {
    await check("overlap", S.overlap.o, S.overlap.t, { clean: false, conflicts: [{ path: "src/a.js", kind: "content" }] });
    await check("adjacent", S.adjacent.o, S.adjacent.t, { clean: false, conflicts: [{ path: "src/a.js", kind: "content" }] });
  });

  it("conflict: add/add, modify/delete (both directions), file/directory, binary", async () => {
    await check("addadd", S.addadd.o, S.addadd.t, { clean: false, conflicts: [{ path: "src/z.js", kind: "add-add" }] });
    await check("moddel", S.moddel.o, S.moddel.t, { clean: false, conflicts: [{ path: "src/c.js", kind: "modify-delete" }] });
    await check("delmod", S.delmod.o, S.delmod.t, { clean: false, conflicts: [{ path: "docs/y.md", kind: "modify-delete" }] });
    await check("dirfile", S.dirfile.o, S.dirfile.t, { clean: false, conflicts: [{ path: "docs/x.md", kind: "type" }] });
    await check("binary", S.binary.o, S.binary.t, { clean: false, conflicts: [{ path: "assets/img.bin", kind: "content" }] });
    await check("deldir", S.deleteDirVsEdit.o, S.deleteDirVsEdit.t, { clean: false, conflicts: [{ path: "docs/y.md", kind: "modify-delete" }] });
  });

  it("exclude: THEIRS changes under .holdout/ are dropped before merging", async () => {
    const r = await eng.mergeTrees(base, S.exclude.o, S.exclude.t, { exclude: [".holdout/"] });
    assert.equal(r.clean, true);
    const git = await gitMergeTree(wt, base, S.excludeRef.o, S.excludeRef.t);
    if (r.clean) {
      assert.equal(r.tree, git.tree, "same tree as merging the change without .holdout/");
      assert.deepEqual((await eng.listFiles(r.tree)).filter((f) => f.path.startsWith(".holdout")), []);
    }
    // without exclude, .holdout/ lands
    const r2 = await eng.mergeTrees(base, S.exclude.o, S.exclude.t);
    assert.ok(r2.clean && (await eng.readFile(r2.tree, ".holdout/meta.json")) === "{}\n");
    // excluded paths that exist in base stay as in OURS even if THEIRS changes or deletes them
    const r3 = await eng.mergeTrees(base, base, S.disjoint.t, { exclude: ["src/b.js", "docs/"] });
    assert.ok(r3.clean);
    if (r3.clean) {
      assert.equal(await eng.readFile(r3.tree, "src/b.js"), lines(10, " b"));
      assert.equal(await eng.readFile(r3.tree, "docs/z/deep.md"), null);
      assert.equal(await eng.readFile(r3.tree, "src/new-theirs.js"), "t\n");
    }
  });

  it("trivial cases: base == ours, base == theirs, ours == theirs, empty trees", async () => {
    const t = await eng.mergeTrees(base, base, S.disjoint.t);
    assert.deepEqual(t, { clean: true, tree: await wt.treeOf(S.disjoint.t) });
    const o = await eng.mergeTrees(base, S.disjoint.o, base);
    assert.deepEqual(o, { clean: true, tree: await wt.treeOf(S.disjoint.o) });
    const e = await eng.mergeTrees(EMPTY_TREE, EMPTY_TREE, base);
    assert.deepEqual(e, { clean: true, tree: await wt.treeOf(base) });
  });

  it("cherryPick and revert produce the same trees as git cherry-pick / git revert", async () => {
    // a linear history on `main`, and a side branch that diverged at base
    await wt.git(["checkout", "-q", "-B", "main", base]);
    const c1 = await wt.commit({ "src/a.js": edit(A, 2, "main 2") }, "c1");
    const c2 = await wt.commit({ "src/b.js": edit(lines(10, " b"), 5, "main b5"), "src/d.js": "d\n" }, "c2");
    const c3 = await wt.commit({ "src/a.js": edit(edit(A, 2, "main 2"), 15, "main 15"), "docs/x.md": null }, "c3");
    const c4 = await wt.commit({ "src/c.js": lines(5, " c") + "c4 line\n", "bin/tool.sh": "#!/bin/sh\necho 4\n" }, "c4");
    await wt.git(["checkout", "-q", "-B", "side", base]);
    const s1 = await wt.commit({ "src/a.js": edit(A, 8, "side 8"), "src/e.js": "e\n" }, "s1");
    const s2 = await wt.commit({ "src/b.js": edit(lines(10, " b"), 9, "side b9") }, "s2");
    await pushAllAndFetch();

    const viaGit = async (op: "cherry-pick" | "revert", commit: string, onto: string): Promise<string | null> => {
      await wt.git(["checkout", "-q", "-B", "tmp", onto]);
      const r = await wt.gitRaw([op, "--no-edit", "-X", "no-renames", commit], { GIT_COMMITTER_DATE: "1700000000 +0000" });
      if (r.code !== 0) {
        await wt.gitRaw([op, "--abort"]);
        return null;
      }
      return wt.treeOf("HEAD");
    };

    const cases: [string, string, string][] = [
      ["cherry-pick", c1, s2],
      ["cherry-pick", c2, s2],
      ["cherry-pick", c3, s2], // needs c1's line 2 context: still clean (line 15 only differs)
      ["cherry-pick", c4, s1],
      ["cherry-pick", s1, c4],
      ["cherry-pick", s2, c2], // conflicting? b.js line 5 vs 9: clean
      ["revert", c2, c4],
      ["revert", c1, c4],
      ["revert", c3, c4],
      ["revert", s1, s2],
    ];
    let compared = 0;
    for (const [op, commit, onto] of cases) {
      const ours = op === "cherry-pick" ? await eng.cherryPick(commit, onto) : await eng.revert(commit, onto);
      const theirs = await viaGit(op as "cherry-pick" | "revert", commit, onto);
      if (theirs === null) assert.equal(ours.clean, false, `${op} ${commit} onto ${onto}: git conflicted`);
      else {
        assert.equal(ours.clean, true, `${op} ${commit} onto ${onto}: ${JSON.stringify(ours)}`);
        if (ours.clean) assert.equal(ours.tree, theirs, `${op} ${commit} onto ${onto}`);
        compared++;
      }
    }
    assert.ok(compared >= 8, `compared ${compared} clean picks/reverts`);

    // a conflicting cherry-pick: c3 changes line 15 and deletes docs/x.md; make a side that edits line 15
    await wt.git(["checkout", "-q", "-B", "side15", base]);
    const s15 = await wt.commit({ "src/a.js": edit(A, 15, "side 15") }, "s15");
    await pushAllAndFetch();
    const conflict = await eng.cherryPick(c3, s15);
    assert.equal(conflict.clean, false);
    assert.equal(await viaGit("cherry-pick", c3, s15), null);
    // revert of the root-like first commit: base has no parent → theirs = empty tree
    const rootRevert = await eng.revert(base, base);
    assert.deepEqual(rootRevert, { clean: true, tree: EMPTY_TREE });
  });

  it("cherryPick with exclude drops .holdout/ from the picked change", async () => {
    const r = await eng.cherryPick(S.exclude.t, S.exclude.o, { exclude: [".holdout/"] });
    const ref = await eng.cherryPick(S.excludeRef.t, S.excludeRef.o);
    assert.ok(r.clean && ref.clean);
    if (r.clean && ref.clean) assert.equal(r.tree, ref.tree);
  });
});
