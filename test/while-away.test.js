import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { buildAwayPaper } from '../src/house/while-away.js';
import { createServer, HOST } from '../src/server.js';

const minute = 60_000;
const start = Date.parse('2026-12-04T18:00:00Z');
const at = (minutes) => new Date(start + minutes * minute).toISOString();
const endpoint = '/api/house/while-away';
const activity = { 'x-room-activity': '1' };

test('the gap opens at exactly 45 minutes and needs a previous sighting', () => {
  assert.equal(buildAwayPaper({ lastSeenAt: null, now: at(45) }), null);
  assert.equal(buildAwayPaper({ lastSeenAt: at(0), now: at(44) }), null);
  assert.equal(buildAwayPaper({ lastSeenAt: at(0), now: start + 45 * minute - 1 }), null);
  assert.equal(buildAwayPaper({ lastSeenAt: at(0), now: at(45) }).since, at(0));
});

test('an empty paper still has four short, deterministic parts', () => {
  const input = { lastSeenAt: at(0), now: at(45) };
  const first = buildAwayPaper(input);
  assert.deepEqual(buildAwayPaper(input), first);
  assert.deepEqual(first.sections.map(({ label }) => label), ['Finished', 'Waiting on you', 'Stuck', 'Changed']);
  assert.ok(first.sections.every(({ lines }) => lines.length === 1));
  assert.equal(first.readAloud, [
    'While you were away.',
    'Finished. Nothing finished during this gap.',
    'Waiting on you. Nothing is waiting on you.',
    'Stuck. No seats are stuck.',
    'Changed. No rules or decisions changed.',
  ].join('\n'));
});

test('shows five lines per part, reports overflow, and windows finished work and changes', () => {
  const items = Array.from({ length: 8 }, (_, i) => i + 1);
  const input = {
    lastSeenAt: at(0), now: at(45),
    tasks: [
      ...items.map((i) => ({ id: i, title: `Task ${i} · notes`, status: 'done', updatedAt: at(i) })),
      { id: 9, title: 'Before the gap', status: 'done', updatedAt: at(-1) },
      { id: 10, title: 'Future task', status: 'done', updatedAt: at(46) },
      { id: 11, title: 'Only claimed', status: 'claimed', updatedAt: at(44) },
    ],
    waiting: items.map((i) => ({ text: `Waiting item ${i}`, at: at(i - 9) })),
    seats: items.map((i) => ({ state: 'stuck', reason: `Stuck seat ${i}` })),
    ruleChanges: [
      ...items.map((i) => ({ text: `Rule ${i}`, at: at(i) })),
      { text: 'Before the gap', at: at(0) }, { text: 'Future rule', at: at(46) },
    ],
  };
  const report = buildAwayPaper(input);
  assert.deepEqual(buildAwayPaper(structuredClone(input)), report);
  for (const { lines } of report.sections) {
    assert.equal(lines.length, 6);
    assert.equal(lines.at(-1), 'And 3 more.');
  }
  assert.equal(report.sections[0].lines[0], 'Task 8 — notes.');
  assert.equal(report.sections[1].lines[0], 'Waiting item 8.');
  assert.doesNotMatch(report.readAloud, /Before the gap|Future|Only claimed/);
});

