import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { hearthPaperPlaceholder } from '../src/hearth/paper-placeholder.js';
import { createStandingRules } from '../src/house/standing-rules.js';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-rules-'));

function finished(overrides = {}) {
  return { idea: 'Where the room listens.', winning: 'One server, on port 4310.', split: null, stopped: true, passes: 2, ...overrides };
}

test('a stopped paper with a winning line changes a rule and keeps the old text as history', () => {
  const rules = createStandingRules({ dataDir: dir() });
  const first = rules.changeFromPaper('port', finished(), new Date('2026-12-01T00:00:00Z'));
  assert.equal(first.text, 'One server, on port 4310.');
  assert.deepEqual(first.history, []);
  const second = rules.changeFromPaper('port', finished({ winning: '  One   server, on port 4311. ' }), new Date('2026-12-02T00:00:00Z'));
  assert.equal(second.text, 'One server, on port 4311.');
  assert.deepEqual(second.history, [{ text: 'One server, on port 4310.', idea: 'Where the room listens.', at: '2026-12-01T00:00:00.000Z' }]);
  assert.deepEqual(createStandingRules({ dataDir: path.dirname(rules.file) }).read().rules.port, second);
});

test('only a stopped paper with a winning line can change a rule', () => {
  const rules = createStandingRules({ dataDir: dir() });
  rules.changeFromPaper('port', finished());
  const before = fs.readFileSync(rules.file, 'utf8');
  const callers = {
    'direct write': 'One server, on port 9999.',
    'text object': { text: 'One server, on port 9999.' },
    chat: { role: 'user', text: 'make the port 9999' },
    'toy slip': { kind: 'toy', text: 'port 9999' },
    slate: { kind: 'correction', text: 'port 9999', by: 'warren', strikes: 'x' },
    placeholder: hearthPaperPlaceholder,
    split: finished({ winning: null, split: 'We disagree on the port.' }),
    'not stopped': finished({ stopped: false }),
    'third pass': finished({ passes: 3 }),
    empty: null,
  };
  for (const [name, paper] of Object.entries(callers)) {
    assert.throws(() => rules.changeFromPaper('port', paper), (err) => err.statusCode === 409, name);
  }
  assert.throws(() => rules.changeFromPaper('Port Rule', finished({ winning: 'x' })), (err) => err.statusCode === 400);
  assert.throws(() => rules.changeFromPaper('port', finished({ id: 'new-paper' })), /already reads that/);
  assert.equal(fs.readFileSync(rules.file, 'utf8'), before);
  assert.equal(typeof rules.write, 'undefined');
});

test('a paper id is consumed only by a successful change and persists across reloads', () => {
  const dataDir = dir();
  const rules = createStandingRules({ dataDir });
  rules.changeFromPaper('port', finished({ id: 'first' }));
  const second = finished({ id: 'second' });
  assert.throws(() => rules.changeFromPaper('port', second), /already reads that/);
  rules.changeFromPaper('bind', second);

  const reopened = createStandingRules({ dataDir });
  const before = fs.readFileSync(rules.file, 'utf8');
  assert.throws(() => reopened.changeFromPaper('bind', second), /paper already changed a standing rule/);
  assert.throws(
    () => reopened.changeFromPaper('another-rule', { ...second, winning: 'Use 127.0.0.1.' }),
    /paper already changed a standing rule/,
  );
  assert.equal(fs.readFileSync(rules.file, 'utf8'), before);
});

for (const id of [undefined, 'port-paper']) {
  const kind = id ? 'with an id' : 'without an id';
  const first = finished({ id, stoppedAt: '2026-12-01T00:00:00Z' });

  test(`the same stopped paper ${kind} cannot be reused`, () => {
    const rules = createStandingRules({ dataDir: dir() });
    rules.changeFromPaper('port', first);
    assert.throws(() => rules.changeFromPaper('bind', { ...first }), /paper already changed a standing rule/);
  });

  test(`a later stopped paper ${kind} can revert a rule`, () => {
    const rules = createStandingRules({ dataDir: dir() });
    rules.changeFromPaper('port', first);
    rules.changeFromPaper('port', finished({ id, winning: 'Use port 4311.', stoppedAt: '2026-12-02T00:00:00Z' }));
    const reverted = rules.changeFromPaper('port', { ...first, stoppedAt: '2026-12-03T00:00:00Z' });
    assert.equal(reverted.text, first.winning);
    assert.equal(reverted.history.at(-1).text, 'Use port 4311.');
  });
}

test('winning lines with spend, contact, or share intent cannot change a rule', () => {
  const rules = createStandingRules({ dataDir: dir() });
  for (const winning of ['Buy a new server.', 'Send an email to the team.', 'Make it public.']) {
    assert.throws(
      () => rules.changeFromPaper('port', finished({ winning })),
      (err) => err.statusCode === 400 && /spend, contact, or share/.test(err.message),
      winning,
    );
  }
  assert.equal(fs.existsSync(rules.file), false);
});

function request(port, method, url, headers = {}, body = { text: 'One server, on port 9999.' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, method, path: url, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : raw }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify(body) : undefined);
  });
}

test('the routes are local only, and a write reads the hearth paper, never the body', async () => {
  const dataDir = dir();
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const { port } = server.address();
  try {
    assert.deepEqual(await request(port, 'GET', '/api/standing-rules'), { status: 200, data: { rules: {} } });
    const post = await request(port, 'POST', '/api/standing-rules/port', { 'content-type': 'application/json' });
    assert.equal(post.status, 409);
    assert.match(post.data.error, /placeholder/);
    assert.equal((await request(port, 'GET', '/api/standing-rules', { host: `evil.test:${port}` })).status, 403);
    assert.equal((await request(port, 'POST', '/api/standing-rules/port', { origin: 'http://evil.test' })).status, 403);
    assert.equal(fs.existsSync(path.join(dataDir, 'standing-rules.json')), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the server passes its finished-fight reader to the standing-rule route', async () => {
  const dataDir = dir();
  const server = createServer({
    dataDir,
    readFinishedFight: (context) => {
      assert.deepEqual(context, { dataDir });
      return finished({ outcome: 'One server, on port 4311.' });
    },
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  try {
    const post = await request(server.address().port, 'POST', '/api/standing-rules/port');
    assert.equal(post.status, 200);
    assert.equal(post.data.text, 'One server, on port 4310.');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the standing-rule route reads outcome from the stopped house paper', async () => {
  const dataDir = dir();
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const { port } = server.address();
  const writePaper = (body) => request(port, 'POST', '/api/house/paper', { 'content-type': 'application/json' }, body);
  try {
    assert.equal((await writePaper({ pass: 'idea', text: 'Where the room listens.' })).status, 200);
    assert.equal((await writePaper({ pass: 'outcome', text: 'One server, on port 4310.' })).status, 200);
    assert.equal((await request(port, 'POST', '/api/standing-rules/port')).status, 409);
    const stopped = await writePaper({ stop: true });
    assert.equal(stopped.status, 200);
    assert.ok(Number.isFinite(Date.parse(stopped.data.paper.stoppedAt)));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'house.json'), 'utf8')).paper.stoppedAt, stopped.data.paper.stoppedAt);
    const post = await request(port, 'POST', '/api/standing-rules/port');
    assert.equal(post.status, 200);
    assert.equal(post.data.text, 'One server, on port 4310.');
    const reuse = await request(port, 'POST', '/api/standing-rules/bind');
    assert.equal(reuse.status, 409);
    assert.match(reuse.data.error, /paper already changed a standing rule/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
