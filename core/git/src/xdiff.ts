// A line diff that reproduces git's xdiff (default Myers algorithm) closely enough that
// `blame` attributes lines exactly like `git blame`:
//
//   xdiff-interface.c  trim_common_tail()          (only when there is no context, as in blame)
//   xprepare.c         line classes, xdl_trim_ends(), xdl_cleanup_records()
//   xdiffi.c           xdl_recs_cmp() / xdl_split() (bidirectional middle snake + heuristics),
//                      xdl_change_compact() with the indent heuristic (on by default since git 2.14)
//
// Input is raw bytes; lines keep their trailing LF, so "x\n" and "x" (no newline at EOF) differ,
// as in git. The result marks changed lines in each file; unchanged lines pair up in order.

const XDL_MAX_COST_MIN = 256;
const XDL_HEUR_MIN_COST = 256;
const XDL_SNAKE_CNT = 20;
const XDL_K_HEUR = 4;
const XDL_MAX_EQLIMIT = 1024;
const XDL_SIMSCAN_WINDOW = 100;
const XDL_KPDIS_RUN = 4;
const LINE_MAX = 0x7fffffff;

const MAX_INDENT = 200;
const MAX_BLANKS = 20;
const START_OF_FILE_PENALTY = 1;
const END_OF_FILE_PENALTY = 21;
const TOTAL_BLANK_WEIGHT = -30;
const POST_BLANK_WEIGHT = 6;
const RELATIVE_INDENT_PENALTY = -4;
const RELATIVE_INDENT_WITH_BLANK_PENALTY = 10;
const RELATIVE_OUTDENT_PENALTY = 24;
const RELATIVE_OUTDENT_WITH_BLANK_PENALTY = 17;
const RELATIVE_DEDENT_PENALTY = 23;
const RELATIVE_DEDENT_WITH_BLANK_PENALTY = 17;
const INDENT_WEIGHT = 60;
const INDENT_HEURISTIC_MAX_SLIDING = 100;

/** Splits bytes into lines (each keeps its LF) as latin1 strings: one char per byte. */
export function splitLinesLatin1(b: Uint8Array): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 10) {
      out.push(bytesToLatin1(b, start, i + 1));
      start = i + 1;
    }
  }
  if (start < b.length) out.push(bytesToLatin1(b, start, b.length));
  return out;
}

function bytesToLatin1(b: Uint8Array, start: number, end: number): string {
  let s = "";
  const CHUNK = 8192;
  for (let i = start; i < end; i += CHUNK) {
    s += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + CHUNK, end)) as unknown as number[]);
  }
  return s;
}

/** git's trim_common_tail(): drop identical trailing 1 KiB blocks, ending on a full line. */
export function trimCommonTail(a: Uint8Array, b: Uint8Array): { a: Uint8Array; b: Uint8Array } {
  const blk = 1024;
  let trimmed = 0;
  let recovered = 0;
  let ap = a.length;
  let bp = b.length;
  const smaller = Math.min(a.length, b.length);
  const eq = (x: number, y: number) => {
    for (let i = 0; i < blk; i++) if (a[x + i] !== b[y + i]) return false;
    return true;
  };
  while (blk + trimmed <= smaller && eq(ap - blk, bp - blk)) {
    trimmed += blk;
    ap -= blk;
    bp -= blk;
  }
  while (recovered < trimmed) if (a[ap + recovered++] === 10) break;
  const cut = trimmed - recovered;
  return { a: a.subarray(0, a.length - cut), b: b.subarray(0, b.length - cut) };
}

interface XdFile {
  nrec: number;
  recs: string[];
  /** class id per record */
  cls: Int32Array;
  /** change flags with sentinels: rchg[i + 1] is record i; rchg[0] and rchg[nrec + 1] stay 0 */
  rchg: Uint8Array;
  rindex: Int32Array;
  ha: Int32Array;
  nreff: number;
  dstart: number;
  dend: number;
}

