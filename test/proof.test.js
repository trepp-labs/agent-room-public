import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proofOf, unproven, WINDOW_MS } from '../src/coordinator/proof.js';
import { collect, enabled, kind } from '../src/inbox/sources/unproven.js';
import { SOURCES } from '../src/inbox/sources/index.js';
import { chipText, rowProofs } from '../src/ui/proof-chip.js';
import { createServer, HOST } from '../src/server.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const done = (result, fields = {}) => ({
  id: fields.id ?? 't1', title: 'Ship the deploy', agent: 'claude', status: 'done', result,
  updatedAt: new Date(NOW - DAY).toISOString(), ...fields,
});

test('each proof kind is read from the done text', () => {
  assert.deepEqual(proofOf(done('Merged https://github.com/trepp-labs/agent-room/pull/214 today')),
    { proven: true, kind: 'pr', evidence: 'PR #214' });
  for (const result of ['PR #214', 'see pull/214', 'PR 214 is up', 'merged #214']) {
    assert.deepEqual(proofOf(done(result)), { proven: true, kind: 'pr', evidence: 'PR #214' }, result);
  }
  assert.deepEqual(proofOf(done('pushed 9d7f164 to the branch')), { proven: true, kind: 'commit', evidence: '9d7f164' });
  const sha = 'a'.repeat(39) + '1';
  assert.equal(proofOf(done(`head ${sha}`)).evidence, sha);
  assert.deepEqual(proofOf(done('ran it: tests 12 pass')), { proven: true, kind: 'test-output', evidence: 'tests 12 pass' });
  assert.deepEqual(proofOf(done('924 tests passed')), { proven: true, kind: 'test-output', evidence: 'tests 924 pass' });
  assert.deepEqual(proofOf(done('3 tests passed, 0 failed')), { proven: true, kind: 'test-output', evidence: 'tests 3 pass' });
  assert.deepEqual(proofOf(done('notes at https://ci.trepp.dev/run/5.')), { proven: true, kind: 'link', evidence: 'https://ci.trepp.dev/run/5' });
  assert.deepEqual(proofOf(done('see https://docs.trepp.dev/?run=5')), { proven: true, kind: 'link', evidence: 'https://docs.trepp.dev/?run=5' });
  assert.equal(proofOf(done('run https://github.com/trepp-labs/agent-room/actions/runs/47553912153')).kind, 'link');
  assert.deepEqual(proofOf(done('https://github.com/trepp-labs/agent-room/commit/f16157d91266c07221515a459195f226f228486f')),
    { proven: true, kind: 'commit', evidence: 'f16157d91266c07221515a459195f226f228486f' });
});

test('false proof does not count: zero or failing tests, bare #N, placeholder links, UUID fragments', () => {
  for (const result of [
    'tests 0 pass', '0 tests passed', '3 tests passed, 5 failed', 'step #1 done', 'item #3 of 5',
    'http://localhost:4000/run/5', 'http://127.0.0.1:8080/x', 'https://example.com/run/5', 'https://www.example.org/a',
    'https://ci.invalid/run/5', 'https://intranet/run/5', 'https://trepp.dev', 'https://trepp.dev/',
    'task 1b2c3d4e-5f6a-4b7c-8d9e-0a1b2c3d4e5f done', 'id 1b2c3d4e-5f6a', 'tail 4b7c-0a1b2c3d4e5f',
  ]) {
    assert.deepEqual(proofOf(done(result)), { proven: false, kind: 'none', evidence: null }, result);
  }
});

test('no proof: empty, plain words, plain numbers, entities and short hex do not count', () => {
  for (const result of [null, '', 'All done, looks good', 'took 1234567 ms', 'defaced the cafe', 'abc1234'.slice(0, 6), 'a &#214; b']) {
    assert.deepEqual(proofOf(done(result)), { proven: false, kind: 'none', evidence: null }, String(result));
  }
  assert.equal(proofOf(null).kind, 'none');
});

test('unproven keeps done tasks with no proof from the last 7 days only', () => {
  const tasks = [
    done('All done', { id: 'fresh' }),
    done('All done', { id: 'edge', updatedAt: new Date(NOW - WINDOW_MS).toISOString() }),
    done('All done', { id: 'old', updatedAt: new Date(NOW - WINDOW_MS - 1).toISOString() }),
    done('PR #9', { id: 'proven' }),
    done('All done', { id: 'running', status: 'claimed' }),
    done('All done', { id: 'nodate', updatedAt: 'nope' }),
  ];
  assert.deepEqual(unproven(tasks, NOW).map((task) => task.id), ['fresh', 'edge']);
  assert.deepEqual(unproven(undefined, NOW), []);
});

function ctxOf(tasks, extra = {}) {
  return {
    coord: { state: { tasks: Object.fromEntries(tasks.map((task) => [task.id, task])) } },
    registry: { get: (id) => (id === 'claude' ? { name: 'Claude Hub' } : null) },
    store: { chats: [{ id: 'old-shared', shared: true, archivedAt: '2026-12-01T00:00:00Z' }, { id: 'shared-1', shared: true }] },
    now: () => NOW,
    ...extra,
  };
}

