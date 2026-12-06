// @holdout/git: the GitEngine (see README.md). Runs unchanged in Node 22 and in workerd
// (compatibility flag nodejs_compat, for Buffer).
export { GitEngine } from "./engine.ts";
export type {
  CommitInfo,
  FileEntry,
  Files,
  GitEngineOptions,
  MergeResult,
  PushRefResult,
  PushResult,
  PushUpdate,
  Remote,
  Signature,
} from "./engine.ts";
export type { BlameLine } from "./blame.ts";
export { appendTrailers, formatMessage, parseTrailerList, parseTrailers } from "./trailers.ts";
export { GitEngineError, type GitErrorCode } from "./errors.ts";
export { EMPTY_TREE, ZERO_OID } from "./bytes.ts";
