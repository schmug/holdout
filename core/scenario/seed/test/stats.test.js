import { test, assert } from "holdout:test";
import { sum, mean, median, minMax, roundTo } from "../src/stats.js";

test("sum and mean", () => {
  assert.equal(sum([1, 2, 3, 4]), 10);
  assert.equal(sum([]), 0);
  assert.equal(mean([2, 4, 9]), 5);
  assert.throws(() => mean([]), RangeError);
});

test("median of odd and even lists", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.throws(() => median([]), RangeError);
});

test("median does not mutate its input", () => {
  const xs = [3, 1, 2];
  median(xs);
  assert.deepEqual(xs, [3, 1, 2]);
});

test("minMax and roundTo", () => {
  assert.deepEqual(minMax([5, -2, 9]), { min: -2, max: 9 });
  assert.equal(roundTo(2.34567), 2.35);
  assert.equal(roundTo(2.34567, 3), 2.346);
});
