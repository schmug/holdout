// Attempt (a): correct implementation.
export function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

export function reverse(s) {
  return Array.from(s).reverse().join(""); // code points, so surrogate pairs survive
}

export function isPalindrome(s) {
  const t = s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return t === reverse(t);
}

export function slugify(s) {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function truncate(s, n) {
  if (n < 1) throw new RangeError("truncate: n must be >= 1");
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

export function countVowels(s) {
  return (s.match(/[aeiou]/gi) || []).length;
}

export function camelCase(s) {
  const words = s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join("");
}

export function wordCount(s) {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
}
