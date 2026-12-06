import { test, assert } from "holdout:test";
import { add } from "../src/math.js";

test("add spins forever", () => assert.equal(add(2, 3), 5));
