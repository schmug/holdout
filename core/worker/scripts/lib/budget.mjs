// Artifacts operation budget for one real scenario run (npm run demo:real).
//
// Model, the same upper bound as probes/real-artifacts: every Workers-binding call (get() included)
// and every git smart-HTTP request (GET info/refs, POST git-upload-pack, POST git-receive-pack)
// counts as one operation. (The metrics docs record coarser actions: create, fork, push, pull,
// delete; the real bill is likely lower.)
//
// Calibration: the emulator e2e in receipts mode meters every binding call and git request the
// Worker makes (GET /api/ops) and counts every request the emulator served (the agents' git CLI
// and the audit clones included). results/e2e-receipts-report.json holds the latest measurement;
// MEASURED below is the one committed with this file. Real-only work is modelled on top.
import fs from 'node:fs';

/**
 * npm run e2e -- --events=receipts, 2026-10-03, emulator (103/103 checks; results/e2e-receipts-report.json).
 * The demo acts only (B1-B9 and B5, the probes and the checks between them); the adversarial act is not
 * part of npm run demo:real and is measured separately (opsEmulatorLogAdversarial: 388).
 */
export const MEASURED = {
  source: 'e2e receipts mode, 2026-10-03',
  claims: 29, // 27 scenario attempts (B8 and B9 included) + the CRL probe + the receipt probe
  total: 926,
  byKind: {
    'rest:GET /repos/:name': 185,
    'rest:POST /tokens': 90,
    'rest:DELETE /tokens/:id': 95,
    'rest:POST /repos/:name/fork': 29,
    'rest:GET /repos/:name/log': 29,
    'rest:POST /repos': 6,
    'git:info-refs': 256,
    'git:upload-pack': 119,
    'git:receive-pack': 117,
  },
};

const LABEL = {
  'rest:GET /repos/:name': 'get()',
  'rest:POST /tokens': 'createToken()',
  'rest:DELETE /tokens/:id': 'revokeToken()',
  'rest:POST /repos/:name/fork': 'fork()',
  'rest:GET /repos/:name/log': 'log()',
  'rest:POST /repos': 'create()',
  'rest:DELETE /repos/:name': 'delete()',
  'rest:GET /repos': 'list()',
  'git:info-refs': 'GET info/refs',
  'git:upload-pack': 'POST git-upload-pack',
  'git:receive-pack': 'POST git-receive-pack',
};

/** The measurement from a receipts-mode e2e report, if there is one; else MEASURED. */
export function loadMeasured(reportPath) {
  try {
    const r = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const log = r.opsEmulatorLog;
    if (!log?.total || r.events !== 'receipts' || r.summary?.passed !== r.summary?.total) return MEASURED;
    const claims = Object.values(r.swarm ?? {}).reduce((n, v) => n + (v.claims ?? 0), 0) + 2;
    return { source: `e2e receipts mode, ${String(r.finishedAt ?? r.startedAt ?? '').slice(0, 10)}`, claims, total: log.total, byKind: log.byKind };
  } catch {
    return MEASURED;
  }
}

/**
 * The estimate, line by line.
 *   forkPollsPerClaim  extra get() calls while a real fork is still forking (FORK_IN_PROGRESS); the
 *                      adapter backs off 300 ms, 500, 800, 1200, 1600, 2000, 2500 ms...: ~6 calls cover ~9 s
 *   conformance        the adapter contract run first against the real binding
 *   revocationRetries  pushes with the revoked token, 1/s, until refused (up to 20 s)
 *   margin             re-races and retries vary from run to run
 */
export function estimate({ measured = MEASURED, forkPollsPerClaim = 6, conformance = 38, revocationRetries = 20, margin = 0.2, cap } = {}) {
  const claims = measured.claims;
  const cleanupRepos = 6 + claims + 2; // 3 trunks + 3 oracles, one fork per claim, the conformance pair
  const control = Object.entries(measured.byKind).filter(([k]) => k.startsWith('rest:'));
  const git = Object.entries(measured.byKind).filter(([k]) => k.startsWith('git:'));
  const sum = (xs) => xs.reduce((n, [, v]) => n + v, 0);
  const lines = [
    { what: `scenario as measured on the emulator (${claims} claims; ${measured.source})`, ops: measured.total, group: 'scenario' },
    { what: `  control plane: ${control.map(([k, v]) => `${LABEL[k] ?? k} ${v}`).join(', ')}`, ops: sum(control), detail: true },
    { what: `  git HTTP: ${git.map(([k, v]) => `${LABEL[k] ?? k} ${v}`).join(', ')}`, ops: sum(git), detail: true },
    { what: `real forks are asynchronous: ~${forkPollsPerClaim} get() per claim while FORK_IN_PROGRESS`, ops: claims * forkPollsPerClaim, group: 'real' },
    { what: 'adapter conformance check against the real binding (first)', ops: conformance, group: 'real' },
    { what: `cleanup: delete ${cleanupRepos} repos, revoke open tokens, 2 listings`, ops: cleanupRepos + 8, group: 'real' },
    { what: 'revocation lag: retry the revoked token 1/s until refused (<= 20 s)', ops: revocationRetries, group: 'real' },
    { what: 'preflight: cf artifacts namespaces list', ops: 1, group: 'real' },
  ];
  const subtotal = lines.filter((l) => !l.detail).reduce((n, l) => n + l.ops, 0);
  const marginOps = Math.ceil(subtotal * margin);
  const total = subtotal + marginOps;
  const hardCap = cap ?? Math.ceil((total * 1.35) / 100) * 100;
  // Requests the Worker does not see (the e2e's audit clones and revoked-token pushes, the cf CLI):
  // the Worker's MAX_OPS is the hard cap minus these.
  const outsideWorker = revocationRetries + 12 + 1;
  return { lines, subtotal, margin: marginOps, total, cap: hardCap, workerCap: hardCap - outsideWorker, outsideWorker, claims, cleanupRepos };
}

export function formatBudget(est, { allowance = 10_000, pricePer1k = 0.15 } = {}) {
  const n = (x) => x.toLocaleString('en-US');
  const out = ['Artifacts operations for one real run (upper bound: every binding call and git HTTP request counts as 1)'];
  for (const l of est.lines) out.push(`  ${l.detail ? ' ' : l.group === 'real' ? '+' : ' '} ${l.what.padEnd(96)} ${n(l.ops).padStart(6)}`);
  out.push(`    ${'subtotal'.padEnd(96)} ${n(est.subtotal).padStart(6)}`);
  out.push(`  + ${'margin for re-races and retries (20%)'.padEnd(96)} ${n(est.margin).padStart(6)}`);
  out.push(`    ${'ESTIMATE'.padEnd(96)} ${n(est.total).padStart(6)}`);
  out.push(`    ${`HARD CAP (the Worker refuses work beyond ${n(est.workerCap)} of its own; the rest is the scripts' git)`.padEnd(96)} ${n(est.cap).padStart(6)}`);
  const pct = ((est.total / allowance) * 100).toFixed(1);
  out.push(`  Billing (from Oct 14, 2026): ${n(allowance)} operations and 1 GB per month are included, then $${pricePer1k.toFixed(2)} per 1,000.`);
  out.push(`  This run: ~${pct}% of the monthly allowance; $${((est.total / 1000) * pricePer1k).toFixed(2)} if it were all billed. Storage: well under 10 MB, deleted at the end.`);
  return out.join('\n');
}
