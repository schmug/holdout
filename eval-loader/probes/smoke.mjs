// Smoke test: does the local miniflare/workerd support the Worker Loader binding?
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const parent = `
export default {
  async fetch(req, env) {
    const t0 = Date.now();
    const w = env.LOADER.load({
      compatibilityDate: "2026-09-30",
      mainModule: "index.js",
      modules: { "index.js": "export default { fetch() { return new Response('hello from dynamic ' + typeof fetch); } }" },
      globalOutbound: null,
    });
    const r = await w.getEntrypoint().fetch("http://x/");
    return new Response((await r.text()) + " in " + (Date.now()-t0) + "ms; loader keys=" + Object.keys(Object.getPrototypeOf(env.LOADER)).join(","));
  }
}`;

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: parent,
  compatibilityDate: "2026-09-30",
  workerLoaders: { LOADER: {} },
  cf: false, // never fetch workers.cloudflare.com/cf.json
}));
try {
  const res = await mf.dispatchFetch("http://localhost/");
  console.log(res.status, await res.text());
} finally {
  await mf.dispose();
}
