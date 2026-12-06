// Probe: Worker Loader semantics in local workerd (via miniflare), one question per case.
// Run: node probes/semantics.mjs
// Each case loads a fresh Dynamic Worker from inside a parent Worker and reports what happened.
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const parent = String.raw`
const CASES = {
  // Q1: does a module named "test/a.test.js" importing "../src/math.js" resolve to module "src/math.js"?
  relative_import: {
    mainModule: "test/a.test.js",
    modules: {
      "test/a.test.js": "import { add } from '../src/math.js'; export default { fetch() { return new Response('add=' + add(2, 3)); } }",
      "src/math.js": "export const add = (a, b) => a + b;",
    },
  },
  // Q2: does "./sibling.js" resolve within a nested dir, and "/src/math.js" (absolute)?
  nested_and_absolute: {
    mainModule: "a/b/main.js",
    modules: {
      "a/b/main.js": "import { x } from './sib.js'; import { add } from '/src/math.js'; export default { fetch() { return new Response('x=' + x + ' add=' + add(1, 1)); } }",
      "a/b/sib.js": "export const x = 'sib';",
      "src/math.js": "export const add = (a, b) => a + b;",
    },
  },
  // Q3: dynamic import() with a computed specifier, from inside the fetch handler
  dynamic_import: {
    mainModule: "__h.js",
    modules: {
      "__h.js": "export default { async fetch() { const p = ['test', 'a.test.js'].join('/'); const m = await import('./' + p); return new Response('dyn=' + m.v); } }",
      "test/a.test.js": "import { add } from '../src/math.js'; export const v = add(40, 2);",
      "src/math.js": "export const add = (a, b) => a + b;",
    },
  },
  // Q4: dynamic import of a module that throws at evaluation time: catchable? does the worker survive?
  import_throws: {
    mainModule: "__h.js",
    modules: {
      "__h.js": "export default { async fetch() { let msg; try { await import('./bad.js'); msg = 'no throw'; } catch (e) { msg = 'caught: ' + e.name + ': ' + e.message; } const ok = await import('./good.js'); return new Response(msg + ' | good=' + ok.v); } }",
      "bad.js": "throw new Error('boom at import');",
      "good.js": "export const v = 1;",
    },
  },
  // Q5: STATIC import of a throwing module: how does load()/fetch() fail in the parent?
  static_import_throws: {
    mainModule: "main.js",
    modules: {
      "main.js": "import './bad.js'; export default { fetch() { return new Response('unreachable'); } }",
      "bad.js": "throw new Error('boom at import (static)');",
    },
  },
  // Q6: syntax error in a module
  syntax_error: {
    mainModule: "main.js",
    modules: { "main.js": "export default { fetch() { return new Response('x') } " },
  },
  // Q7: bare specifier / missing module
  missing_module: {
    mainModule: "main.js",
    modules: { "main.js": "import _ from 'lodash'; export default { fetch() { return new Response('x') } }" },
  },
  // Q8: fetch() and connect() with globalOutbound: null
  egress_blocked: {
    mainModule: "main.js",
    modules: {
      "main.js": "import { connect } from 'cloudflare:sockets'; export default { async fetch() { const out = []; try { const r = await fetch('https://example.com/'); out.push('fetch status ' + r.status); } catch (e) { out.push('fetch threw ' + e.name + ': ' + e.message); } try { const s = connect('example.com:80'); await s.opened; out.push('connect opened'); } catch (e) { out.push('connect threw ' + e.name + ': ' + e.message); } return new Response(out.join(' | ')); } }",
    },
  },
  // Q9: what can the child see of the parent's env/secrets? (parent has SECRET_TOKEN binding)
  env_isolation: {
    mainModule: "main.js",
    compatibilityFlags: ["nodejs_compat"],
    env: { VISIBLE: "only-this" },
    modules: {
      "main.js": "import { env as wenv } from 'cloudflare:workers'; import process from 'node:process'; export default { async fetch(req, env) { const r = { envKeys: Object.keys(env), workersEnvKeys: Object.keys(wenv || {}), globalSecret: typeof globalThis.SECRET_TOKEN, processEnvKeys: Object.keys(process.env || {}), globalKeysWithSecret: Object.getOwnPropertyNames(globalThis).filter(k => /secret|token|loader/i.test(k)) }; return Response.json(r); } }",
    },
  },
  // Q10: is the limits option accepted?
  limits_option_accepted: {
    mainModule: "main.js",
    limits: { cpuMs: 50, subRequests: 0 },
    modules: { "main.js": "export default { fetch() { return new Response('limits accepted') } }" },
  },
  // Q11: module types: json + text + cjs
  module_types: {
    mainModule: "main.js",
    modules: {
      "main.js": "import cfg from './cfg.json'; import txt from './a.txt'; import cj from './c.cjs'; export default { fetch() { return new Response(JSON.stringify({ cfg, txt, cj })) } }",
      "cfg.json": { json: { a: 1 } },
      "a.txt": { text: "hello text" },
      "c.cjs": { cjs: "module.exports = { k: 'cjs' };" },
    },
  },
  // Q12: is a plain-string module with a non-.js name accepted?
  plain_string_non_js: {
    mainModule: "main.js",
    modules: { "main.js": "export default { fetch() { return new Response('ok') } }", "README.md": "# hi" },
  },
};

export default {
  async fetch(req, env) {
    const name = new URL(req.url).pathname.slice(1);
    const c = CASES[name];
    if (!c) return Response.json(Object.keys(CASES));
    const t0 = Date.now();
    try {
      const w = env.LOADER.load({ compatibilityDate: "2026-09-30", globalOutbound: null, ...c });
      const r = await w.getEntrypoint().fetch("http://dyn/");
      return Response.json({ case: name, status: r.status, body: await r.text(), ms: Date.now() - t0 });
    } catch (e) {
      return Response.json({ case: name, threwInParent: true, name: e?.name, message: String(e?.message ?? e), ms: Date.now() - t0 });
    }
  },
};`;

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: parent,
  compatibilityDate: "2026-09-30",
  workerLoaders: { LOADER: {} },
  cf: false, // never fetch workers.cloudflare.com/cf.json
  bindings: { SECRET_TOKEN: "parent-secret-do-not-leak" },
}));
try {
  const names = await (await mf.dispatchFetch("http://localhost/")).json();
  for (const n of names) {
    const res = await mf.dispatchFetch("http://localhost/" + n);
    console.log(JSON.stringify(await res.json()));
  }
} finally {
  await mf.dispose();
}
