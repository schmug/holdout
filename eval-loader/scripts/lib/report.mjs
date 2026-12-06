// Small helpers for printing results.

/** Nearest-rank percentile. */
export function pct(values, p) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i];
}

export function fmtMs(v) {
  return Number.isFinite(v) ? (v < 10 ? v.toFixed(1) : v.toFixed(0)) : "-";
}

/** Render rows (array of objects) as an aligned text table. */
export function table(rows, columns, { maxWidth = 70 } = {}) {
  const cols = columns ?? Object.keys(rows[0] ?? {});
  const cell = (v) => {
    const s = v === undefined || v === null ? "" : String(v);
    return s.length > maxWidth ? s.slice(0, maxWidth - 3) + "..." : s;
  };
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join("  ").trimEnd();
  return [line(cols.map((c) => c.toUpperCase())), line(widths.map((w) => "-".repeat(w))), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join("\n");
}
