// Probe: where does console.log from inside a Dynamic Worker go locally? (parent logs for comparison)
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
const parent = `export default { async fetch(req, env) {
  console.log("PARENT-LOG-LINE");
  const w = env.LOADER.load({ compatibilityDate: "2026-09-30", mainModule: "m.js", globalOutbound: null,
    modules: { "m.js": "export default { fetch() { console.log('DYNAMIC-LOG-LINE'); console.error('DYNAMIC-ERROR-LINE'); return new Response('ok'); } }" } });
  return w.getEntrypoint().fetch("http://d/");
} }`;
const seen = [];
const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: parent, compatibilityDate: "2026-09-30", workerLoaders: { LOADER: {} }, cf: false,
  handleStructuredLogs: (log) => seen.push(log.message ?? JSON.stringify(log)) }));
try { console.log("response:", await (await mf.dispatchFetch("http://localhost/")).text()); await new Promise(r => setTimeout(r, 300)); }
finally { await mf.dispose(); }
console.log("structured logs received by miniflare:", JSON.stringify(seen));
