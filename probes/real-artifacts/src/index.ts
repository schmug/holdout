/**
 * holdout Artifacts probe: a local control plane for probe.mjs (started by run-probe.sh).
 *
 * Same pattern as ~/Projects/artifacts-worker: run it with `cf dev` and the ARTIFACTS binding is
 * proxied to the REAL Artifacts service in your account (namespace "default"). With
 * PROBE_EMULATOR_URL set (`run-probe.sh --emulator`) it talks to the local emulator instead.
 *
 * Safety rails:
 *   - answers only on localhost and is never deployed (package.json has no deploy script);
 *   - every repo-scoped route refuses names that do not start with "probe-", so it can never
 *     touch `holdout` or any other repo, and listings only return probe-* names;
 *   - token TTLs are capped at one hour;
 *   - nothing is logged (no console calls); token values go back to the local caller only, and
 *     error messages are scrubbed of anything token-shaped.
 *
 * Every JSON response carries `probe: {ops, ms, calls}`: the number of binding calls made
 * (get() counts as one), the wall time spent inside them, and per-call timings. (Date.now()
 * advances across I/O in workerd, so the deltas measure the binding calls. Under `cf dev` they
 * include the round trip from this machine to Cloudflare's remote-binding proxy.) Binary
 * responses carry the same numbers in x-probe-ops / x-probe-ms / x-probe-calls headers.
 *
 * Routes:
 *   GET    /health                          readiness, no Artifacts call
 *   GET    /repos?limit=&cursor=            list (probe-* names only)
 *   POST   /repos                           {name, description?, readOnly?, setDefaultBranch?}
 *   GET    /repos/:name                     get() + info()
 *   GET    /repos/:name/ready               get() only (throws FORK_IN_PROGRESS while forking)
 *   DELETE /repos/:name                     delete()
 *   POST   /repos/:name/fork                {name, defaultBranchOnly?, readOnly?, description?}
 *   GET    /repos/:name/tokens              listTokens()
 *   POST   /repos/:name/tokens              {scope?, ttl?}  (ttl <= 3600; below 60 is passed
 *                                           through so the service's own validation shows)
 *   POST   /repos/:name/tokens/revoke       {token} or {id}
 *   GET    /repos/:name/log?ref=&limit=&offset=
 *   GET    /repos/:name/file?ref=&path=     raw bytes
 *   GET    /repos/:name/commit/:hash        readCommit()
 *   GET    /repos/:name/tree/:hash          readTree()
 *   GET    /repos/:name/blob/:hash          raw bytes
 *   POST   /repos/:name/bench               {n, ops: [{label, op, args}]}: one get(), then each op
 *                                           n times; ops: log, readFile, readBlob, readCommit,
 *                                           readTree, info, walk (readTree down a path)
 */

import { EmulatorArtifacts } from "./emulator.ts";

interface ProbeEnv {
	ARTIFACTS?: Artifacts;
	PROBE_MODE?: string;
	EMULATOR_URL?: string;
	EMULATOR_ACCOUNT_ID?: string;
	EMULATOR_NAMESPACE?: string;
	EMULATOR_API_TOKEN?: string;
}

type Json = Record<string, unknown>;

const WORKER_NAME = "holdout-artifacts-probe";
const VERSION = "1.0.0";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROBE_PREFIX = "probe-";
const MAX_TOKEN_TTL = 3600;
const BENCH_MAX_N = 10;
const BENCH_MAX_OPS = 20;
const BENCH_MAX_CALLS = 150;

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const STATUS_BY_CODE: Record<string, number> = {
	NOT_FOUND: 404,
	ALREADY_EXISTS: 409,
	CREATE_IN_PROGRESS: 409,
	IMPORT_IN_PROGRESS: 409,
	FORK_IN_PROGRESS: 409,
	INVALID_INPUT: 400,
	INVALID_REPO_NAME: 400,
	INVALID_TTL: 400,
	INVALID_URL: 400,
	REMOTE_AUTH_REQUIRED: 401,
	UPSTREAM_UNAVAILABLE: 502,
	MEMORY_LIMIT: 413,
	INTERNAL_ERROR: 500,
};

