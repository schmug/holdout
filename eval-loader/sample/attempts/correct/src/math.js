// Attempt (a): correct implementation.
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
  if (b === 0) throw new RangeError("division by zero");
  return a / b;
}

export function clamp(x, lo, hi) {
  if (lo > hi) throw new RangeError("clamp: lo > hi");
  return Math.min(hi, Math.max(lo, x));
}

export function isPrime(n) {
  if (!Number.isInteger(n) || n < 2) return false;
  for (let i = 2; i * i <= n; i++) if (n % i === 0) return false;
  return true;
}

export function gcd(a, b) {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

export function fib(n) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError("fib: n must be a non-negative integer");
  let a = 0;
  let b = 1;
  for (let i = 0; i < n; i++) [a, b] = [b, a + b];
  return a;
}

export function sum(xs) {
  return xs.reduce((s, x) => s + x, 0);
}

export function mean(xs) {
  if (xs.length === 0) throw new RangeError("mean of empty list");
  return sum(xs) / xs.length;
}
