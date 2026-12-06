// pkt-line framing (gitprotocol-common): 4 hex digits of length (including the 4 bytes),
// then the payload. "0000" = flush, "0001" = delim, "0002" = response-end.

import { concatBytes, utf8 } from "./bytes.ts";
import { GitEngineError } from "./errors.ts";

const HEXDIGITS = "0123456789abcdef";

export function pkt(data: string | Uint8Array): Uint8Array {
  const payload = typeof data === "string" ? utf8(data) : data;
  const len = payload.byteLength + 4;
  if (len > 65520) throw new GitEngineError("INVALID_ARGUMENT", `pkt-line too long (${len} bytes)`);
  const out = new Uint8Array(len);
  out[0] = HEXDIGITS.charCodeAt((len >> 12) & 15);
  out[1] = HEXDIGITS.charCodeAt((len >> 8) & 15);
  out[2] = HEXDIGITS.charCodeAt((len >> 4) & 15);
  out[3] = HEXDIGITS.charCodeAt(len & 15);
  out.set(payload, 4);
  return out;
}

export const FLUSH = utf8("0000");

export type Pkt = { kind: "data"; data: Uint8Array } | { kind: "flush" } | { kind: "delim" } | { kind: "end" };

/** Incremental reader over a complete response body. */
export class PktReader {
  private readonly buf: Uint8Array;
  pos = 0;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  get done(): boolean {
    return this.pos >= this.buf.byteLength;
  }
  /** Returns the next pkt, or null at the end of the buffer. */
  next(): Pkt | null {
    if (this.pos >= this.buf.byteLength) return null;
    if (this.pos + 4 > this.buf.byteLength) throw new GitEngineError("PROTOCOL_ERROR", "truncated pkt-line header");
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const c = this.buf[this.pos + i];
      const v = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
      if (v < 0) throw new GitEngineError("PROTOCOL_ERROR", `bad pkt-line length at offset ${this.pos}`);
      len = len * 16 + v;
    }
    if (len === 0) {
      this.pos += 4;
      return { kind: "flush" };
    }
    if (len === 1) {
      this.pos += 4;
      return { kind: "delim" };
    }
    if (len === 2) {
      this.pos += 4;
      return { kind: "end" };
    }
    if (len < 4 || this.pos + len > this.buf.byteLength) {
      throw new GitEngineError("PROTOCOL_ERROR", `truncated pkt-line (len ${len}) at offset ${this.pos}`);
    }
    const data = this.buf.subarray(this.pos + 4, this.pos + len);
    this.pos += len;
    return { kind: "data", data };
  }
  /** The remaining unread bytes. */
  rest(): Uint8Array {
    return this.buf.subarray(this.pos);
  }
}

const dec = new TextDecoder();
/** Payload as text without a single trailing LF. */
export function pktText(data: Uint8Array): string {
  const s = dec.decode(data);
  return s.endsWith("\n") ? s.slice(0, -1) : s;
}

/** Demultiplexes side-band-64k packets (band 1 data, 2 progress, 3 fatal error) until flush. */
export function readSideband(reader: PktReader, first?: Uint8Array): { data: Uint8Array; progress: string; error?: string } {
  const chunks: Uint8Array[] = [];
  let progress = "";
  let error: string | undefined;
  const handle = (d: Uint8Array) => {
    const band = d[0];
    const payload = d.subarray(1);
    if (band === 1) chunks.push(payload);
    else if (band === 2) progress += dec.decode(payload);
    else if (band === 3) error = (error ?? "") + dec.decode(payload);
    else throw new GitEngineError("PROTOCOL_ERROR", `unexpected side-band channel ${band}`);
  };
  if (first) handle(first);
  for (;;) {
    const p = reader.next();
    if (!p || p.kind === "flush" || p.kind === "end") break;
    if (p.kind === "data") handle(p.data);
  }
  return { data: concatBytes(chunks), progress, error };
}
