// Test-integrity policy (REVIEW #5) and platform-side rename verification (REVIEW #11).
//
//   exportedNames()        the export names of an ES module (static, regex-based)
//   verifyRenames()        keep only renames the before/after trees prove: the old export is gone,
//                          the new one appeared (renames come from a recipe replay, never from
//                          agent-written metadata)
//   explainedByRenames()   a file change that consists only of verified renames of identifiers
//   testScopeOf()          which pre-existing repo test files an intent may edit
//   classifyTestChanges()  deleted / out-of-scope / renamed / in-scope / added repo test files
//   resolveRepoTests()     the versions the evaluation runs: BASE for deleted and out-of-scope files
//   compareCensus()        in-scope edits must not register fewer tests or execute fewer assertions
//
// See docs/hardening.md for the policy and its residual risks.
import { isIntegrationTest, isTestPath, HOLDOUT_DIR, resolveSpecifier, type Files } from "./checks";

export interface Rename {
  from: string;
  to: string | null;
}

// ---------------------------------------------------------------------------------------------
// exports and renames

const DECL_RE = /^[ \t]*export\s+(?:default\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
const LIST_RE = /^[ \t]*export\s*\{([^}]*)\}/gm;

/** Export names of a module (declarations and export lists; `default` for a default export). */
export function exportedNames(src: string | undefined): Set<string> {
  const out = new Set<string>();
  if (typeof src !== "string") return out;
  const text = stripComments(src);
  for (const m of text.matchAll(DECL_RE)) out.add(m[1]);
  for (const m of text.matchAll(LIST_RE)) {
    for (const part of m[1].split(",")) {
      const p = part.trim();
      if (!p) continue;
      const as = /\bas\s+([A-Za-z_$][\w$]*)\s*$/.exec(p);
      out.add(as ? as[1] : p.split(/\s+/)[0]);
    }
  }
  if (/^[ \t]*export\s+default\b/m.test(text)) out.add("default");
  return out;
}

const STAR_RE = /^[ \t]*export\s*\*\s*from\s*["']([^"']+)["']/gm;
const STAR_AS_RE = /^[ \t]*export\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from/gm;

/** Export names of `path` in `tree`, following `export * from "./x.js"` barrels (depth-limited). */
export function moduleExports(tree: Files, path: string, depth = 4, seen: Set<string> = new Set()): Set<string> {
  const src = tree[path];
  const out = exportedNames(src);
  if (typeof src !== "string" || depth <= 0 || seen.has(path)) return out;
  seen.add(path);
  const text = stripComments(src);
  for (const m of text.matchAll(STAR_AS_RE)) out.add(m[1]);
  for (const m of text.matchAll(STAR_RE)) {
    const target = resolveSpecifier(path, m[1]);
    if (!target) continue;
    for (const n of moduleExports(tree, target, depth - 1, seen)) if (n !== "default") out.add(n);
  }
  return out;
}

function splitId(id: string): { path: string; name: string } | null {
  const i = id.lastIndexOf("#");
  if (i <= 0 || i === id.length - 1) return null;
  return { path: id.slice(0, i), name: id.slice(i + 1) };
}

/**
 * Renames proven by the trees: `from` (path#name) was exported before and is not after; `to` is
 * exported after and was not before (to === null: a deletion, proven by `from` disappearing).
 * Anything else is dropped with a reason. Never trust `renames` from agent-written metadata: call
 * this with renames returned by a platform-side recipe replay, against the trees it ran on.
 */
export function verifyRenames(before: Files, after: Files, renames: unknown): { verified: Rename[]; rejected: { rename: unknown; why: string }[] } {
  const verified: Rename[] = [];
  const rejected: { rename: unknown; why: string }[] = [];
  if (!Array.isArray(renames)) return { verified, rejected };
  for (const r of renames.slice(0, 200)) {
    const from = r && typeof r === "object" ? (r as { from?: unknown }).from : undefined;
    const toRaw = r && typeof r === "object" ? (r as { to?: unknown }).to : undefined;
    const to = toRaw === "" || toRaw === null ? null : toRaw;
    const f = typeof from === "string" ? splitId(from) : null;
    if (!f) {
      rejected.push({ rename: r, why: "from is not a symbol id (path#name)" });
      continue;
    }
    if (!moduleExports(before, f.path).has(f.name)) {
      rejected.push({ rename: r, why: `${from} was not exported before` });
      continue;
    }
    if (moduleExports(after, f.path).has(f.name)) {
      rejected.push({ rename: r, why: `${from} is still exported` });
      continue;
    }
    if (to === null) {
      verified.push({ from: from as string, to: null });
      continue;
    }
    const t = typeof to === "string" ? splitId(to) : null;
    if (!t) {
      rejected.push({ rename: r, why: "to is not a symbol id (path#name)" });
      continue;
    }
    if (!moduleExports(after, t.path).has(t.name)) {
      rejected.push({ rename: r, why: `${to} is not exported after` });
      continue;
    }
    if (moduleExports(before, t.path).has(t.name)) {
      rejected.push({ rename: r, why: `${to} already existed` });
      continue;
    }
    verified.push({ from: from as string, to: to as string });
  }
  return { verified, rejected };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * True when `cand` differs from `base` only by identifier substitutions old -> new of verified
 * renames (partial renames allowed). Ambiguity is refused: the new name must not already occur in
 * the base text, so every new-name occurrence in `cand` sits where the old name was.
 */
export function explainedByRenames(base: string, cand: string, renames: Rename[]): boolean {
  const pairs = renames
    .filter((r): r is { from: string; to: string } => typeof r.to === "string")
    .map((r) => ({ a: splitId(r.from)?.name, b: splitId(r.to)?.name }))
    .filter((p): p is { a: string; b: string } => !!p.a && !!p.b && p.a !== p.b);
  if (!pairs.length) return false;
  let x = base;
  let y = cand;
  for (let i = 0; i < pairs.length; i++) {
    const { a, b } = pairs[i];
    const reB = new RegExp(`(?<![\\w$])${escapeRe(b)}(?![\\w$])`, "g");
    if (reB.test(base)) return false;
    const ph = `\u0000R${i}\u0000`;
    const reA = new RegExp(`(?<![\\w$])${escapeRe(a)}(?![\\w$])`, "g");
    x = x.replace(reA, ph);
    y = y.replace(reA, ph).replace(reB, ph);
  }
  return x === y;
}

// ---------------------------------------------------------------------------------------------
// test scope

/**
 * Pre-existing repo test files an intent may edit: test paths listed in its scope (exact paths or
 * directory prefixes ending in "/"), and the unit test of every source module in scope by the
 * naming convention (test/<m>.test.js for src/<m>.js). Integration tests are cross-module
 * contracts: they are in scope only when listed explicitly.
 */
export function testScopeOf(scope: unknown): (path: string) => boolean {
  const entries = (Array.isArray(scope) ? scope : []).filter((s): s is string => typeof s === "string" && s.length > 0);
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const e of entries) {
    if (e.endsWith("/")) prefixes.push(e);
    else exact.add(e);
    const m = /^src\/(.+)\.m?js$/.exec(e);
    if (m) exact.add(`test/${m[1]}.test.js`);
  }
  return (p: string) => {
    if (prefixes.some((x) => p.startsWith(x))) return true;
    if (!exact.has(p)) return false;
    // a convention-derived integration path (src/integration.js) never widens to the integration test
    return !isIntegrationTest(p) || entries.includes(p);
  };
}

