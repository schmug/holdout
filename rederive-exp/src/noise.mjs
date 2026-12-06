// Noise model for "LLM-like" replays.
//
// A deterministic codemod replays perfectly. A real agent recipe (prompt + tool log) does
// not: on replay it may do something slightly different. We model two failure modes:
//
//   drift    the replay does a plausible but different thing and is self-consistent: it
//            updates the tests to match what it did (e.g. sets the constant to 10 instead
//            of 9, picks another name, flips an operator). Tests cannot catch this by
//            construction; only an independent statement of intent can.
//   partial  the replay is incomplete or inconsistent: one of the files it should have
//            touched is left as it was on trunk, or a literal in an edited line is off by
//            one. Tests catch this only if they cover the affected behaviour.
//
// perturbRecipe() returns a copy of the recipe with `variant` set, possibly different
// params, and an optional `post` step applied to the recipe's output by applyPost().

import { MESSAGE_WORDS, RENAME_SUFFIXES } from './names.mjs';

export function perturbRecipe(recipe, rng, { driftShare = 0.5 } = {}) {
  const p = recipe.params;
  const mode = rng.chance(driftShare) ? 'drift' : 'partial';
  if (mode === 'partial') {
    return { ...recipe, variant: 'partial', post: { kind: 'partial', pick: rng.float(), pick2: rng.float() } };
  }
  const q = { ...p };
  let detail;
  switch (recipe.type) {
    case 'rename_function': {
      const base = p.newName.replace(new RegExp(`(${RENAME_SUFFIXES.join('|')})\\d*$`), '');
      const alts = RENAME_SUFFIXES.filter((s) => `${base}${s}` !== p.newName);
      q.newName = `${base}${rng.pick(alts)}`;
      detail = 'name';
      break;
    }
    case 'change_constant': {
      const deltas = [1, 2, -1].map((d) => p.newValue + d).filter((v) => v !== p.expectOld && v > 0);
      q.newValue = rng.pick(deltas);
      detail = 'value';
      break;
    }
    case 'change_logic':
      q.k = p.k + rng.pick([1, 2, -1]);
      detail = 'k';
      break;
    case 'change_message': {
      const [first] = p.newText.trim().split(' ');
      const used = p.newText.split(/[ :]+/);
      q.newText = `${first} ${rng.pick(MESSAGE_WORDS.filter((w) => !used.includes(w)))}: `;
      detail = 'text';
      break;
    }
    case 'add_parameter':
      q.op = '-';
      detail = 'op';
      break;
    case 'add_function':
      q.k = p.k + 1;
      detail = 'k';
      break;
    case 'extract_helper':
      q.helper = `${p.helper}X`;
      detail = 'name(benign)';
      break;
    case 'sort_imports':
      q.desc = true;
      detail = 'order(benign)';
      break;
    case 'reformat_function':
      q.tabWidth = 3;
      detail = 'style(benign)';
      break;
    case 'inline_constant':
      // the inlined value is determined by trunk; model as a partial replay instead
      return { ...recipe, variant: 'partial', post: { kind: 'partial', pick: rng.float(), pick2: rng.float() } };
    default:
      return null;
  }
  return { ...recipe, params: q, variant: `drift:${detail}` };
}

function changedLineNumbers(before, after) {
  // line numbers (0-based, in `after`) not present at the same index in `before` -- a cheap
  // diff that is exact for the small, local edits our recipes make
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  const out = [];
  for (let i = start; i <= endB; i++) out.push(i);
  return out;
}

/**
 * Apply a `partial` post-step to a recipe's output.
 * - change touching >= 2 files: one of them (not the first src file) is left as on trunk
 * - single-file change: a numeric literal on an edited line is off by one
 */
export function applyPost(post, trunkFiles, outFiles) {
  if (!post || post.kind !== 'partial') return { files: outFiles, detail: 'none' };
  const changed = [...outFiles.keys()].filter((p) => trunkFiles.get(p) !== outFiles.get(p)).sort();
  if (changed.length >= 2) {
    const victim = changed[Math.floor(post.pick * changed.length)];
    const files = new Map(outFiles);
    if (trunkFiles.has(victim)) files.set(victim, trunkFiles.get(victim));
    else files.delete(victim);
    return { files, detail: `revert:${victim.startsWith('test/') ? 'test' : 'src'}` };
  }
  if (changed.length === 1) {
    const p = changed[0];
    const before = trunkFiles.get(p) ?? '';
    const after = outFiles.get(p);
    const lines = after.split('\n');
    const cands = [];
    for (const i of changedLineNumbers(before, after)) {
      if (/^\s*import /.test(lines[i])) continue;
      for (const m of lines[i].matchAll(/\b\d+\b/g)) cands.push({ i, index: m.index, text: m[0] });
    }
    if (!cands.length) return { files: outFiles, detail: 'none' };
    const c = cands[Math.floor(post.pick2 * cands.length)];
    const line = lines[c.i];
    lines[c.i] = line.slice(0, c.index) + String(Number(c.text) + 1) + line.slice(c.index + c.text.length);
    const files = new Map(outFiles);
    files.set(p, lines.join('\n'));
    return { files, detail: 'literal' };
  }
  return { files: outFiles, detail: 'none' };
}
