// Git smart-HTTP client (protocol v0/v1, stateless RPC) on globalThis.fetch.
//
//   discovery:   GET  <url>/info/refs?service=git-upload-pack | git-receive-pack
//   fetch:       POST <url>/git-upload-pack    (want/have/done in one round trip, side-band-64k)
//   push:        POST <url>/git-receive-pack   ("<old> <new> <ref>" commands + packfile, report-status)
//
// Auth is "Authorization: Bearer <token>" with the full token (including any ?expires= suffix).
// Tokens are never logged or put into URLs or error messages.

import { concatBytes, OID_RE, ZERO_OID } from "./bytes.ts";
import { GitEngineError, redactUrl } from "./errors.ts";
import { FLUSH, pkt, PktReader, pktText, readSideband } from "./pktline.ts";

export interface Remote {
  url: string;
  token?: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TransportOptions {
  fetch: FetchLike;
  userAgent: string;
  /** per HTTP request (headers and body); 0 disables */
  timeoutMs: number;
}

export interface Advertisement {
  /** ref name -> oid (peeled "^{}" entries are in `peeled`). */
  refs: Map<string, string>;
  peeled: Map<string, string>;
  /** Capability tokens as sent (e.g. "report-status", "agent=git/2.43.0", "symref=HEAD:refs/heads/main"). */
  caps: Set<string>;
  symrefs: Map<string, string>;
}

export type Service = "git-upload-pack" | "git-receive-pack";

function baseUrl(remote: Remote): string {
  if (!remote || typeof remote.url !== "string") throw new GitEngineError("INVALID_ARGUMENT", "remote.url is required");
  let u: URL;
  try {
    u = new URL(remote.url);
  } catch {
    throw new GitEngineError("INVALID_ARGUMENT", "remote.url is not a valid URL");
  }
  if (u.username || u.password) {
    throw new GitEngineError("INVALID_ARGUMENT", "credentials in remote.url are not allowed; pass remote.token instead");
  }
  return remote.url.replace(/\/+$/, "");
}

function headers(remote: Remote, opts: TransportOptions, extra: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { "user-agent": opts.userAgent, ...extra };
  if (remote.token) h.authorization = `Bearer ${remote.token}`;
  return h;
}

async function httpError(res: Response, what: string, url: string): Promise<GitEngineError> {
  let detail = "";
  try {
    detail = (await res.text()).trim().slice(0, 300);
  } catch {
    /* ignore */
  }
  const where = `${what} ${redactUrl(url)}`;
  const suffix = detail ? `: ${detail}` : "";
  if (res.status === 401) {
    return new GitEngineError(
      "UNAUTHORIZED",
      `HTTP 401 Unauthorized for ${where} (token missing, invalid, expired, revoked, or for another repo)${suffix}`,
      { status: 401 },
    );
  }
  if (res.status === 403) return new GitEngineError("FORBIDDEN", `HTTP 403 Forbidden for ${where} (token lacks permission, e.g. a read token used to push)${suffix}`, { status: 403 });
  if (res.status === 404) return new GitEngineError("NOT_FOUND", `HTTP 404 Not Found for ${where} (repository does not exist)${suffix}`, { status: 404 });
  return new GitEngineError("HTTP_ERROR", `HTTP ${res.status} ${res.statusText} for ${where}${suffix}`, { status: res.status });
}

async function send(opts: TransportOptions, url: string, init: RequestInit, what: string): Promise<Response> {
  try {
    const signal = opts.timeoutMs > 0 ? AbortSignal.timeout(opts.timeoutMs) : undefined;
    return await opts.fetch(url, signal ? { ...init, signal } : init);
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new GitEngineError("HTTP_ERROR", `${what} ${redactUrl(url)} timed out after ${opts.timeoutMs} ms`, { cause: e });
    }
    throw new GitEngineError("HTTP_ERROR", `${what} ${redactUrl(url)} failed: ${(e as Error)?.message ?? e}`, { cause: e });
  }
}