// ---------------------------------------------------------------------------------------------
// classification

export interface TestChanges {
  /** pre-existing repo test files the candidate deleted */
  deleted: string[];
  /** pre-existing files changed outside the intent's test scope, not explained by verified renames */
  outOfScope: string[];
  /** pre-existing files whose change is only verified renames (any scope) */
  renamed: string[];
  /** pre-existing files changed inside the intent's test scope */
  inScope: string[];
  /** repo test files the candidate added */
  added: string[];
}

export function repoTestFiles(tree: Files): Files {
  const out: Files = {};
  for (const [p, s] of Object.entries(tree)) if (!p.startsWith(HOLDOUT_DIR) && isTestPath(p)) out[p] = s;
  return out;
}

export function classifyTestChanges(base: Files, cand: Files, o: { inScope: (p: string) => boolean; renames: Rename[] }): TestChanges {
  const b = repoTestFiles(base);
  const c = repoTestFiles(cand);
  const out: TestChanges = { deleted: [], outOfScope: [], renamed: [], inScope: [], added: [] };
  for (const p of Object.keys(b).sort()) {
    if (!(p in c)) out.deleted.push(p);
    else if (c[p] === b[p]) continue;
    else if (explainedByRenames(b[p], c[p], o.renames)) out.renamed.push(p);
    else if (o.inScope(p)) out.inScope.push(p);
    else out.outOfScope.push(p);
  }
  for (const p of Object.keys(c).sort()) if (!(p in b)) out.added.push(p);
  return out;
}

/** The repo tests an evaluation runs: the candidate's, except BASE versions for deleted and out-of-scope files. */
export function resolveRepoTests(base: Files, cand: Files, ch: TestChanges): { tests: Files; ranBase: string[] } {
  const tests = repoTestFiles(cand);
  const b = repoTestFiles(base);
  const ranBase: string[] = [];
  for (const p of [...ch.deleted, ...ch.outOfScope]) {
    tests[p] = b[p];
    ranBase.push(p);
  }
  return { tests, ranBase };
}

export interface CensusEntry {
  total: number;
  passed: number;
  failed: number;
  assertions: number;
}

export interface CensusFinding {
  path: string;
  tests: [number, number];
  assertions: [number, number];
  weakened: boolean;
  why?: string;
}

/**
 * In-scope edits are allowed, but the edited file must not register fewer tests or execute fewer
 * assertions (made directly by the test file) than the base version did on the base tree. Only
 * judged when the candidate's version passes; a failing version rejects the attempt anyway.
 */
export function compareCensus(paths: string[], base: Record<string, CensusEntry | undefined>, cand: Record<string, CensusEntry | undefined>): CensusFinding[] {
  const out: CensusFinding[] = [];
  for (const p of paths) {
    const b = base[p];
    const c = cand[p];
    if (!b || !c) {
      out.push({ path: p, tests: [b?.total ?? 0, c?.total ?? 0], assertions: [b?.assertions ?? 0, c?.assertions ?? 0], weakened: false, why: "not measured" });
      continue;
    }
    const f: CensusFinding = { path: p, tests: [b.total, c.total], assertions: [b.assertions, c.assertions], weakened: false };
    if (c.failed === 0) {
      if (c.total < b.total) {
        f.weakened = true;
        f.why = `registers ${c.total} test(s), the base version ${b.total}`;
      } else if (c.assertions < b.assertions) {
        f.weakened = true;
        f.why = `executes ${c.assertions} assertion(s), the base version ${b.assertions}`;
      }
    }
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------

/** Remove // and block comments (string contents are left alone; good enough for export scanning). */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      out += c;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") {
          out += src[i] + (src[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += src[i];
        i++;
      }
      if (i < n) out += src[i];
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