test('redacts each source before clipping or preparing the read-aloud text', () => {
  const suffix = 'z'.repeat(30);
  const secret = `ghp_${suffix}`;
  const markdown = `ghp_**${suffix}**`;
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${'p'.repeat(300)}\n-----END PRIVATE KEY-----`;
  const report = buildAwayPaper({
    lastSeenAt: at(0), now: at(45),
    tasks: [{ title: `Task ${'x'.repeat(55)} ${secret}`, status: 'done', updatedAt: at(2) }],
    waiting: [{ text: `Waiting for ${markdown}` }],
    seats: [{ state: 'stuck', reason: `Stuck on ${privateKey}` }],
    ruleChanges: [{ text: `Changed ${secret}`, at: at(3) }],
  });
  const json = JSON.stringify(report);
  assert.doesNotMatch(json, /ghp_|BEGIN PRIVATE KEY|z{10}|p{10}/);
  assert.equal(report.sections.filter(({ lines }) => lines[0].includes('redacted')).length, 4);
});

async function room(t) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'while-away-'));
  let clock = start;
  let boardReads = 0;
  const server = createServer({
    dataDir, registry: loadRegistry({ dataDir }), coordinatorNow: () => clock,
    boardClient: { getJson() { boardReads++; throw new Error('No Board reads expected'); } },
  });
  await once(server.listen(0, HOST), 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://${HOST}:${server.address().port}`;
  async function call(url = endpoint, options) {
    const response = await fetch(base + url, options);
    return { status: response.status, data: await response.json() };
  }
  return {
    server, base, dataDir, call, file: path.join(dataDir, 'while-away.json'),
    time(minutes) { clock = start + minutes * minute; },
    dismiss(since, headers = activity) {
      return call(`${endpoint}/dismiss?since=${encodeURIComponent(since)}`, { method: 'POST', headers });
    },
    assertNoBoardReads() { assert.equal(boardReads, 0); },
  };
}

test('real local routes track activity, dismiss exactly one gap, and keep a 0600 store', async (t) => {
  const app = await room(t);
  const get = (headers) => app.call(endpoint, { headers });
  assert.deepEqual(await get(), { status: 200, data: null });
  assert.equal(existsSync(app.file), false);
  assert.deepEqual(await get(activity), { status: 200, data: null });
  assert.equal(statSync(app.file).mode & 0o777, 0o600);
  app.time(44);
  assert.equal((await get()).data, null);
  app.time(45);
  const { data: report } = await get(activity);
  assert.equal(report.since, at(0));
  assert.deepEqual((await get(activity)).data, report);
  assert.equal((await app.dismiss(at(0), {})).status, 403);
  assert.equal((await app.dismiss(at(0), { ...activity, origin: 'http://elsewhere.invalid' })).status, 403);
  assert.equal((await get({ ...activity, 'sec-fetch-site': 'cross-site' })).status, 403);
  const wrongHost = http.get(app.base + endpoint, { headers: { host: `localhost:${app.server.address().port}` } });
  const [wrongHostResponse] = await once(wrongHost, 'response');
  wrongHostResponse.resume();
  assert.equal(wrongHostResponse.statusCode, 403);
  assert.equal((await app.dismiss(at(1))).status, 409);

  // A failed atomic write must leave the same paper available for a retry.
  const blockedTemp = `${app.file}.${process.pid}.tmp`;
  mkdirSync(blockedTemp);
  assert.equal((await app.dismiss(at(0))).status, 500);
  assert.deepEqual((await get()).data, report);
  rmSync(blockedTemp, { recursive: true });

  const retries = await Promise.all([app.dismiss(at(0)), app.dismiss(at(0))]);
  assert.deepEqual(retries, Array(2).fill({ status: 200, data: { ok: true } }));
  assert.deepEqual(JSON.parse(readFileSync(app.file, 'utf8')), { lastSeenAt: at(45), dismissedGapStart: at(0) });
  assert.equal(statSync(app.file).mode & 0o777, 0o600);
  assert.equal((await get(activity)).data, null);
  app.time(89);
  assert.equal((await get(activity)).data, null);
  app.time(134);
  assert.equal((await get()).data.since, at(89));
  assert.equal((await app.dismiss(at(0))).status, 200);
  assert.equal((await get()).data.since, at(89));
  app.assertNoBoardReads();
});

test('the room serves the card and collects local tasks, waiting items, stuck seats, and decisions', async (t) => {
  const app = await room(t);
  const { coord } = app.server;
  const privateTitle = `ghp_${'z'.repeat(35)}`;
  coord.state.tasks.finished = { id: 'finished', title: 'Finish the shelf', status: 'done', updatedAt: at(5) };
  coord.state.tasks.held = { id: 'held', title: privateTitle, status: 'claimed', updatedAt: at(3),
    claim: { agent: 'claude', leasedUntil: start + 40 * minute, token: 'fixture-claim-token' } };
  coord.state.tasks.slip = { id: 'slip', status: 'blocked', slip: { by: 'claude', at: at(1), reason: 'Pick a sample' } };
  coord.state.tasks.card = { id: 'card', status: 'blocked', blockedOn: 'card', slip: { by: 'claude', at: at(2), reason: 'Behind a card' } };
  app.time(10);
  const answered = coord.openCard({ kind: 'yesno', prompt: 'Keep the shelf?' });
  coord.answerCard(answered.id, { by: 'warren', choice: 'yes' });
  coord.openCard({ kind: 'yesno', prompt: 'Use the new example?' });
  coord.openCard({ kind: 'yesno', prompt: 'Other seat only?', addressedTo: 'claude' });
  writeFileSync(path.join(app.dataDir, 'house.json'), JSON.stringify({
    paper: { stopped: true, stoppedAt: at(9), idea: 'Where to meet', outcome: 'Meet by the hearth' },
  }));
  writeFileSync(path.join(app.dataDir, 'standing-rules.json'), JSON.stringify({
    changes: [
      { rule: 'brief', text: 'Start at the door', at: at(7) },
      { rule: 'brief', text: 'Start at the table', at: at(8) },
    ],
  }));
  writeFileSync(app.file, JSON.stringify({ lastSeenAt: at(0), dismissedGapStart: null }), { mode: 0o600 });
  const coordinatorFile = path.join(app.dataDir, 'coordinator.json');
  const before = readFileSync(coordinatorFile, 'utf8');
  app.time(45);
  const { data, status } = await app.call();
  assert.equal(status, 200);
  assert.match(data.readAloud, /Finish the shelf/);
  assert.match(data.readAloud, /Pick a sample/);
  assert.match(data.readAloud, /Use the new example/);
  assert.match(data.readAloud, /lease.*ran out|lease.*run out/);
  assert.match(data.readAloud, /redacted/);
  assert.match(data.readAloud, /Start at the table.*Start at the door/);
  assert.match(data.readAloud, /Meet by the hearth/);
  assert.match(data.readAloud, /yes.*Keep the shelf/);
  assert.doesNotMatch(JSON.stringify(data), /Behind a card|Other seat only|ghp_|fixture-claim-token/);
  assert.equal(readFileSync(coordinatorFile, 'utf8'), before);
  assert.equal((await fetch(app.base + '/')).status, 200);
  const html = await (await fetch(app.base + '/')).text();
  assert.match(html, /src="\/ui\/while-away\.js"/);
  assert.match(html, /href="\/ui\/while-away\.css"/);
  for (const ext of ['js', 'css']) assert.equal((await fetch(`${app.base}/ui/while-away.${ext}`)).status, 200);
  app.assertNoBoardReads();
});
