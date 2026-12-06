// Issues (docs/issues.md): LedgerDO's issue tables run against node:sqlite standing in for
// ctx.storage.sql; claims, expiry, close-on-live, export round-trip; MCP tool list; body shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { load } from './_bundle.mjs';

const { LedgerDO } = await load('src/do/ledger.ts');
const mcp = await load('src/mcp.ts');
const issues = await load('src/issues.ts');

/** The subset of SqlStorage that LedgerDO uses: exec(sql, ...args) -> {toArray, one, rowsWritten}. */
function fakeSql() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...args) {
      const st = db.prepare(query);
      const write = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(query);
      let rows = [];
      let rowsWritten = 0;
      if (st.columns().length) {
        rows = st.all(...args).map((r) => ({ ...r }));
        if (write) rowsWritten = rows.length;
      } else {
        rowsWritten = Number(st.run(...args).changes);
      }
      return {
        rowsWritten,
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0];
        },
      };
    },
  };
}

function newLedger(env = {}) {
  return new LedgerDO({ storage: { sql: fakeSql() } }, env);
}

const T0 = 1_700_000_000_000;

test('issue lifecycle: create, list (status + label filters), get with events, claim, comment, close', () => {
  const L = newLedger();
  const a = L.createIssue({ project: 'shop', title: 'Fix totals', body: 'b', labels: ['bug'], actor: 'operator', now: T0 });
  const b = L.createIssue({ project: 'shop', title: 'Docs', body: 'b', labels: ['docs'], actor: 'agent:alice', now: T0 + 1 });
  L.createIssue({ project: 'other', title: 'Elsewhere', body: '', labels: [], actor: 'operator', now: T0 + 2 });
  assert.equal(a.id, 'iss_1');
  assert.equal(b.id, 'iss_2');
  assert.equal(a.status, 'open');
  assert.deepEqual(a.labels, ['bug']);
  assert.deepEqual(L.listIssues({ project: 'shop', now: T0 }).map((i) => i.id), ['iss_1', 'iss_2']);
  assert.deepEqual(L.listIssues({ project: 'shop', label: 'docs', now: T0 }).map((i) => i.id), ['iss_2']);

  const c = L.claimIssue({ id: a.id, actor: 'agent:alice', now: T0 + 10, ttlMs: 60_000 });
  assert.equal(c.status, 200);
  assert.equal(c.issue.status, 'claimed');
  assert.equal(c.issue.claimedBy, 'agent:alice');
  assert.equal(c.issue.claimExpiresAt, T0 + 10 + 60_000);
  assert.deepEqual(L.listIssues({ project: 'shop', status: 'claimed', now: T0 + 11 }).map((i) => i.id), ['iss_1']);

  const m = L.commentIssue({ id: a.id, actor: 'agent:alice', body: 'on it', now: T0 + 20, ttlMs: 60_000 });
  assert.equal(m.status, 200);
  assert.equal(m.issue.claimExpiresAt, T0 + 20 + 60_000, "the claimer's comment extends the claim");

  const denied = L.closeIssue({ id: a.id, actor: 'agent:bob', operator: false, reason: 'mine now', now: T0 + 30 });
  assert.equal(denied.status, 403, 'an agent closes only what it claimed or created');
  const x = L.closeIssue({ id: a.id, actor: 'agent:alice', operator: false, reason: 'fixed', commit: 'a'.repeat(40), now: T0 + 40 });
  assert.equal(x.status, 200);
  assert.equal(x.issue.status, 'closed');
  assert.equal(x.issue.closedReason, 'fixed');
  assert.equal(L.closeIssue({ id: a.id, actor: 'operator', operator: true, reason: 'again', now: T0 + 41 }).status, 409);

  const g = L.getIssue(a.id, T0 + 50);
  assert.deepEqual(g.events.map((e) => e.type), ['created', 'claimed', 'commented', 'closed']);
  assert.equal(g.events.at(-1).data.commit, 'a'.repeat(40));
  assert.equal(L.getIssue('iss_99', T0), null);
});

