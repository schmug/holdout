// Robustness: the attempt's module links fine (it has the expected exports) but throws while
// being evaluated, i.e. at import time.
export const add = (a, b) => a + b;
export const sub = (a, b) => a - b;
export const mul = (a, b) => a * b;
export const div = (a, b) => a / b;
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const isPrime = () => false;
export const gcd = () => 1;
export const fib = () => 0;
export const sum = () => 0;
export const mean = () => 0;

throw new Error("boom: attempt module throws at import time");
