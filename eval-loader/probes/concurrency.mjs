// Probe: production allows only 4 distinct Dynamic Workers with in-flight requests per Worker request
// (10 per Durable Object). Is that limit simulated locally? Each child waits 200ms on a timer.
// Also checks that getEntrypoint(undefined, { limits }) is accepted locally.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
const parent = String.raw`export default { async fetch(req, env) {
  const n = Number(new URL(req.url).searchParams.get('n') || 8);
  const t0 = Date.now();
  const runs = Array.from({ length: n }, async (_, i) => {
    const s = Date.now();
    try {
      const w = env.LOADER.load({ compatibilityDate: "2026-09-30", mainModule: "m.js", globalOutbound: null,
        modules: { "m.js": "export default { async fetch() { await new Promise(r => setTimeout(r, 200)); return new Response('ok'); } }" } });
      const r = await w.getEntrypoint(undefined, { limits: { cpuMs: 100 } }).fetch("http://d/");
      return { i, ok: (await r.text()) === 'ok', start: s - t0, end: Date.now() - t0 };
    } catch (e) { return { i, error: e.message, start: s - t0, end: Date.now() - t0 }; }
  });
  const out = await Promise.all(runs);
  return Response.json({ n, wallMs: Date.now() - t0, out });
} }`;
const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: parent, compatibilityDate: "2026-09-30", workerLoaders: { LOADER: {} }, cf: false }));
try { const j = await (await mf.dispatchFetch("http://localhost/?n=8")).json(); console.log(JSON.stringify({ n: j.n, wallMs: j.wallMs, errors: j.out.filter(o => o.error).map(o => o.error), ends: j.out.map(o => o.end) })); }
finally { await mf.dispose(); }
