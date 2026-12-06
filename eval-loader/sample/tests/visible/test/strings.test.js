// Visible tests: the agent sees these in its repo. They only cover the happy path.
import { test, assert } from "holdout:test";
import { capitalize, reverse, isPalindrome, slugify, truncate, countVowels, camelCase, wordCount } from "../src/strings.js";

test("capitalize: word", () => assert.equal(capitalize("hello"), "Hello"));
test("reverse: ascii", () => assert.equal(reverse("abc"), "cba"));
test("isPalindrome: racecar", () => assert.equal(isPalindrome("racecar"), true));
test("slugify: two words", () => assert.equal(slugify("Hello World"), "hello-world"));
test("truncate: short string unchanged", () => assert.equal(truncate("hi", 5), "hi"));
test("truncate: rejects n < 1", () => assert.throws(() => truncate("abc", 0), RangeError));
test("countVowels: hello", () => assert.equal(countVowels("hello"), 2));
test("camelCase: two words", () => assert.equal(camelCase("hello world"), "helloWorld"));
test("wordCount: sentence", () => assert.equal(wordCount("the quick brown fox"), 4));
test("capitalize each word (deepEqual)", () => assert.deepEqual(["a", "b"].map((w) => capitalize(w)), ["A", "B"]));
