/**
 * Emulator adapter: the subset of the Artifacts Workers binding the probe uses, implemented
 * over the local emulator's REST API (../../emulator/server.mjs) with fetch only.
 *
 * Used only by `run-probe.sh --emulator`, to prove the probe scripts work offline. It returns
 * the shapes documented for the REAL binding (.cloudflare/types: listTokens() -> {tokens,
 * total}, readTree(treeHash) -> entries | null, readCommit -> metadata | null, unix-second
 * timestamps), so src/index.ts is written once against the real interface. It is deliberately
 * self-contained (no import from ../../emulator) so the real-mode Worker never depends on the
 * emulator files.
 *
 * Known differences that remain (emulator behaviour, not adapter behaviour): forks complete
 * synchronously, readTree also accepts a commit hash, token ids are derived from the secret.
 */

const DISPOSE: typeof Symbol.dispose = Symbol.dispose ?? (Symbol.for("Symbol.dispose") as typeof Symbol.dispose);
const TOKEN_ID_SALT = "artifacts-emulator/token-id/v1:";

// Emulator numeric error codes -> binding error codes.
const CODE_MAP: Record<number, ArtifactsErrorCode> = {
	10001: "INVALID_INPUT",
	10002: "INVALID_REPO_NAME",
	10003: "INVALID_TTL",
	10004: "NOT_FOUND",
	10005: "ALREADY_EXISTS",
};

export interface EmulatorConfig {
	baseUrl: string;
	accountId: string;
	namespace: string;
	apiToken: string;
}

class EmulatorArtifactsError extends Error {
	readonly numericCode: number;
	constructor(
		readonly code: ArtifactsErrorCode,
		message: string,
		numericCode: number,
	) {
		super(message);
		this.name = "ArtifactsError";
		this.numericCode = numericCode;
	}
}

interface Envelope {
	success?: boolean;
	result?: unknown;
	result_info?: { total_count?: number; cursor?: string | null };
	errors?: { code?: number; message?: string }[];
}

type Json = Record<string, unknown>;

class Transport {
	readonly prefix: string;
	constructor(readonly cfg: EmulatorConfig) {
		const base = cfg.baseUrl.replace(/\/+$/, "");
		this.prefix = `${base}/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/artifacts/namespaces/${encodeURIComponent(cfg.namespace)}`;
	}

	async request(
		method: string,
		path: string,
		opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
	): Promise<Response> {
		const url = new URL(this.prefix + path);
		for (const [k, v] of Object.entries(opts.query ?? {})) {
			if (v !== undefined) url.searchParams.set(k, String(v));
		}
		const headers: Record<string, string> = {
			authorization: `Bearer ${this.cfg.apiToken}`,
			accept: "application/json",
		};
		let body: string | undefined;
		if (opts.body !== undefined) {
			headers["content-type"] = "application/json";
			body = JSON.stringify(opts.body);
		}
		return fetch(url.toString(), { method, headers, body });
	}

	/** JSON call; throws EmulatorArtifactsError on a failure envelope. */
	async call(
		method: string,
		path: string,
		opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
	): Promise<Envelope> {
		const res = await this.request(method, path, opts);
		let env: Envelope | null = null;
		try {
			env = (await res.json()) as Envelope;
		} catch {
			env = null;
		}
		if (!res.ok || !env || env.success === false) throw toError(res.status, env);
		return env;
	}

	/** Raw bytes call; returns null on 404. */
	async bytes(path: string, query?: Record<string, string | number | undefined>): Promise<Uint8Array | null> {
		const res = await this.request("GET", path, { query });
		if (res.status === 404) {
			await res.body?.cancel();
			return null;
		}
		if (!res.ok) {
			let env: Envelope | null = null;
			try {
				env = (await res.json()) as Envelope;
			} catch {
				env = null;
			}
			throw toError(res.status, env);
		}
		return new Uint8Array(await res.arrayBuffer());
	}
}

function toError(status: number, env: Envelope | null): EmulatorArtifactsError {
	const first = env?.errors?.[0];
	const numeric = typeof first?.code === "number" ? first.code : status;
	const code: ArtifactsErrorCode =
		CODE_MAP[numeric] ?? (status === 404 ? "NOT_FOUND" : status === 409 ? "ALREADY_EXISTS" : status === 400 ? "INVALID_INPUT" : "INTERNAL_ERROR");
	return new EmulatorArtifactsError(code, first?.message ?? `HTTP ${status}`, numeric);
}

