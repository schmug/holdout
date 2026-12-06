// Probe: does Date.now()/performance.now() advance during synchronous execution inside a Dynamic Worker
// (local workerd)? Matters for per-test timing inside the harness. Also: cost of yielding via setTimeout(0).
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
const child = String.raw`
function spin(n) { let x = 0; for (let i = 0; i < n; i++) x += Math.sqrt(i); return x; }
export default { async fetch() {
  const d0 = Date.now(), p0 = performance.now();
  spin(3e7);
  const d1 = Date.now(), p1 = performance.now();
  await new Promise(r => setTimeout(r, 0));
  const d2 = Date.now(), p2 = performance.now();
  // cost of 50 setTimeout(0) yields
  const y0 = Date.now();
  for (let i = 0; i < 50; i++) await new Promise(r => setTimeout(r, 0));
  const y1 = Date.now();
  // scheduler.wait?
  let sw = typeof scheduler !== 'undefined' && typeof scheduler.wait;
  return Response.json({ syncSpin_dateDelta: d1 - d0, syncSpin_perfDelta: +(p1 - p0).toFixed(3), afterTimeout_dateDelta: d2 - d0, afterTimeout_perfDelta: +(p2 - p0).toFixed(3), fiftyYields_ms: y1 - y0, schedulerWait: sw });
} }`;
const parent = `export default { async fetch(req, env) {
  const t0 = Date.now();
  const w = env.LOADER.load({ compatibilityDate: "2026-09-30", mainModule: "m.js", modules: { "m.js": ${JSON.stringify(child)} }, globalOutbound: null });
  const r = await w.getEntrypoint().fetch("http://d/");
  const j = await r.json();
  return Response.json({ ...j, parentObservedMs: Date.now() - t0 });
} }`;
const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: parent, compatibilityDate: "2026-09-30", workerLoaders: { LOADER: {} }, cf: false }));
try { for (let i = 0; i < 2; i++) console.log(await (await mf.dispatchFetch("http://localhost/")).text()); } finally { await mf.dispose(); }
