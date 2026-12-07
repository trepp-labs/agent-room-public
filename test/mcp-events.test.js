import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { closeDotAgent, createDotAgent, createMcpEventsAdapter } from '../src/transports/mcp-events.js';

function listen() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method,
        headers: req.headers,
        body: JSON.parse(body),
      });
      res.writeHead(202);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        requests,
        url: `http://127.0.0.1:${port}/mcp`,
      });
    });
  });
}

test('constructing the Dot adapter does not call the endpoint', async () => {
  let called = false;
  const adapter = createMcpEventsAdapter({
    url: 'http://127.0.0.1:9/unused',
    fetchImpl: async () => {
      called = true;
      return { status: 202, body: { cancel: async () => {} } };
    },
  });
  assert.equal(called, false);
  await adapter.send({ id: 'm1', text: 'quiet' });
  assert.equal(called, false);
});

test('wake posts one MCP Events notification and then stays idle', async () => {
  const { server, requests, url } = await listen();
  try {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-dot-'));
    const agent = createDotAgent({ url, env: {} });
    const request = {
      chat: { id: 'c', project: { name: 'demo' } },
      text: 'hello',
      dataDir,
      messageId: 'room-msg',
    };
    const text = await agent.reply(request);
    assert.match(text, /woke on "hello"/);
    assert.equal(requests.length, 1);
    const posted = requests[0];
    assert.equal(posted.method, 'POST');
    assert.match(posted.headers.accept, /application\/json/);
    assert.match(posted.headers.accept, /text\/event-stream/);
    assert.equal(posted.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(posted.body.jsonrpc, '2.0');
    assert.equal(posted.body.method, 'notifications/events/event');
    assert.equal(posted.body.params.name, 'agent-room.wake');
    assert.equal(posted.body.params.data.text, 'hello');
    assert.equal(posted.body.params.data.agentId, 'gpt');
    assert.equal(posted.body.params.cursor, null);
    assert.equal('id' in posted.body, false);
    assert.equal(posted.body.params.eventId, request.messageId);
    closeDotAgent(dataDir);
    assert.equal(await agent.reply(request), text);
    assert.equal(requests.length, 1);
    closeDotAgent(dataDir);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a failed wake stays pending, backs off, and does not echo the endpoint', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-dot-fail-'));
  const scheduled = [];
  const inbox = openInbox(dataDir, {
    schedule(fn, ms) {
      scheduled.push({ fn, ms });
      return () => {};
    },
  });
  const url = 'http://127.0.0.1:9/SECRETPATH';
  let accept = false;
  const adapter = createMcpEventsAdapter({
    url,
    fetchImpl: async () => {
      if (!accept) throw new Error(`down ${url}`);
      return { status: 202, body: { cancel: async () => {} } };
    },
  });
  inbox.enqueue({ agentId: 'gpt', id: 'm1', text: 'hello' });
  await assert.rejects(inbox.wake('gpt', async (message) => {
    await adapter.send(message);
    await adapter.wake(message);
  }), (error) => {
    assert.equal(error.message, 'ChatGPT Dot wake failed');
    assert.equal(error.message.includes('SECRETPATH'), false);
    assert.equal(error.message.includes(url), false);
    return true;
  });
  assert.equal(inbox.get('m1').status, 'pending');
  assert.equal(scheduled[0].ms, 1000);
  accept = true;
  await scheduled[0].fn();
  assert.equal(inbox.get('m1').status, 'done');
  assert.equal(scheduled.length, 1);
  closeInbox(dataDir);
});

test('without an endpoint the Dot message is kept and not fetched', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-dot-hold-'));
  let called = false;
  const agent = createDotAgent({
    env: {},
    fetchImpl: async () => {
      called = true;
      return { status: 202, body: { cancel: async () => {} } };
    },
  });
  await assert.rejects(agent.reply({
    chat: { id: 'c', project: { name: 'demo' } },
    text: 'hello',
    dataDir,
  }), /AGENT_ROOM_DOT_MCP_URL is not configured/);
  assert.equal(called, false);
  closeDotAgent(dataDir);
  const inbox = openInbox(dataDir);
  assert.equal(inbox.pending('gpt').length, 1);
  assert.equal(inbox.pending('gpt')[0].text, 'hello');
  closeInbox(dataDir);
});

test('malformed and non-HTTP MCP endpoints are rejected before fetching', async () => {
  for (const url of ['not a URL', 'file:///fixture']) {
    const adapter = createMcpEventsAdapter({
      url,
      fetchImpl: () => assert.fail('an invalid endpoint must never be fetched'),
    });
    await assert.rejects(adapter.wake(), { message: 'ChatGPT Dot MCP endpoint is not configured' });
  }
});

test('a rejected MCP wake cancels the response and keeps remote details out of errors', async () => {
  let cancelled = 0;
  const log = [];
  const adapter = createMcpEventsAdapter({
    url: 'https://fixture.invalid/mcp',
    log: (entry) => log.push(entry),
    fetchImpl: async () => ({
      status: 503,
      body: {
        async cancel() {
          cancelled += 1;
          throw new Error('fixture response already closed');
        },
      },
    }),
  });
  await assert.rejects(adapter.send({ text: 'missing id' }), { message: 'invalid message id' });
  await assert.rejects(adapter.ack('unknown'), { message: 'message has not been delivered' });
  await assert.rejects(adapter.wake(), { message: 'ChatGPT Dot wake failed' });
  assert.equal(cancelled, 1);
  assert.deepEqual(log, ['dot wake rejected']);
});

test('MCP wake acknowledges its queued message and leaves Codex CLI delivery pending', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-mcp-queue-test-'));
  t.after(() => {
    closeDotAgent(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const inbox = openInbox(dataDir, {
    schedule: () => assert.fail('successfully delivered or skipped messages need no retry'),
  });
  inbox.enqueue({ id: 'cli', agentId: 'gpt', text: 'CLI item', meta: { transport: 'codex-cli' } });
  inbox.enqueue({ id: 'mcp', agentId: 'gpt', text: 'MCP item' });
  const calls = [];
  const agent = createDotAgent({
    url: 'https://fixture.invalid/mcp',
    env: {},
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body).params.data.messageId);
      return { status: 202 };
    },
  });
  await agent.wake({ dataDir });
  await agent.wake({ dataDir });
  assert.deepEqual(calls, ['mcp']);
  assert.deepEqual(inbox.pending('gpt').map((item) => item.id), ['cli']);
  assert.equal(inbox.get('mcp').status, 'done');
});
