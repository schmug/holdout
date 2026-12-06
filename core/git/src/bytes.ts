// Byte helpers built on web APIs only.

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossyDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const utf8 = (s: string): Uint8Array => encoder.encode(s);
export const fromUtf8 = (b: Uint8Array): string => lossyDecoder.decode(b);

/** One JS char per byte (exact for comparisons and hashing of raw lines). */
export function latin1(b: Uint8Array): string {
  // TextDecoder("latin1") is windows-1252 per the Encoding spec, which remaps 0x80-0x9f.
  // Use a manual loop for exactness; chunked to stay fast for large inputs.
  let out = "";
  const CHUNK = 8192;
  for (let i = 0; i < b.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + CHUNK, b.length)) as unknown as number[]);
  }
  return out;
}

/**
 * Text detection used for `Files`: git's heuristic (a NUL byte in the first 8000 bytes means
 * binary) plus strict UTF-8 validity, so a text round trip never alters bytes.
 * Returns the decoded string, or null for binary / non-UTF-8 content.
 */
export function decodeText(b: Uint8Array): string | null {
  const n = Math.min(b.length, 8000);
  for (let i = 0; i < n; i++) if (b[i] === 0) return null;
  try {
    return strictDecoder.decode(b);
  } catch {
    return null;
  }
}

export function isBinary(b: Uint8Array): boolean {
  const n = Math.min(b.length, 8000);
  for (let i = 0; i < n; i++) if (b[i] === 0) return true;
  return false;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

const HEX = "0123456789abcdef";
export function toHex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += HEX[b[i] >> 4] + HEX[b[i] & 15];
  return s;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

export async function sha1Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", data as Uint8Array<ArrayBuffer>);
  return toHex(new Uint8Array(digest));
}

export const OID_RE = /^[0-9a-f]{40}$/;
export const ZERO_OID = "0000000000000000000000000000000000000000";
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
