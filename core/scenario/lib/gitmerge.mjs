// Textual 3-way merge checks with the system git, in a throwaway repo with an isolated config
// (no signing, no injected GIT_CONFIG_*). Used by validate.mjs to prove the conflict properties
// of B2/B3/B7/LLM without the control plane.
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function gitConfigEnv(baseDir) {
  const home = path.join(baseDir, "home");
  fs.mkdirSync(home, { recursive: true });
  const cfg = path.join(baseDir, "gitconfig");
  fs.writeFileSync(
    cfg,
    ["[user]", "\tname = Scenario", "\temail = scenario@holdout.invalid", "[commit]", "\tgpgsign = false", "[tag]", "\tgpgsign = false", "[init]", "\tdefaultBranch = main", "[gc]", "\tauto = 0", ""].join("\n"),
  );
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    LANG: "C",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  };
}

function git(args, { cwd, env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let err = "";
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: err }));
    child.stdin.end(input ?? undefined);
  });
}

async function commitTree(dir, env, files) {
  // Make the index exactly `files` (a fresh tree each time), then write a commit object.
  await git(["read-tree", "--empty"], { cwd: dir, env });
  const names = Object.keys(files).sort();
  for (const p of names) {
    const full = path.join(dir, p);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, files[p]);
  }
  const add = await git(["add", "--", ...names], { cwd: dir, env });
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr}`);
  const tree = (await git(["write-tree"], { cwd: dir, env })).stdout.trim();
  const commit = (await git(["commit-tree", tree, "-m", "x"], { cwd: dir, env })).stdout.trim();
  return { tree, commit };
}

/**
 * 3-way merge of two edited trees over a common base, via `git merge-tree --write-tree`.
 * Returns { clean, conflictedFiles, tree }. clean=false means a textual conflict.
 */
export async function mergeTreeConflict(baseFiles, oursFiles, theirsFiles) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "holdout-merge-"));
  try {
    const env = gitConfigEnv(dir);
    await git(["init", "-q", dir], { env });
    const base = await commitTree(dir, env, baseFiles);
    const ours = await commitTree(dir, env, oursFiles);
    const theirs = await commitTree(dir, env, theirsFiles);
    const r = await git(["merge-tree", "--write-tree", "--merge-base", base.commit, ours.commit, theirs.commit], { cwd: dir, env });
    // exit 0 = clean; 1 = conflicts; the first stdout line is the tree oid, then conflict info.
    const lines = r.stdout.split("\n").filter(Boolean);
    const clean = r.code === 0;
    const conflictedFiles = [];
    if (!clean) {
      // "Conflicting files" are listed after an informational section; collect paths from
      // conflict-info lines (NUL-less text mode: "<tree>\n\n<msgs>" or "...Conflicts...").
      for (const l of lines.slice(1)) {
        const m = /\s(src\/[^\s]+|test\/[^\s]+|[^\s]+\.(?:js|mjs|json|md))$/.exec(l);
        if (m) conflictedFiles.push(m[1]);
      }
    }
    return { clean, conflictedFiles: [...new Set(conflictedFiles)], tree: lines[0], code: r.code };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}
