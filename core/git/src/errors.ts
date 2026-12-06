// Error types. Messages never contain token values (URLs are printed without credentials).

export type GitErrorCode =
  | "UNAUTHORIZED" // HTTP 401 from the git server (bad, expired, revoked or foreign token)
  | "FORBIDDEN" // HTTP 403 (e.g. a read token used for push)
  | "NOT_FOUND" // HTTP 404, or a missing object/ref/path locally
  | "HTTP_ERROR" // any other non-2xx HTTP status
  | "PROTOCOL_ERROR" // malformed or unexpected smart-HTTP response
  | "REMOTE_ERROR" // the server reported an error (ERR line, sideband error, unpack failure)
  | "UNSUPPORTED" // the server lacks a capability we need (e.g. atomic)
  | "INVALID_ARGUMENT"
  | "MISSING_OBJECT"
  | "CORRUPT_PACK";

export class GitEngineError extends Error {
  readonly code: GitErrorCode;
  readonly status?: number;
  constructor(code: GitErrorCode, message: string, opts: { status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = "GitEngineError";
    this.code = code;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

/** Strips credentials and query strings from a URL for error messages and logs. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    // keep the smart-HTTP service selector, drop anything else
    const service = u.searchParams.get("service");
    u.search = service && /^git-[a-z-]+$/.test(service) ? `?service=${service}` : "";
    return u.toString();
  } catch {
    return "<invalid url>";
  }
}
