// The perf workload, shared by Node (bench/perf-node.ts, workerd-smoke/run.ts) and the workerd
// smoke Worker. Web APIs only.
import { type GitEngine as GitEngineType, ZERO_OID } from "../src/index.ts";

export interface PerfInput {
  trunk: { url: string; token?: string };
  fork: { url: string; token?: string };
  /** the attempt's base (trunk live when the fork was made) */
  base: string;
  /** a ~300-line file with a long history */
  bigFile: string;
  /** unique suffix for the ref the commit is pushed to */
  runId: string;
}

export interface PerfResult {
  ms: Record<string, number>;
  counts: Record<string, number>;
  stats: ReturnType<GitEngineType["stats"]>;
}

type EngineCtor = { create(opts?: { defaultAuthor?: { name: string; email: string } }): Promise<GitEngineType> };

export async function runPerf(GitEngine: EngineCtor, input: PerfInput, keep?: (eng: GitEngineType) => void): Promise<PerfResult> {
  const ms: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const time = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const v = await fn();
    ms[name] = Math.round((performance.now() - t0) * 10) / 10;
    return v;
  };

  const eng = await GitEngine.create({ defaultAuthor: { name: "bench", email: "bench@localhost" } });
  keep?.(eng);
  const refs = await time("fetchCold", () => eng.fetch(input.trunk, ["refs/heads/live", "refs/notes/evidence"]));
  const live = refs["refs/heads/live"];
  const files = await time("readFiles", () => eng.readFiles(live));
  counts.files = Object.keys(files).length;
  counts.bytes = Object.values(files).reduce((n, s) => n + s.length, 0);
  const fork = await time("fetchFork", () => eng.fetch(input.fork, ["refs/heads/live"], { updateRefs: false }));
  const attempt = fork["refs/heads/live"];
  const merged = await time("mergeTrees", () => eng.mergeTrees(input.base, live, attempt, { exclude: [".holdout/"] }));
  if (!merged.clean) throw new Error(`perf merge conflicted: ${JSON.stringify(merged.conflicts)}`);
  const pushed = await time("commitPush", async () => {
    const commit = await eng.commit({
      tree: merged.tree,
      parents: [live],
      message: "Bench landing",
      trailers: [
        ["Intent-Id", "int_bench"],
        ["Attempt-Id", `att_${input.runId}`],
        ["Base", input.base],
      ],
    });
    const r = await eng.push(input.trunk, [{ ref: `refs/heads/bench/${input.runId}`, oid: commit, expectedOld: ZERO_OID }]);
    if (!r.ok) throw new Error(`perf push failed: ${JSON.stringify(r)}`);
    return commit;
  });
  const blame = await time("blame", () => eng.blame(live, input.bigFile));
  counts.blameLines = blame.length;
  counts.blameCommits = new Set(blame.map((l) => l.commit)).size;
  const log = await time("log", () => eng.log(live, { limit: 1000 }));
  counts.commits = log.length;
  await time("notePush", async () => {
    const note = await eng.addNote(`refs/notes/bench-${input.runId}`, pushed, JSON.stringify({ runId: input.runId, ok: true }));
    const r = await eng.push(input.trunk, [{ ref: `refs/notes/bench-${input.runId}`, oid: note, expectedOld: ZERO_OID }]);
    if (!r.ok) throw new Error(`perf note push failed: ${JSON.stringify(r)}`);
  });
  ms.total = Math.round(Object.values(ms).reduce((a, b) => a + b, 0) * 10) / 10;
  return { ms, counts, stats: eng.stats() };
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
}
