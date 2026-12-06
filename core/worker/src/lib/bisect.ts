// Parallel prefix bisection. Prefix k = the first k+1 commits of a batch. Prefix n-1 is known to
// fail; find the smallest failing prefix with up to `parallel` probes per round (Dynamic Workers:
// 4 in flight per request). With n <= parallel + 1 a single round settles it.

export function probePoints(lo: number, hi: number, parallel = 4): number[] {
  const span = hi - lo;
  if (span <= 0) return [];
  const n = Math.min(parallel, span);
  const pts = new Set<number>();
  for (let i = 0; i < n; i++) pts.add(lo + Math.floor(((i + 1) * span) / (n + 1)));
  const out = [...pts].filter((p) => p >= lo && p < hi).sort((a, b) => a - b);
  return out.length ? out : [lo];
}

export async function findFirstFailing(
  n: number,
  passes: (k: number) => Promise<boolean>,
  opts: { parallel?: number; onRound?: (round: number, points: number[]) => void | Promise<void> } = {},
): Promise<{ index: number; probes: number; rounds: number }> {
  let lo = 0;
  let hi = n - 1;
  let probes = 0;
  let rounds = 0;
  const known = new Map<number, boolean>();
  while (lo < hi) {
    rounds++;
    const points = probePoints(lo, hi, opts.parallel ?? 4);
    await opts.onRound?.(rounds, points);
    const results = await Promise.all(
      points.map(async (p) => {
        if (!known.has(p)) {
          known.set(p, await passes(p));
          probes++;
        }
        return { p, ok: known.get(p)! };
      }),
    );
    const firstFail = results.find((r) => !r.ok);
    if (firstFail) {
      const lastPass = results.filter((r) => r.ok && r.p < firstFail.p).pop();
      hi = firstFail.p;
      if (lastPass) lo = lastPass.p + 1;
    } else {
      lo = points[points.length - 1] + 1;
    }
  }
  return { index: lo, probes, rounds };
}