test('claims are exclusive: a second claimant gets 409; the holder re-claims; expiry re-opens', () => {
  const L = newLedger();
  const i = L.createIssue({ project: 'shop', title: 't', body: '', labels: [], actor: 'operator', now: T0 });
  assert.equal(L.claimIssue({ id: i.id, actor: 'agent:alice', now: T0, ttlMs: 1000 }).status, 200);
  const lost = L.claimIssue({ id: i.id, actor: 'agent:bob', now: T0 + 500, ttlMs: 1000 });
  assert.equal(lost.status, 409);
  assert.equal(lost.issue.claimedBy, 'agent:alice');
  assert.equal(L.claimIssue({ id: i.id, actor: 'agent:alice', now: T0 + 600, ttlMs: 1000 }).status, 200, 'the holder may renew');
  assert.equal(L.claimIssue({ id: 'iss_404', actor: 'agent:bob', now: T0, ttlMs: 1000 }).status, 404);
  // alice renewed at +600, so her claim lapses at +1600
  assert.equal(L.getIssue(i.id, T0 + 1599).issue.status, 'claimed');
  const g = L.getIssue(i.id, T0 + 1600);
  assert.equal(g.issue.status, 'open');
  assert.equal(g.issue.claimedBy, null);
  assert.equal(g.events.at(-1).type, 'claim.expired');
  assert.equal(L.claimIssue({ id: i.id, actor: 'agent:bob', now: T0 + 1700, ttlMs: 1000 }).issue.claimedBy, 'agent:bob');
});

test('a promoted issue closes when its intent reaches live, and only then', async () => {
  const L = newLedger();
  const i = L.createIssue({ project: 'shop', title: 't', body: '', labels: [], actor: 'operator', now: T0 });
  assert.equal(L.linkIssueIntent({ id: i.id, intentId: 'int_abc', actor: 'operator', now: T0 + 1 }).status, 200);
  const base = { id: 'int_abc', project: 'shop', title: 't', createdAt: T0, summary: { hiddenCount: 3 } };
  await L.upsertIntent({ ...base, status: 'open' });
  await L.upsertIntent({ ...base, status: 'landing' });
  assert.equal(L.getIssue(i.id, T0 + 2).issue.status, 'open');
  await L.upsertIntent({ ...base, status: 'live' });
  const g = L.getIssue(i.id, T0 + 3);
  assert.equal(g.issue.status, 'closed');
  assert.equal(g.issue.intentId, 'int_abc');
  assert.match(g.issue.closedReason, /int_abc.*live/);
  assert.deepEqual(g.events.map((e) => e.type), ['created', 'promoted', 'closed']);
  // the intent's projection (summary) never reaches the issue
  assert.ok(!JSON.stringify(g).includes('hiddenCount'));
  await L.upsertIntent({ ...base, status: 'verified' });
  assert.equal(L.getIssue(i.id, T0 + 4).events.length, 3, 'closing is idempotent');
});

test('reopen: closed -> open with the claim cleared; events end closed,reopened; 409 when not closed; 403/404', () => {
  const L = newLedger();
  const i = L.createIssue({ project: 'shop', title: 't', body: '', labels: [], actor: 'agent:alice', now: T0 });
  L.claimIssue({ id: i.id, actor: 'agent:alice', now: T0 + 1, ttlMs: 60_000 });
  assert.equal(L.reopenIssue({ id: i.id, actor: 'operator', operator: true, reason: 'x', now: T0 + 2 }).status, 409, 'a claimed issue is not closed');
  L.closeIssue({ id: i.id, actor: 'agent:alice', operator: false, reason: 'fixed', now: T0 + 3 });
  assert.equal(L.reopenIssue({ id: i.id, actor: 'agent:bob', operator: false, reason: 'not fixed', now: T0 + 4 }).status, 403, 'an agent reopens only what it filed');
  const r = L.reopenIssue({ id: i.id, actor: 'agent:alice', operator: false, reason: 'regressed', now: T0 + 5 });
  assert.equal(r.status, 200);
  assert.equal(r.issue.status, 'open');
  assert.equal(r.issue.claimedBy, null);
  assert.equal(r.issue.claimExpiresAt, null);
  assert.equal(r.issue.closedReason, null);
  const g = L.getIssue(i.id, T0 + 6);
  assert.deepEqual(g.events.slice(-2).map((e) => e.type), ['closed', 'reopened']);
  assert.equal(g.events.at(-1).data.reason, 'regressed');
  assert.equal(L.reopenIssue({ id: i.id, actor: 'operator', operator: true, reason: 'again', now: T0 + 7 }).status, 409, 'a second reopen is 409');
  L.closeIssue({ id: i.id, actor: 'operator', operator: true, reason: 'done', now: T0 + 8 });
  assert.equal(L.reopenIssue({ id: i.id, actor: 'operator', operator: true, reason: 'op', now: T0 + 9 }).status, 200, 'the operator reopens any issue');
  assert.equal(L.reopenIssue({ id: 'iss_99', actor: 'operator', operator: true, reason: 'x', now: T0 }).status, 404);
});

