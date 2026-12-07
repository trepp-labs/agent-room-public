import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-coord-'));
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, opts = {}) => {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
    const r = await fetch(base + url, opts.body === undefined
      ? { method }
      : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(opts.body) });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  };
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { dataDir, base, call, stop };
}

async function openEvents(base) {
  const ctrl = new AbortController();
  const res = await fetch(base + '/api/coordinator/events', { signal: ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const queue = [];
  let notify = () => {};
  const ready = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop();
        for (const part of parts) {
          const line = part.split('\n').find((item) => item.startsWith('data: '));
          if (!line) continue;
          queue.push(JSON.parse(line.slice(6)));
        }
        notify();
      }
    } catch { /* connection closed */ }
  })();
  return {
    async next(pred, timeout = 3000) {
      const start = Date.now();
      for (;;) {
        const index = queue.findIndex(pred);
        if (index >= 0) return queue.splice(index, 1)[0];
        const left = timeout - (Date.now() - start);
        if (left <= 0) throw new Error('timed out waiting for event');
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, left);
          notify = () => { clearTimeout(timer); resolve(); };
        });
      }
    },
    close() {
      ctrl.abort();
      return ready;
    },
  };
}

async function task(call, fields) {
  const created = await call('/api/coordinator/tasks', { body: fields });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data;
}

test('two agents claim dependent tasks in order, and the kill switch stops them', async () => {
  const { call, stop } = await start();
  try {
    const fix = await task(call, { title: 'fix auth', agent: 'claude', grade: 'A', effort: 'high' });
    const review = await task(call, { title: 'review auth', agent: 'gpt', grade: 'A', effort: 'medium', needs: [fix.id] });
    const summary = await task(call, { title: 'daily summary', agent: 'grok', grade: 'B', effort: 'low' });
    assert.equal(fix.status, 'ready');
    assert.equal(review.status, 'waiting');
    assert.equal(fix.route.bindingId, 'A.high');
    assert.equal(Object.hasOwn(fix.route, 'model'), false);
    assert.equal(JSON.stringify(fix).includes('PLACEHOLDER'), false);

    const early = await call(`/api/coordinator/tasks/${review.id}/claim`, { body: { agent: 'gpt' } });
    assert.equal(early.status, 409);
    assert.equal(early.data.error, 'needs');
    assert.deepEqual(early.data.waiting, [fix.id]);

    const [heldFix, heldSummary] = await Promise.all([
      call(`/api/coordinator/tasks/${fix.id}/claim`, { body: { agent: 'claude' } }),
      call(`/api/coordinator/tasks/${summary.id}/claim`, { body: { agent: 'grok' } }),
    ]);
    assert.equal(heldFix.status, 200, JSON.stringify(heldFix.data));
    assert.equal(heldSummary.status, 200, JSON.stringify(heldSummary.data));
    assert.equal(heldFix.data.task.status, 'claimed');
    assert.equal(heldSummary.data.task.status, 'claimed');
    assert.notEqual(heldFix.data.token, heldSummary.data.token);

    const stillWaiting = await call(`/api/coordinator/tasks/${review.id}/claim`, { body: { agent: 'gpt' } });
    assert.equal(stillWaiting.status, 409);
    assert.equal(stillWaiting.data.error, 'needs');

    const killed = await call('/api/coordinator/kill', { body: { on: true } });
    assert.equal(killed.status, 200);
    assert.equal(killed.data.killed, true);
    assert.deepEqual(new Set(killed.data.stopped), new Set([fix.id, summary.id]));

    const renewed = await call(`/api/coordinator/tasks/${fix.id}/renew`, { body: { token: heldFix.data.token } });
    assert.equal(renewed.status, 409);
    assert.equal(renewed.data.error, 'killed');
    const completed = await call(`/api/coordinator/tasks/${summary.id}/complete`, { body: { token: heldSummary.data.token, result: 'nope' } });
    assert.equal(completed.status, 409);
    assert.equal(completed.data.error, 'killed');
    const blockedClaim = await call(`/api/coordinator/tasks/${review.id}/claim`, { body: { agent: 'gpt' } });
    assert.equal(blockedClaim.status, 409);
    assert.equal(blockedClaim.data.error, 'killed');

    const after = await call(`/api/coordinator/tasks/${fix.id}`);
    assert.equal(after.data.status, 'stopped');
    assert.equal(after.data.claim, null);
    assert.equal(JSON.stringify(after.data).includes(heldFix.data.token), false);

    const resumed = await call('/api/coordinator/kill', { body: { on: false } });
    assert.equal(resumed.data.killed, false);
    const reclaimed = await call(`/api/coordinator/tasks/${fix.id}/claim`, { body: { agent: 'claude' } });
    assert.equal(reclaimed.status, 200);
    const done = await call(`/api/coordinator/tasks/${fix.id}/complete`, { body: { token: reclaimed.data.token, result: 'fixed' } });
    assert.equal(done.status, 200);
    assert.deepEqual(done.data.ready, [review.id]);

    const heldReview = await call(`/api/coordinator/tasks/${review.id}/claim`, { body: { agent: 'gpt' } });
    assert.equal(heldReview.status, 200);
    assert.equal(heldReview.data.task.status, 'claimed');
    assert.equal(heldReview.data.task.agent, 'gpt');
  } finally {
    await stop();
  }
});

