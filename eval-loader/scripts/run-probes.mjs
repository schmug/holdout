// Run every probe in probes/ as its own process with an outer timeout and print what it found.
// The CPU-hog cases wedge their workerd, so each runs in a separate process and is killed by the
// probe's own watchdog (or by this runner's timeout).
//
//   npm run probes   (= python3 scripts/reap.py node scripts/run-probes.mjs)
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OFFLINE_ENV, ROOT } from "./lib/server.mjs";

const runs = [
  ["smoke.mjs"],
  ["semantics.mjs"],
  ["caching.mjs"],
  ["clock.mjs"],
  ["console.mjs"],
  ["concurrency.mjs"],
  ["memory.mjs", "512"],
  ["cpu-limit.mjs", "asynchang_parent_timer"],
  ["cpu-limit.mjs", "asynchang_limit"],
  ["cpu-limit.mjs", "limit_fetch"],
  ["cpu-limit.mjs", "limit_import"],
  ["cpu-limit.mjs", "nolimit_parent_timer"],
];

const transcript = [];
for (const [file, ...args] of runs) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(ROOT, "probes", file), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...OFFLINE_ENV },
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const text = `\n### probes/${file} ${args.join(" ")}  (${Date.now() - t0}ms, exit ${r.status ?? r.signal})\n` +
    (r.stdout || "") + (r.stderr ? r.stderr.split("\n").slice(-5).join("\n") : "");
  process.stdout.write(text);
  transcript.push(text);
}
mkdirSync(join(ROOT, "results"), { recursive: true });
writeFileSync(join(ROOT, "results", "probes-output.txt"), transcript.join(""));
console.log("\nwrote results/probes-output.txt");
