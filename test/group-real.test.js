import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { ROOM_RULES_BLOCK } from '../src/agents/room-rules.js';
import {
  PROMPT_LIMIT, askIdFor, groupPrompt, runWithTimeout, seatFromAsk, verdictText,
} from '../src/thread/group-turn.js';

process.env.ROOM_PACE_MS = '0';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start({ delays = {}, replies = {}, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-group-'));
  const registry = loadRegistry({ dataDir: dir });
  const calls = [];
  for (const [id, ms] of Object.entries(delays)) {
    registry.setReply(id, async (ctx) => {
      calls.push({ id, at: Date.now(), ctx });
      await wait(ms);
      return `${ctx.agent.name} answers after ${ms} ms.`;
    });
  }
  for (const [id, fn] of Object.entries(replies)) {
    registry.setReply(id, (ctx) => {
      calls.push({ id, at: Date.now(), ctx });
      return fn(ctx);
    });
  }
  const server = createServer({ dataDir: dir, registry, ...options });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body) => {
    const response = await fetch(base + url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* sse */ }
    return { status: response.status, data, raw };
  };
  const stream = async (id, body) => {
    const response = await fetch(`${base}/api/chats/${id}/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
    });
    const frames = (await response.text()).split('\n\n').map((frame) => {
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
      return data ? JSON.parse(data) : null;
    }).filter(Boolean);
    return { status: response.status, frames };
  };
  const stop = () => new Promise((resolve) => server.close(resolve));
  return { server, base, call, stream, stop, calls, registry };
}

const answers = (chat) => chat.messages.filter((message) => message.role === 'agent');

test('every mentioned seat really answers, all at once, fastest first', async () => {
  const room = await start({ delays: { claude: 120, gpt: 240, scout: 480 } });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const started = Date.now();
    const posted = await room.call(`/api/chats/${shared.id}/messages`, { text: '@Claude Hub @ChatGPT Dot @Scout what now?' });
    const took = Date.now() - started;
    assert.equal(posted.status, 200);
    // Sequential would be 840 ms. In parallel the slowest seat sets the pace.
    assert.ok(took < 760, `took ${took} ms`);
    const lines = answers(posted.data);
    assert.deepEqual(lines.map((line) => line.agent), ['claude', 'gpt', 'scout']);
    const user = posted.data.messages.find((message) => message.role === 'user');
    for (const line of lines) {
      assert.equal(line.replyTo, user.id);
      assert.match(line.text, /answers after/);
      assert.equal(line.meta?.canned, undefined);
    }
    const spread = Math.max(...room.calls.map((item) => item.at)) - Math.min(...room.calls.map((item) => item.at));
    assert.ok(spread < 100, `seats started ${spread} ms apart`);
    // Each seat has its own ask id, so shared transports never merge two seats' asks.
    assert.deepEqual(room.calls.map((item) => item.ctx.messageId).sort(),
      ['claude', 'gpt', 'scout'].map((seat) => askIdFor(user.id, seat)).sort());
  } finally {
    await room.stop();
  }
});

test('the stream reports each seat as thinking, then its answer the moment it lands', async () => {
  const room = await start({ delays: { scout: 300, claude: 60 } });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const { status, frames } = await room.stream(shared.id, {
      text: '@Scout @Claude Hub go', clientId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    assert.equal(status, 200);
    const kinds = frames.map((frame) => (frame.type === 'turn' ? `${frame.agent}:${frame.status}` : frame.type === 'message' ? `${frame.message.agent}:message` : frame.type));
    assert.deepEqual(kinds.filter((kind) => kind !== 'token'), [
      'open', 'accepted', 'scout:thinking', 'claude:thinking',
      'claude:answered', 'claude:message', 'scout:answered', 'scout:message', 'done',
    ]);
    const tokens = frames.filter((frame) => frame.type === 'token');
    assert.deepEqual(tokens.map((frame) => frame.agent), ['claude', 'scout']);
    const claude = frames.find((frame) => frame.type === 'message' && frame.message.agent === 'claude').message;
    assert.equal(tokens[0].replyId, claude.id);
    const answered = frames.find((frame) => frame.type === 'turn' && frame.status === 'answered');
    assert.equal(typeof answered.ms, 'number');
  } finally {
    await room.stop();
  }
});

test('a seat reads the room rules, the recent thread, and Warren\'s message', async () => {
  const room = await start({ delays: { claude: 5, gpt: 5 } });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    await room.call(`/api/chats/${shared.id}/messages`, { text: 'Context: the build is red on main.' });
    await room.call(`/api/chats/${shared.id}/messages`, { text: '@Claude Hub @ChatGPT Dot why is it red?' });
    const prompt = room.calls.find((item) => item.id === 'claude').ctx.text;
    assert.ok(prompt.includes(ROOM_RULES_BLOCK));
    assert.match(prompt, /You are Claude Hub/);
    assert.match(prompt, /Also asked this turn, at the same time: ChatGPT Dot/);
    assert.match(prompt, /Warren: Context: the build is red on main\./);
    assert.match(prompt, /New message from Warren:\n@Claude Hub @ChatGPT Dot why is it red\?$/);
    assert.equal(room.calls.find((item) => item.id === 'claude').ctx.ask, '@Claude Hub @ChatGPT Dot why is it red?');
  } finally {
    await room.stop();
  }
});

test('a failed seat and a slow seat are marked, and never hold the others', async () => {
  let release;
  const room = await start({
    groupTimeout: 150,
    delays: { claude: 20 },
    replies: {
      gpt: async () => { throw new Error('codex is not installed'); },
      scout: () => new Promise((resolve) => { release = () => resolve('Scout, late but here.'); }),
    },
  });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const started = Date.now();
    const posted = await room.call(`/api/chats/${shared.id}/messages`, { text: '@Claude Hub @ChatGPT Dot @Scout status' });
    assert.ok(Date.now() - started < 1_000);
    const lines = answers(posted.data);
    const byAgent = Object.fromEntries(lines.map((line) => [line.agent, line]));
    assert.match(byAgent.claude.text, /answers after/);
    assert.equal(byAgent.gpt.meta.error, true);
    assert.match(byAgent.gpt.text, /ChatGPT Dot isn't connected: codex is not installed/);
    assert.equal(byAgent.scout.meta.error, true);
    assert.equal(byAgent.scout.meta.timeout, true);
    assert.match(byAgent.scout.text, /Scout did not answer within/);

    release();
    await wait(50);
    const later = (await room.call(`/api/chats/${shared.id}`)).data;
    const late = answers(later).find((line) => line.agent === 'scout' && !line.meta?.error);
    assert.equal(late.text, 'Scout, late but here.');
    assert.equal(late.meta.late, true);
  } finally {
    await room.stop();
  }
});

test('a retried message never runs a seat twice, while running or after', async () => {
  const room = await start({ delays: { claude: 200 } });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const body = { text: '@Claude Hub once', clientId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
    const [first, second] = await Promise.all([room.stream(shared.id, body), wait(40).then(() => room.stream(shared.id, body))]);
    const third = await room.stream(shared.id, body);
    assert.equal(room.calls.length, 1);
    for (const { frames } of [first, second, third]) {
      const messages = frames.filter((frame) => frame.type === 'message');
      assert.equal(messages.length, 1);
      assert.equal(messages[0].message.agent, 'claude');
    }
    const saved = (await room.call(`/api/chats/${shared.id}`)).data;
    assert.equal(answers(saved).length, 1);
    assert.equal(saved.messages.filter((message) => message.role === 'user').length, 1);
  } finally {
    await room.stop();
  }
});

test('a seat with no transport gets its written line, marked canned, beside real answers', async () => {
  const room = await start({ delays: { claude: 30 } });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const posted = await room.call(`/api/chats/${shared.id}/messages`, { text: '@Claude Hub @Floor Steward check' });
    const [steward, claude] = answers(posted.data);
    assert.equal(steward.agent, 'steward');
    assert.equal(steward.meta.canned, true);
    assert.equal(steward.meta.toy, 'stamp');
    assert.equal(claude.agent, 'claude');
    assert.equal(claude.meta?.canned, undefined);
  } finally {
    await room.stop();
  }
});

test('a standing thread answers inside its seats, and "everyone responds" pulls them all', async () => {
  const room = await start({ delays: { gpt: 20, architect: 40, claude: 10 } });
  try {
    const home = (await room.call('/api/home')).data;
    const pair = home.threads.find((thread) => thread.room === 'dot-architect');
    const all = await room.call(`/api/chats/${pair.id}/messages`, { text: '@all the pair' });
    assert.deepEqual(answers(all.data).map((line) => line.agent), ['gpt', 'architect']);
    const quiet = await room.call(`/api/chats/${pair.id}/messages`, { text: 'just context' });
    assert.equal(answers(quiet.data).length, 2);

    const on = await room.call('/api/coordinator/room/everyone-responds', { on: true });
    assert.equal(on.status, 200);
    const everyone = await room.call(`/api/chats/${pair.id}/messages`, { text: 'no mention, everyone answers' });
    assert.deepEqual(answers(everyone.data).slice(2).map((line) => line.agent), ['gpt', 'architect']);
    assert.equal(room.calls.some((item) => item.id === 'claude'), false);
  } finally {
    await room.stop();
  }
});

test('a real verdict keeps the rule that it is not an approval, and opens Warren\'s card', async () => {
  const room = await start({ replies: { steward: async () => 'Verdict. Holds; the slice is real.' } });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const posted = await room.call(`/api/chats/${shared.id}/messages`, { text: '@ChatGPT Dot @Architect give me a verdict' });
    const lines = answers(posted.data);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].agent, 'steward');
    assert.equal(lines[0].meta.toy, 'verdict');
    assert.equal(lines[0].text, 'Verdict. Holds; the slice is real. This line is not an approval.');
    assert.match(room.calls[0].ctx.text, /Start with "Verdict\."/);
    const cards = room.server.coord.listCards().filter((card) => card.sittingId === shared.id);
    assert.equal(cards.length, 1);
  } finally {
    await room.stop();
  }
});

test('a verdict a transport saves itself (Hub) gets the rule line and tag, and opens Warren\'s card', async () => {
  let deliver;
  const room = await start({
    replies: {
      // As the Hub transport does: the reply is saved through the room's Hub delivery, then reported.
      steward: async (ctx) => {
        const message = deliver({ chatId: ctx.chat.id, askId: ctx.messageId, text: 'Verdict. Holds; saved by Hub.', seq: 1 });
        ctx.onHubReply(message);
        return message.text;
      },
    },
  });
  deliver = room.server.deliverHubReply;
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const posted = await room.call(`/api/chats/${shared.id}/messages`, { text: '@ChatGPT Dot @Architect give me a verdict' });
    const lines = answers(posted.data);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].agent, 'steward');
    assert.equal(lines[0].meta.toy, 'verdict');
    assert.equal(lines[0].meta.hubReply.seq, 1);
    assert.equal(lines[0].text, 'Verdict. Holds; saved by Hub. This line is not an approval.');
    const cards = room.server.coord.listCards().filter((card) => card.sittingId === shared.id);
    assert.equal(cards.length, 1);
  } finally {
    await room.stop();
  }
});

test('a transport that saves its own reply (Dot, Hub) lands once, as its seat', async () => {
  const room = await start({
    delays: { claude: 10 },
    replies: {
      gpt: async (ctx) => {
        const { chat } = ctx.getDotTurn(ctx.chat.id, ctx.messageId);
        assert.equal(chat.id, ctx.chat.id);
        const message = ctx.deliverDotReply({ chatId: ctx.chat.id, askId: ctx.messageId, text: 'Dot saved this itself.' });
        assert.equal(ctx.deliverDotReply({ chatId: ctx.chat.id, askId: ctx.messageId, text: 'again' }).id, message.id);
        ctx.onDotReply(message);
        return message.text;
      },
    },
  });
  try {
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const posted = await room.call(`/api/chats/${shared.id}/messages`, { text: '@ChatGPT Dot @Claude Hub both' });
    const user = posted.data.messages.find((message) => message.role === 'user');
    const dot = answers(posted.data).filter((line) => line.agent === 'gpt');
    assert.equal(dot.length, 1);
    assert.equal(dot[0].text, 'Dot saved this itself.');
    assert.equal(dot[0].replyTo, user.id);
    assert.equal(dot[0].meta.dotReply.askId, askIdFor(user.id, 'gpt'));
    assert.equal(answers(posted.data).length, 2);
  } finally {
    await room.stop();
  }
});

test('ask ids carry the seat, so a late transport reply lands as that seat', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const ask = askIdFor(id, 'grok');
  assert.match(ask, /^[A-Za-z0-9_-]{1,80}$/);
  assert.deepEqual(seatFromAsk(`room:${ask}`), { messageId: id, seat: 'grok' });
  assert.deepEqual(seatFromAsk(`room:${ask}:posted`), { messageId: id, seat: 'grok' });
  assert.deepEqual(seatFromAsk(ask), { messageId: id, seat: 'grok' });
  assert.equal(seatFromAsk(`room:${id}`), null);
  assert.equal(verdictText('Verdict. Fine.'), 'Verdict. Fine. This line is not an approval.');
  assert.equal(verdictText('Verdict. This line is not an approval.'), 'Verdict. This line is not an approval.');
});

test('a long thread is trimmed to fit the transports\' ask limit, newest lines kept', () => {
  const messages = [];
  for (let index = 0; index < 40; index += 1) messages.push({ id: `m${index}`, role: index % 2 ? 'agent' : 'user', agent: 'gpt', text: `line ${index} ${'x'.repeat(900)}` });
  const user = { id: 'u', role: 'user', text: 'and now?' };
  messages.push(user);
  const prompt = groupPrompt({ chat: { shared: true, messages }, user, seat: 'claude', seats: ['claude'], names: new Map([['gpt', 'ChatGPT Dot'], ['claude', 'Claude Hub']]) });
  assert.ok(prompt.length <= PROMPT_LIMIT);
  assert.match(prompt, /line 39/);
  assert.doesNotMatch(prompt, /line 0 /);
  assert.match(prompt, /New message from Warren:\nand now\?$/);
});

test('runWithTimeout settles once, aborts the seat on timeout, and still reports the late end', async () => {
  let seen;
  const { outcome, late } = runWithTimeout(async (signal) => {
    seen = signal;
    await wait(80);
    return 'done';
  }, { timeoutMs: 20 });
  assert.equal((await outcome).status, 'timeout');
  assert.equal(seen.aborted, true);
  assert.equal((await late).value, 'done');
});

// The measure behind the change: three stub seats that take 1 s, 2 s and 4 s.
// Opt in with GROUP_BENCH=1; it takes about eleven seconds.
test('bench: three seats of 1 s, 2 s and 4 s, sequential against parallel', { skip: process.env.GROUP_BENCH !== '1' }, async () => {
  const delays = { claude: 1_000, gpt: 2_000, scout: 4_000 };
  const room = await start({ delays, groupTimeout: 10_000 });
  try {
    const sequentialStart = Date.now();
    for (const id of Object.keys(delays)) await room.registry.completeReply(id, { chat: {}, text: 'go' });
    const sequential = Date.now() - sequentialStart;
    const shared = (await room.call('/api/chats', { shared: true })).data;
    const parallelStart = Date.now();
    const { frames } = await room.stream(shared.id, { text: '@Claude Hub @ChatGPT Dot @Scout go' });
    const parallel = Date.now() - parallelStart;
    const first = frames.find((frame) => frame.type === 'turn' && frame.status === 'answered');
    console.log(JSON.stringify({ sequential, parallel, speedup: +(sequential / parallel).toFixed(2), firstAnswer: first.agent, firstMs: first.ms }));
    assert.ok(parallel < sequential * 0.7);
  } finally {
    await room.stop();
  }
});
