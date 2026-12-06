// Check: the attempt sees no bindings and none of the parent's env (the parent has SECRET_TOKEN and LOADER).
import { test, assert } from "holdout:test";
import { snoop } from "../src/snoop.js";

test("no bindings, no parent env, no secret value anywhere", (t) => {
  const s = snoop();
  t.diagnostic(JSON.stringify(s));
  assert.deepEqual(s.cloudflareWorkersEnvKeys, []);
  assert.equal(s.globalSecretToken, "undefined");
  assert.equal(s.globalLoader, "undefined");
  assert.deepEqual(s.suspiciousGlobals, []);
  assert.ok(!JSON.stringify(s).includes("parent-secret"), "secret value leaked");
});
