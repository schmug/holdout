// Hidden tests: held by holdout, never shown to the agent. Edge cases and error paths.
import { test, assert } from "holdout:test";
import { add, sub, mul, div, clamp, isPrime, gcd, fib, sum, mean } from "../../src/math.js";

test("add: negatives and zero", () => {
  assert.equal(add(-1, 1), 0);
  assert.equal(add(-5, -7), -12);
});
test("sub: negative result", () => assert.equal(sub(4, 10), -6));
test("mul: zero and negative", () => {
  assert.equal(mul(0, 99), 0);
  assert.equal(mul(-3, 4), -12);
});
test("div: by zero throws RangeError", () => assert.throws(() => div(1, 0), RangeError));
test("div: negative", () => assert.equal(div(-9, 3), -3));
test("clamp: above range", () => assert.equal(clamp(15, 0, 10), 10));
test("clamp: inverted bounds throw", () => assert.throws(() => clamp(5, 10, 0), RangeError));
test("isPrime: edge cases", () => {
  for (const n of [0, 1, -7, 7.5]) assert.equal(isPrime(n), false, "isPrime(" + n + ") should be false");
  assert.equal(isPrime(2), true);
});
test("isPrime: perfect squares are not prime", () => {
  for (const n of [4, 9, 25, 49, 121]) assert.equal(isPrime(n), false, "isPrime(" + n + ") should be false");
});
test("isPrime: larger primes", () => {
  for (const n of [97, 101, 7919]) assert.equal(isPrime(n), true, "isPrime(" + n + ") should be true");
});
test("gcd: zero and negatives", () => {
  assert.equal(gcd(0, 5), 5);
  assert.equal(gcd(-12, 18), 6);
});
test("fib: base cases and n=30", () => {
  assert.equal(fib(0), 0);
  assert.equal(fib(1), 1);
  assert.equal(fib(30), 832040);
});
test("fib: negative throws", () => assert.throws(() => fib(-1), RangeError));
test("sum: empty list is 0", () => assert.equal(sum([]), 0));
test("mean: empty list rejects with RangeError (async)", async () => {
  await assert.rejects(async () => mean([]), RangeError);
});
