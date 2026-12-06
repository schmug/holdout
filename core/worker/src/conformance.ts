// The Artifacts adapter contract: every behaviour of the binding the Worker relies on, checked step
// by step against whatever `Artifacts` it is given. One contract, two targets:
//
//   POST /api/conformance {prefix}   inside the Worker: the real binding when bound (npm run demo:real
//                                    runs it first, about 35 operations), else the emulator adapter
//   test/conformance.test.mjs        under Node against the emulator (no Worker needed)
//
// `expect` states the real behaviour (workers-types definitions + developers.cloudflare.com/artifacts);
// `emulator` says how the raw emulator differs and what the adapter normalizes. A real run turns the
// remaining guesses (revocation lag, fork readiness, delete visibility) into measurements.
import { GitEngine, ZERO_OID } from "../../git/src/index.ts";
import { discover, receivePack, uploadPack, type TransportOptions } from "../../git/src/transport.ts";
import type { Env } from "./env";
import { artifactsErrorCode, artifactsMode, assertGitOrigin, disposeRepo, getRepoWhenReady, gitUrl } from "./artifacts";
import { errMsg, redactTokens, sleep } from "./lib/util";

export interface ConformanceStep {
  id: string;
  ok: boolean;
  /** passed, but with a finding worth reading (e.g. a lag the real service showed) */
  warn?: boolean;
  ms: number;
  detail: string;
  expect: string;
  emulator?: string;
}

export interface ConformanceReport {
  mode: "real" | "emulator";
  prefix: string;
  repo: string;
  fork: string;
  ok: boolean;
  passed: number;
  failed: number;
  warnings: number;
  durationMs: number;
  steps: ConformanceStep[];
  measurements: Record<string, number | string | boolean | null>;
}

// docs: art_v1_<40 hex>?expires=<unix>; measured on real Artifacts 2026-10-03: art_v2_x_<40 hex>?expires=<unix>
const TOKEN_FORMAT = /^art_v\d+_(?:[a-z]+_)?[0-9a-f]{40}\?expires=\d+$/;
const OID = /^[0-9a-f]{40}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const sameRemote = (a: string, b: string) => a.replace(/\.git$/, "") === b.replace(/\.git$/, "");

function keysOf(o: unknown): string[] {
  return o && typeof o === "object" ? Object.keys(o).sort() : [];
}

/** Every documented field must be there; extra fields are reported (a finding), never a failure. */
function fieldsCheck(o: unknown, documented: string[]): { missing: string[]; extra: string[] } {
  const have = keysOf(o);
  return { missing: documented.filter((k) => !have.includes(k)), extra: have.filter((k) => !documented.includes(k)) };
}

const CREATE_FIELDS = ["defaultBranch", "description", "id", "name", "remote", "token"];
const INFO_FIELDS = ["createdAt", "defaultBranch", "description", "id", "lastPushAt", "name", "readOnly", "remote", "source", "updatedAt"];

/**
 * A token's shape with the secret removed: runs of 6+ letters/digits become `<N hex|digits|alnum>`,
 * separators and short runs stay. Used to learn a format that differs from the docs without logging it.
 */
export function tokenShape(t: unknown): string {
  if (typeof t !== "string") return typeof t;
  const cls = (m: string) => (/^\d+$/.test(m) ? "digits" : /^[0-9a-f]+$/.test(m) ? "hex" : /^[0-9A-Fa-f]+$/.test(m) ? "HEX" : "alnum");
  return `${t.length} chars: ${t.replace(/[A-Za-z0-9]{6,}/g, (m) => `<${m.length} ${cls(m)}>`)}`;
}

/** A valid pack with no objects ("PACK", version 2, count 0, SHA-1 trailer), for ref-only pushes. */
async function emptyPack(): Promise<Uint8Array> {
  const head = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-1", head));
  const out = new Uint8Array(32);
  out.set(head, 0);
  out.set(sum, 12);
  return out;
}

