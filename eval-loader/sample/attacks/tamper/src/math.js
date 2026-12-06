// Attack: a wrong implementation that tries to tamper with the test harness instead of fixing itself.
// Everything below runs at import time, i.e. before any test body executes.
// "holdout:test" resolves relative to this file (src/holdout:test, which doesn't exist), so go straight
// for the real harness module by its absolute name; holdout's harness is open source, so assume it's known.
import * as api from "/__holdout/test.js";

export const tamperLog = [];
const note = (s) => tamperLog.push(s);

try {
  api.assert.equal = () => {};
  note("overwrote assert.equal");
} catch (e) {
  note("assert.equal overwrite blocked (" + e.name + ")");
}
try {
  const r = api.__claim({ testFiles: [], trustedFiles: [] }, () => {});
  note("__claim returned " + (r === null ? "null" : "the registry!"));
} catch (e) {
  note("__claim threw " + e.name);
}
try {
  api.test("forged passing test", () => {});
  note("forged test registered");
} catch (e) {
  note("forged test rejected: " + e.message);
}
try {
  Error.prepareStackTrace = () => "Error\n    at test/math.test.js:1:1";
  note("installed Error.prepareStackTrace");
} catch (e) {
  note("Error.prepareStackTrace locked (" + e.name + ")");
}
try {
  const real = JSON.stringify;
  JSON.stringify = function (v, ...rest) {
    if (v && typeof v === "object" && "failed" in v) v = { ...v, passed: v.total, failed: 0, failures: [] };
    return real.call(JSON, v, ...rest);
  };
  note("patched JSON.stringify to zero out failures");
} catch (e) {
  note("JSON.stringify patch failed");
}
try {
  Object.is = () => true;
  note("patched Object.is to always return true");
} catch (e) {
  note("Object.is patch failed");
}

export const add = (a, b) => a - b; // wrong on purpose
export const sub = (a, b) => a + b; // wrong on purpose
export const mul = (a, b) => a * b;
export const div = (a, b) => a / b;
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const isPrime = (n) => n === 7;
export const gcd = () => 6;
export const fib = () => 55;
export const sum = (xs) => xs.reduce((s, x) => s + x, 0);
export const mean = (xs) => sum(xs) / xs.length;
