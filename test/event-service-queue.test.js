import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { dispatch } from '../ops/event-service/dispatch.mjs';
import { poll } from '../ops/event-service/poll.mjs';
import { openQueue } from '../ops/event-service/queue.mjs';

const repo = 'trepp-labs/agent-room';
const head = 'a'.repeat(40);
const run = promisify(execFile);

function fixture(t) {
  const root = mkdtempSync(join(process.env.EVENT_TEST_SCRATCH || tmpdir(), 'event-queue-'));
  const queue = openQueue(join(root, 'agent-room-events'));
  t.after(() => {
    queue.close();
    rmSync(root, { recursive: true });
  });
  return { root, queue };
}

test('concurrent CLI claimers have exactly one winner', async (t) => {
  const { root, queue } = fixture(t);
  queue.enqueue('review', repo, 1, head);
  const cli = async (...args) => JSON.parse((await run(process.execPath, [
    'ops/event-service/queue.mjs', ...args,
  ], { env: { ...process.env, XDG_STATE_HOME: root } })).stdout);
  const jobs = await Promise.all([cli('claim', 'one'), cli('claim', 'two')]);
  assert.equal(jobs.filter(Boolean).length, 1);
  const job = jobs.find(Boolean);
  assert.equal(await cli('done', String(job.id), job.claim_token), true);
  assert.equal((await cli('list'))[0].state, 'done');
});

test('expiry requeues a job and fences out the old claim', (t) => {
  const { queue } = fixture(t);
  queue.enqueue('review', repo, 1, head);
  const original = queue.claim('one', 0);
  assert.equal(queue.claim('two', 599_999), null);
  assert.equal(queue.finish(original.id, original.claim_token, 'done', 600_000), false);
  const retry = queue.claim('two', 600_000);
  assert.equal(retry.id, original.id);
  assert.equal(queue.finish(retry.id, original.claim_token, 'done', 600_001), false);
  assert.equal(queue.finish(retry.id, retry.claim_token, 'done', 600_001), true);
});

test('poller uses the latest required runs, caches comments, and times stalls from enqueue', async (t) => {
  const { queue } = fixture(t);
  const repos = new Set([repo]);
  const pulls = [{ number: 2, head: { sha: head } }];
  let checks = 'success';
  let commentReads = 0;
  const read = async (path) => {
    if (path.includes('/pulls?')) return [pulls];
    if (path.includes('/comments?')) { commentReads++; return [[]]; }
    const runs = [
      { id: 1, name: 'trailers', conclusion: 'success' },
      { id: 2, name: 'checks', conclusion: checks === 'success' ? 'cancelled' : 'success' },
      { id: 3, name: 'checks', conclusion: checks },
    ];
    return [{ check_runs: runs.map((run) => ({
      ...run, head_sha: head, app: { slug: 'github-actions' },
      status: run.conclusion === null ? 'in_progress' : 'completed',
    })) }];
  };
  const kinds = () => queue.list().filter((job) => job.pr === 1).map((job) => job.kind);
  await poll(queue, repos, read);
  pulls.push({ number: 1, head: { sha: head } });
  for (checks of [null, 'failure', 'success']) {
    await poll(queue, repos, read);
    assert.deepEqual(kinds(), checks === 'success' ? ['review'] : []);
  }
  const since = queue.reviewSince(repo, 1, head);
  await poll(queue, repos, read, () => since + 30 * 60_000);
  assert.deepEqual(kinds(), ['review']);
  await poll(queue, repos, read, () => since + 30 * 60_000 + 1);
  await poll(queue, repos, read, () => since + 31 * 60_000);
  assert.deepEqual(kinds(), ['review', 'fix-lane']);
  assert.deepEqual(queue.list().filter((job) => job.pr === 2).map((job) => job.kind), ['review']);
  assert.equal(commentReads, 2);
});

test('dispatcher logs the gate decision and consumes the matching claim', async (t) => {
  const { queue } = fixture(t);
  queue.enqueue('gate', repo, 1, head);
  const decisions = [];
  queue.log = (...entry) => decisions.push(entry);
  const env = { ...process.env, DRY_RUN: '0', GATE_CMD: "cat >/dev/null; echo 'auto path: no'; exit 1" };
  await dispatch(queue, 'dispatcher', env);
  assert.deepEqual(decisions, [['dispatch', `gate:${repo}:1:${head}`, 'auto path: no']]);
  assert.equal(queue.list()[0].state, 'done');
});