function toUnix(v: unknown): number {
	if (typeof v === "number") return v;
	const t = Date.parse(String(v));
	return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

function commitMeta(c: Json): ArtifactsCommitMetadata {
	return {
		hash: String(c.hash),
		treeHash: String(c.treeHash),
		message: String(c.message ?? ""),
		author: c.author as ArtifactsCommitMetadata["author"],
		committer: c.committer as ArtifactsCommitMetadata["committer"],
		parents: (c.parents as string[]) ?? [],
		authoredAt: toUnix(c.authoredAt),
		committedAt: toUnix(c.committedAt),
	};
}

function repoInfo(r: Json): ArtifactsRepoInfo {
	return {
		id: String(r.id),
		name: String(r.name),
		description: (r.description as string | null) ?? null,
		defaultBranch: String(r.default_branch),
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at),
		lastPushAt: (r.last_push_at as string | null) ?? null,
		source: (r.source as string | null) ?? null,
		readOnly: Boolean(r.read_only),
		remote: String(r.remote),
	};
}

function createResult(r: Json): ArtifactsCreateRepoResult & { objects?: number } {
	const out: ArtifactsCreateRepoResult & { objects?: number } = {
		id: String(r.id),
		name: String(r.name),
		description: (r.description as string | null) ?? null,
		defaultBranch: String(r.default_branch),
		remote: String(r.remote),
		token: String(r.token),
	};
	if (typeof r.objects === "number") out.objects = r.objects;
	return out;
}

async function deriveTokenId(secret: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TOKEN_ID_SALT + secret)));
	let n = 0n;
	for (let i = 0; i < 16; i++) n = (n << 8n) | BigInt(digest[i] ?? 0);
	return (n % 36n ** 16n).toString(36).padStart(16, "0");
}

class EmulatorRepo implements ArtifactsRepo {
	constructor(
		private readonly t: Transport,
		private readonly name: string,
	) {}

	private path(suffix = ""): string {
		return `/repos/${encodeURIComponent(this.name)}${suffix}`;
	}

	async info(): Promise<ArtifactsRepoInfo> {
		return repoInfo((await this.t.call("GET", this.path())).result as Json);
	}

	async createToken(scope: "write" | "read" = "write", ttl = 86400): Promise<ArtifactsCreateTokenResult> {
		const r = (await this.t.call("POST", "/tokens", { body: { repo: this.name, scope, ttl } })).result as Json;
		return { id: String(r.id), plaintext: String(r.plaintext), scope: r.scope as "read" | "write", expiresAt: String(r.expires_at) };
	}

	async listTokens(): Promise<ArtifactsTokenListResult> {
		const list = ((await this.t.call("GET", this.path("/tokens"), { query: { state: "all" } })).result as Json[]) ?? [];
		const tokens = list.map((t) => ({
			id: String(t.id),
			scope: t.scope as "read" | "write",
			state: t.state as "active" | "expired" | "revoked",
			createdAt: String(t.created_at),
			expiresAt: String(t.expires_at),
		}));
		return { tokens, total: tokens.length };
	}

	async revokeToken(tokenOrId: string): Promise<boolean> {
		if (!tokenOrId) throw new EmulatorArtifactsError("INVALID_INPUT", "tokenOrId is required", 10001);
		const m = /^(art_v1_[0-9a-f]{40})(?:\?expires=\d+)?$/.exec(tokenOrId);
		const id = m?.[1] ? await deriveTokenId(m[1]) : tokenOrId;
		try {
			await this.t.call("DELETE", `/tokens/${encodeURIComponent(id)}`, { query: { repo: this.name } });
			return true;
		} catch (err) {
			if (err instanceof EmulatorArtifactsError && err.code === "NOT_FOUND") return false;
			throw err;
		}
	}

	async readBlob(hash: string): Promise<Blob | null> {
		const bytes = await this.t.bytes(this.path(`/blob/${encodeURIComponent(hash)}`));
		return bytes ? new Blob([bytes]) : null;
	}