function newFile(recs: string[]): XdFile {
  const n = recs.length;
  return {
    nrec: n,
    recs,
    cls: new Int32Array(n),
    rchg: new Uint8Array(n + 2),
    rindex: new Int32Array(n + 1),
    ha: new Int32Array(n + 1),
    nreff: 0,
    dstart: 0,
    dend: n - 1,
  };
}

function bogosqrt(n: number): number {
  let i = 1;
  for (; n > 0; n >>= 2) i <<= 1;
  return i;
}

function cleanMmatch(dis: Uint8Array, i: number, s: number, e: number): boolean {
  if (i - s > XDL_SIMSCAN_WINDOW) s = i - XDL_SIMSCAN_WINDOW;
  if (e - i > XDL_SIMSCAN_WINDOW) e = i + XDL_SIMSCAN_WINDOW;
  let r: number;
  let rdis0 = 0;
  let rpdis0 = 1;
  for (r = 1; i - r >= s; r++) {
    if (!dis[i - r]) rdis0++;
    else if (dis[i - r] === 2) rpdis0++;
    else break;
  }
  if (rdis0 === 0) return false;
  let rdis1 = 0;
  let rpdis1 = 1;
  for (r = 1; i + r <= e; r++) {
    if (!dis[i + r]) rdis1++;
    else if (dis[i + r] === 2) rpdis1++;
    else break;
  }
  if (rdis1 === 0) return false;
  rdis1 += rdis0;
  rpdis1 += rpdis0;
  return rpdis1 * XDL_KPDIS_RUN < rpdis1 + rdis1;
}

function prepare(x1: XdFile, x2: XdFile): void {
  // classify
  const classes = new Map<string, number>();
  const len1: number[] = [];
  const len2: number[] = [];
  const classOf = (s: string) => {
    let c = classes.get(s);
    if (c === undefined) {
      c = len1.length;
      classes.set(s, c);
      len1.push(0);
      len2.push(0);
    }
    return c;
  };
  for (let i = 0; i < x1.nrec; i++) {
    const c = classOf(x1.recs[i]);
    x1.cls[i] = c;
    len1[c]++;
  }
  for (let i = 0; i < x2.nrec; i++) {
    const c = classOf(x2.recs[i]);
    x2.cls[i] = c;
    len2[c]++;
  }
  // xdl_trim_ends
  let i = 0;
  let lim = Math.min(x1.nrec, x2.nrec);
  for (; i < lim; i++) if (x1.cls[i] !== x2.cls[i]) break;
  x1.dstart = x2.dstart = i;
  let j = 0;
  for (lim -= i; j < lim; j++) if (x1.cls[x1.nrec - 1 - j] !== x2.cls[x2.nrec - 1 - j]) break;
  x1.dend = x1.nrec - j - 1;
  x2.dend = x2.nrec - j - 1;
  // xdl_cleanup_records
  const dis1 = new Uint8Array(x1.nrec + 1);
  const dis2 = new Uint8Array(x2.nrec + 1);
  let mlim = Math.min(bogosqrt(x1.nrec), XDL_MAX_EQLIMIT);
  for (let k = x1.dstart; k <= x1.dend; k++) {
    const nm = len2[x1.cls[k]];
    dis1[k] = nm === 0 ? 0 : nm >= mlim ? 2 : 1;
  }
  mlim = Math.min(bogosqrt(x2.nrec), XDL_MAX_EQLIMIT);
  for (let k = x2.dstart; k <= x2.dend; k++) {
    const nm = len1[x2.cls[k]];
    dis2[k] = nm === 0 ? 0 : nm >= mlim ? 2 : 1;
  }
  let nreff = 0;
  for (let k = x1.dstart; k <= x1.dend; k++) {
    if (dis1[k] === 1 || (dis1[k] === 2 && !cleanMmatch(dis1, k, x1.dstart, x1.dend))) {
      x1.rindex[nreff] = k;
      x1.ha[nreff] = x1.cls[k];
      nreff++;
    } else x1.rchg[k + 1] = 1;
  }
  x1.nreff = nreff;
  nreff = 0;
  for (let k = x2.dstart; k <= x2.dend; k++) {
    if (dis2[k] === 1 || (dis2[k] === 2 && !cleanMmatch(dis2, k, x2.dstart, x2.dend))) {
      x2.rindex[nreff] = k;
      x2.ha[nreff] = x2.cls[k];
      nreff++;
    } else x2.rchg[k + 1] = 1;
  }
  x2.nreff = nreff;
}

