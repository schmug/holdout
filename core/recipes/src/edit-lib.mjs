// holdout:edit — the helper recipes import to express a change as a typed edit plan over
// stable symbol ids ("path#exportName") instead of a textual diff.
//
//   import { edit, NeedsReplan } from "holdout:edit";
//   export default async function apply(files, ctx) {
//     const e = edit(files, ctx);
//     e.renameExport("src/math.js#add", "sum");
//     e.setConst("src/pricing.js#DEFAULT_RATE", 0.07, { expectOld: 0.05 });
//     return e.result();
//   }
//
// Pure ESM, no Node APIs, deterministic (no Date, Math.random or I/O). Ships to Dynamic
// Workers as dist/edit-lib.bundle.mjs (acorn bundled in).
//
// Rules every operation follows (from rederive-exp/FINDINGS.md):
//   - symbol-addressed ops first map ids through ctx.symbols.resolve(id), so a recipe written
//     against an old base follows renames that landed since;
//   - old-value checks: a missing target or a precondition mismatch throws NeedsReplan
//     (a real disagreement goes to the planner, never a guess);
//   - already-applied detection: an operation whose effect is already present is a no-op,
//     and a result made only of such no-ops reports alreadyApplied: true.

import { parse as acornParse } from "acorn";

export const EDIT_LIB_VERSION = "holdout-edit/0.1.0";

// ------------------------------------------------------------------------------------------
// errors and small utilities

export class NeedsReplan extends Error {
  constructor(reason, details) {
    super(String(reason));
    this.name = "NeedsReplan";
    this.reason = String(reason);
    this.needsReplan = true;
    if (details !== undefined) this.details = details;
  }
}

/** Duck-typed check that survives module-instance boundaries. */
export function isNeedsReplan(e) {
  return !!e && typeof e === "object" && (e instanceof NeedsReplan || e.needsReplan === true || e.name === "NeedsReplan");
}

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED = new Set(
  ("break case catch class const continue debugger default delete do else enum export extends false finally for function if " +
    "import in instanceof new null return super switch this throw true try typeof var void while with yield let static " +
    "implements interface package private protected public await").split(" "),
);
const JS_FILE = /\.(m?js|cjs)$/;

export function isValidIdentifier(name) {
  return typeof name === "string" && IDENT_RE.test(name) && !RESERVED.has(name);
}

/** "src/money.js#formatCurrency" -> { path, name } */
export function parseSymbolId(id) {
  if (typeof id !== "string") throw new TypeError(`symbol id must be a string, got ${typeof id}`);
  const i = id.lastIndexOf("#");
  if (i <= 0 || i === id.length - 1) throw new TypeError(`bad symbol id ${JSON.stringify(id)} (expected "path#exportName")`);
  return { path: normalizePath(id.slice(0, i)), name: id.slice(i + 1) };
}

export function symbolId(path, name) {
  return `${path}#${name}`;
}

/** Normalize a repo path: forward slashes, no "." segments, no leading "/". Throws on "..". */
export function normalizePath(p) {
  const parts = String(p).replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
  if (!parts.length) throw new TypeError(`empty path ${JSON.stringify(p)}`);
  if (parts.includes("..")) throw new TypeError(`path escapes the repo root: ${p}`);
  return parts.join("/");
}

function dirname(p) {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

/** Resolve an import specifier written in `fromPath` to a repo path, or null for bare/builtin specifiers. */
export function resolveSpecifier(fromPath, spec) {
  if (typeof spec !== "string") return null;
  let joined;
  if (spec.startsWith("/")) joined = spec.slice(1);
  else if (spec.startsWith("./") || spec.startsWith("../")) joined = (dirname(fromPath) ? dirname(fromPath) + "/" : "") + spec;
  else return null;
  const out = [];
  for (const seg of joined.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.length ? out.join("/") : null;
}

/** Relative specifier from `fromPath`'s directory to repo path `toPath` ("./x.js", "../src/x.js"). */
export function relativeSpecifier(fromPath, toPath) {
  const from = dirname(fromPath) ? dirname(fromPath).split("/") : [];
  const to = toPath.split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  const up = from.length - i;
  const rest = to.slice(i).join("/");
  return up === 0 ? `./${rest}` : `${"../".repeat(up)}${rest}`;
}

function checkRepoPath(p, what) {
  const n = normalizePath(p);
  if (n === ".holdout" || n.startsWith(".holdout/") || n === ".git" || n.startsWith(".git/")) throw new TypeError(`${what}: reserved path ${n}`);
  return n;
}

function fmt(v) {
  try {
    if (typeof v === "string") return JSON.stringify(v);
    if (v === undefined) return "undefined";
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function norm(s) {
  return String(s).replace(/\s+/g, " ").trim();
}

function countOccurrences(hay, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

/** A text replacement counts as already applied when `from` is gone and `to` is present
 *  (or `to` contains `from` and is present), as often as expectCount demands. Keep from/to
 *  distinctive: a short `to` can be present by chance. */
function alreadyReplaced(text, from, to, count, expectCount) {
  if (!to) return false;
  const toCount = countOccurrences(text, to);
  if (toCount === 0) return false;
  if (!(count === 0 || to.includes(from))) return false;
  return expectCount === undefined || toCount >= expectCount;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqual(a[k], b[k]));
}

// ------------------------------------------------------------------------------------------
// parsing and module analysis

function parseModule(src, path) {
  try {
    return acornParse(src, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  } catch (e) {
    const err = new SyntaxError(`cannot parse ${path}: ${e.message}`);
    err.parseError = true;
    throw err;
  }
}

function forEachChild(node, fn) {
  for (const key of Object.keys(node)) {
    if (key === "loc") continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === "string") fn(c, key);
    } else if (v && typeof v.type === "string") fn(v, key);
  }
}

function moduleName(n) {
  // export/import names can be string literals (export { x as "a b" })
  return n.type === "Identifier" ? n.name : String(n.value);
}

/** Identifiers bound by a declaration pattern. */
function bindingNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern.name);
      break;
    case "ObjectPattern":
      for (const p of pattern.properties) bindingNames(p.type === "RestElement" ? p.argument : p.value, out);
      break;
    case "ArrayPattern":
      for (const el of pattern.elements) if (el) bindingNames(el, out);
      break;
    case "RestElement":
      bindingNames(pattern.argument, out);
      break;
    case "AssignmentPattern":
      bindingNames(pattern.left, out);
      break;
    default:
      break;
  }
  return out;
}

