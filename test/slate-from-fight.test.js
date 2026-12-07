import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { hearthPaperPlaceholder, HEARTH_PAPER_STAND_IN } from '../src/hearth/paper-placeholder.js';
import { fightKind } from '../src/slate/from-fight.js';

const SEATS = ['claude', 'gpt', 'grok', 'architect', 'scout', 'steward', 'eggbot'];
const MEM1 = 'The room listens on `127.0.0.1` only. The port is 4310 unless `PORT` is set. One server.';
const WINNING = 'One server, on port 4310.';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-fight-'));
}

function finished(overrides = {}) {
  return {
    idea: 'Where the room listens.',
    winning: WINNING,
    split: null,
    stopped: true,
    passes: 2,
    ...overrides,
  };
}

async function start(dataDir = dir(), readFinishedFight) {
  const server = createServer({ dataDir, ...(readFinishedFight && { readFinishedFight }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body, headers) => {
    const response = await fetch(base + url, body === undefined
      ? { headers }
      : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* html */ }
    return { status: response.status, data, raw };
  };
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { dataDir, call, stop };
}

async function quiet(call) {
  const inbox = {};
  const mentions = {};
  for (const id of SEATS) {
    inbox[id] = (await call(`/api/agents/${id}/inbox`)).data;
    mentions[id] = (await call(`/api/agents/${id}/mentions`)).data;
  }
  return {
    chats: (await call('/api/chats')).data,
    cards: (await call('/api/coordinator/cards')).data,
    tasks: (await call('/api/coordinator/tasks')).data,
    leases: (await call('/api/coordinator/claims')).data,
    inbox,
    mentions,
  };
}

test('the slate shows the hearth-paper placeholder and will not write it', async () => {
  assert.equal(fightKind(hearthPaperPlaceholder), 'placeholder');
  assert.deepEqual(hearthPaperPlaceholder, {
    standIn: HEARTH_PAPER_STAND_IN,
    replaces: 'the hearth paper',
    idea: null,
    winning: null,
    split: null,
    stopped: false,
    passes: null,
  });

  const room = await start();
  try {
    const page = await room.call('/slate');
    assert.equal(page.status, 200);
    assert.match(page.raw, /id="hearth-paper-placeholder"/);
    assert.match(page.raw, /data-stand-in="hearth-paper-placeholder"/);
    assert.match(page.raw, /Placeholder for the hearth paper/);
    assert.match(page.raw, /The hearth-paper worker replaces this stand-in/);
    assert.equal(page.raw.includes('Write winning line'), false);
    assert.equal(page.raw.includes('/api/slate/from-hearth'), false);

    const api = await room.call('/api/slate');
    assert.deepEqual(api.data.hearthPaper, hearthPaperPlaceholder);
    assert.deepEqual(api.data.claims, []);
    assert.deepEqual(api.data.corrections, []);

    const before = await quiet(room.call);
    const refused = await room.call('/api/slate/from-hearth', { strikes: 'mem-1' });
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /still a placeholder/);
    assert.equal(fs.existsSync(path.join(room.dataDir, 'slate.json')), false);
    assert.deepEqual(await quiet(room.call), before);
  } finally {
    await room.stop();
  }
});

test('the slate writes a winning line from the house paper only after it stops', async () => {
  const room = await start();
  try {
    const paperPath = '/api/house/paper';
    const slatePath = '/api/slate/from-hearth';
    const correction = { strikes: 'mem-1' };

    assert.equal((await room.call(paperPath, { pass: 'idea', text: 'Where the room listens.' })).status, 200);
    const outcome = await room.call(paperPath, { pass: 'outcome', text: WINNING });
    assert.equal(outcome.status, 200);
    assert.equal(outcome.data.paper.stopped, false);
    assert.equal((await room.call(slatePath, correction)).status, 409);
    assert.equal(fs.existsSync(path.join(room.dataDir, 'slate.json')), false);

    const stopped = await room.call(paperPath, { stop: true });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.paper.stopped, true);

    const written = await room.call(slatePath, correction);
    assert.equal(written.status, 201, written.raw);
    assert.equal(written.data.line.kind, 'correction');
    assert.equal(written.data.line.text, WINNING);
    assert.equal(written.data.line.strikes, correction.strikes);
  } finally {
    await room.stop();
  }
});

