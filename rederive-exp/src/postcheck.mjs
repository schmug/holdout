// Recipe postconditions: an executable statement of the change's intent, written once at
// authoring time and checked after any replay or merge, independent of the visible tests.
// They are relational where possible ("f_after(x) == f_before(x) + d", "behaviour of all
// exports unchanged"), so they stay valid on a trunk that has moved.
//
// Returns { ok, reason }.

import { buildIndex, findSymbol, resolveImport } from './jsast.mjs';
import { evalCalls, fingerprint } from './evaluator.mjs';
import { resolvedParams } from './recipes.mjs';

const PROBES = [1, 7, 23, 40];
const fail = (reason) => ({ ok: false, reason });
const OK = { ok: true, reason: '' };

async function values(files, module, name, argLists) {
  const r = await evalCalls(files, argLists.map((args) => ({ module, name, args })));
  if (r.some((x) => !x.ok)) return null;
  return r.map((x) => x.value);
}

async function sameBehaviour(before, after) {
  const [fa, fb] = await Promise.all([fingerprint(after), fingerprint(before)]);
  return fa.hash === fb.hash;
}

export async function postcheck(recipe, before, after, resolve = (n) => n) {
  const p = resolvedParams(recipe, resolve);
  const ia = buildIndex(after);
  const ib = buildIndex(before);
  const fnA = (n) => findSymbol(ia, n, { type: 'fn' });
  const fnB = (n) => findSymbol(ib, n, { type: 'fn' });
  const one = PROBES.map((x) => [x]);
  switch (recipe.type) {
    case 'rename_function': {
      const sa = fnA(p.newName);
      if (!sa) return fail(`${p.newName} not defined`);
      if (fnA(p.target)) return fail(`${p.target} still defined`);
      const sb = fnB(p.target) || fnB(p.newName);
      if (!sb) return fail('original function not found before');
      const [va, vb] = await Promise.all([values(after, sa.module, p.newName, one), values(before, sb.module, sb.info.name, one)]);
      if (!va || !vb || va.some((v, i) => v !== vb[i])) return fail('renamed function changed behaviour');
      return OK;
    }
    case 'change_constant': {
      const s = findSymbol(ia, p.target, { type: 'const' });
      if (!s) return fail(`${p.target} missing`);
      const [r] = await evalCalls(after, [{ module: s.module, name: p.target }]);
      return r.ok && r.value === p.newValue ? OK : fail(`${p.target} = ${r.value}, intended ${p.newValue}`);
    }
    case 'change_logic': {
      const sa = fnA(p.target);
      const sb = fnB(p.target);
      if (!sa || !sb) return fail(`${p.target} missing`);
      const [va, vb] = await Promise.all([values(after, sa.module, p.target, one), values(before, sb.module, p.target, one)]);
      if (!va || !vb) return fail('evaluation failed');
      return va.every((v, i) => v === (vb[i] + p.k) % 10007) ? OK : fail(`${p.target} != (before + ${p.k}) % 10007`);
    }
    case 'change_message': {
      const sa = fnA(p.target);
      if (!sa) return fail(`${p.target} missing`);
      const va = await values(after, sa.module, p.target, one);
      return va && va.every((v) => typeof v === 'string' && v.startsWith(p.newText)) ? OK : fail(`message is not '${p.newText}'`);
    }
    case 'add_parameter': {
      const sa = fnA(p.target);
      const sb = fnB(p.target);
      if (!sa || !sb) return fail(`${p.target} missing`);
      const pos = sa.info.params.findIndex((x) => x.name === p.param);
      if (pos < 0) return fail(`${p.param} missing`);
      const withD = PROBES.map((x) => { const a = [x]; while (a.length < pos) a.push(0); a.push(5); return a; });
      const [va, vd, vb] = await Promise.all([values(after, sa.module, p.target, one), values(after, sa.module, p.target, withD), values(before, sb.module, p.target, one)]);
      if (!va || !vd || !vb) return fail('evaluation failed');
      if (va.some((v, i) => v !== vb[i])) return fail('default call changed behaviour');
      return vd.every((v, i) => v === vb[i] + 5) ? OK : fail(`${p.target}(x, d) != ${p.target}(x) + d`);
    }
    case 'add_function': {
      const sh = fnA(p.name);
      if (!sh) return fail(`${p.name} missing`);
      const [c1, c2] = p.callees.map((c) => fnA(c));
      if (!c1 || !c2) return fail('callee missing');
      const [vh, v1, v2] = await Promise.all([
        values(after, sh.module, p.name, one),
        values(after, c1.module, c1.info.name, one),
        values(after, c2.module, c2.info.name, PROBES.map((x) => [x + p.k])),
      ]);
      if (!vh || !v1 || !v2) return fail('evaluation failed');
      return vh.every((v, i) => v === (v1[i] * 3 + v2[i]) % 10007) ? OK : fail(`${p.name} != (c1*3 + c2) % 10007`);
    }
    case 'extract_helper': {
      const s = fnA(p.target);
      if (!s) return fail(`${p.target} missing`);
      if (!ia.modules.get(s.module)?.fns.has(p.helper)) return fail(`helper ${p.helper} missing`);
      return (await sameBehaviour(before, after)) ? OK : fail('refactor changed behaviour');
    }
    case 'inline_constant': {
      const modPath = `src/${p.module}.js`;
      const m = ia.modules.get(modPath);
      const c = findSymbol(ia, p.constant, { type: 'const' });
      if (!m) return fail('module missing');
      if (c && m.imports.some((i) => resolveImport(modPath, i.source) === c.module && i.specifiers.some((s) => s.imported === p.constant))) return fail('constant still imported');
      return (await sameBehaviour(before, after)) ? OK : fail('refactor changed behaviour');
    }
    case 'sort_imports': {
      const m = ia.modules.get(`src/${p.module}.js`);
      if (!m) return fail('module missing');
      const srcs = m.imports.map((i) => i.source);
      const sorted = (a) => a.every((x, i) => i === 0 || a[i - 1] <= x);
      if (!sorted(srcs) || !m.imports.every((i) => sorted(i.specifiers.map((s) => s.local)))) return fail('imports not sorted');
      return (await sameBehaviour(before, after)) ? OK : fail('refactor changed behaviour');
    }
    case 'reformat_function':
      return (await sameBehaviour(before, after)) ? OK : fail('reformat changed behaviour');
    default:
      return fail(`no postcondition for ${recipe.type}`);
  }
}