test('the source is on and says who marked what done, with a link to the live shared thread', () => {
  assert.equal(enabled, true);
  assert.ok(SOURCES.some((source) => source.kind === kind));
  const [item, ...rest] = collect(ctxOf([done('All done')]));
  assert.equal(rest.length, 0);
  assert.equal(item.id, 'unproven:t1');
  assert.equal(item.kind, 'unproven');
  assert.equal(item.agent, 'claude');
  assert.equal(item.text, "Claude Hub marked 'Ship the deploy' done, no proof attached");
  assert.equal(item.waiting, false);
  assert.equal(item.threadId, 'shared-1');
  assert.deepEqual(item.actions, ['open', 'skip']);
  assert.deepEqual(item.detail, { taskId: 't1' });
});

test('only an important task waits; no seat and no shared thread still read cleanly', () => {
  const [item] = collect(ctxOf([done('ok', { agent: null, important: true })], { store: { chats: [] } }));
  assert.equal(item.waiting, true);
  assert.equal(item.agent, null);
  assert.match(item.text, /^A seat marked/);
  assert.equal(item.threadId, null);
  assert.deepEqual(item.actions, ['skip']);
});

test('the source returns [] when every done task is proven, and an item goes once evidence is added', () => {
  assert.deepEqual(collect(ctxOf([done('PR #1', { id: 'a' }), done('tests 3 pass', { id: 'b' })])), []);
  assert.deepEqual(collect(ctxOf([])), []);
  const task = done('All done');
  const ctx = ctxOf([task]);
  assert.equal(collect(ctx).length, 1);
  task.result = 'All done, 9d7f164';
  assert.deepEqual(collect(ctx), []);
});

test('chip text', () => {
  assert.equal(chipText({ proven: true, kind: 'pr', evidence: 'PR #214' }), 'proven: PR #214');
  assert.equal(chipText({ proven: true, kind: 'commit', evidence: '9d7f1645aa' }), 'proven: commit 9d7f164');
  assert.equal(chipText({ proven: true, kind: 'test-output', evidence: 'tests 3 pass' }), 'proven: tests 3 pass');
  assert.equal(chipText({ proven: true, kind: 'link', evidence: 'https://example.com' }), 'proven: link');
  assert.equal(chipText({ proven: false, kind: 'none', evidence: null }), 'no proof');
});

test('chip rows: a row gets its task only on an exact title part, and shared titles get no chip', () => {
  const a = { id: 'a', title: 'Fix the login', proven: true };
  const b = { id: 'b', title: 'Ship the deploy', proven: false };
  const lines = ['Claude Hub · Fix the login · A · high', 'Claude Hub · Ship the deploy · A · high'];
  assert.deepEqual(rowProofs(lines, [a, b]), [a, b]);
  // A raced read: the row no longer matches its index, so no chip rather than a wrong one.
  assert.deepEqual(rowProofs(lines, [b, a]), [null, null]);
  assert.deepEqual(rowProofs(['Claude Hub · Fix the login page · A · high'], [a]), [null]);
  const twin = { id: 'c', title: 'Fix the login', proven: false };
  assert.deepEqual(rowProofs([lines[0], lines[1], lines[0]], [a, b, twin]), [null, b, null]);
  assert.deepEqual(rowProofs(lines, []), [null, null]);
});

test('collect and GET /api/proof never write and never sweep an expired lease', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-proof-'));
  const server = createServer({ dataDir });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const { coord } = server;
  // Stop the room's own 250 ms lease sweep, so any sweep seen below would be ours.
  coord.leases.close();
  const agent = 'claude';
  const first = coord.createTask({ title: 'Ship the deploy', agent, grade: 'A', effort: 'high' });
  coord.complete(first.id, { token: coord.claim(first.id, { agent }).token, result: 'All done' });
  const second = coord.createTask({ title: 'Fix the login', agent, grade: 'A', effort: 'high' });
  coord.complete(second.id, { token: coord.claim(second.id, { agent }).token, result: 'Merged PR #214' });
  const held = coord.createTask({ title: 'Hold the lease', agent, grade: 'A', effort: 'high' });
  coord.claim(held.id, { agent, ttlMs: 1000 });
  coord.state.tasks[held.id].claim.leasedUntil = Date.now() - 1;
  const file = path.join(dataDir, 'coordinator.json');
  const before = fs.readFileSync(file, 'utf8');
  const mtime = fs.statSync(file).mtimeMs;

  const items = collect({ coord, registry: coord.registry, store: { chats: [] }, now: () => Date.now() });
  assert.deepEqual(items.map((item) => item.id), [`unproven:${first.id}`]);
  const url = `http://${HOST}:${server.address().port}/api/proof`;
  // A foreign Origin is refused. The room's global error handler answers this with 400.
  const foreign = await fetch(url, { headers: { origin: 'http://evil.example' } });
  assert.equal(foreign.status, 400);
  assert.deepEqual(await foreign.json(), { error: 'cross-origin request refused' });
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const { tasks } = await res.json();
  assert.deepEqual(tasks.map(({ id, kind: proofKind, evidence }) => [id, proofKind, evidence]),
    [[first.id, 'none', null], [second.id, 'pr', 'PR #214']]);

  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(coord.state.tasks[held.id].status, 'claimed');
});