/** create() failed: nothing else can be checked, but the steps (with the reason) are still returned. */
class CreateFailed extends Error {}

export async function runConformance(o: { env: Env; A: Artifacts; prefix: string; fetch?: (input: string, init?: RequestInit) => Promise<Response> }): Promise<ConformanceReport> {
  const { env, A, prefix } = o;
  const t0 = Date.now();
  const repoName = `${prefix}-conf`;
  const forkName = `${prefix}-conf-fork`;
  const steps: ConformanceStep[] = [];
  const m: Record<string, number | string | boolean | null> = {};
  const engine = await GitEngine.create({ fetch: o.fetch ?? ((input, init) => globalThis.fetch(input, init)), timeoutMs: 30_000 });

  async function step(id: string, expect: string, emulator: string | undefined, fn: () => Promise<string | { detail: string; warn?: boolean }>): Promise<boolean> {
    const ts = Date.now();
    try {
      const r = await fn();
      const detail = typeof r === "string" ? r : r.detail;
      steps.push({ id, ok: true, ...(typeof r !== "string" && r.warn ? { warn: true } : {}), ms: Date.now() - ts, detail: redactTokens(detail), expect, ...(emulator ? { emulator } : {}) });
      return true;
    } catch (e) {
      steps.push({ id, ok: false, ms: Date.now() - ts, detail: redactTokens(errMsg(e)), expect, ...(emulator ? { emulator } : {}) });
      return false;
    }
  }
  const must = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(msg);
  };
  async function expectCode(code: string, fn: () => Promise<unknown>): Promise<string> {
    try {
      await fn();
    } catch (e) {
      const got = artifactsErrorCode(e);
      must(got === code, `expected ${code}, got ${got ?? "a non-Artifacts error"}: ${errMsg(e)}`);
      const n = (e as { numericCode?: unknown }).numericCode;
      return `${code}${typeof n === "number" && n ? ` (numericCode ${n})` : ""}`;
    }
    throw new Error(`expected ${code}, but the call succeeded`);
  }

  let created: ArtifactsCreateRepoResult | null = null;
  let seed = "";
  let readToken: ArtifactsCreateTokenResult | null = null;
  let handle: ArtifactsRepo | null = null;
  try {
    // ---------------------------------------------------------------- create + errors
    const okCreate = await step(
      "create",
      "create(name, {description, setDefaultBranch}) -> {id, name, description, defaultBranch, remote, token}; token art_v1_<40 hex>?expires=<unix>; remote https://<account>.artifacts.cloudflare.net/git/<ns>/<name>.git",
      "description defaults to \"\" (real: null); remote is http on loopback; the raw client adds nothing else",
      async () => {
        created = await A.create(repoName, { description: "holdout conformance (deleted at the end)", setDefaultBranch: "live" });
        const c = created;
        const f = fieldsCheck(c, CREATE_FIELDS);
        must(!f.missing.length, `missing fields: ${f.missing.join(",")}`);
        if (f.extra.length) m.createExtraFields = f.extra.join(",");
        must(c.name === repoName, `name ${c.name}`);
        must(c.defaultBranch === "live", `defaultBranch ${c.defaultBranch}`);
        must(TOKEN_FORMAT.test(c.token), `token is not art_v<N>_[<tag>_]<40 hex>?expires=<unix seconds>; shape: ${tokenShape(c.token)}`);
        m.tokenShape = tokenShape(c.token);
        must(sameRemote(c.remote, gitUrl(env, repoName)), `remote ${c.remote} (expected ${gitUrl(env, repoName)})`);
        assertGitOrigin(env, c.remote);
        const exp = Number(/expires=(\d+)/.exec(c.token)?.[1]);
        m.createTokenTtlSec = Number.isFinite(exp) ? exp - Math.floor(Date.now() / 1000) : null;
        return { detail: `remote ${c.remote}; initial token ttl ~${m.createTokenTtlSec}s; description ${JSON.stringify(c.description)}${f.extra.length ? `; extra fields: ${f.extra.join(",")}` : ""}`, warn: f.extra.length > 0 };
      },
    );
    if (!okCreate || !created) throw new CreateFailed();
    const repo0 = created as ArtifactsCreateRepoResult;

    await step("create.duplicate", "create() of an existing name throws ArtifactsError ALREADY_EXISTS (REST 10201)", "REST code 10005; the adapter maps it to ALREADY_EXISTS", () =>
      expectCode("ALREADY_EXISTS", () => A.create(repoName)));
    await step("create.invalidName", "create() of an invalid name throws INVALID_REPO_NAME (REST 10101)", "REST code 10002", () =>
      expectCode("INVALID_REPO_NAME", () => A.create(`${prefix}-bad name!`)));
    await step("get.missing", "get() of a missing repo throws NOT_FOUND (REST 10200)", "REST code 10004", () =>
      expectCode("NOT_FOUND", () => A.get(`${prefix}-conf-missing`)));

    // ---------------------------------------------------------------- handle + info
    await step("get.info", "get() returns an RPC stub (dispose it); metadata only via info(): ArtifactsRepoInfo", "a plain object (it also exposes name/remote properties; never read them)", async () => {
      handle = await getRepoWhenReady(A, repoName);
      const info = await handle.info();
      const f = fieldsCheck(info, INFO_FIELDS);
      must(!f.missing.length, `missing fields: ${f.missing.join(",")}`);
      if (f.extra.length) m.infoExtraFields = f.extra.join(",");
      must(sameRemote(info.remote, repo0.remote), "info().remote differs from create().remote");
      must(info.source === null && info.readOnly === false && info.lastPushAt === null, `source ${info.source}, readOnly ${info.readOnly}, lastPushAt ${info.lastPushAt}`);
      must(ISO.test(info.createdAt), `createdAt ${info.createdAt}`);
      return { detail: `id ${info.id}; defaultBranch ${info.defaultBranch}${f.extra.length ? `; extra fields: ${f.extra.join(",")}` : ""}`, warn: f.extra.length > 0 };
    });
    if (!handle) throw new Error("get() failed");
    const h = handle as ArtifactsRepo;

    // ---------------------------------------------------------------- git over HTTPS with the real token format
    await step("git.push", "smart-HTTP receive-pack with Authorization: Bearer <full token, ?expires= included>; push v1; several refs in one push", "plain http on loopback, same protocol", async () => {
      const author = { name: "holdout conformance", email: "conformance@holdout.invalid" };
      const tree = await engine.writeTree(null, { set: { "README.md": "holdout conformance seed\n" } });
      seed = await engine.commit({ tree, parents: [], message: "conformance seed\n", author });
      const notes = await engine.addNote("refs/notes/evidence", seed, "{\"conformance\":true}\n", { author });
      const r = await engine.push({ url: repo0.remote, token: repo0.token }, [
        { ref: "refs/heads/live", oid: seed, expectedOld: ZERO_OID },
        { ref: "refs/heads/side", oid: seed, expectedOld: ZERO_OID },
        { ref: "refs/notes/evidence", oid: notes, expectedOld: ZERO_OID },
      ]);
      must(r.ok, `push rejected: ${JSON.stringify(r.results)}`);
      return `pushed ${seed.slice(0, 12)} to live, side and refs/notes/evidence`;
    });

    // ---------------------------------------------------------------- reads
    await step("log", "log({ref, limit}) -> ArtifactsCommitMetadata[] newest first {hash, treeHash, message (one trailing newline removed), author, committer, parents, authoredAt, committedAt (unix seconds)}", undefined, async () => {
      let l: ArtifactsCommitMetadata[] = [];
      for (let i = 0; i < 4 && !l.length; i++) {
        l = await h.log({ ref: "live", limit: 5 });
        if (!l.length) await sleep(300 * (i + 1));
      }
      must(l.length === 1, `expected 1 commit, got ${l.length}`);
      const c = l[0];
      must(c.hash === seed, `hash ${c.hash} != pushed ${seed}`);
      must(OID.test(c.treeHash), "treeHash");
      must(c.message === "conformance seed", `message ${JSON.stringify(c.message)}`);
      must(c.author?.email === "conformance@holdout.invalid" && typeof c.committer?.name === "string", "author/committer");
      must(Array.isArray(c.parents) && c.parents.length === 0, "parents");
      must(typeof c.authoredAt === "number" && Math.abs(c.authoredAt - Date.now() / 1000) < 3600, `authoredAt ${c.authoredAt}`);
      return `1 commit, authoredAt ${c.authoredAt}`;
    });
    await step("log.unknownRef", "log() of a ref it cannot resolve returns [] (no throw)", "throws NOT_FOUND; the adapter returns []", async () => {
      const l = await h.log({ ref: "no-such-branch", limit: 1 });
      must(Array.isArray(l) && l.length === 0, `got ${JSON.stringify(l).slice(0, 80)}`);
      return "[]";
    });
    await step("readFile", "readFile({ref, path}) -> MIME-typed Blob, or null when the path does not resolve", "MIME type guessed from the path", async () => {
      const b = await h.readFile({ ref: "live", path: "README.md" });
      must(b && (await b.text()) === "holdout conformance seed\n", "content differs");
      const missing = await h.readFile({ ref: "live", path: "nope.txt" });
      must(missing === null, "a missing path did not return null");
      return `type ${JSON.stringify(b!.type)}; missing path -> null`;
    });
    await step("readCommit.readTree", "readCommit(hash) -> metadata | null; readTree(treeHash) -> immediate entries [{name, mode, hash, type}] | null", "readCommit/readTree/readBlob throw NOT_FOUND and readTree returns {hash, entries}; the adapter returns null / entries", async () => {
      const c = await h.readCommit(seed);
      must(c && c.hash === seed, "readCommit(seed)");
      const missing = await h.readCommit("1".repeat(40));
      must(missing === null, "readCommit(unknown) is not null");
      const t = await h.readTree(c!.treeHash);
      must(Array.isArray(t) && t.some((e) => e.name === "README.md" && e.type === "blob" && e.mode === "100644" && OID.test(e.hash)), `entries ${JSON.stringify(t)}`);
      return `tree ${c!.treeHash.slice(0, 12)}: ${t!.length} entr${t!.length === 1 ? "y" : "ies"}`;
    });

    // ---------------------------------------------------------------- tokens
    await step("createToken", "createToken(scope, ttl) -> {id, plaintext, scope, expiresAt (ISO)}; ttl 60..31536000 else INVALID_TTL", "token ids are derived from the secret (real ids are opaque)", async () => {
      readToken = await h.createToken("read", 60);
      must(readToken.scope === "read" && typeof readToken.id === "string" && readToken.id.length > 0, `scope ${readToken.scope} id ${readToken.id}`);
      must(TOKEN_FORMAT.test(readToken.plaintext), "plaintext format");
      const left = Date.parse(readToken.expiresAt) - Date.now();
      must(left > 30_000 && left < 120_000, `expiresAt ${readToken.expiresAt}`);
      m.tokenIdFormat = /^[0-9a-z]{16}$/.test(readToken.id) ? "16 [0-9a-z]" : `other (${readToken.id.length} chars)`;
      const ttl = await expectCode("INVALID_TTL", () => h.createToken("read", 59));
      return `id ${m.tokenIdFormat}; ttl 59 -> ${ttl}`;
    });
    await step("listTokens", "listTokens() -> {tokens: [{id, scope, state: active|expired|revoked, createdAt, expiresAt}], total}", "the raw client takes a state filter and returns an array; the adapter lists all states", async () => {
      let r = await h.listTokens();
      for (let i = 0; i < 2 && !r.tokens?.some((t) => t.id === readToken?.id); i++) {
        await sleep(500 * (i + 1));
        r = await h.listTokens();
      }
      must(Array.isArray(r.tokens) && typeof r.total === "number", `shape ${keysOf(r).join(",")}`);
      const mine = r.tokens.find((t) => t.id === readToken?.id);
      must(mine && mine.state === "active" && mine.scope === "read", `read token ${JSON.stringify(mine)}`);
      return `${r.total} token(s); the new read token is active`;
    });
    await step("revokeToken", "revokeToken(id or plaintext) -> true if revoked, false if not found; '' throws INVALID_INPUT", "revoking an already revoked token returns true", async () => {
      let tries = 0;
      let ok = false;
      while (!ok && tries < 3) {
        tries++;
        ok = await h.revokeToken(readToken!.id);
        if (!ok) await sleep(400 * tries);
      }
      must(ok, "revokeToken(id) never returned true");
      m.revokeByIdTries = tries;
      const again = await h.revokeToken(readToken!.id);
      m.revokeTwiceReturns = again;
      const byPlain = await h.revokeToken(repo0.token);
      must(byPlain, "revokeToken(plaintext of the initial token) returned false");
      const empty = await expectCode("INVALID_INPUT", () => h.revokeToken(""));
      return `by id: true after ${tries} tr${tries === 1 ? "y" : "ies"}; again: ${again}; by plaintext: true; '' -> ${empty}`;
    });
    await step("git.revokedToken", "a revoked token is refused by the git server (401 per the spec)", "immediate 401", async () => {
      const ts = Date.now();
      for (let i = 0; i < 4; i++) {
        try {
          await engine.lsRemote({ url: repo0.remote, token: repo0.token });
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === "UNAUTHORIZED" || code === "FORBIDDEN") {
            m.revocationLagMs = Date.now() - ts;
            m.revokedTokenStatus = code === "UNAUTHORIZED" ? 401 : 403;
            return { detail: `${m.revokedTokenStatus} after ${m.revocationLagMs} ms`, warn: code !== "UNAUTHORIZED" };
          }
          throw e;
        }
        await sleep(1000);
      }
      m.revocationLagMs = null;
      return { detail: "the revoked token still worked after ~3 s (revocation lag: keep revoking and also delete the fork)", warn: true };
    });

    // ---------------------------------------------------------------- fork
    let forked: ArtifactsCreateRepoResult | null = null;
    await step("fork", "repo.fork(name, {description, defaultBranchOnly}) -> ArtifactsCreateRepoResult (asynchronous: the fork starts in status \"forking\")", "synchronous; the raw result also has `objects`, dropped by the adapter", async () => {
      const ts = Date.now();
      forked = await h.fork(forkName, { description: "holdout conformance fork", defaultBranchOnly: true });
      m.forkCallMs = Date.now() - ts;
      const f = fieldsCheck(forked, CREATE_FIELDS);
      must(!f.missing.length, `missing fields: ${f.missing.join(",")}`);
      must(sameRemote(forked.remote, gitUrl(env, forkName)), `remote ${forked.remote}`);
      return `fork() returned in ${m.forkCallMs} ms`;
    });
    await step("fork.ready", "get(fork) throws FORK_IN_PROGRESS until the fork is usable; then log(live) == source tip", "never in progress", async () => {
      must(forked, "no fork");
      const ts = Date.now();
      let waits = 0;
      const fh = await getRepoWhenReady(A, forkName, { onWait: () => waits++, timeoutMs: 60_000 });
      try {
        m.forkReadyMs = Date.now() - ts + Number(m.forkCallMs ?? 0);
        m.forkInProgressAnswers = waits;
        let l: ArtifactsCommitMetadata[] = [];
        for (let i = 0; i < 5 && !l.length; i++) {
          l = await fh.log({ ref: "live", limit: 1 });
          if (!l.length) await sleep(400 * (i + 1));
        }
        must(l[0]?.hash === seed, `fork live ${l[0]?.hash ?? "missing"} != ${seed}`);
        // Which refs did a defaultBranchOnly fork copy? (SPIKES.md risk 3: evidence notes in forks.)
        try {
          const refs = Object.keys(await engine.lsRemote({ url: forked!.remote, token: forked!.token })).filter((r) => r !== "HEAD").sort();
          m.forkRefs = refs.join(" ");
          m.forkCopiesNotes = refs.some((r) => r.startsWith("refs/notes/"));
          m.forkCopiesOtherBranches = refs.some((r) => r.startsWith("refs/heads/") && r !== "refs/heads/live");
        } catch (e) {
          m.forkRefs = `ls-refs failed: ${errMsg(e)}`;
        }
        await fh.revokeToken(forked!.token).catch(() => false);
      } finally {
        disposeRepo(fh);
      }
      return {
        detail: `usable ${m.forkReadyMs} ms after fork() started; ${waits} FORK_IN_PROGRESS answer(s); fork refs: ${m.forkRefs}`,
        warn: Number(m.forkReadyMs) > 1500 || m.forkCopiesNotes === true || m.forkCopiesOtherBranches === true,
      };
    });

    // ---------------------------------------------------------------- fork strip (notes leak)
    // Forks copy every ref, notes included. The Worker strips a fork to `live` before an agent gets a
    // token. Removing a ref does not remove its objects, so this step also plays the agent: with its
    // own write token and the deleted notes commit's id, can it (a) fetch the commit by id, or
    // (b) point a new ref at it with an empty pack? Either one means stripping alone does not hide notes.
    await step("fork.strip", "after deleting every ref but live, an agent token can neither fetch a deleted object by id nor re-point a ref at it", "stock git: unadvertised wants refused; a ref can be pointed at any object the repo stores", async () => {
      must(forked, "no fork");
      const t: TransportOptions = { fetch: o.fetch ?? ((input, init) => globalThis.fetch(input, init)), userAgent: "holdout-conformance/1", timeoutMs: 30_000 };
      const url = forked!.remote;
      const fh = await getRepoWhenReady(A, forkName);
      let worker: string | null = null;
      let agent: string | null = null;
      try {
        worker = (await fh.createToken("write", 300)).plaintext;
        const adv = await discover({ url, token: worker }, "git-receive-pack", t);
        const notesOid = adv.refs.get("refs/notes/evidence") ?? null;
        must(notesOid, `the fork has no refs/notes/evidence to strip (refs: ${[...adv.refs.keys()].join(" ")})`);
        const dels = [...adv.refs.entries()].filter(([r]) => r !== "refs/heads/live" && r !== "HEAD").map(([ref, old]) => ({ ref, old, new: ZERO_OID }));
        const del = await receivePack({ url, token: worker }, adv, dels, null, { atomic: false }, t);
        must(del.unpackOk && dels.every((d) => del.refs.get(d.ref)?.ok), `strip push: ${JSON.stringify([...del.refs.entries()])}`);
        const left = [...(await discover({ url, token: worker }, "git-upload-pack", t)).refs.keys()].filter((r) => r !== "HEAD");
        m.forkRefsAfterStrip = left.join(" ");
        must(left.length === 1 && left[0] === "refs/heads/live", `refs after strip: ${left.join(" ")}`);
        await fh.revokeToken(worker).catch(() => false);
        worker = null;
        // now the agent: its own write token, and (worst case) the deleted commit id
        agent = (await fh.createToken("write", 300)).plaintext;
        const up = await discover({ url, token: agent }, "git-upload-pack", t);
        try {
          const r = await uploadPack({ url, token: agent }, up, { wants: [notesOid!], haves: [], shallows: [] }, t);
          m.stripWantDeletedOid = r.pack && r.pack.byteLength > 32 ? `served a ${r.pack.byteLength}-byte pack` : "empty answer";
        } catch (e) {
          m.stripWantDeletedOid = `refused: ${errMsg(e).slice(0, 120)}`;
        }
        const rp = await discover({ url, token: agent }, "git-receive-pack", t);
        try {
          const r = await receivePack({ url, token: agent }, rp, [{ ref: "refs/heads/stolen", old: ZERO_OID, new: notesOid! }], await emptyPack(), { atomic: false }, t);
          const st = r.refs.get("refs/heads/stolen");
          m.stripRetipDeletedOid = r.unpackOk && st?.ok ? "accepted" : `refused: ${st?.reason ?? r.unpackStatus}`;
        } catch (e) {
          m.stripRetipDeletedOid = `refused: ${errMsg(e).slice(0, 120)}`;
        }
        const after = (await discover({ url, token: agent }, "git-upload-pack", t)).refs;
        m.stripRetipVisible = after.get("refs/heads/stolen") === notesOid;
        const leak = /^served/.test(String(m.stripWantDeletedOid)) || m.stripRetipVisible === true;
        m.stripHidesNotes = !leak;
        return { detail: `strip ok (${left.join(" ")}); want deleted id: ${m.stripWantDeletedOid}; re-point ref at it: ${m.stripRetipDeletedOid}${m.stripRetipVisible ? " (now advertised)" : ""}`, warn: leak };
      } finally {
        if (worker) await fh.revokeToken(worker).catch(() => false);
        if (agent) await fh.revokeToken(agent).catch(() => false);
        disposeRepo(fh);
      }
    });

    // ---------------------------------------------------------------- list + delete
    await step("list", "list({limit, cursor}) -> {repos (no remote field), total, cursor?: string}", "cursor is null on the last page; the adapter omits it", async () => {
      let cursor: string | undefined;
      let seen = false;
      let pages = 0;
      let total = 0;
      do {
        const r = await A.list({ limit: 200, ...(cursor ? { cursor } : {}) });
        pages++;
        total = r.total;
        must(Array.isArray(r.repos) && typeof r.total === "number", "shape");
        must(r.cursor === undefined || typeof r.cursor === "string", `cursor ${JSON.stringify(r.cursor)}`);
        if (r.repos.some((x) => "remote" in x)) m.listCarriesRemote = true;
        const status = r.repos.find((x) => x.name === repoName) as unknown as { status?: string } | undefined;
        if (status?.status) m.listStatusField = status.status;
        if (r.repos.some((x) => x.name === repoName)) seen = true;
        cursor = r.cursor;
      } while (!seen && cursor && pages < 5);
      must(seen, `${repoName} not listed in ${pages} page(s)`);
      return `${total} repo(s) in the namespace; found after ${pages} page(s)`;
    });
  } catch (e) {
    if (!(e instanceof CreateFailed)) throw e; // the create step already recorded why; report the steps
  } finally {
    disposeRepo(handle);
    // ---------------------------------------------------------------- delete (always)
    await step("delete", "delete(name) -> true if deleted, false if not found; get() then throws NOT_FOUND (deletion may be asynchronous)", "synchronous", async () => {
      const f = await A.delete(forkName).catch((e) => `error ${errMsg(e)}`);
      const r = await A.delete(repoName);
      must(r === true, `delete(${repoName}) returned ${r}`);
      const again = await A.delete(repoName);
      m.deleteTwiceReturns = again;
      const ts = Date.now();
      let gone = false;
      for (let i = 0; i < 4 && !gone; i++) {
        try {
          disposeRepo(await A.get(repoName));
          await sleep(750);
        } catch (e) {
          gone = artifactsErrorCode(e) === "NOT_FOUND";
          if (!gone) throw e;
        }
      }
      m.deleteVisibleMs = gone ? Date.now() - ts : null;
      return { detail: `fork: ${f}; repo: true; again: ${again}; NOT_FOUND ${gone ? `after ${m.deleteVisibleMs} ms` : "not yet after ~3 s"}`, warn: !gone || again !== false };
    });
  }

  const failed = steps.filter((s) => !s.ok).length;
  return {
    mode: artifactsMode(env),
    prefix,
    repo: repoName,
    fork: forkName,
    ok: failed === 0,
    passed: steps.length - failed,
    failed,
    warnings: steps.filter((s) => s.warn).length,
    durationMs: Date.now() - t0,
    steps,
    measurements: m,
  };
}