function redact(s: string): string {
	return s
		.replace(/art_v\d+_[0-9A-Za-z_]+(\?expires=\d+)?/g, "art_v1_<redacted>")
		.replace(/\b(Bearer|Basic)\s+(?!realm=)[^\s"',;]+/gi, "$1 <redacted>");
}

interface CallRecord {
	op: string;
	ms: number;
	ok: boolean;
	code?: string;
}

/** Counts and times every binding call made while handling one request. */
class Meter {
	ops = 0;
	ms = 0;
	calls: CallRecord[] = [];

	async run<T>(op: string, fn: () => Promise<T>): Promise<T> {
		const start = Date.now();
		this.ops++;
		try {
			const out = await fn();
			const ms = Date.now() - start;
			this.ms += ms;
			this.calls.push({ op, ms, ok: true });
			return out;
		} catch (err) {
			const ms = Date.now() - start;
			this.ms += ms;
			this.calls.push({ op, ms, ok: false, code: errInfo(err).code });
			throw err;
		}
	}

	summary(): Json {
		return { ops: this.ops, ms: this.ms, calls: this.calls };
	}
}

function errInfo(err: unknown): { code?: string; numericCode?: number; name?: string; message: string } {
	const e = (err ?? {}) as { code?: unknown; numericCode?: unknown; name?: unknown; message?: unknown };
	return {
		code: typeof e.code === "string" ? e.code : undefined,
		numericCode: typeof e.numericCode === "number" ? e.numericCode : undefined,
		name: typeof e.name === "string" ? e.name : undefined,
		message: redact(typeof e.message === "string" ? e.message : String(err)),
	};
}

function json(body: Json, status: number, meter: Meter): Response {
	return Response.json(
		{ ...body, probe: meter.summary() },
		{ status, headers: { "cache-control": "no-store" } },
	);
}

function bytesResponse(blob: Blob, meter: Meter): Response {
	return new Response(blob, {
		headers: {
			"content-type": blob.type || "application/octet-stream",
			"cache-control": "no-store",
			"x-probe-binary": "1",
			"x-probe-ops": String(meter.ops),
			"x-probe-ms": String(meter.ms),
			"x-probe-calls": JSON.stringify(meter.calls),
			"x-probe-blob-type": blob.type || "",
			"x-probe-blob-size": String(blob.size),
		},
	});
}

async function readJson(request: Request): Promise<Json> {
	const text = await request.text();
	if (!text) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Json;
	} catch {
		// fall through
	}
	throw new HttpError(400, "Request body must be a JSON object.");
}

/** Only probe-* repos may be touched through this Worker. */
function probeName(raw: unknown): string {
	if (typeof raw !== "string" || !NAME_RE.test(raw)) {
		throw new HttpError(400, "Repo names start with a letter or digit and may contain letters, digits, '.', '_' and '-'.");
	}
	if (!raw.startsWith(PROBE_PREFIX)) {
		throw new HttpError(403, `This probe Worker only touches repos whose names start with "${PROBE_PREFIX}".`);
	}
	return raw;
}

function hashParam(raw: string): string {
	const h = decodeURIComponent(raw);
	if (!/^[0-9A-Za-z]{4,64}$/.test(h)) throw new HttpError(400, "Malformed object hash.");
	return h;
}

let emulatorCache: { key: string; artifacts: Artifacts } | null = null;

function artifactsFor(env: ProbeEnv): Artifacts {
	if (env.ARTIFACTS) return env.ARTIFACTS;
	if (env.EMULATOR_URL) {
		const key = `${env.EMULATOR_URL}|${env.EMULATOR_ACCOUNT_ID}|${env.EMULATOR_NAMESPACE}`;
		if (emulatorCache?.key !== key) {
			emulatorCache = {
				key,
				artifacts: new EmulatorArtifacts({
					baseUrl: env.EMULATOR_URL,
					accountId: env.EMULATOR_ACCOUNT_ID ?? "0123456789abcdef0123456789abcdef",
					namespace: env.EMULATOR_NAMESPACE ?? "default",
					apiToken: env.EMULATOR_API_TOKEN ?? "local-dev-token",
				}),
			};
		}
		return emulatorCache.artifacts;
	}
	throw new HttpError(500, "No ARTIFACTS binding and no emulator configured. Start this Worker through run-probe.sh.");
}

async function withRepo<T>(artifacts: Artifacts, meter: Meter, name: string, fn: (repo: ArtifactsRepo) => Promise<T>): Promise<T> {
	const repo = await meter.run("get", () => artifacts.get(name));
	try {
		return await fn(repo);
	} finally {
		repo[Symbol.dispose]();
	}
}

/** Artifacts tokens look like `art_v1_<hex>?expires=<unix seconds>`. */
function expiryFromToken(token: string): string | null {
	const m = /[?&]expires=(\d+)/.exec(token);
	return m ? new Date(Number(m[1]) * 1000).toISOString() : null;
}

/** Splits a create/fork result into the token and everything else. */
function splitCreateResult(result: unknown): { token: string | null; result: Json; resultKeys: string[] } {
	const r = { ...((result ?? {}) as Json) };
	const token = typeof r.token === "string" ? r.token : null;
	delete r.token;
	return { token, result: r, resultKeys: Object.keys((result ?? {}) as Json).sort() };
}

function treeEntries(raw: unknown): { entries: ArtifactsTreeEntry[] | null; shape: string } {
	if (raw === null || raw === undefined) return { entries: null, shape: String(raw) };
	if (Array.isArray(raw)) return { entries: raw as ArtifactsTreeEntry[], shape: "array" };
	const maybe = (raw as { entries?: unknown }).entries;
	if (Array.isArray(maybe)) return { entries: maybe as ArtifactsTreeEntry[], shape: "object.entries" };
	return { entries: null, shape: typeof raw };
}

async function sha256Hex(blob: Blob): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v ? v : undefined;
}

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** One bench operation (may make several binding calls, e.g. walk). Returns a content-free summary. */
async function benchOp(repo: ArtifactsRepo, meter: Meter, op: string, args: Json, withHash: boolean): Promise<Json> {
	switch (op) {
		case "log": {
			const opts: { ref?: string; limit?: number; offset?: number } = {};
			if (str(args.ref)) opts.ref = str(args.ref);
			if (num(args.limit) !== undefined) opts.limit = num(args.limit);
			if (num(args.offset) !== undefined) opts.offset = num(args.offset);
			const r: unknown = await meter.run("log", () => repo.log(opts));
			if (!Array.isArray(r)) return { shape: typeof r };
			const first = (r[0] ?? null) as Json | null;
			const last = (r[r.length - 1] ?? null) as Json | null;
			return {
				shape: "array",
				count: r.length,
				first: first?.hash ?? null,
				last: last?.hash ?? null,
				keys: first ? Object.keys(first).sort() : [],
				authoredAtType: first ? typeof first.authoredAt : null,
			};
		}
		case "readFile": {
			const b = await meter.run("readFile", () => repo.readFile({ ref: String(args.ref ?? ""), path: String(args.path ?? "") }));
			if (b === null) return { null: true };
			return { size: b.size, type: b.type, ...(withHash ? { sha256: await sha256Hex(b) } : {}) };
		}
		case "readBlob": {
			const b = await meter.run("readBlob", () => repo.readBlob(String(args.hash ?? "")));
			if (b === null) return { null: true };
			return { size: b.size, type: b.type, ...(withHash ? { sha256: await sha256Hex(b) } : {}) };
		}
		case "readCommit": {
			const c: unknown = await meter.run("readCommit", () => repo.readCommit(String(args.hash ?? "")));
			if (c === null || c === undefined) return { null: true };
			const m = c as Json;
			return {
				hash: m.hash ?? null,
				treeHash: m.treeHash ?? null,
				parents: Array.isArray(m.parents) ? m.parents : null,
				keys: Object.keys(m).sort(),
				authoredAtType: typeof m.authoredAt,
				messageBytes: typeof m.message === "string" ? m.message.length : null,
			};
		}
		case "readTree": {
			const raw: unknown = await meter.run("readTree", () => repo.readTree(String(args.hash ?? "")));
			const { entries, shape } = treeEntries(raw);
			if (!entries) return { null: raw === null, shape };
			return {
				shape,
				entries: entries.length,
				names: entries.slice(0, 50).map((e) => e.name),
				types: [...new Set(entries.map((e) => e.type))].sort(),
				modes: [...new Set(entries.map((e) => e.mode))].sort(),
				nestedNames: entries.filter((e) => e.name.includes("/")).length,
			};
		}
		case "info": {
			const i: unknown = await meter.run("info", () => repo.info());
			return { keys: Object.keys((i ?? {}) as Json).sort() };
		}
		case "walk": {
			const segments = String(args.path ?? "").split("/").filter(Boolean);
			let tree = str(args.tree) ?? null;
			if (!tree) {
				const c = await meter.run("readCommit", () => repo.readCommit(String(args.commit ?? "")));
				if (!c) return { found: false, error: "commit not found" };
				tree = c.treeHash;
			}
			const levels: Json[] = [];
			for (let i = 0; i < segments.length; i++) {
				const start = Date.now();
				const current = tree;
				const raw: unknown = await meter.run("readTree", () => repo.readTree(current));
				const ms = Date.now() - start;
				const { entries } = treeEntries(raw);
				if (!entries) {
					levels.push({ depth: i + 1, ms, entries: null });
					return { found: false, levels };
				}
				const hit = entries.find((e) => e.name === segments[i]);
				levels.push({ depth: i + 1, ms, entries: entries.length, next: hit?.type ?? null });
				if (!hit) return { found: false, levels };
				if (i === segments.length - 1) return { found: true, type: hit.type, hash: hit.hash, levels };
				if (hit.type !== "tree") return { found: false, levels };
				tree = hit.hash;
			}
			return { found: false, levels };
		}
		default:
			throw new HttpError(400, `Unknown bench op: ${op}`);
	}
}