interface Split {
  i1: number;
  i2: number;
  minLo: boolean;
  minHi: boolean;
}

interface Env {
  mxcost: number;
  snakeCnt: number;
  heurMin: number;
}

/** xdl_split: find the middle snake of the box [off1,lim1) x [off2,lim2). kvdf/kvdb are offset by `base`. */
function split(
  ha1: Int32Array,
  off1: number,
  lim1: number,
  ha2: Int32Array,
  off2: number,
  lim2: number,
  kvdf: Int32Array,
  kvdb: Int32Array,
  base: number,
  needMin: boolean,
  spl: Split,
  env: Env,
): void {
  const dmin = off1 - lim2;
  const dmax = lim1 - off2;
  const fmid = off1 - off2;
  const bmid = lim1 - lim2;
  const odd = (fmid - bmid) & 1;
  let fmin = fmid;
  let fmax = fmid;
  let bmin = bmid;
  let bmax = bmid;
  let d: number, i1: number, i2: number, prev1: number, best: number, dd: number, v: number, k: number;

  kvdf[base + fmid] = off1;
  kvdb[base + bmid] = lim1;

  for (let ec = 1; ; ec++) {
    let gotSnake = false;

    if (fmin > dmin) kvdf[base + --fmin - 1] = -1;
    else ++fmin;
    if (fmax < dmax) kvdf[base + ++fmax + 1] = -1;
    else --fmax;

    for (d = fmax; d >= fmin; d -= 2) {
      if (kvdf[base + d - 1] >= kvdf[base + d + 1]) i1 = kvdf[base + d - 1] + 1;
      else i1 = kvdf[base + d + 1];
      prev1 = i1;
      i2 = i1 - d;
      for (; i1 < lim1 && i2 < lim2 && ha1[i1] === ha2[i2]; i1++, i2++);
      if (i1 - prev1 > env.snakeCnt) gotSnake = true;
      kvdf[base + d] = i1;
      if (odd && bmin <= d && d <= bmax && kvdb[base + d] <= i1) {
        spl.i1 = i1;
        spl.i2 = i2;
        spl.minLo = spl.minHi = true;
        return;
      }
    }

    if (bmin > dmin) kvdb[base + --bmin - 1] = LINE_MAX;
    else ++bmin;
    if (bmax < dmax) kvdb[base + ++bmax + 1] = LINE_MAX;
    else --bmax;

    for (d = bmax; d >= bmin; d -= 2) {
      if (kvdb[base + d - 1] < kvdb[base + d + 1]) i1 = kvdb[base + d - 1];
      else i1 = kvdb[base + d + 1] - 1;
      prev1 = i1;
      i2 = i1 - d;
      for (; i1 > off1 && i2 > off2 && ha1[i1 - 1] === ha2[i2 - 1]; i1--, i2--);
      if (prev1 - i1 > env.snakeCnt) gotSnake = true;
      kvdb[base + d] = i1;
      if (!odd && fmin <= d && d <= fmax && i1 <= kvdf[base + d]) {
        spl.i1 = i1;
        spl.i2 = i2;
        spl.minLo = spl.minHi = true;
        return;
      }
    }

    if (needMin) continue;

    if (gotSnake && ec > env.heurMin) {
      for (best = 0, d = fmax; d >= fmin; d -= 2) {
        dd = d > fmid ? d - fmid : fmid - d;
        i1 = kvdf[base + d];
        i2 = i1 - d;
        v = i1 - off1 + (i2 - off2) - dd;
        if (v > XDL_K_HEUR * ec && v > best && off1 + env.snakeCnt <= i1 && i1 < lim1 && off2 + env.snakeCnt <= i2 && i2 < lim2) {
          for (k = 1; ha1[i1 - k] === ha2[i2 - k]; k++) {
            if (k === env.snakeCnt) {
              best = v;
              spl.i1 = i1;
              spl.i2 = i2;
              break;
            }
          }
        }
      }
      if (best > 0) {
        spl.minLo = true;
        spl.minHi = false;
        return;
      }
      for (best = 0, d = bmax; d >= bmin; d -= 2) {
        dd = d > bmid ? d - bmid : bmid - d;
        i1 = kvdb[base + d];
        i2 = i1 - d;
        v = lim1 - i1 + (lim2 - i2) - dd;
        if (v > XDL_K_HEUR * ec && v > best && off1 < i1 && i1 <= lim1 - env.snakeCnt && off2 < i2 && i2 <= lim2 - env.snakeCnt) {
          for (k = 0; ha1[i1 + k] === ha2[i2 + k]; k++) {
            if (k === env.snakeCnt - 1) {
              best = v;
              spl.i1 = i1;
              spl.i2 = i2;
              break;
            }
          }
        }
      }
      if (best > 0) {
        spl.minLo = false;
        spl.minHi = true;
        return;
      }
    }

    if (ec >= env.mxcost) {
      let fbest = -1;
      let fbest1 = -1;
      for (d = fmax; d >= fmin; d -= 2) {
        i1 = Math.min(kvdf[base + d], lim1);
        i2 = i1 - d;
        if (lim2 < i2) {
          i1 = lim2 + d;
          i2 = lim2;
        }
        if (fbest < i1 + i2) {
          fbest = i1 + i2;
          fbest1 = i1;
        }
      }
      let bbest = LINE_MAX;
      let bbest1 = LINE_MAX;
      for (d = bmax; d >= bmin; d -= 2) {
        i1 = Math.max(off1, kvdb[base + d]);
        i2 = i1 - d;
        if (i2 < off2) {
          i1 = off2 + d;
          i2 = off2;
        }
        if (i1 + i2 < bbest) {
          bbest = i1 + i2;
          bbest1 = i1;
        }
      }
      if (lim1 + lim2 - bbest < fbest - (off1 + off2)) {
        spl.i1 = fbest1;
        spl.i2 = fbest - fbest1;
        spl.minLo = true;
        spl.minHi = false;
      } else {
        spl.i1 = bbest1;
        spl.i2 = bbest - bbest1;
        spl.minLo = false;
        spl.minHi = true;
      }
      return;
    }
  }
}

