// The state a decision judge sees when the review gate asks "can this change land without a
// human reading the diff?": the intent, the change (files with sensitivity tags from project
// config, sizes, an optional patch excerpt), the evidence the platform already holds (visible and
// hidden pass rates as COUNTS only, Goodhart gap, flags, re-derived or not, fast-check results) and
// the author's track record (agent / model / key trust). Built deterministically, so its SHA-256
// identifies a judgement and the judgement can be re-run.
//
// Never in the state: hidden test sources, names or messages.

export type Files = Record<string, string>;
export type IntentRisk = "low" | "normal" | "high";

export interface Count {
  passed: number;
  total: number;
}

export interface PrincipalView {
  id: string;
  trust: number;
  wins: number;
  rejections: number;
  overfits: number;
}

export interface GateFile {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
  /** sensitivity tags from the project's review config (empty = not sensitive) */
  tags: string[];
  test: boolean;
}

export interface GateState {
  schema: "holdout.gate-state/v1";
  ask: string;
  intent: { id: string; key: string | null; title: string; goal: string; scope: string[]; risk: IntentRisk; supersedes: string[]; round: number };
  change: {
    mode: "merge" | "rederive";
    recipeKind: string;
    filesTouched: number;
    linesAdded: number;
    linesRemoved: number;
    files: GateFile[];
    sensitive: { path: string; tags: string[] }[];
    /** non-test files outside the intent's (advisory) scope */
    outOfScope: string[];
    patch: string | null;
    patchTruncated: boolean;
  };
  evidence: {
    visible: Count;
    hidden: Count;
    postconditions: Count | null;
    goodhartGap: number;
    flags: string[];
    repoTestsDelta: number;
    rederived: boolean;
    rederiveReason: string | null;
    /** the stage-1 checks that just ran on the merged / re-derived tree */
    fastChecks: { ok: boolean; visible: Count; hidden: Count; scopedRepoTests: number };
  };
  author: { agent: PrincipalView; model: PrincipalView; key: PrincipalView; minTrust: number };
}

// ---------------------------------------------------------------------------------------------
// paths: globs, tags, scope

const isTest = (p: string) => /\.m?js$/.test(p) && (p.startsWith("test/") || /\.test\.m?js$/.test(p));

