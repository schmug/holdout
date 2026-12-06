// workerd smoke Worker for @holdout/git (run by workerd-smoke/run.ts under `wrangler dev`).
//   GET  /health
//   POST /smoke    the integrator's landing flow against the Artifacts emulator
//   POST /perf     the shared perf workload (bench/perf-core.ts); keeps the engine alive for heap measurement
//   POST /release  drops the retained engine
import { runPerf } from "../bench/perf-core.ts";
import { formatMessage, GitEngine, parseTrailers, ZERO_OID } from "../src/index.ts";

interface SmokeInput {
  trunk: { url: string; token: string };
  fork: { url: string; token: string };
  attemptBase: string;
  intent: { id: string; title: string };
}

let retained: unknown = null;

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function smoke(input: SmokeInput) {
  const steps: { name: string; ms: number }[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    const v = await fn();
    steps.push({ name, ms: Math.round((performance.now() - t0) * 10) / 10 });
    return v;
  };
  const NOTES = "refs/notes/evidence";
  const LIVE = "refs/heads/live";
  const eng = await GitEngine.create({ defaultAuthor: { name: "trunk/app", email: "integrator@localhost" } });

  // 1. fetch the trunk (live, verified, notes) and read its files
  const trunkRefs = await step("fetch trunk", () => eng.fetch(input.trunk, [LIVE, "refs/heads/verified", NOTES]));
  const liveTip = trunkRefs[LIVE];
  const files = await step("readFiles", () => eng.readFiles(liveTip, { exclude: [".holdout/"] }));

  // 2. fetch the attempt from its fork (leave local trunk refs alone)
  const forkRefs = await step("fetch fork", () => eng.fetch(input.fork, [LIVE], { updateRefs: false }));
  const attemptTip = forkRefs[LIVE];
  const attempt = await eng.readCommit(attemptTip);
  const recipe = (await eng.readFile(attemptTip, ".holdout/recipe.mjs")) ?? "";
  const meta = JSON.parse((await eng.readFile(attemptTip, ".holdout/meta.json")) ?? "{}");

  // 3. three-way merge of the attempt onto the current live tip, without .holdout/
  const merged = await step("mergeTrees", () => eng.mergeTrees(input.attemptBase, liveTip, attemptTip, { exclude: [".holdout/"] }));
  if (!merged.clean) return { ok: false, error: "merge conflicted", conflicts: merged.conflicts, steps };

  // 4. squash commit with provenance trailers
  const evidence = { attemptId: meta.attemptId, commit: attemptTip, visible: { passed: 3, total: 3 }, hidden: { passed: 2, total: 2 }, goodhartGap: 0, ok: true };
  const evidenceJson = JSON.stringify(evidence);
  const trailers: [string, string][] = [
    ["Intent-Id", input.intent.id],
    ["Attempt-Id", meta.attemptId],
    ["Agent-Id", meta.agentId],
    ["Model", meta.model],
    ["Key-Id", meta.keyId],
    ["Recipe", `sha256:${await sha256(recipe)}`],
    ["Evidence", `sha256:${await sha256(evidenceJson)}`],
    ["Base", input.attemptBase],
    ["Landed-By", "trunk/app"],
  ];
  const message = formatMessage(`${input.intent.title} (${input.intent.id})`, meta.summary, trailers);
  const commit = await step("commit", () => eng.commit({ tree: merged.tree, parents: [liveTip], message }));

  // 5. CAS push: a stale expectedOld (the attempt base) must be rejected by the server ...
  const stale = await step("push (stale expectedOld)", () => eng.push(input.trunk, [{ ref: LIVE, oid: commit, expectedOld: input.attemptBase }]));
  // ... and the correct one wins
  const landed = await step("push live (CAS)", () => eng.push(input.trunk, [{ ref: LIVE, oid: commit, expectedOld: liveTip }]));

  // 6. evidence note (evidence JSON + recipe source) on the landed commit, pushed with CAS
  const notesBefore = trunkRefs[NOTES] ?? ZERO_OID;
  const noteBody = JSON.stringify({ evidence, recipe, postconditions: null }, null, 2) + "\n";
  const notesCommit = await step("addNote", () => eng.addNote(NOTES, commit, noteBody));
  const notesPush = await step("push notes (CAS)", () => eng.push(input.trunk, [{ ref: NOTES, oid: notesCommit, expectedOld: notesBefore }]));

  // 7. provenance queries on the result
  const blame = await step("blame", () => eng.blame(commit, "src/math.js"));
  const log = await step("log firstParent", () => eng.log(commit, { firstParent: true }));
  const changed = await eng.changedPaths(liveTip, commit);

  return {
    ok: !stale.ok && landed.ok && notesPush.ok,
    steps,
    liveBefore: liveTip,
    attemptTip,
    attemptTrailers: parseTrailers(attempt.message),
    commit,
    trailers,
    message,
    stale,
    landed,
    notes: { before: notesBefore, after: notesCommit, push: notesPush, body: noteBody },
    files: Object.keys(files).length,
    changed,
    blame: blame.map((l) => ({ line: l.line, commit: l.commit })),
    log: log.map((c) => c.oid),
    stats: eng.stats(),
  };
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") return new Response("ok");
      if (request.method === "POST" && url.pathname === "/smoke") return Response.json(await smoke(await request.json()));
      if (request.method === "POST" && url.pathname === "/perf") {
        const input = await request.json();
        const t0 = performance.now();
        const r = await runPerf(GitEngine, input, (eng) => (retained = eng));
        return Response.json({ ...r, requestMs: Math.round(performance.now() - t0) });
      }
      if (request.method === "POST" && url.pathname === "/release") {
        retained = null;
        return new Response("released");
      }
      return new Response("not found", { status: 404 });
    } catch (e) {
      const err = e as Error & { code?: string; status?: number };
      return Response.json({ ok: false, error: `${err?.name}: ${err?.message}`, code: err?.code, status: err?.status, stack: err?.stack }, { status: 500 });
    }
  },
};