/** xdl_recs_cmp with an explicit stack instead of recursion. */
function recsCmp(x1: XdFile, x2: XdFile, needMin: boolean): void {
  const ndiags = x1.nreff + x2.nreff + 3;
  const kvdf = new Int32Array(ndiags + 2);
  const kvdb = new Int32Array(ndiags + 2);
  const base = x2.nreff + 1;
  const env: Env = { mxcost: Math.max(bogosqrt(ndiags), XDL_MAX_COST_MIN), snakeCnt: XDL_SNAKE_CNT, heurMin: XDL_HEUR_MIN_COST };
  const ha1 = x1.ha;
  const ha2 = x2.ha;
  const stack: [number, number, number, number, boolean][] = [[0, x1.nreff, 0, x2.nreff, needMin]];
  const spl: Split = { i1: 0, i2: 0, minLo: false, minHi: false };
  while (stack.length) {
    let [off1, lim1, off2, lim2, nm] = stack.pop() as [number, number, number, number, boolean];
    for (; off1 < lim1 && off2 < lim2 && ha1[off1] === ha2[off2]; off1++, off2++);
    for (; off1 < lim1 && off2 < lim2 && ha1[lim1 - 1] === ha2[lim2 - 1]; lim1--, lim2--);
    if (off1 === lim1) {
      for (; off2 < lim2; off2++) x2.rchg[x2.rindex[off2] + 1] = 1;
    } else if (off2 === lim2) {
      for (; off1 < lim1; off1++) x1.rchg[x1.rindex[off1] + 1] = 1;
    } else {
      spl.i1 = spl.i2 = 0;
      split(ha1, off1, lim1, ha2, off2, lim2, kvdf, kvdb, base, nm, spl, env);
      const { i1, i2, minLo, minHi } = spl;
      // push hi first so lo is processed first (order does not affect the result)
      stack.push([i1, lim1, i2, lim2, minHi]);
      stack.push([off1, i1, off2, i2, minLo]);
    }
  }
}