	async readTree(hash: string): Promise<ArtifactsTreeEntry[] | null> {
		try {
			const r = (await this.t.call("GET", this.path(`/tree/${encodeURIComponent(hash)}`))).result as Json;
			return ((r.entries as Json[]) ?? []).map((e) => ({
				name: String(e.name),
				mode: String(e.mode).replace(/^0+(?=\d)/, ""),
				hash: String(e.hash),
				type: e.type as ArtifactsTreeEntryType,
			}));
		} catch (err) {
			if (err instanceof EmulatorArtifactsError && err.code === "NOT_FOUND") return null;
			throw err;
		}
	}

	async readCommit(hash: string): Promise<ArtifactsCommitMetadata | null> {
		try {
			return commitMeta((await this.t.call("GET", this.path(`/commit/${encodeURIComponent(hash)}`))).result as Json);
		} catch (err) {
			if (err instanceof EmulatorArtifactsError && err.code === "NOT_FOUND") return null;
			throw err;
		}
	}

	async readFile(args: { ref: string; path: string }): Promise<Blob | null> {
		if (!args.ref || !args.path) throw new EmulatorArtifactsError("INVALID_INPUT", "ref and path are required", 10001);
		const bytes = await this.t.bytes(this.path("/file"), { ref: args.ref, path: args.path });
		return bytes ? new Blob([bytes], { type: "application/octet-stream" }) : null;
	}

	async log(opts: { ref?: string; limit?: number; offset?: number } = {}): Promise<ArtifactsCommitMetadata[]> {
		try {
			const r = (await this.t.call("GET", this.path("/log"), { query: { ref: opts.ref, limit: opts.limit, offset: opts.offset } })).result as Json[];
			return (r ?? []).map(commitMeta);
		} catch (err) {
			// The real binding returns [] when the ref cannot be resolved.
			if (err instanceof EmulatorArtifactsError && err.code === "NOT_FOUND") return [];
			throw err;
		}
	}

	async fork(
		name: string,
		opts: { description?: string; readOnly?: boolean; defaultBranchOnly?: boolean } = {},
	): Promise<ArtifactsCreateRepoResult> {
		const body: Json = { name };
		if (opts.description !== undefined) body.description = opts.description;
		if (opts.readOnly !== undefined) body.read_only = opts.readOnly;
		if (opts.defaultBranchOnly !== undefined) body.default_branch_only = opts.defaultBranchOnly;
		return createResult((await this.t.call("POST", this.path("/fork"), { body })).result as Json);
	}

	[DISPOSE](): void {}
}

export class EmulatorArtifacts implements Artifacts {
	private readonly t: Transport;
	constructor(cfg: EmulatorConfig) {
		this.t = new Transport(cfg);
	}

	async create(name: string, opts: { readOnly?: boolean; description?: string; setDefaultBranch?: string } = {}): Promise<ArtifactsCreateRepoResult> {
		const body: Json = { name };
		if (opts.description !== undefined) body.description = opts.description;
		if (opts.readOnly !== undefined) body.read_only = opts.readOnly;
		if (opts.setDefaultBranch !== undefined) body.default_branch = opts.setDefaultBranch;
		return createResult((await this.t.call("POST", "/repos", { body })).result as Json);
	}

	async get(name: string): Promise<ArtifactsRepo> {
		await this.t.call("GET", `/repos/${encodeURIComponent(name)}`); // throws NOT_FOUND like the binding
		return new EmulatorRepo(this.t, name);
	}

	async import(): Promise<ArtifactsCreateRepoResult> {
		throw new EmulatorArtifactsError("INVALID_INPUT", "import() is not used by the probe", 10001);
	}

	async list(opts: { limit?: number; cursor?: string } = {}): Promise<ArtifactsRepoListResult> {
		const env = await this.t.call("GET", "/repos", { query: { limit: opts.limit, cursor: opts.cursor } });
		const repos = ((env.result as Json[]) ?? []).map((r) => {
			const { remote: _remote, ...rest } = repoInfo(r);
			return rest;
		});
		const out: ArtifactsRepoListResult = { repos, total: env.result_info?.total_count ?? repos.length };
		if (env.result_info?.cursor) out.cursor = env.result_info.cursor;
		return out;
	}

	async delete(name: string): Promise<boolean> {
		try {
			await this.t.call("DELETE", `/repos/${encodeURIComponent(name)}`);
			return true;
		} catch (err) {
			if (err instanceof EmulatorArtifactsError && err.code === "NOT_FOUND") return false;
			throw err;
		}
	}
}
