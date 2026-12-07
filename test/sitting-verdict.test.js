import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { VERDICT_LINE, verdictWriter } from '../src/thread/shared.js';
import { paintHandoff } from '../src/ui/sitting-handoff.js';
import { paintSittingCards } from '../src/ui/sitting-card.js';
import { installDom } from './helpers.js';

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-verdict-'));
}

async function start() {
  const dir = dataDir();
  // Written-lines mode, so the verdict is the room's own line and no transport is called.
  const server = createServer({ dataDir: dir, groupReal: false });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body) => {
    const response = await fetch(base + url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* html */ }
    return { status: response.status, data, raw };
  };
  const stop = () => new Promise((resolve) => server.close(resolve));
  return { base, call, stop };
}

function spoken(chat) {
  return chat.messages.filter((message) => message.role === 'agent').map((message) => message.agent);
}

test('a verdict ask names a third seat, never one of the two sides', () => {
  const agents = [
    { id: 'gpt', name: 'ChatGPT Dot' },
    { id: 'architect', name: 'Architect' },
    { id: 'grok', name: 'TOP DAWG' },
    { id: 'claude', name: 'Claude Hub' },
    { id: 'steward', name: 'Floor Steward' },
  ];
  assert.equal(verdictWriter('the room can sit', agents), null);
  assert.equal(verdictWriter('Ask for a verdict', agents), 'steward');
  assert.equal(verdictWriter('@ChatGPT Dot @Architect the verdict', agents), 'steward');
  assert.equal(verdictWriter('@TOP DAWG a verdict', agents), 'steward');
  assert.equal(verdictWriter('@Claude Hub write the verdict', agents), 'claude');
});

test('when asked, a third seat writes one line and Warren confirms it', async () => {
  const room = await start();
  try {
    const opened = await room.call('/api/chats', { shared: true });
    assert.equal(opened.status, 201);
    const id = opened.data.id;
    const before = await room.call('/api/agents/steward/mentions');

    const clientId = randomUUID();
    const asked = await room.call(`/api/chats/${id}/messages`, { text: 'Ask for a verdict', clientId });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.deepEqual(spoken(asked.data), ['steward']);
    const line = asked.data.messages.at(-1);
    assert.equal(line.text, VERDICT_LINE);
    assert.equal(line.meta.toy, 'verdict');
    assert.equal(line.text.includes('\n'), false);
    assert.equal(spoken(asked.data).includes('gpt'), false);
    assert.equal(spoken(asked.data).includes('architect'), false);

    const again = await room.call(`/api/chats/${id}/messages`, { text: 'Ask for a verdict', clientId });
    assert.equal(again.data.messages.filter((message) => message.meta?.toy === 'verdict').length, 1);

    const cards = await room.call(`/api/chats/${id}/cards`);
    assert.equal(cards.data.cards.length, 1);
    const card = cards.data.cards[0];
    assert.equal(card.prompt, VERDICT_LINE);
    assert.equal(card.from, 'steward');
    assert.equal(card.kind, 'yesno');
    assert.equal(card.addressedTo, 'warren');
    assert.equal(card.grantsGate, false);
    assert.deepEqual(card.gates, { spend: false, contact: false, share: false });
    assert.match(card.banner, /Not an approval/);

    const yes = await room.call(`/api/chats/${id}/cards/${card.id}/answer`, { choice: 'yes' });
    assert.equal(yes.status, 200, JSON.stringify(yes.data));
    assert.equal(yes.data.card.answer, 'yes');
    assert.equal(yes.data.card.answeredBy, 'warren');
    assert.equal(yes.data.card.grantsGate, false);
    assert.deepEqual(yes.data.card.gates, { spend: false, contact: false, share: false });
    const stored = await room.call(`/api/coordinator/cards/${card.id}`);
    assert.equal(stored.data.grantsGate, false);
    assert.equal(stored.data.answer, 'yes');

    const named = await room.call(`/api/chats/${id}/messages`, { text: '@ChatGPT Dot @Architect the verdict' });
    assert.deepEqual(spoken(named.data).slice(-1), ['steward']);
    assert.equal(named.data.messages.at(-1).text, VERDICT_LINE);

    const hub = await room.call(`/api/chats/${id}/messages`, { text: '@Claude Hub write the verdict' });
    assert.deepEqual(spoken(hub.data).slice(-1), ['claude']);
    assert.equal(hub.data.messages.at(-1).text, VERDICT_LINE);
    assert.doesNotMatch(hub.data.messages.at(-1).text, /wrong by tomorrow/);

    assert.deepEqual((await room.call('/api/agents/steward/mentions')).data, before.data);
  } finally {
    await room.stop();
  }
});