// ---- change compaction (xdl_change_compact) ----

interface Group {
  start: number;
  end: number;
}

const ch = (x: XdFile, i: number) => x.rchg[i + 1];
const setCh = (x: XdFile, i: number, v: number) => {
  x.rchg[i + 1] = v;
};

function groupInit(x: XdFile, g: Group): void {
  g.start = g.end = 0;
  while (ch(x, g.end)) g.end++;
}

function groupNext(x: XdFile, g: Group): boolean {
  if (g.end === x.nrec) return false;
  g.start = g.end + 1;
  for (g.end = g.start; ch(x, g.end); g.end++);
  return true;
}

function groupPrevious(x: XdFile, g: Group): boolean {
  if (g.start === 0) return false;
  g.end = g.start - 1;
  for (g.start = g.end; ch(x, g.start - 1); g.start--);
  return true;
}

function groupSlideDown(x: XdFile, g: Group): boolean {
  if (g.end < x.nrec && x.cls[g.start] === x.cls[g.end]) {
    setCh(x, g.start++, 0);
    setCh(x, g.end++, 1);
    while (ch(x, g.end)) g.end++;
    return true;
  }
  return false;
}

function groupSlideUp(x: XdFile, g: Group): boolean {
  if (g.start > 0 && x.cls[g.start - 1] === x.cls[g.end - 1]) {
    setCh(x, --g.start, 1);
    setCh(x, --g.end, 0);
    while (ch(x, g.start - 1)) g.start--;
    return true;
  }
  return false;
}

function getIndent(rec: string): number {
  let ret = 0;
  for (let i = 0; i < rec.length; i++) {
    const c = rec.charCodeAt(i);
    // isspace: ' ', \t, \n, \v, \f, \r
    if (!(c === 32 || (c >= 9 && c <= 13))) return ret;
    if (c === 32) ret += 1;
    else if (c === 9) ret += 8 - (ret % 8);
    if (ret >= MAX_INDENT) return MAX_INDENT;
  }
  return -1;
}

interface SplitMeasurement {
  endOfFile: boolean;
  indent: number;
  preBlank: number;
  preIndent: number;
  postBlank: number;
  postIndent: number;
}

function measureSplit(x: XdFile, split: number, m: SplitMeasurement, indentOf: (i: number) => number): void {
  if (split >= x.nrec) {
    m.endOfFile = true;
    m.indent = -1;
  } else {
    m.endOfFile = false;
    m.indent = indentOf(split);
  }
  m.preBlank = 0;
  m.preIndent = -1;
  for (let i = split - 1; i >= 0; i--) {
    m.preIndent = indentOf(i);
    if (m.preIndent !== -1) break;
    m.preBlank += 1;
    if (m.preBlank === MAX_BLANKS) {
      m.preIndent = 0;
      break;
    }
  }
  m.postBlank = 0;
  m.postIndent = -1;
  for (let i = split + 1; i < x.nrec; i++) {
    m.postIndent = indentOf(i);
    if (m.postIndent !== -1) break;
    m.postBlank += 1;
    if (m.postBlank === MAX_BLANKS) {
      m.postIndent = 0;
      break;
    }
  }
}