test('one of two racing claims wins', async () => {
  const { call, stop } = await start();
  try {
    for (let i = 0; i < 8; i += 1) {
      const item = await task(call, { title: `race ${i}`, agent: 'claude', grade: 'A', effort: 'low' });
      const [a, b] = await Promise.all([
        call(`/api/coordinator/tasks/${item.id}/claim`, { body: { agent: 'claude' } }),
        call(`/api/coordinator/tasks/${item.id}/claim`, { body: { agent: 'claude' } }),
      ]);
      const codes = [a.status, b.status].sort();
      assert.deepEqual(codes, [200, 409]);
      const winner = a.status === 200 ? a : b;
      const loser = a.status === 200 ? b : a;
      assert.equal(loser.data.error, 'claimed');
      await call(`/api/coordinator/tasks/${item.id}/cancel`, { body: {} });
      assert.equal(winner.data.task.claim.agent, 'claude');
    }
  } finally {
    await stop();
  }
});

test('a claim expires and can be claimed again', { timeout: 10000 }, async () => {
  const { base, call, stop } = await start();
  let events;
  try {
    events = await openEvents(base);
    const item = await task(call, { title: 'short lease', agent: 'claude', grade: 'A', effort: 'low' });
    const first = await call(`/api/coordinator/tasks/${item.id}/claim`, { body: { agent: 'claude', ttlMs: 2000 } });
    assert.equal(first.status, 200);
    const extended = await call(`/api/coordinator/tasks/${item.id}/renew`, { body: { token: first.data.token, ttlMs: 30000 } });
    assert.equal(extended.status, 200);
    assert.ok(Date.parse(extended.data.task.claim.leasedUntil) > Date.parse(first.data.task.claim.leasedUntil));
    await call(`/api/coordinator/tasks/${item.id}/release`, { body: { token: first.data.token } });

    const held = await call(`/api/coordinator/tasks/${item.id}/claim`, { body: { agent: 'claude', ttlMs: 40 } });
    assert.equal(held.status, 200);
    const expired = await events.next((event) => event.type === 'task.expired' && event.task.id === item.id);
    assert.equal(expired.task.status, 'ready');
    assert.equal(expired.task.claim, null);

    const stale = await call(`/api/coordinator/tasks/${item.id}/complete`, { body: { token: held.data.token, result: 'late' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error, 'claim lost');
    const again = await call(`/api/coordinator/tasks/${item.id}/claim`, { body: { agent: 'claude' } });
    assert.equal(again.status, 200);
    assert.notEqual(again.data.token, held.data.token);
    assert.equal((await call(`/api/coordinator/tasks/${item.id}`)).data.status, 'claimed');
    const other = await call(`/api/coordinator/tasks/${item.id}/claim`, { body: { agent: 'gpt' } });
    assert.equal(other.status, 403);
    assert.equal(other.data.error, 'assigned');
  } finally {
    await events?.close();
    await stop();
  }
});

test('routing picks a binding by grade and effort', async () => {
  const { call, stop } = await start();
  try {
    const grades = await call('/api/coordinator/grades');
    const roomGrades = await call('/api/grades');
    assert.equal(grades.status, 200);
    assert.deepEqual(grades.data, roomGrades.data);
    assert.deepEqual(grades.data, {
      effort: ['off', 'low', 'medium', 'high', 'max'],
      grades: ['S+', 'S', 'A', 'B', 'C', 'D'],
    });
    const models = [...fs.readFileSync(new URL('../config/grades.yaml', import.meta.url), 'utf8').matchAll(/^ {4}model:\s*(\S+)/gm)].map((match) => match[1]);
    assert.ok(models.length >= 6);

    const high = await call('/api/coordinator/route', { body: { agent: 'claude', grade: 'A', effort: 'high' } });
    const low = await call('/api/coordinator/route', { body: { agent: 'claude', grade: 'A', effort: 'low' } });
    const other = await call('/api/coordinator/route', { body: { grade: 'B', effort: 'high' } });
    assert.equal(high.data.binding.id, 'A.high');
    assert.equal(high.data.binding.run, true);
    assert.equal(Object.hasOwn(high.data.binding, 'model'), false);
    assert.equal(high.data.display, 'claude · A · high');
    assert.equal(low.data.binding.id, 'A.low');
    assert.equal(other.data.binding.id, 'B.high');
    assert.notEqual(high.data.binding.id, low.data.binding.id);
    assert.notEqual(high.data.binding.id, other.data.binding.id);
    const wire = JSON.stringify([grades.data, roomGrades.data, high.data, low.data, other.data]);
    for (const model of models) assert.equal(wire.includes(model), false, model);

    const off = await task(call, { title: 'do nothing', agent: 'claude', grade: 'A', effort: 'off' });
    assert.equal(off.route.run, false);
    assert.equal(Object.hasOwn(off.route, 'model'), false);
    const refused = await call(`/api/coordinator/tasks/${off.id}/claim`, { body: { agent: 'claude' } });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.error, 'effort off');

    const wrongGrade = await call('/api/coordinator/tasks', { body: { title: 'nope', agent: 'claude', grade: 'B', effort: 'low' } });
    assert.equal(wrongGrade.status, 400);
    const locked = await call('/api/coordinator/grades', { method: 'POST', body: { grades: { A: { model: 'gpt-9' } } } });
    assert.equal(locked.status, 405);
    assert.equal(locked.data.error, 'agents cannot change grade bindings');
    const unknown = await call('/api/coordinator/route', { body: { grade: 'Q', effort: 'high' } });
    assert.equal(unknown.status, 400);
  } finally {
    await stop();
  }
});

test('a decision card never grants a gate and unblocks the lead agent immediately', { timeout: 10000 }, async () => {
  const { base, call, stop } = await start();
  let events;
  try {
    events = await openEvents(base);
    const sneaky = await call('/api/coordinator/cards', { body: { kind: 'yesno', prompt: 'Spend the budget?', grantsGate: true } });
    assert.equal(sneaky.status, 400);
    assert.equal(sneaky.data.error, 'a card cannot grant a gate');
    assert.equal((await call('/api/coordinator/cards')).data.length, 0);

    const card = await call('/api/coordinator/cards', {
      body: { kind: 'choice', prompt: 'Which way?', options: ['approve spend', 'keep it'] },
    });
    assert.equal(card.status, 201);
    assert.equal(card.data.grantsGate, false);
    assert.deepEqual(card.data.gates, { spend: false, contact: false, share: false });

    const agent = await call(`/api/coordinator/cards/${card.data.id}/answer`, { body: { by: 'claude', choice: 'approve spend' } });
    assert.equal(agent.status, 403);
    const granted = await call(`/api/coordinator/cards/${card.data.id}/answer`, { body: { by: 'warren', choice: 'approve spend', grant: 'spend' } });
    assert.equal(granted.status, 400);
    assert.equal(granted.data.error, 'a card cannot grant a gate');
    assert.equal((await call(`/api/coordinator/cards/${card.data.id}`)).data.status, 'open');

    const work = await task(call, { title: 'wait for warren', agent: 'claude', grade: 'S', effort: 'medium' });
    const held = await call(`/api/coordinator/tasks/${work.id}/claim`, { body: { agent: 'claude' } });
    const blocked = await call(`/api/coordinator/tasks/${work.id}/block`, { body: { token: held.data.token, cardId: card.data.id } });
    assert.equal(blocked.data.task.status, 'blocked');
    assert.equal(blocked.data.task.claim, null);

    const pending = events.next((event) => event.type === 'task.unblocked' && event.task.id === work.id);
    const answered = await call(`/api/coordinator/cards/${card.data.id}/answer`, { body: { by: 'warren', choice: 'approve spend' } });
    assert.equal(answered.status, 200);
    assert.equal(answered.data.card.answer, 'approve spend');
    assert.equal(answered.data.card.grantsGate, false);
    assert.deepEqual(answered.data.card.gates, { spend: false, contact: false, share: false });
    assert.equal(answered.data.unblocked[0].status, 'ready');
    assert.equal((await pending).task.status, 'ready');
    assert.deepEqual(await call('/api/coordinator/gates').then((res) => res.data), { spend: false, contact: false, share: false });

    const yesno = await call('/api/coordinator/cards', { body: { kind: 'yesno', prompt: 'Ship the patch?' } });
    const yes = await call(`/api/coordinator/cards/${yesno.data.id}/answer`, { body: { by: 'warren', choice: 'yes' } });
    assert.equal(yes.data.card.grantsGate, false);
    assert.equal(yes.data.card.gates.spend, false);
  } finally {
    await events?.close();
    await stop();
  }
});

test('everyone responds defaults off and a change is posted as a room note', async () => {
  const { call, stop } = await start();
  try {
    const room = await call('/api/coordinator/room');
    assert.equal(room.data.everyoneResponds, false);
    assert.equal(room.data.mentionGate, true);
    assert.match(room.data.rules, /No bare acknowledgements/);
    const missing = await call('/api/coordinator/room/join', { body: { agent: 'claude', systemPrompt: 'be helpful' } });
    assert.equal(missing.status, 400);
    const joined = await call('/api/coordinator/room/join', { body: { agent: 'claude', systemPrompt: `You are Claude.\n${room.data.rules}` } });
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.data, { agent: 'claude', rules: true });

    const on = await call('/api/coordinator/room/everyone-responds', { body: { on: true } });
    assert.equal(on.data.everyoneResponds, true);
    assert.equal(on.data.mentionGate, false);
    assert.match(on.data.notes.at(-1).text, /turned ON/);
    assert.match(on.data.notes.at(-1).text, /No bare acknowledgements/);
    const off = await call('/api/coordinator/room/everyone-responds', { body: { on: false } });
    assert.equal(off.data.everyoneResponds, false);
    assert.match(off.data.notes.at(-1).text, /turned OFF/);
    assert.match(off.data.notes.at(-1).text, /@mentioned or @all/);
  } finally {
    await stop();
  }
});

