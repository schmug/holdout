// Node-only fixtures for the perf runs: a trunk with ~60 text files and ~200 commits (one
// ~300-line file edited in every third commit), a fork with an attempt, and a trunk commit made
// after the fork so mergeTrees does a real line-level merge.
import { type Ctx, createRepo, type RepoHandle, WorkTree } from "../test/helpers.ts";
import { fastImportStream, type HistoryCommit, joinLines, lineFactory, randomEdit, rng } from "./history.ts";

export interface PerfFixture {
  trunk: RepoHandle;
  fork: RepoHandle;
  base: string;
  liveTip: string;
  attemptTip: string;
  bigFile: string;
  files: number;
  commits: number;
  bigLines: number;
}

export const BIG_FILE = "src/core/engine.js";

export async function generatePerfRepo(ctx: Ctx, name = "perf", o: { files?: number; commits?: number; bigLines?: number; seed?: number } = {}): Promise<PerfFixture> {
  const nFiles = o.files ?? 60;
  const nCommits = o.commits ?? 200;
  const bigLines = o.bigLines ?? 300;
  const r = rng(o.seed ?? 42);
  const gen = lineFactory(r);
  const trunk = await createRepo(ctx, name);
  const wt = await WorkTree.init(ctx, `${name}-src`, "live");

  const paths = Array.from({ length: nFiles }, (_, i) => `src/mod${Math.floor(i / 5)}/file${i % 5}.js`);
  const content = new Map<string, string[]>();
  for (const p of paths) content.set(p, Array.from({ length: 40 + Math.floor(r() * 80) }, gen));
  content.set(BIG_FILE, Array.from({ length: bigLines - 10 }, gen));

  const commits: HistoryCommit[] = [];
  commits.push({ message: "seed", branch: "live", files: Object.fromEntries([...content].map(([p, ls]) => [p, joinLines(ls)])) });
  for (let i = 1; i < nCommits; i++) {
    const files: Record<string, string> = {};
    const touch = new Set<string>();
    if (i % 3 === 0) touch.add(BIG_FILE);
    const k = 1 + Math.floor(r() * 3);
    while (touch.size < k) touch.add(paths[Math.floor(r() * paths.length)]);
    for (const p of touch) {
      let next = randomEdit(content.get(p)!, r, gen);
      if (p === BIG_FILE && i === nCommits - 1) next = next.length >= bigLines ? next.slice(0, bigLines) : [...next, ...Array.from({ length: bigLines - next.length }, gen)];
      content.set(p, next);
      files[p] = joinLines(next);
    }
    commits.push({ message: `change ${i}\n\nIntent-Id: int_${i}`, branch: "live", files });
  }
  // make sure the big file ends at exactly bigLines lines
  const big = content.get(BIG_FILE)!;
  if (big.length !== bigLines) {
    const fixed = big.length > bigLines ? big.slice(0, bigLines) : [...big, ...Array.from({ length: bigLines - big.length }, gen)];
    content.set(BIG_FILE, fixed);
    commits.push({ message: "normalize big file", branch: "live", files: { [BIG_FILE]: joinLines(fixed) } });
  }
  await wt.git(["fast-import", "--quiet"], {}, fastImportStream(commits));
  await wt.git(["checkout", "-q", "-f", "live"]);
  await wt.push(trunk, "live");
  const base = await wt.head();

  // fork (default branch only), as holdout does per attempt
  const fr = await ctx.api("POST", `/repos/${name}/fork`, { name: `${name}--att` });
  if (fr.status !== 200) throw new Error(`fork failed: ${fr.status} ${fr.text}`);
  const fork: RepoHandle = {
    name: `${name}--att`,
    remote: { url: fr.json.result.remote, token: fr.json.result.token },
    authEnv: { ...ctx.genv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${fr.json.result.token}` },
  };

  const edit = (ls: string[], from: number, tag: string) => ls.map((l, i) => (i >= from && i < from + 3 ? `${l} // ${tag}` : l));
  // the attempt: big file lines 10-12, two other files, plus .holdout/ metadata
  await wt.git(["checkout", "-q", "-B", "attempt", base]);
  const attemptFiles: Record<string, string> = {
    [BIG_FILE]: joinLines(edit(content.get(BIG_FILE)!, 9, "attempt")),
    [paths[3]]: joinLines([...content.get(paths[3])!, "export const attempt = true;"]),
    [paths[17]]: joinLines(["// attempt header", ...content.get(paths[17])!]),
    ".holdout/recipe.mjs": 'import { edit } from "holdout:edit";\nexport default async function apply(files, ctx) { return edit(files, ctx).result(); }\n',
    ".holdout/meta.json": JSON.stringify({ intentId: "int_bench", attemptId: "att_bench", agentId: "agent:bench", model: "model:bench", keyId: "key:bench", recipeKind: "codemod", summary: "bench" }) + "\n",
  };
  const attemptTip = await wt.commit(attemptFiles, "attempt\n\nIntent-Id: int_bench\nAttempt-Id: att_bench");
  await wt.push(fork, "attempt:refs/heads/live");

  // trunk moves on after the fork: big file lines 250-252 and another file
  await wt.git(["checkout", "-q", "-B", "live", base]);
  const liveTip = await wt.commit(
    {
      [BIG_FILE]: joinLines(edit(content.get(BIG_FILE)!, 249, "trunk")),
      [paths[40]]: joinLines([...content.get(paths[40])!, "export const trunk = true;"]),
    },
    "trunk after fork",
  );
  await wt.push(trunk, "live");
  return { trunk, fork, base, liveTip, attemptTip, bigFile: BIG_FILE, files: paths.length + 1, commits: commits.length + 1, bigLines };
}