/** Module-level structure: top-level bindings, exports, imports, star re-exports. */
function analyze(src, path) {
  const ast = parseModule(src, path);
  const top = new Map(); // local name -> { kind, stmt, idNode, decl }
  const exports = new Map(); // exported name -> entry
  const imports = []; // { stmt, source, specs: [{ kind, imported, local, node }] }
  const stars = []; // { stmt, source }
  const addTop = (name, entry) => {
    if (!top.has(name)) top.set(name, entry);
  };
  const declare = (decl, stmt, exported) => {
    if ((decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") && decl.id) {
      const kind = decl.type === "FunctionDeclaration" ? "function" : "class";
      addTop(decl.id.name, { kind, stmt, idNode: decl.id, decl });
      if (exported) exports.set(decl.id.name, { type: "decl", kind, local: decl.id.name, stmt, idNode: decl.id, decl });
    } else if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations) {
        for (const n of bindingNames(d.id)) {
          const idNode = d.id.type === "Identifier" ? d.id : null;
          addTop(n, { kind: decl.kind, stmt, idNode, decl: d });
          if (exported) exports.set(n, { type: "decl", kind: decl.kind, local: n, stmt, idNode, decl: d });
        }
      }
    }
  };
  for (const stmt of ast.body) {
    switch (stmt.type) {
      case "ImportDeclaration": {
        const specs = stmt.specifiers.map((s) => {
          if (s.type === "ImportSpecifier") return { kind: "named", imported: moduleName(s.imported), local: s.local.name, node: s };
          if (s.type === "ImportDefaultSpecifier") return { kind: "default", imported: "default", local: s.local.name, node: s };
          return { kind: "namespace", imported: "*", local: s.local.name, node: s };
        });
        imports.push({ stmt, source: stmt.source.value, specs });
        for (const s of specs) addTop(s.local, { kind: "import", stmt, idNode: s.node.local, spec: s });
        break;
      }
      case "ExportNamedDeclaration":
        if (stmt.declaration) declare(stmt.declaration, stmt, true);
        else {
          for (const spec of stmt.specifiers) {
            const exported = moduleName(spec.exported);
            const local = moduleName(spec.local);
            if (stmt.source) exports.set(exported, { type: "reexport", source: stmt.source.value, imported: local, stmt, spec });
            else exports.set(exported, { type: "local", local, stmt, spec });
          }
        }
        break;
      case "ExportDefaultDeclaration": {
        const d = stmt.declaration;
        if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id) declare(d, stmt, false);
        exports.set("default", { type: "default", stmt });
        break;
      }
      case "ExportAllDeclaration":
        if (stmt.exported) exports.set(moduleName(stmt.exported), { type: "namespace-reexport", source: stmt.source.value, stmt });
        else stars.push({ stmt, source: stmt.source.value });
        break;
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "VariableDeclaration":
        declare(stmt, stmt, false);
        break;
      default:
        break;
    }
  }
  return { ast, top, exports, imports, stars, src };
}

// ------------------------------------------------------------------------------------------
// scope-aware reference search

function lexicalNames(statements) {
  const out = [];
  for (const st of statements) {
    if (st.type === "VariableDeclaration" && st.kind !== "var") for (const d of st.declarations) bindingNames(d.id, out);
    else if ((st.type === "FunctionDeclaration" || st.type === "ClassDeclaration") && st.id) out.push(st.id.name);
  }
  return out;
}

function hoistedVarNames(body) {
  const out = [];
  const visit = (n) => {
    if (n.type === "VariableDeclaration" && n.kind === "var") for (const d of n.declarations) bindingNames(d.id, out);
    if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression") return;
    forEachChild(n, visit);
  };
  forEachChild(body, visit);
  return out;
}

/**
 * Occurrences of the module-scope binding `name` in `ast` (inner-scope shadowing respected).
 * Returns [{ kind: "id" | "shorthand", node }], where "shorthand" is an object-literal
 * property `{ name }` that must become `{ name: newName }`.
 */