interface SplitScore {
  effectiveIndent: number;
  penalty: number;
}

function scoreAddSplit(m: SplitMeasurement, s: SplitScore): void {
  if (m.preIndent === -1 && m.preBlank === 0) s.penalty += START_OF_FILE_PENALTY;
  if (m.endOfFile) s.penalty += END_OF_FILE_PENALTY;
  const postBlank = m.indent === -1 ? 1 + m.postBlank : 0;
  const totalBlank = m.preBlank + postBlank;
  s.penalty += TOTAL_BLANK_WEIGHT * totalBlank;
  s.penalty += POST_BLANK_WEIGHT * postBlank;
  const indent = m.indent !== -1 ? m.indent : m.postIndent;
  const anyBlanks = totalBlank !== 0;
  s.effectiveIndent += indent;
  if (indent === -1) {
    /* no adjustment */
  } else if (m.preIndent === -1) {
    /* no adjustment */
  } else if (indent > m.preIndent) {
    s.penalty += anyBlanks ? RELATIVE_INDENT_WITH_BLANK_PENALTY : RELATIVE_INDENT_PENALTY;
  } else if (indent === m.preIndent) {
    /* no adjustment */
  } else if (m.postIndent !== -1 && m.postIndent > indent) {
    s.penalty += anyBlanks ? RELATIVE_OUTDENT_WITH_BLANK_PENALTY : RELATIVE_OUTDENT_PENALTY;
  } else {
    s.penalty += anyBlanks ? RELATIVE_DEDENT_WITH_BLANK_PENALTY : RELATIVE_DEDENT_PENALTY;
  }
}

function scoreCmp(s1: SplitScore, s2: SplitScore): number {
  const cmpIndents = (s1.effectiveIndent > s2.effectiveIndent ? 1 : 0) - (s1.effectiveIndent < s2.effectiveIndent ? 1 : 0);
  return INDENT_WEIGHT * cmpIndents + (s1.penalty - s2.penalty);
}