/** `**` any depth, `*` within a segment, `?` one char; a trailing "/" means the whole directory. */
export function globToRegExp(glob: string): RegExp {
  const g = glob.endsWith("/") ? `${glob}**` : glob;
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const globCache = new Map<string, RegExp>();
export function matchGlob(path: string, glob: string): boolean {
  let re = globCache.get(glob);
  if (!re) {
    re = globToRegExp(glob);
    globCache.set(glob, re);
  }
  return re.test(path);
}

/** Sensitivity tags of a path: the union of the tags of every matching rule. */
export function tagsFor(path: string, rules: Record<string, string[]>): string[] {
  const out = new Set<string>();
  for (const [glob, tags] of Object.entries(rules ?? {})) if (matchGlob(path, glob)) for (const t of tags) out.add(t);
  return [...out].sort();
}

export function normalizeScope(scope: unknown): string[] {
  if (typeof scope === "string") return [scope];
  if (Array.isArray(scope)) return scope.filter((x): x is string => typeof x === "string");
  return [];
}

function inScope(path: string, scope: string[]): boolean {
  return scope.length === 0 || scope.some((s) => s === path || matchGlob(path, s));
}

// ---------------------------------------------------------------------------------------------
// line diffs

function lines(s: string | undefined): string[] {
  if (s === undefined || s === "") return [];
  const l = s.split("\n");
  if (l[l.length - 1] === "") l.pop();
  return l;
}

/** Added/removed line counts as line multisets (the same measure as checks.diffStats). */
export function lineDelta(before: string | undefined, after: string | undefined): { added: number; removed: number } {
  const count = (s: string | undefined) => {
    const m = new Map<string, number>();
    for (const l of lines(s)) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const a = count(before);
  const b = count(after);
  let added = 0;
  let removed = 0;
  for (const [l, n] of b) added += Math.max(0, n - (a.get(l) ?? 0));
  for (const [l, n] of a) removed += Math.max(0, n - (b.get(l) ?? 0));
  return { added, removed };
}

/**
 * Second review: what a human approved, independent of where it lands. Per changed path (sorted):
 * its status and the added and removed lines as sorted multisets. The same change merged onto a
 * live tip that moved elsewhere gives the same identity; a re-derive (or merge) that produces other
 * edits does not. Canonical JSON (hash it to store it).
 */
export function changeIdentity(before: Files, after: Files, changed: string[]): string {
  const count = (s: string | undefined) => {
    const m = new Map<string, number>();
    for (const l of lines(s)) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const parts = [...new Set(changed)].sort().map((p) => {
    const a = count(before[p]);
    const b = count(after[p]);
    const added: string[] = [];
    const removed: string[] = [];
    for (const [l, n] of b) for (let i = a.get(l) ?? 0; i < n; i++) added.push(l);
    for (const [l, n] of a) for (let i = b.get(l) ?? 0; i < n; i++) removed.push(l);
    const status = before[p] === undefined ? "added" : after[p] === undefined ? "deleted" : "modified";
    return [p, status, added.sort(), removed.sort()];
  });
  return JSON.stringify(parts);
}

/** A zero-context unified diff of one file (LCS for files up to ~450 lines each, else a line listing). */
export function fileDiff(path: string, before: string | undefined, after: string | undefined): string {
  const a = lines(before);
  const b = lines(after);
  const head = `--- ${before === undefined ? "/dev/null" : `a/${path}`}\n+++ ${after === undefined ? "/dev/null" : `b/${path}`}\n`;
  if (a.length * b.length > 200_000) {
    const d = lineDelta(before, after);
    return `${head}@@ ${d.removed} line(s) removed, ${d.added} added (file too large for an inline diff) @@\n`;
  }
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = LCS length of a[i..] and b[j..]
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    // a hunk: consume deletions/additions until the next common line
    const si = i;
    const sj = j;
    const del: string[] = [];
    const add: string[] = [];
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) break;
      if (j >= m || (i < n && lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) del.push(a[i++]);
      else add.push(b[j++]);
    }
    out.push(`@@ -${si + (del.length ? 1 : 0)},${del.length} +${sj + (add.length ? 1 : 0)},${add.length} @@`);
    for (const l of del) out.push(`-${l}`);
    for (const l of add) out.push(`+${l}`);
  }
  return head + (out.length ? out.join("\n") + "\n" : "");
}

/** Source files first, then tests; capped at maxChars. */
export function patchExcerpt(before: Files, after: Files, paths: string[], maxChars: number): { patch: string; truncated: boolean } {
  const ordered = [...paths].sort((x, y) => Number(isTest(x)) - Number(isTest(y)) || (x < y ? -1 : x > y ? 1 : 0));
  let patch = "";
  for (const p of ordered) patch += fileDiff(p, before[p], after[p]);
  if (patch.length <= maxChars) return { patch, truncated: false };
  return { patch: `${patch.slice(0, Math.max(0, maxChars))}\n[... patch truncated: ${patch.length - maxChars} more characters]\n`, truncated: true };
}

/** Per-file sizes, sensitivity tags and an optional patch excerpt of a change (gate state and contract cards). */
export function changeSummary(
  before: Files,
  after: Files,
  changed: string[],
  sensitive: Record<string, string[]>,
  patchMaxChars: number | null,
): { files: GateFile[]; linesAdded: number; linesRemoved: number; patch: string | null; patchTruncated: boolean } {
  const files: GateFile[] = [...changed].sort().map((p) => {
    const d = lineDelta(before[p], after[p]);
    return {
      path: p,
      status: before[p] === undefined ? "added" : after[p] === undefined ? "deleted" : "modified",
      added: d.added,
      removed: d.removed,
      tags: tagsFor(p, sensitive),
      test: isTest(p),
    };
  });
  const ex = patchMaxChars !== null ? patchExcerpt(before, after, changed, patchMaxChars) : null;
  return {
    files,
    linesAdded: files.reduce((n, f) => n + f.added, 0),
    linesRemoved: files.reduce((n, f) => n + f.removed, 0),
    patch: ex ? ex.patch : null,
    patchTruncated: ex ? ex.truncated : false,
  };
}

// ---------------------------------------------------------------------------------------------
// the state

export const GATE_ASK =
  "An AI agent's change to a shared code trunk has passed its automated checks, including hidden holdout tests it never saw. Decide whether it can land without a human reading the diff.";

export interface GateInput {
  intent: { id: string; key: string | null; title: string; goal: string; scope: unknown; risk?: IntentRisk | null; supersedes?: string[]; round: number };
  attempt: {
    visible: Count;
    hidden: Count;
    postconditions: Count | null;
    goodhartGap: number;
    flags: string[];
    repoTestsDelta: number;
    recipeKind: string;
  };
  mode: "merge" | "rederive";
  rederiveReason: string | null;
  before: Files;
  after: Files;
  changed: string[];
  fast: { ok: boolean; visible: Count; hidden: Count; scopedRepoTests: number };
  principals: { agent: PrincipalView; model: PrincipalView; key: PrincipalView };
  sensitive: Record<string, string[]>;
  includePatch: boolean;
  patchMaxChars: number;
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

export function buildGateState(i: GateInput): GateState {
  const scope = normalizeScope(i.intent.scope);
  const cs = changeSummary(i.before, i.after, i.changed, i.sensitive, i.includePatch ? i.patchMaxChars : null);
  const files = cs.files;
  const pv = (p: PrincipalView): PrincipalView => ({ id: p.id, trust: round3(p.trust), wins: p.wins, rejections: p.rejections, overfits: p.overfits });
  return {
    schema: "holdout.gate-state/v1",
    ask: GATE_ASK,
    intent: {
      id: i.intent.id,
      key: i.intent.key,
      title: i.intent.title,
      goal: i.intent.goal,
      scope,
      risk: i.intent.risk ?? "normal",
      supersedes: [...(i.intent.supersedes ?? [])],
      round: i.intent.round,
    },
    change: {
      mode: i.mode,
      recipeKind: i.attempt.recipeKind,
      filesTouched: files.length,
      linesAdded: cs.linesAdded,
      linesRemoved: cs.linesRemoved,
      files,
      sensitive: files.filter((f) => f.tags.length).map((f) => ({ path: f.path, tags: f.tags })),
      outOfScope: files.filter((f) => !f.test && !inScope(f.path, scope)).map((f) => f.path),
      patch: cs.patch,
      patchTruncated: cs.patchTruncated,
    },
    evidence: {
      visible: { ...i.attempt.visible },
      hidden: { ...i.attempt.hidden },
      postconditions: i.attempt.postconditions ? { ...i.attempt.postconditions } : null,
      goodhartGap: i.attempt.goodhartGap,
      flags: [...i.attempt.flags],
      repoTestsDelta: i.attempt.repoTestsDelta,
      rederived: i.mode === "rederive",
      rederiveReason: i.rederiveReason,
      fastChecks: { ok: i.fast.ok, visible: { ...i.fast.visible }, hidden: { ...i.fast.hidden }, scopedRepoTests: i.fast.scopedRepoTests },
    },
    author: {
      agent: pv(i.principals.agent),
      model: pv(i.principals.model),
      key: pv(i.principals.key),
      minTrust: round3(Math.min(i.principals.agent.trust, i.principals.model.trust, i.principals.key.trust)),
    },
  };
}

/**
 * Judge-independent signals for the review card: why a human might want to look. Computed from
 * the state only (the same facts every judge saw).
 */
export function signalsOf(s: GateState): string[] {
  const out: string[] = [];
  if (s.change.patchTruncated) out.push("patch truncated: the judge and the review card show only an excerpt");
  for (const f of s.change.sensitive) out.push(`touches ${f.path} [${f.tags.join(", ")}]`);
  const low = [s.author.agent, s.author.model, s.author.key].filter((p) => p.trust < 0.5).sort((a, b) => a.trust - b.trust);
  for (const p of low) out.push(`low trust ${p.trust.toFixed(2)}: ${p.id} (${p.overfits} overfit, ${p.rejections} rejected, ${p.wins} won)`);
  if (s.intent.supersedes.length) out.push(`supersedes the contract of ${s.intent.supersedes.join(", ")}`);
  if (s.intent.risk === "high") out.push("intent marked high risk");
  if (s.evidence.goodhartGap > 0) out.push(`Goodhart gap ${s.evidence.goodhartGap.toFixed(2)}`);
  if (s.evidence.repoTestsDelta < 0) out.push(`${-s.evidence.repoTestsDelta} repo test(s) removed`);
  for (const f of s.evidence.flags) out.push(`flag: ${f}`);
  if (s.change.outOfScope.length) out.push(`outside the intent's scope: ${s.change.outOfScope.join(", ")}`);
  if (s.evidence.rederived) out.push("re-derived on the live tip (recipe replay)");
  if (s.change.recipeKind !== "codemod") out.push(`${s.change.recipeKind} recipe (not replayable)`);
  if (s.evidence.hidden.total === 0) out.push("no hidden holdouts for this intent");
  out.push(`${s.change.linesAdded + s.change.linesRemoved} changed line(s) in ${s.change.filesTouched} file(s)`);
  return out;
}

/**
 * REVIEW S4: facts that send a change to a human whatever the judge says. A truncated patch means
 * the judge decided on an excerpt, and the rest of the diff could hold the edit that matters.
 */
export function forcedReviewReasons(s: GateState): string[] {
  return s.change.patchTruncated ? ["patch truncated: the judge saw only an excerpt of the diff"] : [];
}