function findReferences(ast, name) {
  const refs = [];
  const visitExpr = (node, parent, key, sh) => {
    switch (node.type) {
      case "Identifier":
        if (node.name === name && !sh) refs.push({ kind: "id", node });
        return;
      case "ImportDeclaration":
      case "ExportAllDeclaration":
        return;
      case "ExportNamedDeclaration":
        if (node.declaration) visitStmtLike(node.declaration, sh);
        return; // specifiers are handled by the callers explicitly
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const names = [];
        for (const p of node.params) bindingNames(p, names);
        if (node.type === "FunctionExpression" && node.id) names.push(node.id.name);
        if (node.body.type === "BlockStatement") names.push(...hoistedVarNames(node.body));
        const inner = sh || names.includes(name);
        for (const p of node.params) visitPattern(p, inner);
        visitExpr(node.body, node, "body", inner);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const inner = sh || (node.type === "ClassExpression" && node.id && node.id.name === name);
        if (node.superClass) visitExpr(node.superClass, node, "superClass", sh);
        visitExpr(node.body, node, "body", inner);
        return;
      }
      case "BlockStatement":
      case "StaticBlock": {
        const inner = sh || lexicalNames(node.body).includes(name);
        for (const st of node.body) visitExpr(st, node, "body", inner);
        return;
      }
      case "SwitchStatement": {
        visitExpr(node.discriminant, node, "discriminant", sh);
        const all = [];
        for (const c of node.cases) all.push(...c.consequent);
        const inner = sh || lexicalNames(all).includes(name);
        for (const c of node.cases) {
          if (c.test) visitExpr(c.test, c, "test", inner);
          for (const st of c.consequent) visitExpr(st, c, "consequent", inner);
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const init = node.type === "ForStatement" ? node.init : node.left;
        let inner = sh;
        if (init && init.type === "VariableDeclaration" && init.kind !== "var") {
          const names = [];
          for (const d of init.declarations) bindingNames(d.id, names);
          if (names.includes(name)) inner = true;
        }
        forEachChild(node, (c, k) => {
          if (k === "left" && c.type !== "VariableDeclaration") visitAssignTarget(c, inner);
          else visitExpr(c, node, k, inner);
        });
        return;
      }
      case "CatchClause": {
        const inner = sh || (node.param ? bindingNames(node.param).includes(name) : false);
        if (node.param) visitPattern(node.param, inner);
        visitExpr(node.body, node, "body", inner);
        return;
      }
      case "VariableDeclarator":
        visitPattern(node.id, sh);
        if (node.init) visitExpr(node.init, node, "init", sh);
        return;
      case "MemberExpression":
        visitExpr(node.object, node, "object", sh);
        if (node.computed) visitExpr(node.property, node, "property", sh);
        return;
      case "Property":
        if (node.shorthand && node.value.type === "Identifier") {
          if (node.value.name === name && !sh) refs.push({ kind: "shorthand", node });
          return;
        }
        if (node.computed) visitExpr(node.key, node, "key", sh);
        visitExpr(node.value, node, "value", sh);
        return;
      case "MethodDefinition":
      case "PropertyDefinition":
        if (node.computed) visitExpr(node.key, node, "key", sh);
        if (node.value) visitExpr(node.value, node, "value", sh);
        return;
      case "LabeledStatement":
        visitExpr(node.body, node, "body", sh);
        return;
      case "BreakStatement":
      case "ContinueStatement":
      case "MetaProperty":
        return;
      case "AssignmentExpression":
        visitAssignTarget(node.left, sh);
        visitExpr(node.right, node, "right", sh);
        return;
      default:
        forEachChild(node, (c, k) => visitExpr(c, node, k, sh));
    }
  };
  const visitStmtLike = (node, sh) => visitExpr(node, null, null, sh);
  // binding positions: identifiers are declarations, nested defaults/computed keys are expressions
  const visitPattern = (p, sh) => {
    switch (p.type) {
      case "Identifier":
        return;
      case "ObjectPattern":
        for (const prop of p.properties) {
          if (prop.type === "RestElement") visitPattern(prop.argument, sh);
          else {
            if (prop.computed) visitExpr(prop.key, prop, "key", sh);
            visitPattern(prop.value, sh);
          }
        }
        return;
      case "ArrayPattern":
        for (const el of p.elements) if (el) visitPattern(el, sh);
        return;
      case "RestElement":
        visitPattern(p.argument, sh);
        return;
      case "AssignmentPattern":
        visitPattern(p.left, sh);
        visitExpr(p.right, p, "right", sh);
        return;
      default:
        visitExpr(p, null, null, sh);
    }
  };
  // assignment targets: identifiers are writes to existing bindings (references)
  const visitAssignTarget = (p, sh) => {
    switch (p.type) {
      case "Identifier":
        if (p.name === name && !sh) refs.push({ kind: "id", node: p });
        return;
      case "ObjectPattern":
        for (const prop of p.properties) {
          if (prop.type === "RestElement") visitAssignTarget(prop.argument, sh);
          else if (prop.shorthand && prop.value.type === "Identifier") {
            if (prop.value.name === name && !sh) refs.push({ kind: "shorthand", node: prop });
          } else {
            if (prop.computed) visitExpr(prop.key, prop, "key", sh);
            visitAssignTarget(prop.value, sh);
          }
        }
        return;
      case "ArrayPattern":
        for (const el of p.elements) if (el) visitAssignTarget(el, sh);
        return;
      case "RestElement":
        visitAssignTarget(p.argument, sh);
        return;
      case "AssignmentPattern":
        visitAssignTarget(p.left, sh);
        visitExpr(p.right, p, "right", sh);
        return;
      default:
        visitExpr(p, null, null, sh);
    }
  };
  for (const st of ast.body) {
    if (st.type === "ImportDeclaration" || st.type === "ExportAllDeclaration") continue;
    if (st.type === "ExportNamedDeclaration") {
      if (st.declaration) visitStmtLike(st.declaration, false);
      continue;
    }
    if (st.type === "ExportDefaultDeclaration") {
      visitStmtLike(st.declaration, false);
      continue;
    }
    visitStmtLike(st, false);
  }
  return refs;
}

/** Edits renaming the module-scope binding `oldName` -> `newName` (declaration id not included). */
function referenceEdits(ast, oldName, newName) {
  return findReferences(ast, oldName).map((r) =>
    r.kind === "shorthand" ? { start: r.node.start, end: r.node.end, text: `${oldName}: ${newName}` } : { start: r.node.start, end: r.node.end, text: newName },
  );
}

/** `ns.name` / `ns["name"]` occurrences for a namespace import binding `ns`. */
function namespaceMemberEdits(ast, ns, oldName, newName) {
  const edits = [];
  const visit = (node) => {
    if (node.type === "MemberExpression" && node.object.type === "Identifier" && node.object.name === ns) {
      if (!node.computed && node.property.type === "Identifier" && node.property.name === oldName) {
        edits.push({ start: node.property.start, end: node.property.end, text: newName });
      } else if (node.computed && node.property.type === "Literal" && node.property.value === oldName) {
        edits.push({ start: node.property.start, end: node.property.end, text: JSON.stringify(newName) });
      }
    }
    forEachChild(node, visit);
  };
  visit(ast);
  return edits;
}

function applyEdits(src, edits) {
  const uniq = [];
  const seen = new Set();
  for (const e of edits) {
    const k = `${e.start}:${e.end}:${e.text}`;
    if (!seen.has(k)) {
      seen.add(k);
      uniq.push(e);
    }
  }
  uniq.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = src;
  let lastStart = Infinity;
  for (const e of uniq) {
    if (e.end > lastStart) throw new Error(`internal: overlapping edits at ${e.start}-${e.end}`);
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    lastStart = e.start;
  }
  return out;
}

function specText(imported, local) {
  return imported === local ? imported : `${imported} as ${local}`;
}

function quoteOf(src, analysis) {
  for (const imp of analysis.imports) {
    const raw = src.slice(imp.stmt.source.start, imp.stmt.source.start + 1);
    if (raw === "'" || raw === '"') return raw;
  }
  return '"';
}

// ------------------------------------------------------------------------------------------
// literal values (setConst)

const NOT_LITERAL = Symbol("not-literal");

function literalValue(node) {
  switch (node.type) {
    case "Literal":
      if (node.regex || node.bigint !== undefined) return NOT_LITERAL;
      return node.value;
    case "UnaryExpression":
      if ((node.operator === "-" || node.operator === "+") && node.argument.type === "Literal" && typeof node.argument.value === "number") {
        return node.operator === "-" ? -node.argument.value : node.argument.value;
      }
      return NOT_LITERAL;
    case "TemplateLiteral":
      return node.expressions.length === 0 ? node.quasis[0].value.cooked : NOT_LITERAL;
    case "ArrayExpression": {
      const out = [];
      for (const el of node.elements) {
        if (!el || el.type === "SpreadElement") return NOT_LITERAL;
        const v = literalValue(el);
        if (v === NOT_LITERAL) return NOT_LITERAL;
        out.push(v);
      }
      return out;
    }
    case "ObjectExpression": {
      const out = {};
      for (const p of node.properties) {
        if (p.type !== "Property" || p.kind !== "init" || p.method || p.shorthand) return NOT_LITERAL;
        let key;
        if (!p.computed && p.key.type === "Identifier") key = p.key.name;
        else if (p.key.type === "Literal") key = String(p.key.value);
        else return NOT_LITERAL;
        const v = literalValue(p.value);
        if (v === NOT_LITERAL) return NOT_LITERAL;
        out[key] = v;
      }
      return out;
    }
    case "Identifier":
      return node.name === "undefined" ? undefined : NOT_LITERAL;
    default:
      return NOT_LITERAL;
  }
}

