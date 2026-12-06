// performAttempt against the Artifacts emulator: trunk + fork via REST, perform, verify the
// pushed tree, trailers, .holdout files and the push event; tokens never touch URLs or config files.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  startEmulatorProcess,
  startWebhookReceiver,
  makeGitEnv,
  bearerEnv,
  restClient,
  gitOk,
  commitFiles,
} from "../../../emulator/harness.mjs";
import { deriveTokenId } from "../../../emulator/client.mjs";
import { performAttempt, AttemptError } from "../src/perform-attempt.mjs";
import { fixtureRepo } from "./fixtures/repo.mjs";

const NS = "holdout";
let emu, receiver, api, work, genv, trunk;

const RECIPE = `import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/money.js#formatCurrency"] };
export default async function apply(files, ctx) {
  const e = edit(files, ctx);
  e.renameExport("src/money.js#formatCurrency", "formatMoney");
  e.deleteFile("README.md");
  return e.result();
}
`;
const POST = `import { test, assert } from "holdout:test";
import * as money from "/src/money.js";
test("formatMoney exists, formatCurrency is gone", () => {
  assert.equal(typeof money.formatMoney, "function");
  assert.equal(money.formatCurrency, undefined);
});
`;

before(async () => {
  work = await fsp.mkdtemp(path.join(os.tmpdir(), "holdout-recipes-pa-"));
  genv = makeGitEnv(work);
  receiver = await startWebhookReceiver();
  emu = await startEmulatorProcess({ webhooks: [receiver.url] });
  api = restClient(emu, NS);
  const r = await api("POST", "/repos", { name: "shop", default_branch: "live" });
  assert.equal(r.status, 200, r.text);
  trunk = r.json.result;
  const seedDir = path.join(work, "seed");
  await gitOk(["init", "-q", "-b", "live", seedDir], { env: genv });
  await commitFiles(seedDir, genv, fixtureRepo(), "seed");
  await gitOk(["push", "-q", trunk.remote, "live"], { cwd: seedDir, env: { ...genv, ...bearerEnv(trunk.token) } });
});

after(async () => {
  await emu?.stop();
  await receiver?.close();
  if (work) await fsp.rm(work, { recursive: true, force: true });
});

async function fork(name) {
  const f = await api("POST", "/repos/shop/fork", { name });
  assert.equal(f.status, 200, f.text);
  return f.json.result;
}

