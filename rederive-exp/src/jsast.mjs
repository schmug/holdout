// AST utilities: a cached symbol index over a tree (babel, fast, read-only) and recast
// helpers for edits that preserve untouched formatting (recast reprints only what changed).

import * as babel from '@babel/parser';
import * as recast from 'recast';
import path from 'node:path/posix';

export const b = recast.types.builders;
export const rvisit = recast.visit;

const recastParser = { parse: (s) => babel.parse(s, { sourceType: 'module', tokens: true }) };
export function rparse(code) { return recast.parse(code, { parser: recastParser }); }
export function rprint(ast) { return recast.print(ast, { tabWidth: 2, quote: 'single' }).code; }
export function rprintNode(node) { return recast.print(node, { tabWidth: 2, quote: 'single' }).code; }
export function prettyNode(node, opts) { return recast.prettyPrint(node, opts).code; }
export function parseBabel(code) { return babel.parse(code, { sourceType: 'module' }); }

export const isSrc = (p) => p.startsWith('src/') && p.endsWith('.js');
export const isTest = (p) => p.startsWith('test/') && p.endsWith('.test.js');
export const resolveImport = (from, source) => path.normalize(path.join(path.dirname(from), source));
export function relSource(from, to) {
  let r = path.relative(path.dirname(from), to);
  if (!r.startsWith('.')) r = `./${r}`;
  return r;
}
export const testPathFor = (srcPath) => `test/${path.basename(srcPath, '.js')}.test.js`;

const SKIP = new Set(['loc', 'start', 'end', 'extra', 'range', 'tokens', 'leadingComments', 'trailingComments', 'innerComments', 'comments', 'original']);

/** Generic pre-order walk over babel/ESTree nodes. visit(node, parent, key) -> false prunes. */
export function walk(node, visit, parent = null, key = null) {
  if (!node || typeof node.type !== 'string') return;
  if (visit(node, parent, key) === false) return;
  for (const k of Object.keys(node)) {
    if (SKIP.has(k)) continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') walk(c, visit, node, k);
    } else if (v && typeof v.type === 'string') {
      walk(v, visit, node, k);
    }
  }
}