test('a finished fight\'s winning line is written as a correction that keeps the old line', async () => {
  const paper = finished();
  const room = await start(dir(), () => paper);
  try {
    const before = await quiet(room.call);
    const page = await room.call('/slate');
    assert.match(page.raw, /id="hearth-paper"/);
    assert.doesNotMatch(page.raw, /id="hearth-paper-placeholder"/);
    assert.doesNotMatch(page.raw, /Placeholder for the hearth paper/);
    assert.match(page.raw, /One server, on port 4310\./);
    assert.match(page.raw, /Write winning line/);
    assert.match(page.raw, /action="\/api\/slate\/from-hearth"/);

    const extra = await room.call('/api/slate/from-hearth', { strikes: 'mem-1', text: 'A different sentence.' });
    assert.equal(extra.status, 400);
    assert.match(extra.data.error, /unknown field/);
    assert.equal(fs.existsSync(path.join(room.dataDir, 'slate.json')), false);

    const written = await room.call('/api/slate/from-hearth', { strikes: 'mem-1' });
    assert.equal(written.status, 201);
    assert.equal(written.data.line.kind, 'correction');
    assert.equal(written.data.line.text, WINNING);
    assert.equal(written.data.line.by, 'local-editor');
    assert.equal(written.data.line.strikes, 'mem-1');

    const stored = JSON.parse(fs.readFileSync(path.join(room.dataDir, 'slate.json'), 'utf8'));
    const old = stored.lines.find((line) => line.id === 'mem-1');
    const correction = stored.lines.find((line) => line.strikes === 'mem-1');
    assert.equal(old.text, MEM1);
    assert.equal(old.kind, 'memory');
    assert.equal(correction.text, WINNING);
    assert.equal(stored.lines.filter((line) => line.strikes === 'mem-1').length, 1);

    const api = await room.call('/api/slate');
    const struck = api.data.memory.find((line) => line.id === 'mem-1');
    assert.equal(struck.struck, true);
    assert.equal(struck.text, MEM1);
    assert.equal(struck.correction.text, WINNING);

    const after = await room.call('/slate');
    const at = after.raw.indexOf('data-id="mem-1"');
    const article = after.raw.slice(after.raw.lastIndexOf('<article', at), after.raw.indexOf('</article>', at));
    assert.match(article, /class="line struck"/);
    assert.match(article, /One server, on port 4310\./);
    assert.equal(article.includes('Write winning line'), false);
    assert.match(after.raw, /Write winning line/);

    const prompt = (await room.call('/api/agents/claude/prompt')).data.systemPrompt;
    assert.match(prompt, /4310 unless `PORT` is set/);
    assert.equal(prompt.includes(WINNING), false);

    const again = await room.call('/api/slate/from-hearth', { strikes: 'mem-1' });
    assert.equal(again.status, 409);
    assert.equal(JSON.parse(fs.readFileSync(path.join(room.dataDir, 'slate.json'), 'utf8')).lines
      .filter((line) => line.strikes === 'mem-1').length, 1);

    assert.deepEqual(await quiet(room.call), before);
  } finally {
    await room.stop();
  }
});

test('a split, a third pass, a grant, and a secret do not wake anyone', async () => {
  let paper = finished({ winning: null, split: 'The launcher still says 4319.' });
  const room = await start(dir(), () => paper);
  try {
    const before = await quiet(room.call);
    const file = path.join(room.dataDir, 'slate.json');

    const split = await room.call('/api/slate/from-hearth', { strikes: 'mem-1' });
    assert.equal(split.status, 409);
    assert.match(split.data.error, /split has no winning line/);
    assert.match((await room.call('/slate')).raw, /A split has no winning line/);
    assert.equal((await room.call('/slate')).raw.includes('Write winning line'), false);

    paper = finished({ passes: 3 });
    const third = await room.call('/api/slate/from-hearth', { strikes: 'mem-1' });
    assert.equal(third.status, 409);
    assert.match(third.data.error, /third pass has nowhere to go/);

    paper = finished({ winning: 'Please spend $20 on a domain.' });
    const grant = await room.call('/api/slate/from-hearth', { strikes: 'mem-1' });
    assert.equal(grant.status, 400);
    assert.match(grant.data.error, /spend, contact, or share/);
    assert.equal(fs.existsSync(file), false);

    const secret = `sk-${'b'.repeat(20)}`;
    paper = finished({ winning: `prefix ${secret} suffix` });
    const redacted = await room.call('/api/slate/from-hearth', { strikes: 'mem-1' });
    assert.equal(redacted.status, 201);
    assert.equal(redacted.data.line.text.includes(secret), false);
    assert.match(redacted.data.line.text, /\[redacted: possible secret\]/);
    const onDisk = fs.readFileSync(file, 'utf8');
    assert.equal(onDisk.includes(secret), false);
    const old = JSON.parse(onDisk).lines.find((line) => line.id === 'mem-1');
    assert.equal(old.text, MEM1);

    const missing = await room.call('/api/slate/from-hearth', {});
    assert.equal(missing.status, 400);

    const foreign = await room.call('/api/slate/from-hearth', { strikes: 'taste-1' }, { origin: 'https://unrelated.invalid' });
    assert.equal(foreign.status, 403);

    assert.deepEqual(await quiet(room.call), before);
  } finally {
    await room.stop();
  }
});