async function bench(repo: ArtifactsRepo, meter: Meter, body: Json): Promise<Json> {
	const n = Math.max(1, Math.min(BENCH_MAX_N, Math.floor(Number(body.n ?? 1)) || 1));
	const ops = Array.isArray(body.ops) ? (body.ops as Json[]) : [];
	if (ops.length === 0 || ops.length > BENCH_MAX_OPS) throw new HttpError(400, `Send 1-${BENCH_MAX_OPS} ops.`);
	let planned = 0;
	for (const o of ops) {
		const depth = o.op === "walk" ? String((o.args as Json | undefined)?.path ?? "").split("/").filter(Boolean).length + 1 : 1;
		planned += n * depth;
	}
	if (planned > BENCH_MAX_CALLS) throw new HttpError(400, `Too many calls (${planned} > ${BENCH_MAX_CALLS}).`);
	const results: Json[] = [];
	for (const o of ops) {
		const op = String(o.op ?? "");
		const args = (o.args ?? {}) as Json;
		const samples: Json[] = [];
		for (let i = 0; i < n; i++) {
			const start = Date.now();
			try {
				const summary = await benchOp(repo, meter, op, args, i === 0);
				samples.push({ ms: Date.now() - start, ok: true, summary });
			} catch (err) {
				if (err instanceof HttpError) throw err;
				samples.push({ ms: Date.now() - start, ok: false, error: errInfo(err) });
			}
		}
		results.push({ label: String(o.label ?? op), op, args, samples });
	}
	return { n, results };
}

