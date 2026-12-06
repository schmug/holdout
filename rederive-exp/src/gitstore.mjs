// Minimal git object store around a real bare repository.
//
// Blobs/trees/commits are written as standard zlib-deflated loose objects in-process (the
// format is trivial and this avoids hundreds of process spawns per run). The textual
// merge itself is always done by real git: `git merge-tree --write-tree` (merge-ort),
// i.e. exactly what `git cherry-pick` would do with the change's parent as merge base.
// Objects git writes (merged blobs/trees) are read back from the loose object store.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GIT_CONFIG = path.resolve(HERE, '..', '.gitcfg', 'gitconfig');

export function gitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: GIT_CONFIG,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'holdout-rederive-exp',
    GIT_AUTHOR_EMAIL: 'rederive-exp@example.invalid',
    GIT_COMMITTER_NAME: 'holdout-rederive-exp',
    GIT_COMMITTER_EMAIL: 'rederive-exp@example.invalid',
  };
}

const ENTRY_MODE_FILE = '100644';
const ENTRY_MODE_DIR = '40000';

export class GitStore {
  constructor(dir) {
    this.dir = dir;
    this.gitDir = path.join(dir, 'repo.git');
    this.env = gitEnv();
    fs.mkdirSync(dir, { recursive: true });
    const r = spawnSync('git', ['init', '-q', '--bare', this.gitDir], { env: this.env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`);
    this.objDir = path.join(this.gitDir, 'objects');
    this.blobs = new Map(); // oid -> string
    this.trees = new Map(); // oid -> [{mode, name, oid}]
    this.written = new Set();
  }

  writeObject(type, buf) {
    const store = Buffer.concat([Buffer.from(`${type} ${buf.length}\0`), buf]);
    const oid = crypto.createHash('sha1').update(store).digest('hex');
    if (!this.written.has(oid)) {
      const d = path.join(this.objDir, oid.slice(0, 2));
      const f = path.join(d, oid.slice(2));
      if (!fs.existsSync(f)) {
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(f, zlib.deflateSync(store, { level: 1 }));
      }
      this.written.add(oid);
    }
    return oid;
  }

  writeBlob(content) {
    const oid = this.writeObject('blob', Buffer.from(content, 'utf8'));
    this.blobs.set(oid, content);
    return oid;
  }

  /** files: Map 'dir/name' -> content. Returns { oid, sub: Map(topDir -> oid) }. */
  writeTree(files) {
    const root = new Map();
    for (const [p, content] of files) {
      const parts = p.split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!node.has(parts[i])) node.set(parts[i], new Map());
        node = node.get(parts[i]);
      }
      node.set(parts[parts.length - 1], content);
    }
    const sub = new Map();
    const write = (node, depth, name) => {
      const entries = [];
      for (const [n, v] of node) {
        if (v instanceof Map) entries.push({ mode: ENTRY_MODE_DIR, name: n, oid: write(v, depth + 1, n) });
        else entries.push({ mode: ENTRY_MODE_FILE, name: n, oid: this.writeBlob(v) });
      }
      // git orders entries by name, comparing directories as if they ended with '/'
      const key = (e) => (e.mode === ENTRY_MODE_DIR ? `${e.name}/` : e.name);
      entries.sort((a, z) => (Buffer.compare(Buffer.from(key(a)), Buffer.from(key(z)))));
      const buf = Buffer.concat(entries.map((e) => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.oid, 'hex')])));
      const oid = this.writeObject('tree', buf);
      this.trees.set(oid, entries);
      if (depth === 1) sub.set(name, oid);
      return oid;
    };
    const oid = write(root, 0, '');
    return { oid, sub };
  }

  writeCommit(tree, parents, message) {
    const lines = [`tree ${tree}`];
    for (const p of parents) lines.push(`parent ${p}`);
    lines.push('author holdout-rederive-exp <rederive-exp@example.invalid> 1700000000 +0000');
    lines.push('committer holdout-rederive-exp <rederive-exp@example.invalid> 1700000000 +0000');
    lines.push('', message, '');
    return this.writeObject('commit', Buffer.from(lines.join('\n'), 'utf8'));
  }

  readObject(oid) {
    const f = path.join(this.objDir, oid.slice(0, 2), oid.slice(2));
    let raw;
    try {
      raw = zlib.inflateSync(fs.readFileSync(f));
    } catch {
      // fall back to git for anything not stored loose
      const t = spawnSync('git', ['--git-dir', this.gitDir, 'cat-file', '-t', oid], { env: this.env, encoding: 'utf8' }).stdout.trim();
      const body = spawnSync('git', ['--git-dir', this.gitDir, 'cat-file', t, oid], { env: this.env }).stdout;
      return { type: t, body };
    }
    const nul = raw.indexOf(0);
    const [type] = raw.subarray(0, nul).toString().split(' ');
    return { type, body: raw.subarray(nul + 1) };
  }

  readTreeEntries(oid) {
    if (this.trees.has(oid)) return this.trees.get(oid);
    const { type, body } = this.readObject(oid);
    if (type !== 'tree') throw new Error(`${oid} is a ${type}, not a tree`);
    const entries = [];
    let i = 0;
    while (i < body.length) {
      const sp = body.indexOf(0x20, i);
      const nul = body.indexOf(0, sp);
      const mode = body.subarray(i, sp).toString();
      const name = body.subarray(sp + 1, nul).toString();
      const eoid = body.subarray(nul + 1, nul + 21).toString('hex');
      entries.push({ mode, name, oid: eoid });
      i = nul + 21;
    }
    this.trees.set(oid, entries);
    return entries;
  }

  readBlob(oid) {
    if (this.blobs.has(oid)) return this.blobs.get(oid);
    const { body } = this.readObject(oid);
    const s = body.toString('utf8');
    this.blobs.set(oid, s);
    return s;
  }

  /** Returns { files: Map(path -> content), sub: Map(topDir -> oid) }. */
  readTree(oid) {
    const files = new Map();
    const sub = new Map();
    const walk = (toid, prefix, depth) => {
      for (const e of this.readTreeEntries(toid)) {
        const p = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.mode === ENTRY_MODE_DIR || e.mode === '040000') {
          if (depth === 0) sub.set(e.name, e.oid);
          walk(e.oid, p, depth + 1);
        } else {
          files.set(p, this.readBlob(e.oid));
        }
      }
    };
    walk(oid, '', 0);
    return { files, sub };
  }

  /**
   * 3-way merge of commit `theirs` onto commit `ours` with explicit merge base (cherry-pick
   * semantics). Returns { clean, tree, conflicts: [paths] }.
   */
  mergeTree(base, ours, theirs) {
    const r = spawnSync('git', ['--git-dir', this.gitDir, 'merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${base}`, ours, theirs], { env: this.env, encoding: 'utf8' });
    if (r.status !== 0 && r.status !== 1) throw new Error(`git merge-tree failed (${r.status}): ${r.stderr}`);
    const lines = r.stdout.split('\n');
    const tree = lines[0].trim();
    const conflicts = [];
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) break;
      conflicts.push(l);
    }
    return { clean: r.status === 0, tree, conflicts };
  }

  fsck() {
    return spawnSync('git', ['--git-dir', this.gitDir, 'fsck', '--strict'], { env: this.env, encoding: 'utf8' });
  }

  destroy() {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