export function serializeLiteral(v, quote = '"') {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  switch (typeof v) {
    case "number":
      if (!Number.isFinite(v)) throw new TypeError(`cannot write non-finite number ${v}`);
      return Object.is(v, -0) ? "-0" : String(v);
    case "boolean":
      return String(v);
    case "string": {
      const json = JSON.stringify(v);
      if (quote !== "'") return json;
      return `'${json.slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
    }
    case "object":
      if (Array.isArray(v)) return `[${v.map((x) => serializeLiteral(x, quote)).join(", ")}]`;
      {
        const keys = Object.keys(v);
        if (!keys.length) return "{}";
        return `{ ${keys.map((k) => `${isValidIdentifier(k) ? k : JSON.stringify(k)}: ${serializeLiteral(v[k], quote)}`).join(", ")} }`;
      }
    default:
      throw new TypeError(`cannot write a literal of type ${typeof v}`);
  }
}

// ------------------------------------------------------------------------------------------
// the editor

class Editor {
  constructor(files, ctx) {
    if (!files || typeof files !== "object" || Array.isArray(files)) throw new TypeError("edit(files, ctx): files must be a Record<path, string>");
    this._orig = new Map();
    for (const [p, s] of Object.entries(files)) {
      if (typeof s !== "string") throw new TypeError(`edit(files): files[${JSON.stringify(p)}] must be a string`);
      this._orig.set(normalizePath(p), s);
    }
    this._cur = new Map(this._orig);
    this._ctx = ctx || {};
    const sym = this._ctx.symbols;
    this._resolve = sym && typeof sym.resolve === "function" ? (id) => sym.resolve(id) : (id) => id;
    this._renames = [];
    this._ops = [];
    this._cache = new Map(); // content -> analysis
  }

  // ---------------------------------------------------------------- internals
  _an(path) {
    const src = this._cur.get(path);
    if (src === undefined) return null;
    const key = `${path}\u0000${src}`;
    let a = this._cache.get(key);
    if (!a) {
      a = analyze(src, path);
      this._cache.set(key, a);
      if (this._cache.size > 512) this._cache.delete(this._cache.keys().next().value);
    }
    return a;
  }

  _anOrReplan(path, why) {
    if (!this._cur.has(path)) throw new NeedsReplan(`${why}: file ${path} is missing`);
    try {
      return this._an(path);
    } catch (e) {
      if (e && e.parseError) throw new NeedsReplan(`${why}: ${e.message}`);
      throw e;
    }
  }

  _log(op, target, status, detail) {
    const entry = { op, target, status };
    if (detail !== undefined) entry.detail = detail;
    this._ops.push(entry);
  }

  /** Resolve a symbol id through ctx.symbols; returns { id, path, name, moved } or throws NeedsReplan. */
  _sym(id, why) {
    parseSymbolId(id);
    const r = this._resolve(id);
    if (r === null || r === undefined || r === "") throw new NeedsReplan(`${why}: ${id} no longer exists (deleted by a landed change)`);
    const { path, name } = parseSymbolId(r);
    return { id: symbolId(path, name), path, name, moved: symbolId(path, name) !== symbolId(parseSymbolId(id).path, parseSymbolId(id).name) };
  }

  _set(path, src) {
    this._cur.set(path, src);
  }

  _jsPaths() {
    return [...this._cur.keys()].filter((p) => JS_FILE.test(p)).sort();
  }

  /** Locate a top-level function-like declaration for a symbol: { fn, stmt, analysis }. */
  _findFunction(path, name, why) {
    const a = this._anOrReplan(path, why);
    const entry = a.exports.get(name);
    let decl = null;
    if (entry && entry.type === "decl") decl = entry.decl;
    else if (entry && entry.type === "local") decl = a.top.get(entry.local)?.decl ?? null;
    else if (!entry) decl = a.top.get(name)?.decl ?? null;
    if (!decl) throw new NeedsReplan(`${why}: ${path}#${name} not found`);
    let fn = null;
    if (decl.type === "FunctionDeclaration") fn = decl;
    else if (decl.type === "VariableDeclarator" && decl.init && /^(ArrowFunctionExpression|FunctionExpression)$/.test(decl.init.type)) fn = decl.init;
    if (!fn) throw new NeedsReplan(`${why}: ${path}#${name} is not a function`);
    return { fn, analysis: a };
  }

  // ---------------------------------------------------------------- queries

  /** Resolved id for a symbol (follows renames), or null if it was deleted. */
  resolve(id) {
    parseSymbolId(id);
    const r = this._resolve(id);
    return r === undefined || r === "" ? null : r;
  }

  /** Does the (resolved) symbol exist as an export in the current files? */
  has(id) {
    const r = this.resolve(id);
    if (!r) return false;
    const { path, name } = parseSymbolId(r);
    try {
      const a = this._an(path);
      return !!a && a.exports.has(name);
    } catch {
      return false;
    }
  }

  /** Current export name of a symbol after resolution. Throws NeedsReplan if it does not exist. */
  nameOf(id) {
    const s = this._sym(id, "nameOf");
    const a = this._anOrReplan(s.path, "nameOf");
    if (!a.exports.has(s.name)) throw new NeedsReplan(`nameOf: export ${s.name} not found in ${s.path}`);
    return s.name;
  }

  /** Current path of a symbol after resolution. */
  pathOf(id) {
    return this._sym(id, "pathOf").path;
  }

  read(path) {
    return this._cur.get(normalizePath(path));
  }

  paths() {
    return [...this._cur.keys()].sort();
  }

  files() {
    return Object.fromEntries([...this._cur.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  // ---------------------------------------------------------------- operations

  /**
   * Rename an export: its declaration and module-local references, named import specifiers in
   * importing modules (aliases kept), their references (shadowing respected), namespace member
   * accesses, and re-exports (barrels re-exporting it by name or with `export *` are renamed
   * transitively and recorded as renames too).
   */
  renameExport(id, newName) {
    const op = "renameExport";
    if (!isValidIdentifier(newName)) throw new TypeError(`${op}: ${JSON.stringify(newName)} is not a valid identifier`);
    const orig = parseSymbolId(id);
    const r = this._resolve(id);
    if (r === null || r === undefined || r === "") throw new NeedsReplan(`${op}: ${id} no longer exists (deleted by a landed change)`);
    const res = parseSymbolId(r);
    const origId = symbolId(orig.path, orig.name);
    const resId = symbolId(res.path, res.name);
    if (resId !== origId) {
      if (res.path === orig.path && res.name === newName) {
        this._log(op, origId, "already-applied", `already renamed to ${newName}`);
        return this;
      }
      throw new NeedsReplan(`${op}: ${origId} was renamed concurrently to ${resId}`);
    }
    const { path, name: oldName } = res;
    if (oldName === newName) {
      this._log(op, origId, "already-applied", "same name");
      return this;
    }
    const def = this._anOrReplan(path, op);
    const exp = def.exports.get(oldName);
    if (!exp) {
      if (def.exports.has(newName)) {
        this._log(op, origId, "already-applied", `${path} already exports ${newName} and no longer exports ${oldName}`);
        return this;
      }
      throw new NeedsReplan(`${op}: export ${oldName} not found in ${path}`);
    }
    if (def.exports.has(newName)) throw new NeedsReplan(`${op}: ${path} already exports ${newName}`);
    if (exp.type === "default" || exp.type === "namespace-reexport") throw new NeedsReplan(`${op}: cannot rename ${exp.type} export ${oldName}`);

    const edits = new Map(); // path -> edits[]
    const add = (p, list) => {
      if (!list.length) return;
      if (!edits.has(p)) edits.set(p, []);
      edits.get(p).push(...list);
    };
    const renames = [{ from: origId, to: symbolId(path, newName) }];

    // 1. the defining module
    if (exp.type === "decl" || (exp.type === "local" && exp.local === oldName)) {
      if (def.top.has(newName)) throw new NeedsReplan(`${op}: ${newName} is already bound in ${path}`);
      const list = [];
      const t = def.top.get(oldName);
      if (!t || !t.idNode) throw new NeedsReplan(`${op}: cannot rename destructured or missing binding ${oldName} in ${path}`);
      if (t.kind === "import") throw new NeedsReplan(`${op}: ${oldName} in ${path} is an imported binding; rename it at its source`);
      list.push({ start: t.idNode.start, end: t.idNode.end, text: newName });
      list.push(...referenceEdits(def.ast, oldName, newName));
      // local export specifiers that reference the binding
      for (const st of def.ast.body) {
        if (st.type !== "ExportNamedDeclaration" || st.declaration || st.source) continue;
        for (const sp of st.specifiers) {
          if (moduleName(sp.local) !== oldName) continue;
          const exported = moduleName(sp.exported);
          list.push({ start: sp.start, end: sp.end, text: specText(newName, exported === oldName ? newName : exported) });
        }
      }
      add(path, list);
    } else if (exp.type === "local") {
      add(path, [{ start: exp.spec.start, end: exp.spec.end, text: specText(exp.local, newName) }]);
    } else if (exp.type === "reexport") {
      add(path, [{ start: exp.spec.start, end: exp.spec.end, text: specText(exp.imported, newName) }]);
    }

    // 2. importers and re-exporters, transitively through barrels
    const queue = [{ path, name: oldName }];
    const seen = new Set([`${path}#${oldName}`]);
    while (queue.length) {
      const alias = queue.shift();
      for (const f of this._jsPaths()) {
        if (f === alias.path) continue;
        let a;
        try {
          a = this._an(f);
        } catch (e) {
          if (this._cur.get(f).includes(alias.name)) throw new NeedsReplan(`${op}: cannot parse ${f}, which mentions ${alias.name}`);
          continue;
        }
        const list = [];
        for (const imp of a.imports) {
          if (resolveSpecifier(f, imp.source) !== alias.path) continue;
          for (const s of imp.specs) {
            if (s.kind === "named" && s.imported === alias.name) {
              if (s.local === alias.name) {
                const clash = a.top.has(newName) && a.top.get(newName).spec !== s;
                if (clash) list.push({ start: s.node.start, end: s.node.end, text: specText(newName, alias.name) });
                else {
                  list.push({ start: s.node.start, end: s.node.end, text: newName });
                  list.push(...referenceEdits(a.ast, alias.name, newName));
                }
              } else list.push({ start: s.node.start, end: s.node.end, text: specText(newName, s.local) });
            } else if (s.kind === "namespace") {
              list.push(...namespaceMemberEdits(a.ast, s.local, alias.name, newName));
            }
          }
        }
        for (const st of a.ast.body) {
          if (st.type === "ExportNamedDeclaration" && st.source && resolveSpecifier(f, st.source.value) === alias.path) {
            for (const sp of st.specifiers) {
              if (moduleName(sp.local) !== alias.name) continue;
              const exported = moduleName(sp.exported);
              if (exported === alias.name) {
                list.push({ start: sp.start, end: sp.end, text: newName });
                const k = `${f}#${alias.name}`;
                if (!seen.has(k)) {
                  seen.add(k);
                  queue.push({ path: f, name: alias.name });
                  renames.push({ from: k, to: symbolId(f, newName) });
                }
              } else list.push({ start: sp.start, end: sp.end, text: specText(newName, exported) });
            }
          } else if (st.type === "ExportAllDeclaration" && !st.exported && resolveSpecifier(f, st.source.value) === alias.path) {
            const k = `${f}#${alias.name}`;
            const ownExport = a.exports.has(alias.name);
            if (!ownExport && !seen.has(k)) {
              seen.add(k);
              queue.push({ path: f, name: alias.name });
              renames.push({ from: k, to: symbolId(f, newName) });
            }
          }
        }
        add(f, list);
      }
    }
    for (const [p, list] of edits) this._set(p, applyEdits(this._cur.get(p), list));
    this._renames.push(...renames);
    this._log(op, origId, "applied", `-> ${newName} (${edits.size} file(s))`);
    return this;
  }

  /** Set an exported literal constant. expectOld: compare-and-swap precondition. */
  setConst(id, value, { expectOld } = {}) {
    const op = "setConst";
    const s = this._sym(id, op);
    const a = this._anOrReplan(s.path, op);
    const entry = a.exports.get(s.name);
    let decl = null;
    if (entry && entry.type === "decl") decl = entry.decl;
    else if (entry && entry.type === "local") decl = a.top.get(entry.local)?.decl ?? null;
    if (!decl || decl.type !== "VariableDeclarator" || decl.id.type !== "Identifier") throw new NeedsReplan(`${op}: constant ${s.name} not found in ${s.path}`);
    if (!decl.init) throw new NeedsReplan(`${op}: ${s.name} in ${s.path} has no initializer`);
    const current = literalValue(decl.init);
    if (current === NOT_LITERAL) throw new NeedsReplan(`${op}: ${s.name} in ${s.path} is not a literal`);
    if (deepEqual(current, value)) {
      this._log(op, s.id, "already-applied", `${s.name} is already ${fmt(value)}`);
      return this;
    }
    if (expectOld !== undefined && !deepEqual(current, expectOld)) {
      throw new NeedsReplan(`${op}: precondition failed: ${s.name} is ${fmt(current)}, expected ${fmt(expectOld)}`, { symbol: s.id, current, expectOld, value });
    }
    const src = this._cur.get(s.path);
    const q = decl.init.type === "Literal" && typeof decl.init.value === "string" ? src[decl.init.start] : quoteOf(src, a);
    this._set(s.path, applyEdits(src, [{ start: decl.init.start, end: decl.init.end, text: serializeLiteral(value, q) }]));
    this._log(op, s.id, "applied", `${fmt(current)} -> ${fmt(value)}`);
    return this;
  }

  /**
   * Append top-level code to an existing module (default: end of file; after: an export name or
   * symbol id to insert after). Import declarations in `source` are merged via insertImport.
   * Already applied when the same code is present; NeedsReplan when a declared name is taken.
   */
  addToModule(path, source, { after } = {}) {
    const op = "addToModule";
    const p = checkRepoPath(path, op);
    const a = this._anOrReplan(p, op);
    let snippet;
    try {
      snippet = parseModule(source, `${op} source for ${p}`);
    } catch (e) {
      throw new TypeError(`${op}: ${e.message}`);
    }
    const importStmts = snippet.body.filter((s) => s.type === "ImportDeclaration");
    let body = source;
    if (importStmts.length) {
      for (const st of [...importStmts].sort((x, y) => y.start - x.start)) body = body.slice(0, st.start) + body.slice(st.end);
      body = body.replace(/^\s+/, "");
    }
    const declared = [];
    for (const st of snippet.body) {
      let d = st;
      if (st.type === "ExportNamedDeclaration") {
        if (st.declaration) d = st.declaration;
        else {
          for (const sp of st.specifiers) declared.push({ name: moduleName(sp.exported), exportOnly: true });
          continue;
        }
      }
      if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id) declared.push({ name: d.id.name });
      else if (d.type === "VariableDeclaration") for (const dd of d.declarations) for (const n of bindingNames(dd.id)) declared.push({ name: n });
    }
    const cur = this._cur.get(p);
    const present = body.trim() !== "" && norm(cur).includes(norm(body));
    if (present) {
      for (const st of importStmts) this._mergeImportStmt(p, st, source);
      this._log(op, p, "already-applied", declared.length ? declared.map((d) => d.name).join(", ") : "code already present");
      return this;
    }
    for (const d of declared) {
      if (d.exportOnly ? a.exports.has(d.name) : a.top.has(d.name) || a.exports.has(d.name)) {
        throw new NeedsReplan(`${op}: ${d.name} is already declared in ${p}`);
      }
    }
    for (const st of importStmts) this._mergeImportStmt(p, st, source);
    const now = this._cur.get(p);
    let out;
    if (after !== undefined && after !== null) {
      let anchorName = after;
      if (String(after).includes("#")) {
        const s = this._sym(after, op);
        if (s.path !== p) throw new NeedsReplan(`${op}: anchor ${after} resolves to ${s.id}, not in ${p}`);
        anchorName = s.name;
      }
      const an = this._an(p);
      const e = an.exports.get(anchorName);
      const stmt = e && e.stmt ? e.stmt : an.top.get(anchorName)?.stmt;
      if (!stmt) throw new NeedsReplan(`${op}: anchor ${anchorName} not found in ${p}`);
      out = `${now.slice(0, stmt.end)}\n\n${body.trim()}${now.slice(stmt.end)}`;
    } else {
      out = `${now.replace(/\s*$/, "")}\n\n${body.trim()}\n`;
    }
    this._set(p, out);
    this._log(op, p, "applied", declared.length ? declared.map((d) => d.name).join(", ") : "code appended");
    return this;
  }

  _mergeImportStmt(p, st, source) {
    const spec = st.source.value;
    const named = st.specifiers.filter((s) => s.type === "ImportSpecifier").map((s) => specText(moduleName(s.imported), s.local.name));
    const other = st.specifiers.filter((s) => s.type !== "ImportSpecifier");
    if (named.length) this._insertImport(p, named, spec, "addToModule");
    if (other.length || !st.specifiers.length) {
      const text = source.slice(st.start, st.end);
      const cur = this._cur.get(p);
      if (!norm(cur).includes(norm(text))) this._set(p, insertImportLine(cur, this._an(p), text));
    }
  }

  /** Replace text inside one function's source range. expectCount: exact occurrences required. */
  replaceInFunction(id, from, to, { expectCount } = {}) {
    const op = "replaceInFunction";
    if (typeof from !== "string" || !from) throw new TypeError(`${op}: from must be a non-empty string`);
    if (typeof to !== "string") throw new TypeError(`${op}: to must be a string`);
    const s = this._sym(id, op);
    const { fn } = this._findFunction(s.path, s.name, op);
    const src = this._cur.get(s.path);
    const body = src.slice(fn.start, fn.end);
    const count = countOccurrences(body, from);
    if (alreadyReplaced(body, from, to, count, expectCount)) {
      this._log(op, s.id, "already-applied", "replacement already present");
      return this;
    }
    if (count === 0) throw new NeedsReplan(`${op}: ${JSON.stringify(from)} not found in ${s.id}`);
    if (expectCount !== undefined && count !== expectCount) {
      throw new NeedsReplan(`${op}: expected ${expectCount} occurrence(s) of ${JSON.stringify(from)} in ${s.id}, found ${count}`);
    }
    const next = body.split(from).join(to);
    this._set(s.path, src.slice(0, fn.start) + next + src.slice(fn.end));
    this._log(op, s.id, "applied", `${count} occurrence(s)`);
    return this;
  }

  /** Replace text anywhere in a file. expectCount: exact occurrences required. */
  replaceText(path, from, to, { expectCount } = {}) {
    const op = "replaceText";
    if (typeof from !== "string" || !from) throw new TypeError(`${op}: from must be a non-empty string`);
    if (typeof to !== "string") throw new TypeError(`${op}: to must be a string`);
    const p = checkRepoPath(path, op);
    const src = this._cur.get(p);
    if (src === undefined) throw new NeedsReplan(`${op}: file ${p} is missing`);
    const count = countOccurrences(src, from);
    if (alreadyReplaced(src, from, to, count, expectCount)) {
      this._log(op, p, "already-applied", "replacement already present");
      return this;
    }
    if (count === 0) throw new NeedsReplan(`${op}: ${JSON.stringify(from)} not found in ${p}`);
    if (expectCount !== undefined && count !== expectCount) {
      throw new NeedsReplan(`${op}: expected ${expectCount} occurrence(s) of ${JSON.stringify(from)} in ${p}, found ${count}`);
    }
    this._set(p, src.split(from).join(to));
    this._log(op, p, "applied", `${count} occurrence(s)`);
    return this;
  }

  /** Append a parameter (source text such as "opts = {}") to a function's parameter list. */
  addParam(id, paramSource) {
    const op = "addParam";
    const s = this._sym(id, op);
    let probe;
    try {
      probe = acornParse(`(${paramSource}) => 0`, { ecmaVersion: "latest" }).body[0].expression;
    } catch (e) {
      throw new TypeError(`${op}: bad parameter ${JSON.stringify(paramSource)}: ${e.message}`);
    }
    if (!probe || probe.type !== "ArrowFunctionExpression" || probe.params.length !== 1) throw new TypeError(`${op}: expected exactly one parameter, got ${JSON.stringify(paramSource)}`);
    const newNames = bindingNames(probe.params[0]);
    const { fn } = this._findFunction(s.path, s.name, op);
    const src = this._cur.get(s.path);
    for (const p of fn.params) {
      const names = bindingNames(p);
      if (names.some((n) => newNames.includes(n))) {
        if (norm(src.slice(p.start, p.end)) === norm(paramSource)) {
          this._log(op, s.id, "already-applied", `parameter ${newNames.join(", ")} present`);
          return this;
        }
        throw new NeedsReplan(`${op}: ${s.id} already has a different parameter ${newNames.join(", ")}: ${src.slice(p.start, p.end)}`);
      }
    }
    const last = fn.params[fn.params.length - 1];
    if (last && last.type === "RestElement") throw new NeedsReplan(`${op}: ${s.id} ends with a rest parameter`);
    let out;
    if (last) {
      if (fn.type === "ArrowFunctionExpression" && fn.params.length === 1 && src[last.start - 1] !== "(" && !/\(\s*$/.test(src.slice(fn.start, last.start))) {
        out = `${src.slice(0, last.start)}(${src.slice(last.start, last.end)}, ${paramSource})${src.slice(last.end)}`;
      } else out = `${src.slice(0, last.end)}, ${paramSource}${src.slice(last.end)}`;
    } else {
      const from = fn.id ? fn.id.end : fn.start;
      const open = src.indexOf("(", from);
      if (open < 0 || open > fn.body.start) throw new Error(`${op}: cannot locate the parameter list of ${s.id}`);
      out = `${src.slice(0, open + 1)}${paramSource}${src.slice(open + 1)}`;
    }
    this._set(s.path, out);
    this._log(op, s.id, "applied", paramSource);
    return this;
  }

  /**
   * Ensure `import { names } from <from>` in `path`. names: export names, "name as local", or
   * symbol ids ("src/money.js#formatCurrency", resolved through ctx.symbols; `from` may then be
   * omitted). from: a repo path ("src/money.js") or a specifier relative to `path`.
   */
  insertImport(path, names, from) {
    return this._insertImport(checkRepoPath(path, "insertImport"), names, from, "insertImport");
  }

  _insertImport(p, names, from, op) {
    if (!Array.isArray(names) || !names.length) throw new TypeError(`${op}: names must be a non-empty array`);
    const wanted = [];
    let targetPath = null;
    for (const raw of names) {
      if (typeof raw !== "string") throw new TypeError(`${op}: names must be strings`);
      const m = /^\s*(\S+?)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(raw);
      if (!m) throw new TypeError(`${op}: bad import name ${JSON.stringify(raw)}`);
      let imported = m[1];
      let local = m[2];
      if (imported.includes("#")) {
        const s = this._sym(imported, op);
        const sa = this._anOrReplan(s.path, op);
        if (!sa.exports.has(s.name)) throw new NeedsReplan(`${op}: ${s.id} not found`);
        if (targetPath && targetPath !== s.path) throw new TypeError(`${op}: names from different modules`);
        targetPath = s.path;
        imported = s.name;
      }
      if (!isValidIdentifier(imported)) throw new TypeError(`${op}: bad import name ${JSON.stringify(raw)}`);
      wanted.push({ imported, local: local ?? imported });
    }
    let spec;
    if (from === undefined || from === null) {
      if (!targetPath) throw new TypeError(`${op}: from is required unless names are symbol ids`);
      spec = relativeSpecifier(p, targetPath);
    } else if (from.startsWith(".") || from.startsWith("/")) {
      spec = from;
      targetPath = targetPath ?? resolveSpecifier(p, from);
    } else {
      const tp = normalizePath(from);
      if (targetPath && targetPath !== tp) throw new TypeError(`${op}: ${from} does not match the symbols' module ${targetPath}`);
      targetPath = tp;
      spec = relativeSpecifier(p, tp);
    }
    const a = this._anOrReplan(p, op);
    const existing = a.imports.find((imp) => resolveSpecifier(p, imp.source) === targetPath && imp.specs.every((s) => s.kind === "named") && imp.stmt.specifiers.length > 0);
    const missing = [];
    for (const w of wanted) {
      const bound = a.top.get(w.local);
      if (bound) {
        if (bound.kind === "import" && bound.spec.kind === "named" && bound.spec.imported === w.imported && resolveSpecifier(p, bound.stmt.source.value) === targetPath) continue;
        throw new NeedsReplan(`${op}: ${w.local} is already bound in ${p}`);
      }
      if (!missing.some((x) => x.local === w.local)) missing.push(w);
    }
    if (!missing.length) {
      if (op === "insertImport") this._log(op, p, "already-applied", wanted.map((w) => specText(w.imported, w.local)).join(", "));
      return this;
    }
    const src = this._cur.get(p);
    let out;
    if (existing) {
      const lastSpec = existing.stmt.specifiers[existing.stmt.specifiers.length - 1];
      out = `${src.slice(0, lastSpec.end)}, ${missing.map((w) => specText(w.imported, w.local)).join(", ")}${src.slice(lastSpec.end)}`;
    } else {
      const q = quoteOf(src, a);
      const line = `import { ${missing.map((w) => specText(w.imported, w.local)).join(", ")} } from ${serializeLiteral(spec, q)};`;
      out = insertImportLine(src, a, line);
    }
    this._set(p, out);
    if (op === "insertImport") this._log(op, p, "applied", missing.map((w) => specText(w.imported, w.local)).join(", "));
    return this;
  }

  /** Create a new file. Identical existing content = already applied; different = NeedsReplan unless overwrite. */
  createFile(path, source, { overwrite = false } = {}) {
    const op = "createFile";
    const p = checkRepoPath(path, op);
    if (typeof source !== "string") throw new TypeError(`${op}: source must be a string`);
    const cur = this._cur.get(p);
    if (cur !== undefined) {
      if (cur === source) {
        this._log(op, p, "already-applied", "identical file exists");
        return this;
      }
      if (!overwrite) throw new NeedsReplan(`${op}: ${p} already exists with different content`);
    }
    this._set(p, source);
    this._cache.clear();
    this._log(op, p, "applied", cur === undefined ? "created" : "overwritten");
    return this;
  }

  /** Delete a file. Already absent = already applied. */
  deleteFile(path) {
    const op = "deleteFile";
    const p = checkRepoPath(path, op);
    if (!this._cur.has(p)) {
      this._log(op, p, "already-applied", "already absent");
      return this;
    }
    this._cur.delete(p);
    this._log(op, p, "applied");
    return this;
  }

  /** { changed, deleted, renames, alreadyApplied, ops } */
  result() {
    const changed = {};
    for (const [p, s] of [...this._cur.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (this._orig.get(p) !== s) changed[p] = s;
    }
    const deleted = [...this._orig.keys()].filter((p) => !this._cur.has(p)).sort();
    const mutating = this._ops.length;
    const noChange = Object.keys(changed).length === 0 && deleted.length === 0;
    return {
      changed,
      deleted,
      renames: this._renames.map((r) => ({ ...r })),
      alreadyApplied: mutating > 0 && noChange && this._ops.every((o) => o.status === "already-applied"),
      ops: this._ops.map((o) => ({ ...o })),
    };
  }
}

function insertImportLine(src, analysis, line) {
  const imps = analysis.ast.body.filter((s) => s.type === "ImportDeclaration");
  if (imps.length) {
    const end = imps[imps.length - 1].end;
    return `${src.slice(0, end)}\n${line}${src.slice(end)}`;
  }
  // after a hashbang and leading line comments, else at the top
  let i = 0;
  const lines = src.split("\n");
  while (i < lines.length && (/^#!/.test(lines[i]) || /^\s*\/\//.test(lines[i]))) i++;
  if (i === 0) return `${line}\n${src.startsWith("\n") ? "" : "\n"}${src}`;
  return `${lines.slice(0, i).join("\n")}\n${line}\n${lines.slice(i).join("\n")}`;
}

/** Create an editor over a text snapshot of the repo. */
export function edit(files, ctx) {
  return new Editor(files, ctx);
}

// ------------------------------------------------------------------------------------------
// shared by the runners (Node and Dynamic Worker) so both produce byte-identical results

/**
 * ctx.symbols.resolve from a rename map { "src/a.js#f": "src/a.js#g" | null }. Chains are
 * followed (a->b->c resolves a to c); null or "" means deleted. An object with a resolve()
 * method is used as is; anything else gives the identity.
 */
export function makeResolver(symbols) {
  if (symbols && typeof symbols.resolve === "function") return (id) => symbols.resolve(id);
  if (!symbols || typeof symbols !== "object") return (id) => id;
  const map = new Map(Object.entries(symbols));
  return (id) => {
    let cur = id;
    const seen = new Set();
    while (map.has(cur)) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const next = map.get(cur);
      if (next === null || next === "" || next === undefined) return null;
      cur = next;
    }
    return cur;
  };
}

/** Build the ctx passed to a recipe. */
export function makeContext({ symbols, intent = null, base = null } = {}) {
  const resolve = makeResolver(symbols);
  return Object.freeze({ symbols: Object.freeze({ resolve }), intent, base });
}

/**
 * Validate and canonicalize what a recipe returned: an editor or its result(). Sorted keys,
 * unchanged files dropped, paths checked (.holdout/ and .git/ are reserved). Throws TypeError
 * on malformed output.
 */
export function normalizeResult(out, inputFiles) {
  if (out instanceof Editor) out = out.result();
  if (!out || typeof out !== "object" || Array.isArray(out)) throw new TypeError("recipe must return e.result() (an object with changed/deleted/renames)");
  const input = inputFiles || {};
  const changedIn = out.changed ?? {};
  if (typeof changedIn !== "object" || Array.isArray(changedIn)) throw new TypeError("result.changed must be a Record<path, string>");
  const changed = {};
  for (const p of Object.keys(changedIn).sort()) {
    const v = changedIn[p];
    if (typeof v !== "string") throw new TypeError(`result.changed[${JSON.stringify(p)}] must be a string`);
    const np = checkRepoPath(p, "result.changed");
    if (input[np] === v) continue;
    changed[np] = v;
  }
  const deletedIn = out.deleted ?? [];
  if (!Array.isArray(deletedIn)) throw new TypeError("result.deleted must be an array of paths");
  const deleted = [...new Set(deletedIn.map((p) => {
    if (typeof p !== "string") throw new TypeError("result.deleted must be an array of paths");
    return checkRepoPath(p, "result.deleted");
  }))].filter((p) => p in input && !(p in changed)).sort();
  const renamesIn = out.renames ?? [];
  if (!Array.isArray(renamesIn)) throw new TypeError("result.renames must be an array");
  const renames = renamesIn.map((r) => {
    if (!r || typeof r.from !== "string" || !(typeof r.to === "string" || r.to === null)) throw new TypeError("result.renames entries must be { from: string, to: string | null }");
    return { from: r.from, to: r.to };
  });
  const ops = Array.isArray(out.ops) ? out.ops.map((o) => ({ ...o })) : [];
  const noChange = Object.keys(changed).length === 0 && deleted.length === 0;
  return { changed, deleted, renames, alreadyApplied: Boolean(out.alreadyApplied) && noChange, ops };
}

export default edit;
