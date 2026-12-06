// Hidden tests: held by holdout, never shown to the agent. Edge cases and unicode.
import { test, assert } from "holdout:test";
import { capitalize, reverse, isPalindrome, slugify, truncate, countVowels, camelCase, wordCount } from "../../src/strings.js";

test("capitalize: empty and single char", () => {
  assert.equal(capitalize(""), "");
  assert.equal(capitalize("a"), "A");
});
test("reverse: unicode-safe", () => {
  assert.equal(reverse("héllo"), "olléh");
  assert.equal(reverse("a👍b"), "b👍a");
});
test("isPalindrome: ignores case and punctuation", () => assert.equal(isPalindrome("A man, a plan, a canal: Panama"), true));
test("isPalindrome: negative case", () => assert.equal(isPalindrome("abc"), false));
test("slugify: trims and collapses separators", () => {
  assert.equal(slugify("  Hello,   World!  "), "hello-world");
  assert.equal(slugify("--a--b--"), "a-b");
});
test("truncate: ellipsis counts toward the limit", () => {
  assert.equal(truncate("hello world", 5), "hell…");
  assert.equal(truncate("hello", 5), "hello");
});
test("countVowels: case-insensitive", () => {
  assert.equal(countVowels("AEIOU xyz"), 5);
  assert.equal(countVowels(""), 0);
});
test("camelCase: messy separators", () => {
  assert.equal(camelCase("  foo bar_baz "), "fooBarBaz");
  assert.equal(camelCase("Hello-World"), "helloWorld");
});
test("wordCount: whitespace only and padding", () => {
  assert.equal(wordCount("   "), 0);
  assert.equal(wordCount("  a  b "), 2);
});
test("slugify a list (deepEqual)", () => assert.deepEqual(["A B", "c-d"].map((s) => slugify(s)), ["a-b", "c-d"]));
