// Visible tests: the agent sees these in its repo. They only cover the happy path.
import { test, assert } from "holdout:test";
import { add, sub, mul, div, clamp, isPrime, gcd, fib, sum, mean } from "../src/math.js";

test("add: small integers", () => assert.equal(add(2, 3), 5));
test("sub: positive result", () => assert.equal(sub(10, 4), 6));
test("mul: small integers", () => assert.equal(mul(3, 4), 12));
test("div: exact quotient", () => assert.equal(div(10, 4), 2.5));
test("clamp: inside and below range", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-1, 0, 10), 0);
});
test("isPrime: 7 is prime, 8 is not", () => {
  assert.equal(isPrime(7), true);
  assert.equal(isPrime(8), false);
});
test("gcd: 12 and 18", () => assert.equal(gcd(12, 18), 6));
test("fib: 10th number", () => assert.equal(fib(10), 55));
test("sum: three numbers", () => assert.equal(sum([1, 2, 3]), 6));
test("mean: async test", async () => {
  await Promise.resolve();
  assert.equal(mean([2, 4, 6]), 4);
});