/** Reads a response body, mapping a timeout while streaming to a clear error. */
async function body(res: Response, what: string, url: string, opts: TransportOptions): Promise<Uint8Array> {
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    const name = (e as Error)?.name;
    const why = name === "TimeoutError" || name === "AbortError" ? `timed out after ${opts.timeoutMs} ms` : `failed: ${(e as Error)?.message ?? e}`;
    throw new GitEngineError("HTTP_ERROR", `reading the response of ${what} ${redactUrl(url)} ${why}`, { cause: e });
  }
}

/** GET info/refs: the ref advertisement and capabilities for a service. */
export async function discover(remote: Remote, service: Service, opts: TransportOptions): Promise<Advertisement> {
  const url = `${baseUrl(remote)}/info/refs?service=${service}`;
  const res = await send(opts, url, { method: "GET", headers: headers(remote, opts, { accept: "*/*" }) }, "GET");
  if (!res.ok) throw await httpError(res, "GET", url);
  const ct = res.headers.get("content-type") ?? "";
  const data = await body(res, "GET", url, opts);
  if (!ct.startsWith(`application/x-${service}-advertisement`)) {
    throw new GitEngineError("PROTOCOL_ERROR", `server did not answer with a smart-HTTP advertisement (content-type ${JSON.stringify(ct)})`);
  }
  return parseAdvertisement(data, service);
}

export function parseAdvertisement(body: Uint8Array, service: Service): Advertisement {
  const r = new PktReader(body);
  const first = r.next();
  if (!first || first.kind !== "data" || pktText(first.data) !== `# service=${service}`) {
    throw new GitEngineError("PROTOCOL_ERROR", "missing '# service=' line in the ref advertisement");
  }
  const flush = r.next();
  if (!flush || flush.kind !== "flush") throw new GitEngineError("PROTOCOL_ERROR", "missing flush after the service line");
  const adv: Advertisement = { refs: new Map(), peeled: new Map(), caps: new Set(), symrefs: new Map() };
  let firstRef = true;
  for (;;) {
    const p = r.next();
    if (!p || p.kind === "flush") break;
    if (p.kind !== "data") continue;
    let line = pktText(p.data);
    if (firstRef) {
      firstRef = false;
      if (line === "version 1") {
        firstRef = true;
        continue;
      }
      if (line.startsWith("version 2")) throw new GitEngineError("PROTOCOL_ERROR", "server answered with protocol v2, which this client does not speak");
      const nul = line.indexOf("\0");
      if (nul >= 0) {
        for (const cap of line.slice(nul + 1).split(" ")) {
          if (!cap) continue;
          adv.caps.add(cap);
          if (cap.startsWith("symref=")) {
            const [from, to] = cap.slice(7).split(":");
            if (from && to) adv.symrefs.set(from, to);
          }
        }
        line = line.slice(0, nul);
      }
    }
    if (line.startsWith("ERR ")) throw new GitEngineError("REMOTE_ERROR", `server error: ${line.slice(4)}`);
    const sp = line.indexOf(" ");
    const oid = line.slice(0, sp);
    const name = line.slice(sp + 1);
    if (!OID_RE.test(oid)) throw new GitEngineError("PROTOCOL_ERROR", `bad ref line in advertisement: ${JSON.stringify(line.slice(0, 120))}`);
    if (name === "capabilities^{}") continue; // empty repository
    if (name.endsWith("^{}")) adv.peeled.set(name.slice(0, -3), oid);
    else adv.refs.set(name, oid);
  }
  return adv;
}

