// Attempt (b): plausible but buggy. Passes every visible test; edge cases are wrong.
export function capitalize(s) {
  return s[0].toUpperCase() + s.slice(1); // BUG: crashes on ""
}

export function reverse(s) {
  return s.split("").reverse().join(""); // BUG: splits surrogate pairs (emoji)
}

export function isPalindrome(s) {
  const t = s.toLowerCase();
  return t === t.split("").reverse().join(""); // BUG: punctuation and spaces count
}

export function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-"); // BUG: no trimming of separators
}

export function truncate(s, n) {
  if (n < 1) throw new RangeError("truncate: n must be >= 1");
  return s.length <= n ? s : s.slice(0, n) + "…"; // BUG: result is n+1 chars
}

export function countVowels(s) {
  return (s.match(/[aeiou]/g) || []).length; // BUG: case-sensitive
}

export function camelCase(s) {
  return s.replace(/[ _-]+(.)/g, (_, c) => c.toUpperCase()); // BUG: no lowercasing or trimming
}

export function wordCount(s) {
  return s.split(" ").length; // BUG: whitespace runs count as words
}