/** Is this Identifier occurrence a reference (not a property key / member property)? */
export function isReferenceIdentifier(parent, key) {
  if (!parent) return true;
  if ((parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') && key === 'property' && !parent.computed) return false;
  if ((parent.type === 'ObjectProperty' || parent.type === 'ObjectMethod' || parent.type === 'ClassMethod') && key === 'key' && !parent.computed) return false;
  return true;
}

function functionInfo(fn, exported, stmt) {
  const params = fn.params.map((p) => {
    if (p.type === 'Identifier') return { name: p.name, hasDefault: false };
    if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier') return { name: p.left.name, hasDefault: true };
    return { name: null, hasDefault: false };
  });
  const locals = new Set(params.map((p) => p.name).filter(Boolean));
  const refs = new Set();
  let isString = false;
  let returns = 0;
  let firstExtractable = null;
  // locals first (declarations anywhere in the body)
  walk(fn.body, (n) => {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier') locals.add(n.id.name);
    if (n !== fn.body && /Function/.test(n.type)) return false;
    return true;
  });
  walk(fn, (n, parent, key) => {
    if (n !== fn && /Function/.test(n.type)) return false;
    if (n.type === 'Identifier' && isReferenceIdentifier(parent, key)) {
      if (parent === fn && key === 'id') return true;
      if (parent && parent.type === 'VariableDeclarator' && key === 'id') return true;
      if (!locals.has(n.name)) refs.add(n.name);
    }
    if (n.type === 'ReturnStatement') {
      returns++;
      walk(n.argument, (m) => {
        if (m.type === 'TemplateLiteral' || m.type === 'StringLiteral') isString = true;
      });
    }
    return true;
  });
  // first `const v = <BinaryExpression>` whose free identifiers avoid function locals
  // Only the FIRST `const` statement is a candidate, and only if it is `const v = <binary>`
  // that references nothing but parameters and module-level names.
  const paramNames = new Set(params.map((p) => p.name).filter(Boolean));
  const firstDecl = fn.body.body.find((st) => st.type === 'VariableDeclaration');
  if (firstDecl && firstDecl.declarations.length === 1) {
    const d = firstDecl.declarations[0];
    if (d.init && d.init.type === 'BinaryExpression' && d.id.type === 'Identifier') {
      let ok = true;
      walk(d.init, (m, parent, key) => {
        if (m.type === 'Identifier' && isReferenceIdentifier(parent, key) && locals.has(m.name) && !paramNames.has(m.name)) ok = false;
      });
      if (ok) firstExtractable = d.id.name;
    }
  }
  return {
    name: fn.id.name,
    exported,
    params,
    kind: isString ? 'str' : 'num',
    refs,
    returns,
    firstExtractable,
    start: stmt.start,
    end: stmt.end,
  };
}

const moduleCache = new Map();

/** Read-only index of one src module, cached by content. */
export function moduleIndex(code) {
  const hit = moduleCache.get(code);
  if (hit) return hit;
  if (moduleCache.size > 4000) moduleCache.clear();
  const idx = { parseError: null, imports: [], fns: new Map(), consts: new Map(), topNames: new Set() };
  let ast;
  try {
    ast = parseBabel(code);
  } catch (e) {
    idx.parseError = String(e.message);
    moduleCache.set(code, idx);
    return idx;
  }
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') {
      idx.imports.push({
        source: node.source.value,
        specifiers: node.specifiers.filter((s) => s.type === 'ImportSpecifier').map((s) => ({ imported: s.imported.name ?? s.imported.value, local: s.local.name })),
      });
      for (const s of node.specifiers) idx.topNames.add(s.local.name);
      continue;
    }
    let decl = node;
    let exported = false;
    if (node.type === 'ExportNamedDeclaration' && node.declaration) { decl = node.declaration; exported = true; }
    if (decl.type === 'FunctionDeclaration' && decl.id) {
      const info = functionInfo(decl, exported, node);
      if (idx.fns.has(info.name)) info.duplicate = true;
      idx.fns.set(info.name, info);
      idx.topNames.add(info.name);
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id.type !== 'Identifier') continue;
        let value;
        if (d.init?.type === 'NumericLiteral') value = d.init.value;
        else if (d.init?.type === 'StringLiteral') value = d.init.value;
        else if (d.init?.type === 'UnaryExpression' && d.init.operator === '-' && d.init.argument.type === 'NumericLiteral') value = -d.init.argument.value;
        idx.consts.set(d.id.name, { name: d.id.name, exported, value, start: node.start, end: node.end });
        idx.topNames.add(d.id.name);
      }
    }
  }
  moduleCache.set(code, idx);
  return idx;
}

/** Index over a whole tree (Map path -> source). */
export function buildIndex(files) {
  const modules = new Map();
  const symbols = new Map(); // name -> [{ module, type: 'fn'|'const', info }]
  const add = (n, e) => { if (!symbols.has(n)) symbols.set(n, []); symbols.get(n).push(e); };
  for (const [p, code] of files) {
    if (!isSrc(p)) continue;
    const m = moduleIndex(code);
    modules.set(p, m);
    for (const [n, f] of m.fns) add(n, { module: p, type: 'fn', info: f });
    for (const [n, c] of m.consts) add(n, { module: p, type: 'const', info: c });
  }
  return { files, modules, symbols, _graph: null };
}

/** Unique top-level definition of `name` (optionally exported / of a given type) or null. */
export function findSymbol(idx, name, { type = null, exportedOnly = true } = {}) {
  const list = (idx.symbols.get(name) || []).filter((e) => (!type || e.type === type) && (!exportedOnly || e.info.exported));
  if (list.length !== 1) return null;
  if (list[0].info.duplicate) return null;
  return list[0];
}

export function nameTaken(idx, name) {
  if (idx.symbols.has(name)) return true;
  for (const m of idx.modules.values()) if (m.topNames.has(name)) return true;
  return false;
}

/** Dependency edges: `${module}#${fn}` -> Set of `${module}#${symbol}` it references. */
export function dependencyGraph(idx) {
  if (idx._graph) return idx._graph;
  const deps = new Map();
  for (const [p, m] of idx.modules) {
    const importMap = new Map();
    for (const imp of m.imports) for (const s of imp.specifiers) importMap.set(s.local, `${resolveImport(p, imp.source)}#${s.imported}`);
    for (const [n, f] of m.fns) {
      const set = new Set();
      for (const r of f.refs) {
        if (m.fns.has(r) || m.consts.has(r)) set.add(`${p}#${r}`);
        else if (importMap.has(r)) set.add(importMap.get(r));
      }
      deps.set(`${p}#${n}`, set);
    }
  }
  const rdeps = new Map();
  for (const [k, set] of deps) for (const d of set) {
    if (!rdeps.has(d)) rdeps.set(d, new Set());
    rdeps.get(d).add(k);
  }
  idx._graph = { deps, rdeps };
  return idx._graph;
}