async function route(request: Request, url: URL, env: ProbeEnv, meter: Meter): Promise<Response> {
	const parts = url.pathname.split("/").filter(Boolean);
	const method = request.method;

	if (method === "GET" && url.pathname === "/health") {
		return json(
			{ ok: true, worker: WORKER_NAME, version: VERSION, mode: env.ARTIFACTS ? "remote" : env.EMULATOR_URL ? "emulator" : "unconfigured", declaredMode: env.PROBE_MODE ?? null },
			200,
			meter,
		);
	}

	if (parts[0] !== "repos") throw new HttpError(404, "Not found. See the route list at the top of src/index.ts.");
	const artifacts = artifactsFor(env);

	if (parts.length === 1) {
		if (method === "GET") {
			const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), 200);
			const cursor = url.searchParams.get("cursor") ?? undefined;
			const page: unknown = await meter.run("list", () => artifacts.list({ limit, cursor }));
			const p = (page ?? {}) as { repos?: unknown; total?: unknown; cursor?: unknown };
			const repos = Array.isArray(p.repos) ? (p.repos as Json[]) : [];
			return json(
				{
					shape: Array.isArray(page) ? "array" : Object.keys(p).sort(),
					total: typeof p.total === "number" ? p.total : null,
					pageCount: repos.length,
					cursor: typeof p.cursor === "string" && p.cursor ? p.cursor : null,
					probeRepos: repos
						.filter((r) => typeof r.name === "string" && r.name.startsWith(PROBE_PREFIX))
						.map((r) => ({ name: r.name, createdAt: r.createdAt ?? null, source: r.source ?? null })),
				},
				200,
				meter,
			);
		}
		if (method === "POST") {
			const body = await readJson(request);
			const name = probeName(body.name);
			const opts: { description?: string; readOnly?: boolean; setDefaultBranch?: string } = {};
			if (typeof body.description === "string") opts.description = body.description;
			if (typeof body.readOnly === "boolean") opts.readOnly = body.readOnly;
			if (typeof body.setDefaultBranch === "string") opts.setDefaultBranch = body.setDefaultBranch;
			const created = await meter.run("create", () => artifacts.create(name, opts));
			const split = splitCreateResult(created);
			return json({ ...split, tokenExpiresAt: split.token ? expiryFromToken(split.token) : null }, 201, meter);
		}
		throw new HttpError(405, "Use GET or POST on /repos.");
	}

	const name = probeName(decodeURIComponent(parts[1] ?? ""));
	const action = parts.slice(2);
	const a0 = action[0] ?? "";

	if (action.length === 0) {
		if (method === "GET") {
			const info: unknown = await withRepo(artifacts, meter, name, (repo) => meter.run("info", () => repo.info()));
			return json({ info: info as Json, infoKeys: Object.keys((info ?? {}) as Json).sort() }, 200, meter);
		}
		if (method === "DELETE") {
			const deleted = await meter.run("delete", () => artifacts.delete(name));
			return json({ deleted }, 200, meter);
		}
		throw new HttpError(405, "Use GET or DELETE on /repos/:name.");
	}

	if (a0 === "ready" && action.length === 1 && method === "GET") {
		await withRepo(artifacts, meter, name, async () => undefined);
		return json({ ready: true }, 200, meter);
	}

	if (a0 === "fork" && action.length === 1 && method === "POST") {
		const body = await readJson(request);
		const target = probeName(body.name);
		const opts: { description?: string; readOnly?: boolean; defaultBranchOnly?: boolean } = {};
		if (typeof body.description === "string") opts.description = body.description;
		if (typeof body.readOnly === "boolean") opts.readOnly = body.readOnly;
		if (typeof body.defaultBranchOnly === "boolean") opts.defaultBranchOnly = body.defaultBranchOnly;
		const forked = await withRepo(artifacts, meter, name, (repo) => meter.run("fork", () => repo.fork(target, opts)));
		const split = splitCreateResult(forked);
		return json({ ...split, tokenExpiresAt: split.token ? expiryFromToken(split.token) : null }, 201, meter);
	}

	if (a0 === "tokens" && action.length === 1) {
		if (method === "GET") {
			const listed: unknown = await withRepo(artifacts, meter, name, (repo) => meter.run("listTokens", () => repo.listTokens()));
			const l = (listed ?? {}) as { tokens?: unknown; total?: unknown };
			const tokens = (Array.isArray(listed) ? listed : Array.isArray(l.tokens) ? l.tokens : []) as Json[];
			return json(
				{
					shape: Array.isArray(listed) ? "array" : Object.keys(l).sort(),
					total: typeof l.total === "number" ? l.total : null,
					tokens: tokens.map((t) => ({ id: t.id ?? null, scope: t.scope ?? null, state: t.state ?? null, createdAt: t.createdAt ?? null, expiresAt: t.expiresAt ?? null })),
					tokenKeys: tokens[0] ? Object.keys(tokens[0]).sort() : [],
				},
				200,
				meter,
			);
		}
		if (method === "POST") {
			const body = await readJson(request);
			const scope = body.scope === "read" ? "read" : "write";
			const ttl = body.ttl === undefined ? 900 : Number(body.ttl);
			if (!Number.isInteger(ttl) || ttl > MAX_TOKEN_TTL) {
				throw new HttpError(400, `ttl must be an integer of at most ${MAX_TOKEN_TTL} seconds (smaller values are passed through to the service).`);
			}
			const minted = await withRepo(artifacts, meter, name, (repo) => meter.run("createToken", () => repo.createToken(scope, ttl)));
			return json(
				{
					id: minted.id,
					token: minted.plaintext,
					scope: minted.scope,
					expiresAt: minted.expiresAt,
					expiresAtFromToken: expiryFromToken(minted.plaintext),
					resultKeys: Object.keys(minted as unknown as Json).sort(),
				},
				201,
				meter,
			);
		}
	}

	if (a0 === "tokens" && action[1] === "revoke" && action.length === 2 && method === "POST") {
		const body = await readJson(request);
		const tokenOrId = typeof body.token === "string" ? body.token : typeof body.id === "string" ? body.id : "";
		if (!tokenOrId) throw new HttpError(400, 'Send {"token": "..."} or {"id": "..."}.');
		const revoked = await withRepo(artifacts, meter, name, (repo) => meter.run("revokeToken", () => repo.revokeToken(tokenOrId)));
		return json({ revoked, by: typeof body.token === "string" ? "token" : "id" }, 200, meter);
	}

	if (a0 === "log" && action.length === 1 && method === "GET") {
		const opts: { ref?: string; limit?: number; offset?: number } = {};
		const ref = url.searchParams.get("ref");
		if (ref) opts.ref = ref;
		if (url.searchParams.has("limit")) opts.limit = Math.min(Number(url.searchParams.get("limit")) || 50, 1000);
		if (url.searchParams.has("offset")) opts.offset = Number(url.searchParams.get("offset")) || 0;
		const commits: unknown = await withRepo(artifacts, meter, name, (repo) => meter.run("log", () => repo.log(opts)));
		return json({ commits: commits as Json }, 200, meter);
	}

	if (a0 === "file" && action.length === 1 && method === "GET") {
		const ref = url.searchParams.get("ref") ?? "";
		const path = url.searchParams.get("path") ?? "";
		const blob = await withRepo(artifacts, meter, name, (repo) => meter.run("readFile", () => repo.readFile({ ref, path })));
		if (blob === null) return json({ error: `No file at ${path} on ${ref}.`, null: true }, 404, meter);
		return bytesResponse(blob, meter);
	}

	if ((a0 === "commit" || a0 === "tree" || a0 === "blob") && action.length === 2 && method === "GET") {
		const hash = hashParam(action[1] ?? "");
		if (a0 === "commit") {
			const c: unknown = await withRepo(artifacts, meter, name, (repo) => meter.run("readCommit", () => repo.readCommit(hash)));
			return json({ commit: (c ?? null) as Json | null }, c ? 200 : 404, meter);
		}
		if (a0 === "tree") {
			const raw: unknown = await withRepo(artifacts, meter, name, (repo) => meter.run("readTree", () => repo.readTree(hash)));
			const { entries, shape } = treeEntries(raw);
			return json({ shape, entries: entries as unknown as Json }, entries ? 200 : 404, meter);
		}
		const blob = await withRepo(artifacts, meter, name, (repo) => meter.run("readBlob", () => repo.readBlob(hash)));
		if (blob === null) return json({ error: "No such blob.", null: true }, 404, meter);
		return bytesResponse(blob, meter);
	}

	if (a0 === "bench" && action.length === 1 && method === "POST") {
		const body = await readJson(request);
		const out = await withRepo(artifacts, meter, name, (repo) => bench(repo, meter, body));
		return json(out, 200, meter);
	}

	throw new HttpError(404, "Not found. See the route list at the top of src/index.ts.");
}

export default {
	async fetch(request: Request, env: ProbeEnv): Promise<Response> {
		const url = new URL(request.url);
		const meter = new Meter();
		if (!LOCAL_HOSTS.has(url.hostname)) {
			return json({ error: "This probe only answers on localhost." }, 403, meter);
		}
		try {
			return await route(request, url, env, meter);
		} catch (err) {
			if (err instanceof HttpError) return json({ error: err.message }, err.status, meter);
			const info = errInfo(err);
			if (info.code && info.code in STATUS_BY_CODE) {
				return json({ error: info.message, code: info.code, numericCode: info.numericCode ?? null, errorName: info.name ?? null }, STATUS_BY_CODE[info.code] ?? 500, meter);
			}
			// Anything else is usually the remote binding failing to connect: not signed in,
			// wrong account, or Artifacts not enabled on the plan.
			return json({ error: "Artifacts call failed.", detail: info.message, code: info.code ?? null, errorName: info.name ?? null }, 502, meter);
		}
	},
};
