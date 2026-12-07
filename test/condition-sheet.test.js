import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import {
  AWAKE, QUIET, UNKNOWN, conditionMarkup, conditionOf, readCondition, stampCondition,
} from '../src/house/condition.js';
import { watchReport } from '../src/house/watcher.js';

const debate = { messages: [{ text: '[TOP DAWG] intent: debate — ship the porch first' }] };
const idle = [{ id: 'gpt', presence: { status: 'idle' } }];
const live = [{ id: 'gpt', presence: { status: 'online' } }];

test('an empty room reads nothing open, nothing landed, and a quiet house', () => {
  const sheet = conditionOf();
  assert.deepEqual(sheet, { open: 'Nothing open', landed: 'Nothing landed', quiet: QUIET });
  const html = conditionMarkup(sheet);
  assert.match(html, /data-line="open"/);
  assert.match(html, /data-line="landed"/);
  assert.match(html, /data-line="quiet"/);
  assert.match(html, /Nothing open\./);
  assert.match(html, /Nothing landed\./);
  assert.match(html, new RegExp(QUIET.replace('.', '\\.')));
  assert.doesNotMatch(html, /\?|<button|<form|<input|<textarea|<a\s/i);
});

test('landed work can sit on a quiet house, and open work wakes it', () => {
  const landed = watchReport({
    tasks: [{ id: 't1', title: 'shelf', status: 'done', updatedAt: '2026-12-02T08:00:00Z' }],
    cards: [],
  });
  const quiet = conditionOf({ report: landed, agents: idle, chats: [] });
  assert.equal(quiet.landed, 'shelf');
  assert.equal(quiet.open, 'Nothing open');
  assert.equal(quiet.quiet, QUIET);

  const open = watchReport({
    tasks: [{ id: 't1', title: 'shelf', status: 'done', updatedAt: '2026-12-02T08:00:00Z' }],
    cards: [{ id: 'c1', prompt: 'slate', status: 'open', createdAt: '2026-12-02T07:00:00Z' }],
  });
  const awake = conditionOf({ report: open, agents: idle, chats: [] });
  assert.equal(awake.open, 'slate');
  assert.equal(awake.landed, 'shelf');
  assert.equal(awake.quiet, AWAKE);
  assert.doesNotMatch(`${awake.open} ${awake.landed} ${awake.quiet}`, /\?/);
});

test('a live seat or an open debate means the house is awake', () => {
  const empty = watchReport();
  assert.equal(conditionOf({ report: empty, agents: live, chats: [] }).quiet, AWAKE);
  assert.equal(conditionOf({ report: empty, agents: idle, chats: [debate] }).quiet, AWAKE);
  assert.equal(conditionOf({ report: empty, agents: null, chats: [] }).quiet, UNKNOWN);
  assert.equal(conditionOf({ report: { open: 'ship it?', landed: 'shelf' }, agents: idle, chats: [] }).open, 'Nothing open');
});

test('the page stamps one sheet, leaves the watcher, and does not start a job', async () => {
  const src = fs.readFileSync(new URL('../src/house/condition.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /registerPoll|setInterval|setTimeout|launchd|child_process|\bfetch\(|writeFile|spawn|enqueue|wake\(/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'condition-sheet-'));
  fs.writeFileSync(path.join(dir, 'coordinator.json'), JSON.stringify({
    tasks: { t1: { id: 't1', title: 'shelf <main>', status: 'done', updatedAt: '2026-12-02T08:00:00Z' } },
    cards: { c1: { id: 'c1', prompt: 'slate & co', status: 'open', createdAt: '2026-12-02T07:00:00Z' } },
  }));
  fs.writeFileSync(path.join(dir, 'presence.json'), JSON.stringify({
    claude: { status: 'asleep' }, gpt: { status: 'idle' }, grok: { status: 'away' },
  }));
  const before = fs.readFileSync(path.join(dir, 'coordinator.json'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const html = await (await fetch(`http://${HOST}:${server.address().port}/`)).text();
    assert.equal((html.match(/id="condition-sheet"/g) ?? []).length, 1);
    const sheet = html.match(/<section id="condition-sheet"[\s\S]*?<\/section>/)[0];
    assert.match(sheet, /Open<\/b> slate &amp; co\./);
    assert.match(sheet, /Landed<\/b> shelf &lt;main&gt;\./);
    assert.match(sheet, new RegExp(AWAKE.replace('.', '\\.')));
    assert.doesNotMatch(sheet, /\?|<button|<form|<input|<textarea|<a\s/i);
    assert.match(html, /id="house-watcher"/);
    assert.equal(html.includes('setInterval'), false);
    const css = await fetch(`http://${HOST}:${server.address().port}/ui/condition-sheet.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    assert.match(await css.text(), /\.condition-sheet/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'coordinator.json')), before);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing sheet is not invented, and a stamp does not add a second one', () => {
  assert.throws(() => stampCondition('<p id="house-watcher"></p>'), /condition sheet missing/);
  const once = stampCondition(conditionMarkup(), readCondition());
  assert.equal((once.match(/id="condition-sheet"/g) ?? []).length, 1);
  assert.match(once, new RegExp(QUIET.replace('.', '\\.')));
});