test('the sitting shows queued, running, review, and done', async (t) => {
  const dom = installDom(t);
  const root = dom.add('ul', 'sitting-handoff');
  paintHandoff(root, [
    { title: 'fix auth', handoff: { status: 'queued', label: 'Queued', grade: 'A', effort: 'high' } },
    { title: 'write the slice', holder: 'ChatGPT Dot', handoff: { status: 'running', label: 'Running', grade: 'S', effort: 'low' } },
    { title: 'check the stamp', handoff: { status: 'review', label: 'Review', grade: 'B', effort: 'medium' } },
    { title: 'ship the note', handoff: { status: 'done', label: 'Done', grade: 'A', effort: 'low' } },
    { title: 'parked', handoff: null },
  ]);
  const labels = [...root.querySelectorAll('.handoff')].map((chip) => chip.textContent);
  assert.deepEqual(labels, ['Queued', 'Running', 'Review', 'Done']);
  assert.match(root.textContent, /fix auth · A · high/);
  assert.match(root.textContent, /ChatGPT Dot · write the slice · S · low/);
  assert.match(root.textContent, /check the stamp · B · medium/);
  assert.equal(root.textContent.includes('parked'), false);
  assert.doesNotMatch(root.textContent, /gpt-|claude-|grok-/i);

  paintHandoff(root, []);
  assert.deepEqual([...root.querySelectorAll('.handoff')].map((chip) => chip.textContent), ['Queued', 'Running', 'Review', 'Done']);

  const cardRoot = dom.add('div', 'sitting-cards');
  paintSittingCards(cardRoot, {
    sittingId: 'sit-1',
    cards: [{
      id: 'card-1',
      sittingId: 'sit-1',
      kind: 'yesno',
      prompt: VERDICT_LINE,
      addressedTo: 'warren',
      grantsGate: false,
      gates: { spend: false, contact: false, share: false },
      banner: 'Not an approval: approvals happen in the Deck or with Warren directly',
      deckUrl: 'https://deck.example/',
      options: ['yes', 'no'],
      status: 'open',
    }],
    onAnswer: async () => {},
  });
  assert.deepEqual([...cardRoot.querySelectorAll('button')].map((button) => button.textContent), ['Confirm', 'No']);
  assert.match(cardRoot.textContent, /Confirm this line\. Does not grant a gate\./);
  assert.match(cardRoot.textContent, /Not an approval/);
});

test('the thread page carries the four handoff words', async () => {
  const room = await start();
  try {
    const page = await room.call('/');
    assert.match(page.raw, /id="sitting-handoff"/);
    assert.match(page.raw, /data-handoff="queued"/);
    assert.match(page.raw, />Queued</);
    assert.match(page.raw, />Running</);
    assert.match(page.raw, />Review</);
    assert.match(page.raw, />Done</);
    const script = await (await fetch(`${room.base}/ui/sitting-handoff.js`)).text();
    assert.match(script, /Queued/);
    assert.match(script, /Running/);
    assert.match(script, /Review/);
    assert.match(script, /Done/);
    const app = await (await fetch(`${room.base}/ui/app.js`)).text();
    assert.match(app, /paintHandoff/);
    assert.match(app, /paintSittingHandoff/);
  } finally {
    await room.stop();
  }
});
