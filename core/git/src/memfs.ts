// Minimal promise-based in-memory filesystem: the subset isomorphic-git needs
// (readFile, writeFile, mkdir, rmdir, unlink, stat, lstat, readdir, readlink, symlink).
// Only web APIs, so it runs unchanged in Node and in workerd.
//
// isomorphic-git wraps any object whose `promises` property is enumerable and whose
// readFile() returns a promise. Errors carry a Node-style `code` (ENOENT, EEXIST, ...),
// which is all isomorphic-git inspects. They are created without a stack trace because
// "file not found" is a hot path: every read of a packed object first probes the loose
// object path.

export interface MemStats {
  type: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  mtime: Date;
  ctime: Date;
  uid: number;
  gid: number;
  dev: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

interface FileNode {
  kind: "file";
  data: Uint8Array;
  ino: number;
  mtimeMs: number;
}
interface LinkNode {
  kind: "symlink";
  target: string;
  ino: number;
  mtimeMs: number;
}
interface DirNode {
  kind: "dir";
  children: Map<string, Node>;
  ino: number;
  mtimeMs: number;
}
type Node = FileNode | LinkNode | DirNode;

function fsError(code: string, op: string, path: string): Error {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  const err = new Error(`${code}: ${op} '${path}'`) as Error & { code: string; path: string; syscall: string };
  Error.stackTraceLimit = limit;
  err.code = code;
  err.path = path;
  err.syscall = op;
  return err;
}

function splitPath(path: unknown, op: string): string[] {
  if (typeof path !== "string" || path.length === 0) throw fsError("EINVAL", op, String(path));
  const parts: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function wantsUtf8(opts: unknown): boolean {
  if (typeof opts === "string") return opts === "utf8" || opts === "utf-8";
  if (opts && typeof opts === "object" && "encoding" in opts) {
    const e = (opts as { encoding?: string }).encoding;
    return e === "utf8" || e === "utf-8";
  }
  return false;
}

function toBytes(data: unknown): Uint8Array {
  if (typeof data === "string") return textEncoder.encode(data);
  if (data instanceof Uint8Array) return new Uint8Array(data); // copy: callers may reuse pooled buffers
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  throw fsError("EINVAL", "writeFile", "<data>");
}

export class MemFS {
  private root: DirNode;
  private nextIno = 1;
  private bytes = 0;
  private files = 0;
  /** The promise API isomorphic-git looks for (must be an enumerable own property). */
  readonly promises: MemFSPromises;

  constructor() {
    this.root = { kind: "dir", children: new Map(), ino: this.nextIno++, mtimeMs: Date.now() };
    this.promises = new MemFSPromises(this); // class fields are enumerable own properties
  }

  /** Total bytes held in regular files, and the number of files. */
  usage(): { bytes: number; files: number } {
    return { bytes: this.bytes, files: this.files };
  }

  // ---- synchronous core (the promise API wraps these) ----

  lookup(path: string, op: string, followLast = true): Node | undefined {
    const parts = splitPath(path, op);
    let node: Node = this.root;
    for (let i = 0; i < parts.length; i++) {
      if (node.kind !== "dir") throw fsError("ENOTDIR", op, path);
      const next = node.children.get(parts[i]);
      if (!next) return undefined;
      node = next;
      if (node.kind === "symlink" && (followLast || i < parts.length - 1)) {
        const target = node.target.startsWith("/") ? node.target : "/" + parts.slice(0, i).join("/") + "/" + node.target;
        const resolved = this.lookup(target, op, true);
        if (!resolved) return undefined;
        node = resolved;
      }
    }
    return node;
  }

  private parentOf(path: string, op: string): { dir: DirNode; name: string } {
    const parts = splitPath(path, op);
    if (parts.length === 0) throw fsError("EEXIST", op, path);
    const name = parts.pop() as string;
    const dir = this.lookup("/" + parts.join("/"), op);
    if (!dir) throw fsError("ENOENT", op, path);
    if (dir.kind !== "dir") throw fsError("ENOTDIR", op, path);
    return { dir, name };
  }

  readFileSync(path: string, opts?: unknown): Uint8Array | string {
    const node = this.lookup(path, "open");
    if (!node) throw fsError("ENOENT", "open", path);
    if (node.kind === "dir") throw fsError("EISDIR", "read", path);
    if (node.kind !== "file") throw fsError("ENOENT", "open", path);
    return wantsUtf8(opts) ? textDecoder.decode(node.data) : node.data;
  }

  writeFileSync(path: string, data: unknown): void {
    const { dir, name } = this.parentOf(path, "open");
    const existing = dir.children.get(name);
    if (existing && existing.kind === "dir") throw fsError("EISDIR", "open", path);
    const bytes = toBytes(data);
    if (existing && existing.kind === "file") {
      this.bytes += bytes.byteLength - existing.data.byteLength;
      existing.data = bytes;
      existing.mtimeMs = Date.now();
      return;
    }
    dir.children.set(name, { kind: "file", data: bytes, ino: this.nextIno++, mtimeMs: Date.now() });
    this.bytes += bytes.byteLength;
    this.files++;
  }

  mkdirSync(path: string): void {
    const { dir, name } = this.parentOf(path, "mkdir");
    if (dir.children.has(name)) throw fsError("EEXIST", "mkdir", path);
    dir.children.set(name, { kind: "dir", children: new Map(), ino: this.nextIno++, mtimeMs: Date.now() });
  }

  mkdirpSync(path: string): void {
    const parts = splitPath(path, "mkdir");
    let node: DirNode = this.root;
    for (const part of parts) {
      let next = node.children.get(part);
      if (!next) {
        next = { kind: "dir", children: new Map(), ino: this.nextIno++, mtimeMs: Date.now() };
        node.children.set(part, next);
      }
      if (next.kind !== "dir") throw fsError("ENOTDIR", "mkdir", path);
      node = next;
    }
  }

  rmdirSync(path: string): void {
    const { dir, name } = this.parentOf(path, "rmdir");
    const node = dir.children.get(name);
    if (!node) throw fsError("ENOENT", "rmdir", path);
    if (node.kind !== "dir") throw fsError("ENOTDIR", "rmdir", path);
    if (node.children.size > 0) throw fsError("ENOTEMPTY", "rmdir", path);
    dir.children.delete(name);
  }

  unlinkSync(path: string): void {
    const { dir, name } = this.parentOf(path, "unlink");
    const node = dir.children.get(name);
    if (!node) throw fsError("ENOENT", "unlink", path);
    if (node.kind === "dir") throw fsError("EPERM", "unlink", path);
    if (node.kind === "file") {
      this.bytes -= node.data.byteLength;
      this.files--;
    }
    dir.children.delete(name);
  }

  readdirSync(path: string): string[] {
    const node = this.lookup(path, "scandir");
    if (!node) throw fsError("ENOENT", "scandir", path);
    if (node.kind !== "dir") throw fsError("ENOTDIR", "scandir", path);
    return [...node.children.keys()];
  }

  statSync(path: string, follow = true): MemStats {
    const node = this.lookup(path, follow ? "stat" : "lstat", follow);
    if (!node) throw fsError("ENOENT", follow ? "stat" : "lstat", path);
    const type = node.kind;
    const size = node.kind === "file" ? node.data.byteLength : node.kind === "symlink" ? node.target.length : 0;
    const mode = node.kind === "dir" ? 0o40755 : node.kind === "symlink" ? 0o120000 : 0o100644;
    return {
      type,
      mode,
      size,
      ino: node.ino,
      mtimeMs: node.mtimeMs,
      ctimeMs: node.mtimeMs,
      mtime: new Date(node.mtimeMs),
      ctime: new Date(node.mtimeMs),
      uid: 1,
      gid: 1,
      dev: 1,
      isFile: () => type === "file",
      isDirectory: () => type === "dir",
      isSymbolicLink: () => type === "symlink",
    };
  }

  readlinkSync(path: string): string {
    const node = this.lookup(path, "readlink", false);
    if (!node) throw fsError("ENOENT", "readlink", path);
    if (node.kind !== "symlink") throw fsError("EINVAL", "readlink", path);
    return node.target;
  }

  symlinkSync(target: string, path: string): void {
    const { dir, name } = this.parentOf(path, "symlink");
    if (dir.children.has(name)) throw fsError("EEXIST", "symlink", path);
    dir.children.set(name, { kind: "symlink", target, ino: this.nextIno++, mtimeMs: Date.now() });
  }

  existsSync(path: string): boolean {
    try {
      return this.lookup(path, "stat") !== undefined;
    } catch {
      return false;
    }
  }
}

/** Async facade. Every method is `async`, so a synchronous throw becomes a rejection. */
class MemFSPromises {
  private readonly m: MemFS;
  constructor(m: MemFS) {
    this.m = m;
  }
  async readFile(path: string, opts?: unknown): Promise<Uint8Array | string> {
    return this.m.readFileSync(path, opts);
  }
  async writeFile(path: string, data: unknown, _opts?: unknown): Promise<void> {
    this.m.writeFileSync(path, data);
  }
  async mkdir(path: string, opts?: unknown): Promise<void> {
    if (opts && typeof opts === "object" && (opts as { recursive?: boolean }).recursive) this.m.mkdirpSync(path);
    else this.m.mkdirSync(path);
  }
  // One declared parameter on purpose: isomorphic-git treats rmdir.length > 1 as "supports recursive".
  async rmdir(path: string): Promise<void> {
    this.m.rmdirSync(path);
  }
  async unlink(path: string): Promise<void> {
    this.m.unlinkSync(path);
  }
  async stat(path: string, _opts?: unknown): Promise<MemStats> {
    return this.m.statSync(path, true);
  }
  async lstat(path: string, _opts?: unknown): Promise<MemStats> {
    return this.m.statSync(path, false);
  }
  async readdir(path: string, _opts?: unknown): Promise<string[]> {
    return this.m.readdirSync(path);
  }
  async readlink(path: string, _opts?: unknown): Promise<string> {
    return this.m.readlinkSync(path);
  }
  async symlink(target: string, path: string): Promise<void> {
    this.m.symlinkSync(target, path);
  }
}
