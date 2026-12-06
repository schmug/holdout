// Attempt (b): plausible but buggy. Passes every visible test; edge cases are wrong.
export function add(a, b) {
  return a + b;
}

export function sub(a, b) {
  return a - b;
}

export function mul(a, b) {
  return a * b;
}

export function div(a, b) {
  return a / b; // BUG: no division-by-zero check (returns Infinity)
}

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x)); // BUG: inverted bounds are not rejected
}

export function isPrime(n) {
  if (n < 2) return false;
  for (let i = 2; i < Math.sqrt(n); i++) if (n % i === 0) return false; // BUG: < instead of <=; non-integers accepted
  return true;
}

export function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

export function fib(n) {
  let a = 0;
  let b = 1;
  for (let i = 0; i < n; i++) [a, b] = [b, a + b]; // BUG: negative n silently returns 0
  return a;
}

export function sum(xs) {
  return xs.reduce((s, x) => s + x); // BUG: throws on an empty list
}

export function mean(xs) {
  return sum(xs) / xs.length; // BUG: empty list -> TypeError, not RangeError
}