/** Everything whose behaviour can change when any of `startKeys` changes (incl. themselves). */
export function impactedClosure(idx, startKeys) {
  const { rdeps } = dependencyGraph(idx);
  const seen = new Set(startKeys);
  const stack = [...startKeys];
  while (stack.length) {
    const k = stack.pop();
    for (const r of rdeps.get(k) || []) if (!seen.has(r)) { seen.add(r); stack.push(r); }
  }
  return seen;
}

/** Ensure `import { name } from source` exists in a recast AST. Returns true if changed. */
export function ensureImport(ast, source, name) {
  const body = ast.program.body;
  const decls = body.filter((n) => n.type === 'ImportDeclaration');
  const existing = decls.find((d) => d.source.value === source);
  if (existing) {
    if (existing.specifiers.some((s) => s.type === 'ImportSpecifier' && (s.imported.name ?? s.imported.value) === name)) return false;
    existing.specifiers.push(b.importSpecifier(b.identifier(name), b.identifier(name)));
    return true;
  }
  const decl = b.importDeclaration([b.importSpecifier(b.identifier(name), b.identifier(name))], b.stringLiteral(source));
  const lastImport = decls.length ? body.indexOf(decls[decls.length - 1]) : -1;
  body.splice(lastImport + 1, 0, decl);
  return true;
}

/** JS source literal for a primitive value (single-quoted strings). */
export function sourceLiteral(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`non-finite literal ${v}`);
    return String(v);
  }
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  throw new Error(`cannot make literal from ${typeof v}`);
}

/**
 * Text-level "auto import": add `name` to an existing `import {...} from source`, or add a
 * new import line directly below the last import (like an IDE quick-fix would).
 */
export function ensureImportText(code, source, name) {
  const ast = parseBabel(code);
  const imports = ast.program.body.filter((n) => n.type === 'ImportDeclaration');
  const existing = imports.find((d) => d.source.value === source);
  if (existing) {
    const specs = existing.specifiers.filter((sp) => sp.type === 'ImportSpecifier');
    if (specs.some((sp) => (sp.imported.name ?? sp.imported.value) === name)) return code;
    if (specs.length) {
      const last = specs[specs.length - 1];
      return `${code.slice(0, last.end)}, ${name}${code.slice(last.end)}`;
    }
  }
  const line = `import { ${name} } from '${source}';`;
  if (imports.length) {
    const end = imports[imports.length - 1].end;
    return `${code.slice(0, end)}\n${line}${code.slice(end)}`;
  }
  return `${line}\n\n${code}`;
}

export function literalNode(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`non-finite value ${v}`);
    return v < 0 || Object.is(v, -0) ? b.unaryExpression('-', b.numericLiteral(-v)) : b.numericLiteral(v);
  }
  if (typeof v === 'string') return b.stringLiteral(v);
  throw new Error(`cannot build literal from ${typeof v}`);
}

/** Value of a literal AST node, or undefined if not a literal. */
export function literalValue(n) {
  if (!n) return undefined;
  if (n.type === 'NumericLiteral' || n.type === 'StringLiteral') return n.value;
  if (n.type === 'Literal' && (typeof n.value === 'number' || typeof n.value === 'string')) return n.value;
  if (n.type === 'UnaryExpression' && n.operator === '-' && (n.argument.type === 'NumericLiteral' || n.argument.type === 'Literal')) return -n.argument.value;
  return undefined;
}

/** Locate the top-level statement for function `name` in source; returns {start, end} or null. */
export function topLevelFunctionRange(code, name) {
  const ast = parseBabel(code);
  for (const node of ast.program.body) {
    const decl = node.type === 'ExportNamedDeclaration' && node.declaration ? node.declaration : node;
    if (decl.type === 'FunctionDeclaration' && decl.id?.name === name) return { start: node.start, end: node.end, node };
  }
  return null;
}

/** Insert a new top-level declaration after `afterEnd` (offset) or at EOF when null. */
export function insertTopLevel(code, text, afterEnd = null) {
  if (afterEnd === null) {
    const trimmed = code.replace(/\s*$/, '');
    return `${trimmed}\n\n${text}\n`;
  }
  return `${code.slice(0, afterEnd)}\n\n${text}${code.slice(afterEnd)}`;
}