function changeCompact(x: XdFile, xo: XdFile, indentHeuristic: boolean): void {
  const g: Group = { start: 0, end: 0 };
  const go: Group = { start: 0, end: 0 };
  const indentCache = new Int32Array(x.nrec).fill(-2);
  const indentOf = (i: number) => {
    let v = indentCache[i];
    if (v === -2) v = indentCache[i] = getIndent(x.recs[i]);
    return v;
  };
  const m: SplitMeasurement = { endOfFile: false, indent: 0, preBlank: 0, preIndent: 0, postBlank: 0, postIndent: 0 };
  groupInit(x, g);
  groupInit(xo, go);
  for (;;) {
    if (g.end !== g.start) {
      let groupsize: number;
      let earliestEnd: number;
      let endMatchingOther: number;
      do {
        groupsize = g.end - g.start;
        endMatchingOther = -1;
        while (groupSlideUp(x, g)) {
          if (!groupPrevious(xo, go)) throw new Error("xdiff: group sync broken sliding up");
        }
        earliestEnd = g.end;
        if (go.end > go.start) endMatchingOther = g.end;
        for (;;) {
          if (!groupSlideDown(x, g)) break;
          if (!groupNext(xo, go)) throw new Error("xdiff: group sync broken sliding down");
          if (go.end > go.start) endMatchingOther = g.end;
        }
      } while (groupsize !== g.end - g.start);

      if (g.end === earliestEnd) {
        /* no shifting was possible */
      } else if (endMatchingOther !== -1) {
        while (go.end === go.start) {
          if (!groupSlideUp(x, g)) throw new Error("xdiff: match disappeared");
          if (!groupPrevious(xo, go)) throw new Error("xdiff: group sync broken sliding to match");
        }
      } else if (indentHeuristic) {
        let shift = earliestEnd;
        let bestShift = -1;
        const bestScore: SplitScore = { effectiveIndent: 0, penalty: 0 };
        if (g.end - groupsize - 1 > shift) shift = g.end - groupsize - 1;
        if (g.end - INDENT_HEURISTIC_MAX_SLIDING > shift) shift = g.end - INDENT_HEURISTIC_MAX_SLIDING;
        for (; shift <= g.end; shift++) {
          const score: SplitScore = { effectiveIndent: 0, penalty: 0 };
          measureSplit(x, shift, m, indentOf);
          scoreAddSplit(m, score);
          measureSplit(x, shift - groupsize, m, indentOf);
          scoreAddSplit(m, score);
          if (bestShift === -1 || scoreCmp(score, bestScore) <= 0) {
            bestScore.effectiveIndent = score.effectiveIndent;
            bestScore.penalty = score.penalty;
            bestShift = shift;
          }
        }
        while (g.end > bestShift) {
          if (!groupSlideUp(x, g)) throw new Error("xdiff: best shift unreached");
          if (!groupPrevious(xo, go)) throw new Error("xdiff: group sync broken sliding to blank line");
        }
      }
    }
    if (!groupNext(x, g)) break;
    if (!groupNext(xo, go)) throw new Error("xdiff: group sync broken moving to next group");
  }
  if (groupNext(xo, go)) throw new Error("xdiff: group sync broken at end of file");
}

export interface LineDiff {
  /** changed[i] = 1 if line i of `a` is deleted/changed */
  changedA: Uint8Array;
  /** changed[j] = 1 if line j of `b` is added/changed */
  changedB: Uint8Array;
}

/** Diffs two line arrays (latin1 strings with LFs), git-style. */
export function diffLines(a: string[], b: string[], opts: { indentHeuristic?: boolean; needMinimal?: boolean } = {}): LineDiff {
  const x1 = newFile(a);
  const x2 = newFile(b);
  prepare(x1, x2);
  recsCmp(x1, x2, Boolean(opts.needMinimal));
  const ih = opts.indentHeuristic ?? true;
  changeCompact(x1, x2, ih);
  changeCompact(x2, x1, ih);
  return { changedA: x1.rchg.slice(1, x1.nrec + 1), changedB: x2.rchg.slice(1, x2.nrec + 1) };
}

/**
 * For each line of `b`, the index of the matching unchanged line in `a`, or -1 if the line is
 * new/changed in `b`. Applies git's trim_common_tail() first, as `git blame` does.
 */
export function mapLines(aBytes: Uint8Array, bBytes: Uint8Array): Int32Array {
  const t = trimCommonTail(aBytes, bBytes);
  const a = splitLinesLatin1(t.a);
  const b = splitLinesLatin1(t.b);
  const totalA = countLines(aBytes);
  const totalB = countLines(bBytes);
  const { changedA, changedB } = diffLines(a, b);
  const map = new Int32Array(totalB).fill(-1);
  let i = 0;
  for (let j = 0; j < b.length; j++) {
    if (changedB[j]) continue;
    while (i < a.length && changedA[i]) i++;
    map[j] = i++;
  }
  // the trimmed common tail maps one to one
  const tailA = totalA - a.length;
  const tailB = totalB - b.length;
  if (tailA !== tailB) throw new Error("xdiff: trimmed tails differ");
  for (let k = 0; k < tailB; k++) map[b.length + k] = a.length + k;
  return map;
}

export function countLines(b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < b.length; i++) if (b[i] === 10) n++;
  if (b.length && b[b.length - 1] !== 10) n++;
  return n;
}