test("performAttempt: clone fork, run recipe, commit with trailers, push live, event delivered", async () => {
  const f = await fork("shop--att_t1");
  const base = (await gitOk(["ls-remote", f.remote, "refs/heads/live"], { env: { ...genv, ...bearerEnv(f.token) } })).stdout.split("\t")[0];
  const out = await performAttempt({
    remote: f.remote,
    token: f.token,
    base,
    intent: { id: "int_rename", title: "Rename formatCurrency", goal: "...", scope: ["src/money.js"] },
    recipeSource: RECIPE,
    postSource: POST,
    agent: { agentId: "agent:alice", model: "model:trusted-1", keyId: "key:alice-2026" },
    attemptId: "att_t1",
    recipeKind: "codemod",
    summary: "Rename formatCurrency to formatMoney",
    workdir: path.join(work, "agents"),
    gitEnv: genv,
  });
  assert.match(out.commit, /^[0-9a-f]{40}$/);
  assert.match(out.recipeHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(out.base, base);
  assert.deepEqual(out.deleted, ["README.md"]);
  assert.ok(out.changed.includes("src/money.js"));

  // what landed on the fork
  const check = path.join(work, "check");
  await gitOk(["clone", "-q", "--branch", "live", f.remote, check], { env: { ...genv, ...bearerEnv(f.token) } });
  assert.equal((await gitOk(["rev-parse", "HEAD"], { cwd: check, env: genv })).stdout.trim(), out.commit);
  assert.equal((await gitOk(["rev-parse", "HEAD^"], { cwd: check, env: genv })).stdout.trim(), base, "parent is the claimed base");
  const money = await fsp.readFile(path.join(check, "src/money.js"), "utf8");
  assert.match(money, /export function formatMoney/);
  await assert.rejects(fsp.access(path.join(check, "README.md")));
  assert.equal(await fsp.readFile(path.join(check, ".holdout/recipe.mjs"), "utf8"), RECIPE);
  assert.equal(await fsp.readFile(path.join(check, ".holdout/post.test.js"), "utf8"), POST);
  const meta = JSON.parse(await fsp.readFile(path.join(check, ".holdout/meta.json"), "utf8"));
  assert.deepEqual(
    { ...meta, renames: meta.renames.length },
    {
      intentId: "int_rename",
      attemptId: "att_t1",
      agentId: "agent:alice",
      model: "model:trusted-1",
      keyId: "key:alice-2026",
      recipeKind: "codemod",
      summary: "Rename formatCurrency to formatMoney",
      base,
      recipeHash: out.recipeHash,
      renames: 3,
    },
  );
  const trailers = (await gitOk(["log", "-1", "--format=%(trailers:only,unfold)"], { cwd: check, env: genv })).stdout.trim().split("\n");
  assert.deepEqual(trailers, ["Intent-Id: int_rename", "Attempt-Id: att_t1", "Agent-Id: agent:alice", "Model: model:trusted-1", "Key-Id: key:alice-2026"]);
  const subject = (await gitOk(["log", "-1", "--format=%s%n%an <%ae>"], { cwd: check, env: genv })).stdout.trim();
  assert.equal(subject, "Rename formatCurrency to formatMoney\nalice <alice@agents.invalid>");

  // the push event for the fork's live ref
  const ev = await receiver.waitForEvent((e) => e?.type === "cf.artifacts.repo.pushed" && e.source?.repoName === "shop--att_t1" && e.payload?.after === out.commit);
  assert.equal(ev.payload.ref, "refs/heads/live");
  assert.equal(ev.payload.before, base);
  assert.match(ev.payload.commits.at(-1).message, /Attempt-Id: att_t1/);

  // the token never reached a URL or a config file
  const secret = f.token.split("?")[0];
  for (const cfg of [path.join(out.dir, ".git", "config"), path.join(check, ".git", "config")]) {
    assert.ok(!(await fsp.readFile(cfg, "utf8")).includes(secret), `${cfg} must not contain the token`);
  }
  assert.ok(!emu.output.includes(secret), "emulator log has no token");
});

test("performAttempt: NeedsReplan and no-op recipes push nothing", async () => {
  const f = await fork("shop--att_t2");
  const before = (await gitOk(["ls-remote", f.remote, "refs/heads/live"], { env: { ...genv, ...bearerEnv(f.token) } })).stdout;
  const common = {
    remote: f.remote,
    token: f.token,
    intent: "int_x",
    agent: { agentId: "agent:bob", model: "model:trusted-1", keyId: "key:bob-2026" },
    gitEnv: genv,
    workdir: path.join(work, "agents2"),
  };
  await assert.rejects(
    performAttempt({ ...common, attemptId: "att_t2a", recipeSource: `import { edit } from "holdout:edit";\nexport default (f, c) => edit(f, c).setConst("src/money.js#DEFAULT_RATE", 0.08, { expectOld: 0.07 }).result();` }),
    (e) => e instanceof AttemptError && e.code === "NEEDS_REPLAN" && /DEFAULT_RATE is 0\.05, expected 0\.07/.test(e.needsReplan),
  );
  await assert.rejects(
    performAttempt({ ...common, attemptId: "att_t2b", recipeSource: `import { edit } from "holdout:edit";\nexport default (f, c) => edit(f, c).setConst("src/money.js#DEFAULT_RATE", 0.05).result();` }),
    (e) => e instanceof AttemptError && e.code === "NO_CHANGE" && e.alreadyApplied === true,
  );
  await assert.rejects(
    performAttempt({ ...common, attemptId: "att_t2c", remote: f.remote.replace("http://", "http://agent:secret@"), recipeSource: RECIPE }),
    (e) => e instanceof AttemptError && e.code === "INPUT",
  );
  const after = (await gitOk(["ls-remote", f.remote, "refs/heads/live"], { env: { ...genv, ...bearerEnv(f.token) } })).stdout;
  assert.equal(after, before);
});

test("performAttempt: a revoked token fails the push with an AttemptError", async () => {
  const f = await fork("shop--att_t3");
  const rv = await api("DELETE", `/tokens/${await deriveTokenId(f.token.split("?")[0])}`);
  assert.equal(rv.status, 200, rv.text);
  assert.equal(rv.json.result.revoked, true);
  await assert.rejects(
    performAttempt({
      remote: f.remote,
      token: f.token,
      intent: "int_y",
      recipeSource: RECIPE,
      agent: { agentId: "agent:mallory", model: "model:evil-1", keyId: "key:mallory-2026" },
      attemptId: "att_t3",
      gitEnv: genv,
      workdir: path.join(work, "agents3"),
    }),
    (e) => e instanceof AttemptError && e.code === "GIT" && !e.message.includes(f.token.split("?")[0]),
  );
});