test('a promoted issue reopened after its intent went live stays open when the intent moves to verified', async () => {
  const L = newLedger();
  const i = L.createIssue({ project: 'shop', title: 't', body: '', labels: [], actor: 'operator', now: T0 });
  L.linkIssueIntent({ id: i.id, intentId: 'int_abc', actor: 'operator', now: T0 + 1 });
  const base = { id: 'int_abc', project: 'shop', title: 't', createdAt: T0, summary: {} };
  await L.upsertIntent({ ...base, status: 'live' });
  assert.equal(L.getIssue(i.id, T0 + 2).issue.status, 'closed');
  const r = L.reopenIssue({ id: i.id, actor: 'operator', operator: true, reason: 'still broken', now: T0 + 3 });
  assert.equal(r.issue.intentId, 'int_abc', 'reopen keeps the promotion link');
  await L.upsertIntent({ ...base, status: 'live' });
  await L.upsertIntent({ ...base, status: 'verified' });
  const g = L.getIssue(i.id, T0 + 4);
  assert.equal(g.issue.status, 'open');
  assert.equal(g.events.at(-1).type, 'reopened');
});

test('export round-trips through import into a fresh ledger, and import is idempotent', () => {
  const A = newLedger();
  const i = A.createIssue({ project: 'shop', title: 'One', body: '## Task\nx', labels: ['bug', 'p1'], actor: 'operator', now: T0 });
  A.createIssue({ project: 'shop', title: 'Two', body: '', labels: [], actor: 'agent:alice', now: T0 + 1 });
  A.claimIssue({ id: i.id, actor: 'agent:alice', now: T0 + 2, ttlMs: 10 ** 9 });
  A.commentIssue({ id: i.id, actor: 'operator', body: 'note', now: T0 + 3, ttlMs: 10 ** 9 });
  const doc = A.exportIssues('shop');
  assert.equal(doc.format, 'holdout.issues/v1');
  assert.equal(doc.issues.length, 2);
  const text = JSON.stringify(doc);

  const B = newLedger();
  assert.deepEqual(B.importIssues(JSON.parse(text)), { imported: 2 });
  assert.equal(JSON.stringify(B.exportIssues('shop')), text);
  B.importIssues(JSON.parse(text));
  assert.equal(JSON.stringify(B.exportIssues('shop')), text, 're-importing changes nothing');
  assert.equal(B.createIssue({ project: 'shop', title: 'Three', body: '', labels: [], actor: 'operator', now: T0 + 9 }).id, 'iss_3', 'ids continue after imported ones');
  assert.throws(() => B.importIssues({ format: 'other', issues: [] }), /format/);
});

test('MCP tools/list has the seven issue tools next to the intent tools', async () => {
  const res = await mcp.handleMcp(new Request('http://localhost/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), {}, {});
  const names = (await res.json()).result.tools.map((t) => t.name);
  for (const n of ['create_issue', 'list_issues', 'get_issue', 'claim_issue', 'close_issue', 'comment_issue', 'reopen_issue', 'list_intents', 'claim_intent']) assert.ok(names.includes(n), n);
});

test('renderIssueBody keeps the prompt shape; validateLabels rejects junk', () => {
  const body = issues.renderIssueBody({
    task: 'Make totals round half-even.',
    pointers: ['src/cart.js:42'],
    constraints: ['no new deps'],
    acceptance: ['test/cart.test.js passes'],
    outOfScope: ['currency formatting'],
  });
  assert.equal(body, [
    '## Task', 'Make totals round half-even.', '',
    '## Pointers', '- src/cart.js:42', '',
    '## Constraints', '- no new deps', '',
    '## Acceptance', '- test/cart.test.js passes', '',
    '## Out of scope', '- currency formatting',
  ].join('\n'));
  assert.equal(issues.renderIssueBody({ body: 'raw' }), 'raw');
  assert.deepEqual(issues.validateLabels(['bug', 'area:cart']), ['bug', 'area:cart']);
  assert.throws(() => issues.validateLabels(['has space']), /label/);
  assert.throws(() => issues.validateLabels('bug'), /labels/);
});
