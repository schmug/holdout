// Probe: is a CPU hog inside a Dynamic Worker stopped locally? With and without `limits.cpuMs`.
// Also: can the PARENT's own wall-clock timer (Promise.race + setTimeout) fire while the child spins?
// Run under an outer guard: timeout 90 node probes/cpu-limit.mjs
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const parent = String.raw`
const HOG = "export default { fetch() { let i = 0; while (true) { i++; } } }";
const HOG_AT_IMPORT = "let i = 0; while (true) { i++; } export default { fetch() { return new Response('x') } }";
const ASYNC_HANG = "export default { async fetch() { await new Promise(() => {}); } }";
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const mode = u.pathname.slice(1);
    const cpuMs = Number(u.searchParams.get("cpuMs") || 0) || undefined;
    const parentTimeoutMs = Number(u.searchParams.get("parentTimeoutMs") || 0) || undefined;
    const src = mode === "import" ? HOG_AT_IMPORT : mode === "asynchang" ? ASYNC_HANG : HOG;
    const t0 = Date.now();
    const w = env.LOADER.load({
      compatibilityDate: "2026-09-30",
      mainModule: "main.js",
      modules: { "main.js": src },
      globalOutbound: null,
      ...(cpuMs ? { limits: { cpuMs } } : {}),
    });
    const call = w.getEntrypoint().fetch("http://dyn/").then(async r => ({ status: r.status, body: await r.text() }));
    const guards = [call];
    if (parentTimeoutMs) guards.push(new Promise(res => setTimeout(() => res({ parentTimeoutFired: true }), parentTimeoutMs)));
    try {
      const out = await Promise.race(guards);
      return Response.json({ mode, cpuMs, parentTimeoutMs, ...out, ms: Date.now() - t0 });
    } catch (e) {
      return Response.json({ mode, cpuMs, parentTimeoutMs, threw: true, name: e?.name, message: String(e?.message ?? e), ms: Date.now() - t0 });
    }
  },
};`;

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: parent,
  compatibilityDate: "2026-09-30",
  workerLoaders: { LOADER: {} },
  cf: false, // never fetch workers.cloudflare.com/cf.json
}));

async function attempt(path, clientTimeoutMs) {
  const t0 = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), clientTimeoutMs);
  try {
    const res = await mf.dispatchFetch("http://localhost" + path, { signal: ac.signal });
    const txt = await res.text();
    return `${path} -> HTTP ${res.status} ${txt.slice(0, 400)} (client ${Date.now() - t0}ms)`;
  } catch (e) {
    return `${path} -> CLIENT GAVE UP after ${Date.now() - t0}ms: ${e.name} ${e.message}`;
  } finally {
    clearTimeout(timer);
  }
}

try {
  const which = process.argv[2] || "all";
  const cases = {
    limit_fetch: ["/fetch?cpuMs=50", 5000],
    limit_import: ["/import?cpuMs=50", 5000],
    limit_big: ["/fetch?cpuMs=2000", 5000],
    nolimit_parent_timer: ["/fetch?parentTimeoutMs=1000", 5000],
    asynchang_parent_timer: ["/asynchang?parentTimeoutMs=1000", 5000],
    asynchang_limit: ["/asynchang?cpuMs=50", 5000],
  };
  for (const [name, [path, to]] of Object.entries(cases)) {
    if (which !== "all" && which !== name) continue;
    console.log(name.padEnd(24), await attempt(path, to));
  }
} finally {
  await Promise.race([mf.dispose(), new Promise(r => setTimeout(r, 5000))]);
  process.exit(0);
}
