// Probe: does local workerd enforce a per-isolate memory limit on a Dynamic Worker?
// Allocates JS heap in ~8MB chunks up to a hard cap (default 1024MB) and reports how far it got.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
const capMb = Number(process.argv[2] || 1024);
const child = String.raw`export default { async fetch(req) {
  const cap = Number(new URL(req.url).searchParams.get('cap'));
  const keep = []; let mb = 0;
  try {
    while (mb < cap) { const a = new Array(1024 * 1024).fill(mb + 0.5); keep.push(a); mb += 8; }
    return Response.json({ reachedMb: mb, stopped: 'cap' });
  } catch (e) { return Response.json({ reachedMb: mb, stopped: 'threw', name: e.name, message: e.message }); }
} }`;
const parent = `export default { async fetch(req, env) {
  const t0 = Date.now();
  try {
    const w = env.LOADER.load({ compatibilityDate: "2026-09-30", mainModule: "m.js", modules: { "m.js": ${JSON.stringify(child)} }, globalOutbound: null });
    const r = await w.getEntrypoint().fetch(req.url);
    return Response.json({ ...(await r.json()), ms: Date.now() - t0 });
  } catch (e) { return Response.json({ parentCaught: true, name: e.name, message: e.message, ms: Date.now() - t0 }); }
} }`;
const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: parent, compatibilityDate: "2026-09-30", workerLoaders: { LOADER: {} }, cf: false }));
try {
  const res = await mf.dispatchFetch("http://localhost/?cap=" + capMb);
  console.log(await res.text());
  // is the server still alive afterwards?
  const res2 = await mf.dispatchFetch("http://localhost/?cap=8");
  console.log("after:", await res2.text());
} catch (e) { console.log("dispatch failed:", e.message); }
finally { await Promise.race([mf.dispose(), new Promise(r => setTimeout(r, 5000))]); process.exit(0); }