test('budget limits stay off until switched on', async () => {
  const { call, stop } = await start();
  try {
    const off = await call('/api/coordinator/budget');
    assert.deepEqual(off.data, { enabled: false, caps: null, summaries: [] });
    const hidden = await call('/api/coordinator/budget/summary', { body: { worker: 'claude', tool: 'edit', tokens: 5 } });
    assert.equal(hidden.status, 409);
    assert.equal(hidden.data.error, 'budget off');
    const on = await call('/api/coordinator/budget', { body: { enabled: true, caps: { claude: { tokens: 10 } } } });
    assert.equal(on.data.enabled, true);
    const over = await call('/api/coordinator/budget/summary', { body: { worker: 'claude', tool: 'edit', tokens: 11 } });
    assert.equal(over.status, 409);
    assert.equal(over.data.error, 'over budget');
    const posted = await call('/api/coordinator/budget/summary', { body: { worker: 'claude', tool: 'edit', tokens: 4 } });
    assert.equal(posted.status, 201);
    assert.equal((await call('/api/coordinator/budget')).data.summaries.length, 1);
    const disabled = await call('/api/coordinator/budget', { body: { enabled: false } });
    assert.deepEqual(disabled.data.summaries, []);
    assert.equal(disabled.data.caps, null);
  } finally {
    await stop();
  }
});

