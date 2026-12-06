// Generated histories for log/blame/perf tests, written with one `git fast-import` stream.

export interface HistoryCommit {
  /** files to write (null deletes) */
  files: Record<string, string | null>;
  message: string;
  /** index (into the commit list) of the first parent; default: previous commit on the branch */
  parent?: number;
  /** index of a second parent (merge) */
  merge?: number;
  /** branch to update (default "main") */
  branch?: string;
  time?: number;
}

/** Builds a fast-import stream; commits get marks :1..:n in list order. */
export function fastImportStream(commits: HistoryCommit[], startTime = 1_700_000_000): string {
  const out: string[] = [];
  commits.forEach((c, i) => {
    const branch = c.branch ?? "main";
    const time = c.time ?? startTime + i * 60;
    out.push(`commit refs/heads/${branch}`, `mark :${i + 1}`);
    out.push(`author Dev ${i % 5} <dev${i % 5}@example.com> ${time} +0000`, `committer Dev ${i % 5} <dev${i % 5}@example.com> ${time} +0000`);
    const msg = Buffer.from(c.message.endsWith("\n") ? c.message : c.message + "\n");
    out.push(`data ${msg.length}`, msg.toString("utf8").slice(0, -1));
    if (c.parent !== undefined) out.push(`from :${c.parent + 1}`);
    if (c.merge !== undefined) out.push(`merge :${c.merge + 1}`);
    for (const [p, content] of Object.entries(c.files)) {
      if (content === null) out.push(`D ${p}`);
      else {
        const b = Buffer.from(content, "utf8");
        out.push(`M 644 inline ${p}`, `data ${b.length}`);
        out.push(content); // fast-import reads exactly <len> bytes, then an optional LF
      }
    }
    out.push("");
  });
  return out.join("\n") + "\n";
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const COMMON = ["}", "", "  }", "  return;", "{", "    return null;", "  } else {", "// ---", "    break;", "  ", "\t}"];

/** Code-like line generator with many repeated lines (the hard case for diff alignment). */
export function lineFactory(r: () => number) {
  let n = 0;
  return (): string => {
    const x = r();
    if (x < 0.35) return COMMON[Math.floor(r() * COMMON.length)];
    n++;
    const indent = ["", "  ", "    ", "\t"][Math.floor(r() * 4)];
    const kinds = [`const v${n} = compute(${n});`, `if (x${n} > ${n}) {`, `function f${n}(a, b) {`, `call${n}(a, b);`, `return v${n};`, `// note ${n}`];
    return indent + kinds[Math.floor(r() * kinds.length)];
  };
}

/** Applies 1-3 random edits (insert/delete/modify/move/duplicate) to a line array. */
export function randomEdit(lines: string[], r: () => number, gen: () => string): string[] {
  const ls = [...lines];
  const ops = 1 + Math.floor(r() * 3);
  for (let k = 0; k < ops; k++) {
    const op = r();
    const pos = Math.floor(r() * (ls.length + 1));
    if (op < 0.3 || ls.length < 5) {
      const block = Array.from({ length: 1 + Math.floor(r() * 5) }, gen);
      ls.splice(pos, 0, ...block);
    } else if (op < 0.5) {
      ls.splice(Math.min(pos, ls.length - 1), 1 + Math.floor(r() * 4));
    } else if (op < 0.8) {
      const cnt = 1 + Math.floor(r() * 3);
      for (let i = 0; i < cnt && pos + i < ls.length; i++) ls[pos + i] = gen();
    } else if (op < 0.9) {
      const len = 1 + Math.floor(r() * 4);
      const block = ls.splice(Math.min(pos, ls.length - 1), len);
      const to = Math.floor(r() * (ls.length + 1));
      ls.splice(to, 0, ...block);
    } else {
      const len = 1 + Math.floor(r() * 3);
      const block = ls.slice(pos, pos + len);
      ls.splice(Math.floor(r() * (ls.length + 1)), 0, ...block);
    }
  }
  return ls;
}

export const joinLines = (ls: string[], finalNewline = true) => ls.join("\n") + (finalNewline && ls.length ? "\n" : "");
