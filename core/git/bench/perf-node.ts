// Node perf run: emulator + generated repo, then the shared workload (bench/perf-core.ts) N times
// with a fresh engine each time. `npm run perf:node` (also run by the workerd smoke driver).
import { GitEngine } from "../src/index.ts";
import { setup, teardown } from "../test/helpers.ts";
import { generatePerfRepo, type PerfFixture } from "./gen.ts";
import { median, type PerfResult, runPerf } from "./perf-core.ts";

export interface NodePerfSummary {
  runs: PerfResult[];
  median: Record<string, number>;
  memory: { heapUsedDeltaMB: number; retainedHeapMB: number | null; rssMB: number; arrayBuffersMB: number };
}

const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;

export async function nodePerf(fx: PerfFixture, runs = 5): Promise<NodePerfSummary> {
  const out: PerfResult[] = [];
  const gc = (globalThis as { gc?: () => void }).gc;
  let heapDelta = 0;
  let retained: number | null = null;
  for (let i = 0; i < runs; i++) {
    gc?.();
    const before = process.memoryUsage();
    let keep: unknown = null;
    const r = await runPerf(GitEngine, { trunk: fx.trunk.remote, fork: fx.fork.remote, base: fx.base, bigFile: fx.bigFile, runId: `node-${Date.now()}-${i}` }, (e) => (keep = e));
    const after = process.memoryUsage();
    heapDelta = Math.max(heapDelta, after.heapUsed - before.heapUsed);
    if (gc && i === runs - 1) {
      gc();
      const withEngine = process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
      keep = null;
      gc();
      const without = process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
      retained = withEngine - without;
    }
    void keep;
    out.push(r);
  }
  const keys = Object.keys(out[0].ms);
  const med = Object.fromEntries(keys.map((k) => [k, median(out.map((r) => r.ms[k]))]));
  const m = process.memoryUsage();
  return { runs: out, median: med, memory: { heapUsedDeltaMB: mb(heapDelta), retainedHeapMB: retained === null ? null : mb(retained), rssMB: mb(m.rss), arrayBuffersMB: mb(m.arrayBuffers) } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ctx = await setup("bench");
  try {
    const t0 = performance.now();
    const fx = await generatePerfRepo(ctx);
    console.log(`fixture: ${fx.files} files, ${fx.commits} commits, ${fx.bigFile} ${fx.bigLines} lines (generated in ${Math.round(performance.now() - t0)} ms)`);
    const s = await nodePerf(fx, Number(process.env.PERF_RUNS ?? 5));
    console.log(JSON.stringify({ median: s.median, counts: s.runs[0].counts, stats: s.runs[0].stats, memory: s.memory }, null, 2));
  } finally {
    await teardown(ctx);
  }
}
