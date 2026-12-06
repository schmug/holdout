#!/usr/bin/env node
// Watchdog for scripts/real.mjs. The Worker (wrangler) and the emulator run in their own process
// groups, so they would outlive a real.mjs that is killed with SIGKILL. This process notices when
// its parent is gone, asks the still-running Worker to clean up the run's repos (revoke open tokens,
// delete every repo with the prefix), then stops exactly the process groups it was given.
//
//   node scripts/lib/watchdog.mjs <parentPid> <apiUrl> <repoPrefix> <logFile> <pgid> [<pgid>...]
//
// real.mjs stops the watchdog itself after a normal cleanup, so the cleanup never runs twice.
import fs from 'node:fs';

const [parentPid, api, prefix, logFile, ...pgids] = process.argv.slice(2);
const log = (s) => {
  try {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${s}\n`, { mode: 0o600 });
  } catch {
    /* best effort */
  }
};
const alive = (pid) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const groupAlive = (pgid) => {
  try {
    process.kill(-Number(pgid), 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.on('SIGTERM', () => process.exit(0)); // real.mjs is done and cleaned up itself
process.on('SIGINT', () => {}); // a terminal Ctrl-C is for real.mjs, not for us

for (;;) {
  await sleep(1000);
  if (alive(parentPid)) continue;
  log(`parent ${parentPid} is gone: cleaning up ${prefix}* through ${api}`);
  try {
    const res = await fetch(`${api}/api/cleanup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefix }), signal: AbortSignal.timeout(180_000) });
    const j = await res.json().catch(() => ({}));
    log(`cleanup: HTTP ${res.status}; deleted ${j.deleted?.length ?? '?'}, already gone ${j.alreadyGone?.length ?? '?'}, failed ${j.failed?.length ?? '?'}, pending ${j.pending?.length ?? '?'}`);
  } catch (e) {
    log(`cleanup failed: ${String(e?.message ?? e).replace(/art_v\d+_[A-Za-z0-9_]{8,}\S*/g, '<redacted>')} (run: npm run demo:real -- --cleanup-stale)`);
  }
  for (const g of pgids) {
    try {
      process.kill(-Number(g), 'SIGTERM');
    } catch {
      /* gone */
    }
  }
  for (let i = 0; i < 80 && pgids.some(groupAlive); i++) await sleep(100);
  for (const g of pgids.filter(groupAlive)) {
    try {
      process.kill(-Number(g), 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  log(`stopped process groups ${pgids.join(', ')}`);
  process.exit(0);
}
