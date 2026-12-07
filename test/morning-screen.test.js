import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { litRoom, paintHouse, phaseLabel, phaseOf } from '../src/ui/house-hours.js';
import { stampMorning } from '../src/ui/morning-screen.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seat = loadRegistry().get('grok');
const template = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');

function room(html, name) {
  const found = html.match(new RegExp(`<section\\b[^>]*data-room="${name}"[\\s\\S]*?</section>`));
  assert.ok(found, name);
  return found[0];
}

function papers(html, id) {
  const at = html.indexOf(`id="${id}"`);
  assert.notEqual(at, -1, id);
  const start = html.indexOf('>', at) + 1;
  const end = html.indexOf('</div>', start);
  return html.slice(start, end);
}

function expectMorning(html, place) {
  const clock = html.match(/<time id="house-clock" datetime="(\d{2}):(\d{2})">([^<]+)<\/time>/);
  assert.ok(clock, 'hour is shown');
  const hour = Number(clock[1]);
  const minute = Number(clock[2]);
  const phase = phaseOf(hour, minute);
  assert.equal(litRoom(phase), place);
  assert.match(html, new RegExp(`id="house"[^>]*data-phase="${phase}"`));
  assert.match(html, new RegExp(`id="house-phase"[^>]*>${phaseLabel(phase)}</p>`));
  assert.match(clock[3], /\d/);
  assert.equal((html.match(/data-lit="true"/g) ?? []).length, 1);
  assert.match(room(html, litRoom(phase)), /data-lit="true"/);
  assert.match(room(html, litRoom(phase)), /<p class="house-lit">Lit<\/p>/);
  const holding = place === 'night-desk' ? 'night-desk-papers' : 'table-papers';
  const other = place === 'night-desk' ? 'table-papers' : 'night-desk-papers';
  assert.match(papers(html, holding), /<morning-brief><\/morning-brief>/);
  assert.equal(papers(html, other).includes('morning-brief'), false);
  assert.match(html, new RegExp(`id="house-brief-place"[^>]*>${place === 'night-desk' ? 'The brief is on the night desk\\.' : 'The brief is on the table\\.'}`));
  assert.equal(place === 'night-desk' ? room(html, 'night-desk').includes('>Lamp on<') : room(html, 'night-desk').includes('>Lamp out<'), true);
  assert.match(html, /id="view-home"[^>]*data-after="tableau"/);
  assert.equal((html.match(/data-hook="seat-tell"/g) ?? []).length, 1);
  assert.match(room(html, 'table'), new RegExp(seat.tell.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(room(html, 'table'), /How TOP DAWG answers:/);
  assert.equal(html.includes('the near-miss and why it tempts'), false);
  assert.equal(html.includes('The specimen:'), false);
  assert.equal(html.includes('wrong by tomorrow, and where it was said'), false);
  assert.equal(html.includes('setInterval'), false);
  assert.equal(html.includes('setTimeout'), false);
  assert.equal(html.includes('.wake('), false);
  return { hour, minute, phase };
}

test('the screen after the tableau already shows the hour, the brief, and one tell', () => {
  const cases = [
    ['2026-12-02T14:59:00Z', 'night-desk'], // 6:59am PST
    ['2026-12-02T15:00:00Z', 'table'], // 7:00am PST
    ['2026-12-02T18:00:00Z', 'table'], // 10:00am PST
    ['2026-12-02T20:00:00Z', 'table'], // 12:00pm PST
    ['2026-12-03T00:59:00Z', 'table'], // 4:59pm PST
    ['2026-12-03T01:00:00Z', 'night-desk'], // 5:00pm PST
    ['2026-12-03T01:30:00Z', 'night-desk'], // 5:30pm PST
    ['2026-12-03T02:00:00Z', 'night-desk'], // 6:00pm PST
    ['2026-07-02T13:59:00Z', 'night-desk'], // 6:59am PDT
    ['2026-07-02T14:00:00Z', 'table'], // 7:00am PDT
    ['2026-07-03T00:00:00Z', 'night-desk'], // 5:00pm PDT
    ['2026-07-03T01:00:00Z', 'night-desk'], // 6:00pm PDT
  ];
  for (const [iso, place] of cases) {
    const now = new Date(iso);
    const html = stampMorning(template, { now, seat });
    const seen = expectMorning(html, place);
    assert.equal(litRoom(seen.phase), place, iso);
  }
  const kept = stampMorning(template, { now: new Date('2026-12-02T18:00:00Z'), briefPlace: 'night-desk', seat });
  assert.match(papers(kept, 'night-desk-papers'), /<morning-brief><\/morning-brief>/);
  assert.equal(papers(kept, 'table-papers').includes('morning-brief'), false);
  assert.match(kept, /data-phase="morning"/);
  assert.match(kept, /How TOP DAWG answers:/);
  const blocked = stampMorning(template, { now: new Date('2026-12-02T18:00:00Z'), briefPlace: null });
  assert.equal(papers(blocked, 'table-papers').includes('morning-brief'), false);
  assert.equal(papers(blocked, 'night-desk-papers').includes('morning-brief'), false);
  assert.equal(blocked.split('<morning-brief></morning-brief>').length, 2);
  assert.match(blocked, /The brief stays where it is\./);
  assert.match(blocked, /data-phase="morning"/);
  assert.match(blocked, /data-room="table" data-lit="true"/);
});

test('stamping the morning does not fetch, wake, or arm a timer', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'ui', 'morning-screen.js'), 'utf8');
  assert.doesNotMatch(source, /setInterval|setTimeout|fetch\s*\(|\.wake\(|enqueue\(/);
  const renamed = stampMorning(template, { seat: { name: '<New>', tell: 'One & two' } });
  assert.match(renamed, /How &lt;New&gt; answers:.*One &amp; two/);
  assert.doesNotMatch(stampMorning(template), /id="house-tell"/);
});

test('a later paint keeps the brief on the table papers', (t) => {
  const dom = installDom(t);
  const table = dom.add('section');
  table.setAttribute('data-room', 'table');
  const papersEl = dom.add('div', 'table-papers', table);
  const body = dom.add('div', null, table);
  body.setAttribute('data-room-body', 'table');
  const brief = dom.add('morning-brief');
  paintHouse({ brief: { place: 'table' }, note: { place: 'table', value: '' } }, dom.body);
  assert.equal(brief.parentNode, papersEl);
  assert.notEqual(brief.parentNode, body);
});

test('a press that saved no place keeps the brief off both desks when the page opens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-screen-blocked-'));
  fs.writeFileSync(path.join(dir, 'house.json'), `${JSON.stringify({ brief: { pressed: true }, note: { value: '' } })}\n`);
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  try {
    const base = `http://${HOST}:${server.address().port}`;
    const html = await (await fetch(`${base}/`)).text();
    assert.equal(papers(html, 'table-papers').includes('morning-brief'), false);
    assert.equal(papers(html, 'night-desk-papers').includes('morning-brief'), false);
    assert.match(html, /The brief stays where it is\./);
    assert.match(html, /data-lit="true"/);
    const house = await (await fetch(`${base}/api/house`)).json();
    assert.equal(house.brief.place, null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8')).brief.place ?? null, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Home still opens when the first placement cannot be saved', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-screen-fallback-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  fs.mkdirSync(path.join(dir, 'house.json.tmp'));
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  try {
    const response = await fetch(`http://${HOST}:${server.address().port}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.equal(await response.text(), template);
    assert.equal(fs.existsSync(path.join(dir, 'house.json')), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('failed ritual and note writes leave the saved House state visible', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-write-failure-'));
  const file = path.join(dir, 'house.json');
  const saved = { brief: { place: 'table', pressed: true }, note: { value: 'Still here.', place: 'table' } };
  fs.writeFileSync(file, JSON.stringify(saved));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  fs.mkdirSync(`${file}.tmp`);
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  try {
    const base = `http://${HOST}:${server.address().port}`;
    const ritual = await fetch(`${base}/api/house/last-light`, { method: 'POST' });
    assert.ok(!ritual.ok);
    const note = await fetch(`${base}/api/house/note`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'Unsaved.' }),
    });
    assert.ok(!note.ok);
    const house = await (await fetch(`${base}/api/house`)).json();
    assert.equal(house.brief.place, 'table');
    assert.equal(house.note.place, 'table');
    assert.equal(house.note.value, 'Still here.');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), saved);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the served first screen is that morning, and it wakes nobody', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-screen-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  try {
    const base = `http://${HOST}:${server.address().port}`;
    const html = await (await fetch(`${base}/`)).text();
    const clock = html.match(/datetime="(\d{2}):(\d{2})"/);
    assert.ok(clock);
    const place = litRoom(phaseOf(Number(clock[1]), Number(clock[2])));
    expectMorning(html, place);
    const house = await (await fetch(`${base}/api/house`)).json();
    assert.equal(house.brief.place, place);
    for (const agent of server.registry.list()) {
      assert.deepEqual(server.mentions.list(agent.id), { agent: agent.id, open: 0, items: [] });
    }
    assert.equal(fs.readFileSync(path.join(root, 'src', 'ui', 'morning-screen.js'), 'utf8').includes('setInterval'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
