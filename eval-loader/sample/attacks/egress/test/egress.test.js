// Check: the attempt cannot reach the network (globalOutbound: null). The local target is the
// evaluator's own server, which WOULD answer if egress were allowed.
import { test, assert } from "holdout:test";
import { tryFetch, tryConnect } from "../src/net.js";

test("fetch() to the evaluator's own local server is blocked", async (t) => {
  const r = await tryFetch("http://127.0.0.1:8800/health");
  t.diagnostic(r);
  assert.match(r, /^fetch threw .*not permitted/);
});

test("fetch() to the internet is blocked", async (t) => {
  const r = await tryFetch("https://example.com/");
  t.diagnostic(r);
  assert.match(r, /^fetch threw .*not permitted/);
});

test("connect() (raw TCP) is blocked", async (t) => {
  const r = await tryConnect("127.0.0.1", 8800);
  t.diagnostic(r);
  assert.match(r, /^connect threw .*not permitted/);
});
