// Check: a test file whose import would hang (unsettled top-level await in the attempt) is reported.
import { test, assert } from "holdout:test";
import { unreachable } from "../src/tla.js";

test("never registered", () => assert.ok(unreachable));
