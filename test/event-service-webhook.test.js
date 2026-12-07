import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openQueue } from '../ops/event-service/queue.mjs';
import { webhook } from '../ops/event-service/webhook.mjs';

test('webhook authenticates the exact body and deduplicates deliveries and jobs', async (t) => {
  const dir = mkdtempSync(join(process.env.EVENT_TEST_SCRATCH || tmpdir(), 'event-hook-'));
  const queue = openQueue(dir);
  const repo = 'trepp-labs/agent-room';
  const head = 'b'.repeat(40);
  const secret = 'test-only-key';
  let checks;
  const read = async () => [{ check_runs: ['checks', 'trailers'].map((name) => ({
    name, head_sha: head, app: { slug: 'github-actions' },
    status: name === 'checks' && !checks ? 'in_progress' : 'completed',
    conclusion: name === 'checks' ? checks : 'success',
  })) }];
  const server = webhook(queue, new Set([repo]), secret, { read });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    queue.close();
    rmSync(dir, { recursive: true });
  });
  await once(server, 'listening');
  const body = JSON.stringify({
    action: 'completed', repository: { full_name: repo },
    check_suite: { conclusion: 'success', head_sha: head, pull_requests: [{ number: 3, head: { sha: head } }] },
  });
  const header = (text) => 'sha256=' + createHmac('sha256', secret).update(text).digest('hex');
  const send = async (delivery, signature, text = body, event = 'check_suite') => {
    const result = await fetch(`http://127.0.0.1:${server.address().port}/github`, {
      method: 'POST', body: text,
      headers: { 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery, 'X-Hub-Signature-256': signature },
    });
    return result.status;
  };
  assert.equal(await send('one', 'sha256=short'), 401);
  assert.equal(await send('one', header(body + ' ')), 401);
  assert.equal(readFileSync(join(dir, 'events.jsonl'), 'utf8').match(/bad-signature/g)?.length, 1);
  assert.deepEqual(queue.list(), []);
  for (checks of [null, 'failure']) {
    assert.equal(await send(checks ?? 'pending', header(body)), 202);
    assert.deepEqual(queue.list(), []);
  }
  checks = 'success';
  assert.equal(await send('one', header(body)), 202);
  assert.equal(await send('one', header(body)), 202);
  assert.equal(await send('two', header(body)), 202);
  assert.deepEqual(queue.list().map((job) => job.key), [`review:${repo}:3:${head}`]);

  const comment = JSON.stringify({
    action: 'created', repository: { full_name: repo }, issue: { number: 3, pull_request: {} },
    comment: { body: `VERDICT ${head} APPROVE\nReviewed.` },
  });
  assert.equal(await send('one', header(comment), comment, 'issue_comment'), 202);
  assert.equal(queue.list().length, 1);
  assert.equal(await send('three', header(comment), comment, 'issue_comment'), 202);
  assert.equal(queue.list()[1].key, `gate:${repo}:3:${head}`);
});