export function hasCap(adv: Advertisement, name: string): boolean {
  if (adv.caps.has(name)) return true;
  for (const c of adv.caps) if (c.startsWith(name + "=")) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// upload-pack (fetch)
// ---------------------------------------------------------------------------------------------

export interface UploadPackRequest {
  wants: string[];
  haves: string[];
  shallows: string[];
  depth?: number;
}

export interface UploadPackResult {
  pack: Uint8Array | null;
  shallow: string[];
  unshallow: string[];
  progress: string;
}

export async function uploadPack(remote: Remote, adv: Advertisement, req: UploadPackRequest, opts: TransportOptions): Promise<UploadPackResult> {
  const sideband = hasCap(adv, "side-band-64k") ? "side-band-64k" : hasCap(adv, "side-band") ? "side-band" : null;
  const caps: string[] = [];
  if (sideband) caps.push(sideband);
  if (hasCap(adv, "ofs-delta")) caps.push("ofs-delta");
  if (hasCap(adv, "no-progress")) caps.push("no-progress");
  const useShallow = hasCap(adv, "shallow");
  if ((req.depth || req.shallows.length) && !useShallow) {
    throw new GitEngineError("UNSUPPORTED", "server does not support shallow fetches");
  }
  if (useShallow && (req.depth || req.shallows.length)) caps.push("shallow");
  caps.push(`agent=${opts.userAgent.replace(/\s+/g, "_")}`);

  const parts: Uint8Array[] = [];
  req.wants.forEach((w, i) => parts.push(pkt(i === 0 ? `want ${w} ${caps.join(" ")}\n` : `want ${w}\n`)));
  for (const s of req.shallows) parts.push(pkt(`shallow ${s}\n`));
  if (req.depth) parts.push(pkt(`deepen ${req.depth}\n`));
  parts.push(FLUSH);
  for (const h of req.haves) parts.push(pkt(`have ${h}\n`));
  parts.push(pkt("done\n"));

  const url = `${baseUrl(remote)}/git-upload-pack`;
  const res = await send(
    opts,
    url,
    {
      method: "POST",
      headers: headers(remote, opts, {
        "content-type": "application/x-git-upload-pack-request",
        accept: "application/x-git-upload-pack-result",
      }),
      body: concatBytes(parts),
    },
    "POST",
  );
  if (!res.ok) throw await httpError(res, "POST", url);
  const data = await body(res, "POST", url, opts);
  return parseUploadPackResponse(data, { shallowSection: Boolean(req.depth) || req.shallows.length > 0, sideband: sideband !== null });
}

export function parseUploadPackResponse(body: Uint8Array, o: { shallowSection: boolean; sideband: boolean }): UploadPackResult {
  const r = new PktReader(body);
  const out: UploadPackResult = { pack: null, shallow: [], unshallow: [], progress: "" };
  if (o.shallowSection) {
    for (;;) {
      const at = r.pos;
      const p = r.next();
      if (!p) throw new GitEngineError("PROTOCOL_ERROR", "upload-pack response ended inside the shallow section");
      if (p.kind === "flush") break;
      if (p.kind !== "data") continue;
      const line = pktText(p.data);
      if (line.startsWith("shallow ")) out.shallow.push(line.slice(8));
      else if (line.startsWith("unshallow ")) out.unshallow.push(line.slice(10));
      else if (line.startsWith("ERR ")) throw new GitEngineError("REMOTE_ERROR", `upload-pack: ${line.slice(4)}`);
      else if (line === "NAK" || line.startsWith("ACK ")) {
        // Real Artifacts (2026-10-03) omits the shallow section, flush included, when nothing is shallow.
        r.pos = at;
        break;
      } else throw new GitEngineError("PROTOCOL_ERROR", `unexpected line in shallow section: ${JSON.stringify(line.slice(0, 80))}`);
    }
  }
  for (;;) {
    // A raw (non-sideband) pack follows the ACK/NAK lines directly.
    if (!o.sideband && r.rest().byteLength >= 4) {
      const rest = r.rest();
      if (rest[0] === 0x50 && rest[1] === 0x41 && rest[2] === 0x43 && rest[3] === 0x4b) {
        out.pack = rest;
        return out;
      }
    }
    const p = r.next();
    if (!p) break;
    if (p.kind !== "data") continue;
    const head = p.data[0];
    if (o.sideband && (head === 1 || head === 2 || head === 3)) {
      const sb = readSideband(r, p.data);
      out.progress = sb.progress;
      if (sb.error) throw new GitEngineError("REMOTE_ERROR", `upload-pack: ${sb.error.trim()}`);
      out.pack = sb.data;
      return out;
    }
    const line = pktText(p.data);
    if (line === "NAK" || line.startsWith("ACK ")) continue;
    if (line.startsWith("ERR ")) throw new GitEngineError("REMOTE_ERROR", `upload-pack: ${line.slice(4)}`);
    throw new GitEngineError("PROTOCOL_ERROR", `unexpected upload-pack line: ${JSON.stringify(line.slice(0, 80))}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// receive-pack (push)
// ---------------------------------------------------------------------------------------------

export interface RefCommand {
  ref: string;
  old: string;
  new: string;
}

export interface ReceivePackResult {
  unpackOk: boolean;
  unpackStatus: string;
  refs: Map<string, { ok: boolean; reason?: string }>;
  /** Remote messages from side-band channel 2 ("remote: ..." lines in git). */
  messages: string;
}

export async function receivePack(
  remote: Remote,
  adv: Advertisement,
  commands: RefCommand[],
  pack: Uint8Array | null,
  o: { atomic: boolean },
  opts: TransportOptions,
): Promise<ReceivePackResult> {
  if (!hasCap(adv, "report-status")) throw new GitEngineError("UNSUPPORTED", "server does not support report-status");
  if (o.atomic && !hasCap(adv, "atomic")) throw new GitEngineError("UNSUPPORTED", "server does not support atomic pushes");
  const sideband = hasCap(adv, "side-band-64k");
  const caps = ["report-status"];
  if (o.atomic) caps.push("atomic");
  if (sideband) caps.push("side-band-64k");
  if (hasCap(adv, "quiet")) caps.push("quiet");
  caps.push(`agent=${opts.userAgent.replace(/\s+/g, "_")}`);

  const parts: Uint8Array[] = [];
  commands.forEach((c, i) => {
    const line = `${c.old} ${c.new} ${c.ref}`;
    parts.push(pkt(i === 0 ? `${line}\0${caps.join(" ")}` : line));
  });
  parts.push(FLUSH);
  if (pack) parts.push(pack);

  const url = `${baseUrl(remote)}/git-receive-pack`;
  const res = await send(
    opts,
    url,
    {
      method: "POST",
      headers: headers(remote, opts, {
        "content-type": "application/x-git-receive-pack-request",
        accept: "application/x-git-receive-pack-result",
      }),
      body: concatBytes(parts),
    },
    "POST",
  );
  if (!res.ok) throw await httpError(res, "POST", url);
  const data = await body(res, "POST", url, opts);
  return parseReceivePackResponse(data, sideband);
}

export function parseReceivePackResponse(body: Uint8Array, sideband: boolean): ReceivePackResult {
  let messages = "";
  let status: Uint8Array = body;
  if (sideband) {
    const r = new PktReader(body);
    const sb = readSideband(r);
    messages = sb.progress;
    if (sb.error) throw new GitEngineError("REMOTE_ERROR", `receive-pack: ${sb.error.trim()}`);
    status = sb.data;
  }
  const r = new PktReader(status);
  const out: ReceivePackResult = { unpackOk: false, unpackStatus: "", refs: new Map(), messages };
  let sawUnpack = false;
  for (;;) {
    const p = r.next();
    if (!p || p.kind === "flush") break;
    if (p.kind !== "data") continue;
    const line = pktText(p.data);
    if (line.startsWith("unpack ")) {
      sawUnpack = true;
      out.unpackStatus = line.slice(7);
      out.unpackOk = out.unpackStatus === "ok";
    } else if (line.startsWith("ok ")) {
      out.refs.set(line.slice(3), { ok: true });
    } else if (line.startsWith("ng ")) {
      const rest = line.slice(3);
      const sp = rest.indexOf(" ");
      const ref = sp < 0 ? rest : rest.slice(0, sp);
      out.refs.set(ref, { ok: false, reason: sp < 0 ? "rejected" : rest.slice(sp + 1) });
    } else if (line.startsWith("ERR ")) {
      throw new GitEngineError("REMOTE_ERROR", `receive-pack: ${line.slice(4)}`);
    }
  }
  if (!sawUnpack) throw new GitEngineError("PROTOCOL_ERROR", "receive-pack response had no report-status (no 'unpack' line)");
  return out;
}

export { ZERO_OID };
