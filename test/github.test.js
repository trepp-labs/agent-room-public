import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGhClient, splitIncluded } from '../src/transports/github.js';

const issue = { repo: 'fixture/room', issue: 7 };

function fakeGh(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-gh-test-'));
  const oldPath = process.env.PATH;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (script) fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  // An empty fixture directory also prevents fallback to the real CLI.
  process.env.PATH = dir;
}

for (const [name, newline] of [['CRLF', '\r\n'], ['LF', '\n']]) {
  test(`parses gh --include output with ${name} headers`, () => {
    const body = '{\n\n  "number": 565\n}';
    const stdout = 'HTTP/2.0 200 OK\n' + [
      'Etag: W/"abc"',
      'X-Xss-Protection: 0',
      '',
      body,
    ].join(newline);

    const result = splitIncluded(stdout);
    assert.equal(result.status, 200);
    assert.equal(result.etag, 'W/"abc"');
    assert.equal(result.body, body);
    assert.deepEqual(JSON.parse(result.body), { number: 565 });
  });
}

test('parses a bodyless 304 from gh --include', () => {
  const stdout = 'HTTP/2.0 304 Not Modified\nEtag: W/"abc"\r\n\r\n';

  assert.deepEqual(splitIncluded(stdout), { status: 304, etag: 'W/"abc"', body: '' });
});

test('the issue client sends the previous ETag and preserves it for a 304', async (t) => {
  fakeGh(t, String.raw`
test "$#" -eq 6
test "$5" = 'If-None-Match: W/"abc"'
test "$*" = 'api --hostname=github.com --include -H If-None-Match: W/"abc" repos/fixture/room/issues/7'
printf 'HTTP/2.0 304 Not Modified\r\n\r\n'
`);

  assert.deepEqual(await createGhClient().getIssue({ ...issue, etag: 'W/"abc"' }), {
    notModified: true, etag: 'W/"abc"', status: 304,
  });
});

test('the issue client reads 200 responses and flattens paginated comments in order', async (t) => {
  fakeGh(t, String.raw`
case "$*" in
  'api --hostname=github.com --include repos/fixture/room/issues/7')
    printf 'HTTP/2.0 200 OK\r\nETag: "v1"\r\n\r\n%s' '{"number":7}'
    ;;
  'api --hostname=github.com --paginate --slurp repos/fixture/room/issues/7/comments?per_page=100')
    printf '%s' '[[{"id":1}],[],[{"id":2}]]'
    ;;
  *) exit 2 ;;
esac
`);
  const client = createGhClient();

  assert.deepEqual(await client.getIssue(issue), {
    notModified: false, etag: '"v1"', status: 200, issue: { number: 7 },
  });
  assert.deepEqual(await client.listComments(issue), { status: 200, comments: [{ id: 1 }, { id: 2 }] });
});

test('a missing gh binary rejects without returning subprocess details', async (t) => {
  fakeGh(t);
  await assert.rejects(createGhClient().listComments(issue), { message: 'gh api request failed', status: 0 });
});

test('the gh client passes a comment as JSON on stdin', async (t) => {
  fakeGh(t, String.raw`
test "$*" = 'api --hostname=github.com --method POST repos/fixture/room/issues/7/comments --input -'
IFS= read -r payload || test -n "$payload"
test "$payload" = '{"body":"fixture comment"}'
printf '%s' '{"id":3}'
`);

  assert.deepEqual(await createGhClient().postComment({ ...issue, body: 'fixture comment' }), { id: 3 });
});

test('gh API errors preserve status from CLI diagnostics without surfacing stderr', async (t) => {
  fakeGh(t, String.raw`
case "$3" in
  --include)
    printf '%s\n' 'gh: fixture issue not found (HTTP 404)' >&2
    ;;
  --paginate)
    printf '%s\n' 'gh: fixture rate limit (HTTP 429)' >&2
    ;;
  --method)
    IFS= read -r payload || test -n "$payload"
    printf '%s\n' 'gh: fixture comment denied (HTTP 403)' >&2
    ;;
  *) exit 2 ;;
esac
exit 1
`);
  const client = createGhClient();

  await assert.rejects(client.listComments(issue), { message: 'gh api request failed', status: 429 });
  await assert.rejects(client.getIssue(issue), { message: 'gh api request failed', status: 404 });
  await assert.rejects(client.postComment({ ...issue, body: 'fixture comment' }), {
    message: 'gh api request failed', status: 403,
  });
});