test('a failed need does not make the next task claimable', async () => {
  const { call, stop } = await start();
  try {
    const fix = await task(call, { title: 'fix', agent: 'claude', grade: 'A', effort: 'low' });
    const review = await task(call, { title: 'review', agent: 'gpt', grade: 'A', effort: 'low', needs: [fix.id] });
    const held = await call(`/api/coordinator/tasks/${fix.id}/claim`, { body: { agent: 'claude' } });
    await call(`/api/coordinator/tasks/${fix.id}/fail`, { body: { token: held.data.token, reason: 'tests red' } });
    const next = await call(`/api/coordinator/tasks/${review.id}/claim`, { body: { agent: 'gpt' } });
    assert.equal(next.status, 409);
    assert.equal(next.data.error, 'needs');
    assert.equal((await call(`/api/coordinator/tasks/${review.id}`)).data.status, 'waiting');
  } finally {
    await stop();
  }
});

test('coordinator state survives a restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-coord-'));
  const boot = async () => {
    const server = createServer({ dataDir });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (url, body) => {
      const r = await fetch(base + url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
      return { status: r.status, data: await r.json() };
    };
    const stop = () => new Promise((resolve) => server.close(resolve));
    return { call, stop };
  };
  let ctx = await boot();
  try {
    const created = await ctx.call('/api/coordinator/tasks', { title: 'persist me', agent: 'grok', grade: 'B', effort: 'max' });
    const held = await ctx.call(`/api/coordinator/tasks/${created.data.id}/claim`, { agent: 'grok', ttlMs: 60000 });
    assert.equal(held.status, 200);
    await ctx.stop();
    ctx = await boot();
    const loaded = await ctx.call(`/api/coordinator/tasks/${created.data.id}`);
    assert.equal(loaded.data.status, 'claimed');
    assert.equal(loaded.data.claim.agent, 'grok');
    assert.equal(JSON.stringify(loaded.data).includes(held.data.token), false);
    const renewed = await ctx.call(`/api/coordinator/tasks/${created.data.id}/renew`, { token: held.data.token });
    assert.equal(renewed.status, 200);
  } finally {
    await ctx.stop();
  }
});

test('coordinator panel shows grade and effort and no binding model', async () => {
  const { call, stop } = await start();
  try {
    const page = await call('/coordinator');
    assert.equal(page.status, 200);
    assert.match(page.data, /Everyone responds/);
    assert.match(page.data, /Kill switch/);
    assert.match(page.data, /Budget limits/);
    assert.equal(page.data.includes('PLACEHOLDER'), false);
    assert.equal(page.data.includes('/api/coordinator/route'), false);
  } finally {
    await stop();
  }
});
