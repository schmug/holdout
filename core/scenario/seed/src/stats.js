// Descriptive statistics over arrays of numbers.
export function sum(xs) {
  return xs.reduce((a, b) => a + b, 0);
}

export function mean(xs) {
  if (!xs.length) throw new RangeError("mean of an empty list");
  return sum(xs) / xs.length;
}

export function median(xs) {
  if (!xs.length) throw new RangeError("median of an empty list");
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function minMax(xs) {
  if (!xs.length) throw new RangeError("minMax of an empty list");
  return { min: Math.min(...xs), max: Math.max(...xs) };
}

export function roundTo(x, digits = 2) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
