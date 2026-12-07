import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { readWatchReport, stampWatcher, watchReport, watcherText } from '../src/house/watcher.js';

const EMPTY = 'The watcher is watching this project only. Landed: Nothing landed. Still open: Nothing open.';

test('an empty room reports that nothing landed and nothing is open', () => {
  assert.equal(watcherText(watchReport()), EMPTY);
  assert.equal(watcherText(watchReport({ tasks: [{ title: 'ship it?', status: 'done' }], cards: [] })), EMPTY);
});

test('the report names what landed and what is still open, and drops a question', () => {
  const report = watchReport({
    tasks: [
      { id: 't1', title: 'shelf', status: 'done', updatedAt: '2026-12-01T08:00:00Z' },
      { id: 't2', title: 'slate', status: 'claimed', updatedAt: '2026-12-01T07:00:00Z' },
      { id: 't3', title: 'stopped work', status: 'stopped', updatedAt: '2026-12-01T09:00:00Z' },
      { id: 't4', title: 'failed work', status: 'failed', updatedAt: '2026-12-01T09:00:00Z' },
      { id: 't5', title: 'canceled work', status: 'canceled', updatedAt: '2026-12-01T09:00:00Z' },
      { id: 't6', title: 'in review', status: 'review', updatedAt: '2026-12-01T06:00:00Z' },
    ],
    cards: [
      { id: 'c1', prompt: 'ship the shelf?', status: 'open', createdAt: '2026-12-01T05:00:00Z' },
      { id: 'c2', prompt: 'keep the note', status: 'answered', answeredAt: '2026-12-01T10:00:00Z' },
      { id: 'c3', prompt: 'hold the line', status: 'open', createdAt: '2026-12-01T04:00:00Z' },
    ],
  });
  assert.equal(report.landed, 'keep the note · shelf');
  assert.equal(report.open, 'slate · in review · hold the line');
  const text = watcherText(report);
  assert.equal(text, 'The watcher is watching this project only. Landed: keep the note · shelf. Still open: slate · in review · hold the line.');
  assert.doesNotMatch(text, /\?|stopped work|failed work|canceled work|gpt/);
});

test('a sixth open item is counted, not named', () => {
  const tasks = ['one', 'two', 'three', 'four', 'five', 'six'].map((title, index) => ({
    id: title,
    title,
    status: 'ready',
    updatedAt: `2026-12-01T0${index}:00:00Z`,
  }));
  assert.equal(watchReport({ tasks }).open, 'six · five · four · three · two · +1 more');
});

test('the watcher reads this room and does not write it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-watcher-'));
  const file = path.join(dir, 'coordinator.json');
  const saved = {
    tasks: { t1: { id: 't1', title: 'shelf', status: 'done', updatedAt: '2026-12-01T08:00:00Z', agent: 'gpt' } },
    cards: { c1: { id: 'c1', prompt: 'slate', status: 'open', createdAt: '2026-12-01T07:00:00Z' } },
  };
  fs.writeFileSync(file, JSON.stringify(saved));
  const before = fs.readFileSync(file);
  const report = readWatchReport(dir);
  assert.equal(report.landed, 'shelf');
  assert.equal(report.open, 'slate');
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.deepEqual(readWatchReport(path.join(dir, 'missing')), watchReport());
});

test('the page stamps the one watcher and does not ask, fetch, or arm a timer', async () => {
  const src = fs.readFileSync(new URL('../src/house/watcher.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /registerPoll|setInterval|setTimeout|launchd|child_process|\bfetch\(|writeFile|spawn|enqueue|wake\(/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-watcher-page-'));
  fs.writeFileSync(path.join(dir, 'coordinator.json'), JSON.stringify({
    tasks: { t1: { id: 't1', title: 'shelf <main>', status: 'done', updatedAt: '2026-12-02T08:00:00Z' } },
    cards: { c1: { id: 'c1', prompt: 'slate & co', status: 'open', createdAt: '2026-12-02T07:00:00Z' } },
  }));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const before = fs.readFileSync(path.join(dir, 'coordinator.json'));
    const html = await (await fetch(`http://${HOST}:${server.address().port}/`)).text();
    const found = html.match(/id="house-watcher"/g) ?? [];
    assert.equal(found.length, 1);
    assert.match(html, /The watcher is watching this project only\. Landed: shelf &lt;main&gt;\. Still open: slate &amp; co\./);
    const watcher = html.match(/<p id="house-watcher"[^>]*>[^<]*<\/p>/)[0];
    assert.doesNotMatch(watcher, /\?|<button|<form/);
    assert.equal(html.includes('setInterval'), false);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'coordinator.json')), before);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a missing watcher is not invented beside another line', () => {
  assert.throws(() => stampWatcher('<p id="house-clock"></p>'), /house watcher missing/);
  const once = stampWatcher(`<p id="house-watcher" class="house-watcher">${EMPTY}</p>`, watchReport());
  assert.equal((once.match(/id="house-watcher"/g) ?? []).length, 1);
});
