// Commit message trailers, following git's trailer.c so results match
// `git interpret-trailers --parse` (= --only-trailers --only-input --unfold):
//
// - The trailer block is the last paragraph of the message; the first paragraph (the title)
//   can never be one, and the block must be preceded by a blank line.
// - A paragraph is a trailer block if all its lines are trailers (or continuation lines), or if
//   at least 25% are trailers and one of them has a git-generated prefix ("Signed-off-by: ",
//   "(cherry picked from commit ").
// - A trailer line is `<token><optional spaces><separator ':'>...` where the token has letters,
//   digits and '-' only and the line does not start with whitespace. Lines starting with
//   whitespace continue the previous trailer (unfolded with single spaces).
// - Lines starting with '#' are comments. A "---" divider line ends the message (patch mode).

const GIT_GENERATED_PREFIXES = ["Signed-off-by: ", "(cherry picked from commit "];
const SEPARATORS = ":";

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

function isComment(line: string): boolean {
  return line.startsWith("#");
}

/** Index of the separator if `line` starts with a trailer token, else -1 (git's find_separator). */
function findSeparator(line: string): number {
  let whitespaceFound = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (SEPARATORS.includes(c)) return i;
    if (!whitespaceFound && (/[A-Za-z0-9]/.test(c) || c === "-")) continue;
    if (i !== 0 && (c === " " || c === "\t")) {
      whitespaceFound = true;
      continue;
    }
    break;
  }
  return -1;
}

function isSpace(c: string | undefined): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\v" || c === "\f";
}

/** Splits into lines without their LF. */
function lines(message: string): string[] {
  const ls = message.split("\n");
  if (ls.length && ls[ls.length - 1] === "") ls.pop();
  return ls;
}

/** Index of the first line after the message proper (a "---" divider line ends it). */
function endOfMessage(ls: string[]): number {
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i];
    if (l.startsWith("---") && (l.length === 3 || isSpace(l[3]))) return i;
  }
  return ls.length;
}

/** [start, end) line indexes of the trailer block, or null if there is none. */
function findTrailerBlock(ls: string[]): [number, number] | null {
  const end = endOfMessage(ls);
  // The first paragraph is the title and cannot be trailers.
  let endOfTitle = 0;
  for (; endOfTitle < end; endOfTitle++) {
    if (isComment(ls[endOfTitle])) continue;
    if (isBlank(ls[endOfTitle])) break;
  }
  let onlySpaces = true;
  let recognizedPrefix = false;
  let trailerLines = 0;
  let nonTrailerLines = 0;
  let possibleContinuationLines = 0;
  for (let l = end - 1; l >= endOfTitle; l--) {
    const line = ls[l];
    if (isComment(line)) {
      nonTrailerLines += possibleContinuationLines;
      possibleContinuationLines = 0;
      continue;
    }
    if (isBlank(line)) {
      if (onlySpaces) continue;
      nonTrailerLines += possibleContinuationLines;
      if (recognizedPrefix && trailerLines * 3 >= nonTrailerLines) return [l + 1, end];
      if (trailerLines > 0 && nonTrailerLines === 0) return [l + 1, end];
      return null;
    }
    onlySpaces = false;
    if (GIT_GENERATED_PREFIXES.some((p) => line.startsWith(p))) {
      trailerLines++;
      possibleContinuationLines = 0;
      recognizedPrefix = true;
      continue;
    }
    const sep = findSeparator(line);
    if (sep >= 1 && !isSpace(line[0])) {
      trailerLines++;
      possibleContinuationLines = 0;
    } else if (isSpace(line[0])) {
      possibleContinuationLines++;
    } else {
      nonTrailerLines++;
      nonTrailerLines += possibleContinuationLines;
      possibleContinuationLines = 0;
    }
  }
  return null;
}

/** Parsed trailers in order of appearance: key (as written) -> values. */
export function parseTrailers(message: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of parseTrailerList(message)) (out[k] ??= []).push(v);
  return out;
}

/** Trailers as an ordered list of [key, value] pairs (continuation lines unfolded). */
export function parseTrailerList(message: string): [string, string][] {
  const ls = lines(message.replace(/\r\n/g, "\n"));
  const block = findTrailerBlock(ls);
  if (!block) return [];
  const result: [string, string][] = [];
  let cur: [string, string] | null = null;
  for (let i = block[0]; i < block[1]; i++) {
    const line = ls[i];
    if (isComment(line)) continue;
    if (isSpace(line[0])) {
      if (cur && line.trim()) cur[1] = cur[1] ? `${cur[1]} ${line.trim()}` : line.trim();
      continue;
    }
    const sep = findSeparator(line);
    if (sep >= 1) {
      cur = [line.slice(0, sep).trim(), line.slice(sep + 1).trim()];
      result.push(cur);
    } else {
      cur = null; // a non-trailer line inside a 25% block
    }
  }
  return result;
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

function checkTrailer(key: string, value: string): void {
  if (!KEY_RE.test(key)) throw new TypeError(`invalid trailer key ${JSON.stringify(key)} (letters, digits and '-' only)`);
  if (/[\r\n]/.test(value)) throw new TypeError(`trailer ${key}: values must be a single line`);
}

/**
 * Builds "<subject>\n\n<body>\n\n<Key: value>...\n". The subject is collapsed to one line.
 * Throws on keys that are not [A-Za-z0-9-] tokens or on multi-line values.
 */
export function formatMessage(subject: string, body: string | undefined, trailers: [string, string][]): string {
  const s = String(subject ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
  if (!s) throw new TypeError("commit subject must not be empty");
  let msg = s + "\n";
  const b = (body ?? "").replace(/\r\n/g, "\n").replace(/^\n+/, "").trimEnd();
  if (b) msg += "\n" + b + "\n";
  if (trailers.length) {
    for (const [k, v] of trailers) checkTrailer(k, v);
    msg += "\n" + trailers.map(([k, v]) => `${k}: ${v.trim()}`).join("\n") + "\n";
  }
  return msg;
}

/**
 * Appends trailers to a message the way `git interpret-trailers --trailer` does: into the
 * existing trailer block if there is one, otherwise as a new paragraph.
 */
export function appendTrailers(message: string, trailers: [string, string][]): string {
  let msg = message.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (!trailers.length) return msg + "\n";
  for (const [k, v] of trailers) checkTrailer(k, v);
  const ls = lines(msg + "\n");
  const block = findTrailerBlock(ls);
  const add = trailers.map(([k, v]) => `${k}: ${v.trim()}`).join("\n");
  if (block && block[1] === ls.length) msg += "\n" + add + "\n";
  else msg += "\n\n" + add + "\n";
  return msg;
}
