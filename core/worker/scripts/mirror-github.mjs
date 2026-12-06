#!/usr/bin/env node
// Mirror the gated canonical main to GitHub (merge gate v1: run by the owner, never by the gate Worker).
//
//   node scripts/mirror-github.mjs --expect <sha>            plan only (default): prints what it would push
//   node scripts/mirror-github.mjs --expect <sha> --push     pushes <sha> to github main
//
// <sha> is the gate's main (GET /gate on the gate Worker, or the gate.landed log line). The script
// refuses unless canonical main (remote `origin`) equals <sha> and GitHub main is an ancestor of it,
// and pushes with --force-with-lease pinned to the GitHub main it read (a CAS: a concurrent push
// to GitHub makes it fail instead of overwriting). Credentials: whatever git already uses for the
// two remotes; this script never reads, prints or passes a token.
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const expect = opt('--expect');
const push = args.includes('--push');
const canonicalRemote = opt('--canonical') ?? 'origin';
const githubRemote = opt('--github') ?? 'github';
const OID = /^[0-9a-f]{40}$/;
const die = (m) => { console.error(`mirror: ${m}`); process.exit(1); };
const git = (...a) => {
  const r = spawnSync('git', a, { encoding: 'utf8' });
  if (r.status !== 0) die(`git ${a[0]} failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  return r.stdout.trim();
};
const remoteMain = (remote) => {
  const line = git('ls-remote', remote, 'refs/heads/main');
  return line ? line.split(/\s+/)[0] : null;
};

if (!expect || !OID.test(expect)) die('--expect <40-hex sha> (the gate main) is required');
const canon = remoteMain(canonicalRemote);
if (canon !== expect) die(`canonical main on ${canonicalRemote} is ${canon}, not the expected gate main ${expect}`);
git('fetch', '--quiet', canonicalRemote, expect);
const gh = remoteMain(githubRemote);
if (gh === expect) { console.log(`mirror: ${githubRemote} main is already ${expect}`); process.exit(0); }
if (gh) {
  git('fetch', '--quiet', githubRemote, gh);
  const anc = spawnSync('git', ['merge-base', '--is-ancestor', gh, expect]);
  if (anc.status !== 0) die(`${githubRemote} main ${gh} is not an ancestor of ${expect}; not a fast-forward, refusing`);
}
const cmd = ['push', `--force-with-lease=refs/heads/main:${gh ?? ''}`, githubRemote, `${expect}:refs/heads/main`];
if (!push) { console.log(`mirror (plan): git ${cmd.join(' ')}\nre-run with --push to execute`); process.exit(0); }
git(...cmd);
console.log(`mirror: ${githubRemote} main ${gh ?? '(none)'} -> ${expect}`);
