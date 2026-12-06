// Probe: LOADER.get(id) caching semantics locally, plus a few module-naming questions.
//  - Is module state preserved between calls with the same id (warm isolate reuse)?
//  - If the SAME id is requested with DIFFERENT code, which code runs? (=> ids must be content hashes)
//  - Is the getCode callback invoked again on a cache hit?
//  - Can a module be named with a custom scheme like "holdout:test"?
//  - Does workerd honor Error.prepareStackTrace (relevant to harness tamper-resistance)?
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const parent = String.raw`
let callbacks = 0;
const counterSrc = (tag) => "let n = 0; export default { fetch() { n++; return new Response('" + tag + " n=' + n); } }";
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const what = u.pathname.slice(1);
    if (what === "get") {
      const id = u.searchParams.get("id"), tag = u.searchParams.get("tag");
      const w = env.LOADER.get(id, async () => { callbacks++; return { compatibilityDate: "2026-09-30", mainModule: "m.js", modules: { "m.js": counterSrc(tag) }, globalOutbound: null }; });
      const r = await w.getEntrypoint().fetch("http://d/");
      return new Response((await r.text()) + " callbacks=" + callbacks);
    }
    if (what === "scheme") {
      try {
        const w = env.LOADER.load({ compatibilityDate: "2026-09-30", mainModule: "m.js", globalOutbound: null, modules: {
          "m.js": "import { hi } from 'holdout:test'; export default { fetch() { return new Response(hi()); } }",
          "holdout:test": { js: "export const hi = () => 'custom scheme module ok';" },
        } });
        const r = await w.getEntrypoint().fetch("http://d/");
        return new Response(await r.text());
      } catch (e) { return new Response("scheme failed: " + e.message); }
    }
    if (what === "stack") {
      const w = env.LOADER.load({ compatibilityDate: "2026-09-30", mainModule: "__holdout/main.js", globalOutbound: null, modules: {
        "__holdout/main.js": "import { probe } from '../test/hidden/a.test.js'; export default { fetch() { return Response.json(probe()); } }",
        "test/hidden/a.test.js": "import { f } from '../../src/a.js'; export function probe() { return f(); }",
        "src/a.js": "export function f() { const plain = new Error('x').stack; let viaHook = null; const prev = Error.prepareStackTrace; Error.prepareStackTrace = (e, frames) => frames.map(c => c.getFileName()); viaHook = new Error('y').stack; Error.prepareStackTrace = prev; return { plain, viaHook }; }",
      } });
      const r = await w.getEntrypoint().fetch("http://d/");
      return new Response(await r.text());
    }
    return new Response("?");
  },
};`;

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: parent, compatibilityDate: "2026-09-30", workerLoaders: { LOADER: {} }, cf: false,
}));
const get = async (p) => (await (await mf.dispatchFetch("http://localhost" + p)).text());
try {
  console.log("get A#1      :", await get("/get?id=A&tag=v1"));
  console.log("get A#2      :", await get("/get?id=A&tag=v1"));
  console.log("get A, new code (tag=v2):", await get("/get?id=A&tag=v2"));
  console.log("get B#1      :", await get("/get?id=B&tag=v2"));
  console.log("scheme       :", await get("/scheme"));
  console.log("stack        :", await get("/stack"));
} finally {
  await mf.dispose();
}
