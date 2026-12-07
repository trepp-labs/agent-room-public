import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { findMentions } from '../src/agents/mentions.js';
import { createToySlip, pacificDay } from '../src/toy/slip.js';
import { paintToySlip, startToySlip } from '../src/ui/toy-slip.js';
import { installDom } from './helpers.js';

function assertQuiet(dir) {
  assert.equal(fs.existsSync(path.join(dir, 'mention-queue.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'house.json')), false);
  assert.equal(fs.readdirSync(dir).some((name) => name.toLowerCase().includes('hearth')), false);
  const chatsFile = path.join(dir, 'chats.json');
  const chats = fs.existsSync(chatsFile) ? JSON.parse(fs.readFileSync(chatsFile, 'utf8')) : [];
  const messages = chats.reduce((count, chat) => count + (chat.messages?.length ?? 0), 0);
  assert.equal(messages, 0);
}

async function start(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-slip-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function call(method, pathname, body) {
    const response = await fetch(`http://${HOST}:${server.address().port}${pathname}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() };
  }
  return { dir, server, call };
}

test('pacific day follows Los Angeles, including the date line at midnight', () => {
  assert.equal(pacificDay(new Date('2026-12-02T07:59:00Z')), '2026-12-01');
  assert.equal(pacificDay(new Date('2026-12-02T08:00:00Z')), '2026-12-02');
  assert.equal(pacificDay(new Date('2026-07-02T07:00:00Z')), '2026-07-02');
});

test('one slip names the seat, the toy, and one open lease, then stops', async (t) => {
  const { dir, server, call } = await start(t);
  const task = await call('POST', '/api/coordinator/tasks', {
    title: 'Open lease', grade: 'S', effort: 'high', agent: 'gpt',
  });
  assert.equal(task.status, 201);
  const before = await call('GET', '/api/toy-slip');
  assert.equal(before.status, 200);
  assert.deepEqual(before.data.slips, []);
  assert.equal(before.data.objects.some((item) => item.id === task.data.id), false);
  assert.equal(fs.existsSync(path.join(dir, 'toy-slips.json')), false);

  const held = await call('POST', `/api/coordinator/tasks/${task.data.id}/claim`, { agent: 'gpt' });
  assert.equal(held.status, 200);
  const open = await call('GET', '/api/toy-slip');
  const lease = open.data.objects.find((item) => item.kind === 'lease' && item.id === task.data.id);
  assert.equal(lease.label, 'Open lease');
  assert.equal(open.data.seats.find((seat) => seat.id === 'gpt').toy, 'proof');

  server.registry.setReply('gpt', async () => { throw new Error('model called'); });
  const left = await call('POST', '/api/toy-slip', { seat: 'gpt', kind: 'lease', id: task.data.id });
  assert.equal(left.status, 201);
  assert.equal(left.data.slip.seat, 'gpt');
  assert.equal(left.data.slip.name, 'ChatGPT Dot');
  assert.equal(left.data.slip.toy, 'proof');
  assert.deepEqual(left.data.slip.object, { kind: 'lease', id: task.data.id, label: 'Open lease' });
  assert.equal(left.data.slip.stopped, true);
  assert.equal(left.data.slip.sent, true);
  assert.equal(left.data.slip.receipt, 'touched');
  assert.equal(left.data.slip.text, 'ChatGPT Dot. proof. Open lease. touched. Stopped.');
  assert.equal(left.data.slip.text.includes('@'), false);
  assert.deepEqual(findMentions(left.data.slip.text, server.registry.list()), []);
  assert.equal(left.data.slip.speech, undefined);
  assert.equal(left.data.slips.length, 1);
  assert.equal(Object.hasOwn(left.data, 'speech'), false);
  const gate = await call('GET', '/api/coordinator/room');
  assert.equal(gate.data.everyoneResponds, false);
  assert.equal(gate.data.mentionGate, true);
  const home = await call('GET', '/api/home');
  assert.equal(home.data.threads.filter((thread) => thread.room).every((thread) => thread.mentionOnly === true), true);
  const cards = await call('GET', '/api/coordinator/cards');
  assert.deepEqual(cards.data, []);

  const again = await call('POST', '/api/toy-slip', { seat: 'gpt', kind: 'lease', id: task.data.id });
  assert.equal(again.status, 409);
  assert.equal(again.data.error, 'This seat already left a slip today.');
  const other = await call('POST', '/api/toy-slip', { seat: 'claude', kind: 'lease', id: task.data.id });
  assert.equal(other.status, 409);
  assert.equal(other.data.error, 'That object already has a slip. Both stay stopped.');
  const listed = await call('GET', '/api/toy-slip');
  assert.equal(listed.data.slips.length, 1);
  assert.equal(listed.data.objects.some((item) => item.id === task.data.id), true);
  assertQuiet(dir);

  const released = await call('POST', `/api/coordinator/tasks/${task.data.id}/release`, { token: held.data.token });
  assert.equal(released.status, 200);
  const gone = await call('POST', '/api/toy-slip', { seat: 'claude', kind: 'lease', id: task.data.id });
  assert.equal(gone.status, 404);
  assert.equal((await call('GET', '/api/toy-slip')).data.slips.length, 1);

  const second = await call('POST', '/api/coordinator/tasks', {
    title: 'Held by Dot', grade: 'S', effort: 'high', agent: 'gpt',
  });
  assert.equal(second.status, 201);
  const heldByDot = await call('POST', `/api/coordinator/tasks/${second.data.id}/claim`, { agent: 'gpt' });
  assert.equal(heldByDot.status, 200);
  const passed = await call('POST', '/api/toy-slip', { seat: 'claude', kind: 'lease', id: second.data.id });
  assert.equal(passed.status, 201);
  assert.equal(passed.data.slip.receipt, 'left');
  assert.equal(passed.data.slip.text, 'Claude Hub. grudge. Held by Dot. left. Stopped.');
  assert.equal(passed.data.slip.text.includes('@'), false);
  assert.equal((await call('GET', '/api/toy-slip')).data.slips.length, 2);
});

test('a card and an inbox line can be the one object, and a mention on the line does not wake', async (t) => {
  const { dir, server, call } = await start(t);
  const card = await call('POST', '/api/coordinator/cards', { kind: 'yesno', prompt: 'Keep the kettle?' });
  assert.equal(card.status, 201);
  const message = server.inbox.enqueue('grok', { text: '@Architect the kettle is on', threadId: 'thread-1' });
  openInbox(dir).enqueue({ id: 'delivery-1', agentId: 'gpt', text: 'Pending line', meta: { chatId: 'thread-2' } });
  const open = await call('GET', '/api/toy-slip');
  const cardObject = open.data.objects.find((item) => item.kind === 'card' && item.id === card.data.id);
  const inboxObject = open.data.objects.find((item) => item.kind === 'inbox' && item.label === '@Architect the kettle is on');
  const delivery = open.data.objects.find((item) => item.kind === 'inbox' && item.label === 'Pending line');
  assert.ok(cardObject);
  assert.ok(inboxObject);
  assert.equal(inboxObject.id, `message:grok:${message.id}`);
  assert.ok(delivery);
  assert.equal(open.data.objects.some((item) => item.kind === 'inbox' && item.id === `decision:${card.data.id}`), false);

  const napkin = await call('POST', '/api/toy-slip', { seat: 'architect', kind: 'card', id: card.data.id });
  assert.equal(napkin.status, 201);
  assert.equal(napkin.data.slip.name, 'Architect');
  assert.equal(napkin.data.slip.toy, 'napkin');
  assert.equal(napkin.data.slip.stopped, true);
  assert.equal(napkin.data.slip.sent, true);
  assert.equal(napkin.data.slip.receipt, 'refused');
  assert.equal(napkin.data.slip.text, 'Architect. napkin. Keep the kettle?. refused. Stopped.');
  assert.equal(napkin.data.slip.text.includes('@'), false);
  const stillOpen = await call('GET', `/api/coordinator/cards/${card.data.id}`);
  assert.equal(stillOpen.data.status, 'open');
  assert.equal(stillOpen.data.answer, null);
  assert.equal(stillOpen.data.grantsGate, false);

  const near = await call('POST', '/api/toy-slip', { seat: 'scout', kind: 'inbox', id: inboxObject.id });
  assert.equal(near.status, 201);
  assert.equal(near.data.slip.toy, 'near-miss');
  assert.equal(near.data.slip.object.label, '@Architect the kettle is on');
  assert.equal(near.data.slip.sent, true);
  assert.equal(near.data.slip.receipt, 'left');
  assert.equal(near.data.slip.text, 'Scout. near-miss. Architect the kettle is on. left. Stopped.');
  assert.equal(near.data.slip.text.includes('@'), false);
  assert.deepEqual(findMentions(near.data.slip.text, server.registry.list()), []);
  assert.equal(near.data.slips.length, 2);
  assert.equal((await call('GET', '/api/agents/architect/mentions')).data.items.length, 0);
  assert.equal((await call('GET', '/api/agents/grok/inbox')).data.items.length, 1);
  assertQuiet(dir);

  const own = await call('POST', '/api/toy-slip', { seat: 'gpt', kind: 'inbox', id: delivery.id });
  assert.equal(own.status, 201);
  assert.equal(own.data.slip.receipt, 'touched');
  assert.equal(own.data.slip.text, 'ChatGPT Dot. proof. Pending line. touched. Stopped.');
  const stillUnanswered = await call('GET', `/api/coordinator/cards/${card.data.id}`);
  assert.equal(stillUnanswered.data.status, 'open');
  assert.equal(stillUnanswered.data.answer, null);

  const answered = await call('POST', `/api/coordinator/cards/${card.data.id}/answer`, { by: 'warren', choice: 'yes' });
  assert.equal(answered.status, 200);
  const closed = await call('GET', '/api/toy-slip');
  assert.equal(closed.data.objects.some((item) => item.id === card.data.id), false);
  const refused = await call('POST', '/api/toy-slip', { seat: 'steward', kind: 'card', id: card.data.id });
  assert.equal(refused.status, 404);
});

test('a slip survives restart and the next Pacific day can hold another', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-slip-day-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = loadRegistry({ dataDir: dir });
  let clock = new Date('2026-12-02T18:00:00Z');
  const objects = [{ kind: 'lease', id: 'lease-1', label: 'Open lease' }];
  const room = {
    dataDir: dir,
    registry,
    coord: {
      listTasks() {
        return objects.filter((item) => item.kind === 'lease').map((item) => ({
          id: item.id, title: item.label, status: 'claimed', claim: { agent: 'gpt' },
        }));
      },
      listCards() {
        return objects.filter((item) => item.kind === 'card').map((item) => ({
          id: item.id, prompt: item.label, status: 'open',
        }));
      },
    },
    roomInbox: { list: () => ({ items: [] }) },
    readJson: async () => ({}),
    now: () => clock,
  };
  const first = createToySlip(room);
  const left = first.leave({ seat: 'gpt', kind: 'lease', id: 'lease-1' });
  assert.equal(left.slip.day, '2026-12-02');
  assert.equal(left.slip.sent, true);
  assert.equal(left.slip.receipt, 'touched');
  assert.equal(left.slip.text, 'ChatGPT Dot. proof. Open lease. touched. Stopped.');
  assert.throws(() => first.leave({ seat: 'gpt', kind: 'lease', id: 'lease-1' }), /already left a slip today/);
  clock = new Date('2026-12-03T18:00:00Z');
  const next = createToySlip(room);
  assert.deepEqual(next.view().slips, []);
  const again = next.leave({ seat: 'gpt', kind: 'lease', id: 'lease-1' });
  assert.equal(again.slip.day, '2026-12-03');
  assert.equal(again.slip.toy, 'proof');
  assert.equal(again.slip.stopped, true);
  assert.equal(again.slip.sent, true);
  const kept = createToySlip({ ...room, now: () => new Date('2026-12-03T20:00:00Z') });
  assert.equal(kept.view().slips.length, 1);
  assert.equal(kept.view().slips[0].name, 'ChatGPT Dot');
  assert.equal(kept.view().slips[0].sent, true);
  assert.equal(kept.view().slips[0].receipt, 'touched');
  assert.equal(kept.view().slips[0].text, 'ChatGPT Dot. proof. Open lease. touched. Stopped.');
});

test('a slip that already stopped still reads, and only a new one sends', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-slip-old-'));
  const stopped = {
    day: '2026-12-03',
    seat: 'gpt',
    name: 'ChatGPT Dot',
    toy: 'proof',
    object: { kind: 'lease', id: 'lease-1', label: 'Open lease' },
    stopped: true,
  };
  const sent = {
    day: '2026-12-03',
    seat: 'claude',
    name: 'Claude Hub',
    toy: 'grudge',
    object: { kind: 'lease', id: 'lease-2', label: 'Older lease' },
    stopped: true,
    sent: true,
    text: 'Claude Hub. grudge. Older lease. Stopped.',
  };
  fs.writeFileSync(path.join(dir, 'toy-slips.json'), `${JSON.stringify({ slips: [stopped, sent] }, null, 2)}\n`);
  const registry = loadRegistry({ dataDir: dir });
  const room = {
    dataDir: dir,
    registry,
    coord: {
      listTasks: () => [],
      listCards: () => [],
    },
    roomInbox: { list: () => ({ items: [] }) },
    readJson: async () => ({}),
    now: () => new Date('2026-12-03T20:00:00Z'),
  };
  const kept = createToySlip(room);
  assert.equal(kept.view().slips.length, 2);
  assert.equal(kept.view().slips[0].stopped, true);
  assert.equal(kept.view().slips[0].sent, undefined);
  assert.equal(kept.view().slips[0].text, undefined);
  assert.equal(kept.view().slips[0].receipt, undefined);
  assert.equal(kept.view().slips[1].sent, true);
  assert.equal(kept.view().slips[1].receipt, undefined);
  assert.equal(kept.view().slips[1].text, 'Claude Hub. grudge. Older lease. Stopped.');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the slip refuses a gate, a speech, and an unknown object', async (t) => {
  const { dir, call } = await start(t);
  const task = await call('POST', '/api/coordinator/tasks', {
    title: 'Open lease', grade: 'A', effort: 'medium', agent: 'claude',
  });
  await call('POST', `/api/coordinator/tasks/${task.data.id}/claim`, { agent: 'claude' });
  const noisy = await call('POST', '/api/toy-slip', {
    seat: 'claude', kind: 'lease', id: task.data.id, speak: true, wake: true,
  });
  assert.equal(noisy.status, 400);
  const wrong = await call('POST', '/api/toy-slip', { seat: 'claude', kind: 'hearth', id: task.data.id });
  assert.equal(wrong.status, 400);
  const missing = await call('POST', '/api/toy-slip', { seat: 'claude', kind: 'lease', id: 'missing' });
  assert.equal(missing.status, 404);
  const nobody = await call('POST', '/api/toy-slip', { seat: 'warren', kind: 'lease', id: task.data.id });
  assert.equal(nobody.status, 404);
  const put = await call('PUT', '/api/toy-slip', { seat: 'claude', kind: 'lease', id: task.data.id });
  assert.equal(put.status, 405);
  assert.equal((await call('GET', '/api/toy-slip')).data.slips.length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'toy-slips.json')), false);
  assertQuiet(dir);
});

test('the table shows the receipt when the move ends, and an older slip stays as it was', (t) => {
  const { body, add } = installDom(t);
  const paper = add('article', 'toy-slip', body);
  add('ol', 'toy-slip-lines', paper);
  add('select', 'toy-slip-seat', body);
  add('select', 'toy-slip-object', body);
  const button = add('button', 'toy-slip-leave', body);
  const older = {
    day: '2026-12-02',
    seat: 'gpt',
    name: 'ChatGPT Dot',
    toy: 'proof',
    object: { kind: 'lease', id: 'lease-0', label: 'Open lease' },
    stopped: true,
    sent: true,
    text: 'ChatGPT Dot. proof. Open lease. Stopped.',
  };
  const slips = [
    {
      ...older,
      object: { kind: 'lease', id: 'lease-1', label: 'Open lease' },
      receipt: 'touched',
      text: 'ChatGPT Dot. proof. Open lease. touched. Stopped.',
    },
    {
      day: '2026-12-02',
      seat: 'claude',
      name: 'Claude Hub',
      toy: 'grudge',
      object: { kind: 'lease', id: 'lease-2', label: 'Held by Dot' },
      receipt: 'left',
      stopped: true,
      sent: true,
      text: 'Claude Hub. grudge. Held by Dot. left. Stopped.',
    },
    {
      day: '2026-12-02',
      seat: 'architect',
      name: 'Architect',
      toy: 'napkin',
      object: { kind: 'card', id: 'card-1', label: 'Keep the kettle?' },
      receipt: 'refused',
      stopped: true,
      sent: true,
      text: 'Architect. napkin. Keep the kettle?. refused. Stopped.',
    },
  ];
  paintToySlip(body, {
    day: '2026-12-02',
    slips: [],
    seats: [{ id: 'gpt', name: 'ChatGPT Dot', toy: 'proof' }],
    objects: [{ kind: 'lease', id: 'lease-1', label: 'Open lease' }],
  });
  assert.equal(paper.hidden, true);
  assert.equal(button.disabled, false);
  paintToySlip(body, {
    day: '2026-12-02',
    slips,
    seats: [{ id: 'gpt', name: 'ChatGPT Dot', toy: 'proof' }],
    objects: slips.map((slip) => slip.object),
  });
  assert.equal(paper.hidden, false);
  const rows = [...paper.querySelectorAll('li')];
  const part = (row, name) => [...row.querySelectorAll('[data-slip]')].find((node) => node.getAttribute('data-slip') === name);
  assert.deepEqual(rows.map((row) => part(row, 'receipt').textContent), ['touched', 'left', 'refused']);
  assert.deepEqual([...rows[0].querySelectorAll('[data-slip]')].map((node) => node.textContent), [
    'ChatGPT Dot', 'proof', 'Open lease', 'touched', 'Stopped.',
  ]);
  const move = rows[0].querySelector('[data-move]');
  assert.equal(move.getAttribute('data-move'), 'sent');
  assert.equal(move.textContent, slips[0].text);
  assert.equal(move.textContent.includes('@'), false);
  assert.equal(button.disabled, true);
  assert.equal(paper.textContent.includes('brief'), false);
  paintToySlip(body, {
    day: '2026-12-02',
    slips: [older],
    seats: [],
    objects: [],
  });
  const kept = [...paper.querySelectorAll('[data-slip]')];
  assert.deepEqual(kept.map((node) => node.textContent), ['ChatGPT Dot', 'proof', 'Open lease', 'Stopped.']);
  assert.equal(kept.some((node) => node.getAttribute('data-slip') === 'receipt'), false);
});

test('leaving a slip from the table posts the seat, the toy, and the object', async (t) => {
  const { body, add } = installDom(t);
  const paper = add('article', 'toy-slip', body);
  add('ol', 'toy-slip-lines', paper);
  const form = add('form', 'toy-slip-form', body);
  add('select', 'toy-slip-seat', form);
  add('select', 'toy-slip-object', form);
  add('button', 'toy-slip-leave', form);
  const status = add('p', 'toy-slip-status', body);
  const slip = {
    day: '2026-12-02',
    seat: 'gpt',
    name: 'ChatGPT Dot',
    toy: 'proof',
    object: { kind: 'lease', id: 'lease-1', label: 'Open lease' },
    receipt: 'touched',
    stopped: true,
    sent: true,
    text: 'ChatGPT Dot. proof. Open lease. touched. Stopped.',
  };
  const open = {
    day: '2026-12-02',
    slips: [],
    seats: [{ id: 'gpt', name: 'ChatGPT Dot', toy: 'proof' }],
    objects: [{ kind: 'lease', id: 'lease-1', label: 'Open lease' }],
  };
  const posts = [];
  const api = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push(opts.body);
      return { slip, slips: [slip] };
    }
    return posts.length ? { ...open, slips: [slip] } : open;
  };
  await startToySlip({ api, root: body, setTimer() {} });
  assert.equal(posts.length, 0);
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(posts, [{ seat: 'gpt', kind: 'lease', id: 'lease-1' }]);
  const lines = [...paper.querySelectorAll('[data-slip]')].map((node) => node.textContent);
  assert.deepEqual(lines, ['ChatGPT Dot', 'proof', 'Open lease', 'touched', 'Stopped.']);
  const move = paper.querySelector('[data-move]');
  assert.equal(move.getAttribute('data-move'), 'sent');
  assert.equal(move.textContent, slip.text);
  assert.equal(status.textContent, '');
});

test('leaving a slip sets a fading line above it that names the seat', async (t) => {
  const { body, add } = installDom(t);
  const papers = add('div', 'table-papers', body);
  const paper = add('article', 'toy-slip', papers);
  add('ol', 'toy-slip-lines', paper);
  const form = add('form', 'toy-slip-form', body);
  add('select', 'toy-slip-seat', form);
  add('select', 'toy-slip-object', form);
  add('button', 'toy-slip-leave', form);
  const slip = {
    day: '2026-12-02',
    seat: 'gpt',
    name: 'ChatGPT Dot',
    toy: 'proof',
    object: { kind: 'lease', id: 'lease-1', label: 'Open lease' },
    receipt: 'touched',
    stopped: true,
    sent: true,
    text: 'ChatGPT Dot. proof. Open lease. touched. Stopped.',
  };
  const open = {
    day: '2026-12-02',
    slips: [],
    seats: [{ id: 'gpt', name: 'ChatGPT Dot', toy: 'proof' }],
    objects: [{ kind: 'lease', id: 'lease-1', label: 'Open lease' }],
  };
  let posts = 0;
  const api = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts += 1;
      return { slip, slips: [slip] };
    }
    return posts ? { ...open, slips: [slip], objects: [] } : open;
  };
  let remove = null;
  await startToySlip({
    api,
    root: body,
    setTimer: (fn) => { remove = fn; return 1; },
  });
  assert.equal(papers.querySelector('.fade-banner'), null);

  await form.onsubmit({ preventDefault() {} });
  const banner = papers.querySelector('.fade-banner');
  assert.equal(banner.textContent, 'ChatGPT Dot stopped.');
  assert.equal(banner.getAttribute('data-banner'), 'slip');
  assert.equal(banner.getAttribute('role'), 'status');
  assert.equal(banner.querySelector('button'), null);
  assert.equal(banner.onclick, undefined);
  assert.equal(papers.childNodes[0], banner);
  assert.equal(papers.childNodes[1], paper);
  assert.equal(paper.querySelector('.fade-banner'), null);
  const lines = [...paper.querySelectorAll('[data-slip]')].map((node) => node.textContent);
  assert.deepEqual(lines, ['ChatGPT Dot', 'proof', 'Open lease', 'touched', 'Stopped.']);
  assert.equal(lines.includes('ChatGPT Dot stopped.'), false);
  remove();
  assert.equal(papers.querySelector('.fade-banner'), null);
  assert.equal(paper.textContent.includes('ChatGPT Dot stopped.'), false);

  const source = fs.readFileSync(new URL('../src/ui/toy-slip.js', import.meta.url), 'utf8');
  const motion = fs.readFileSync(new URL('../src/ui/cockpit-a11y.css', import.meta.url), 'utf8');
  assert.equal(source.includes('Shelf landed'), false);
  assert.equal(source.includes('Fight stopped'), false);
  assert.match(motion, /prefers-reduced-motion:\s*reduce[\s\S]*\.fade-banner\s*\{[^}]*animation:\s*none/);
});
