import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { phaseOf } from '../src/ui/house-hours.js';
import {
  MORNING_LINE, morningLine, paintMorningLine, stampMorningLine, startMorningLine,
} from '../src/ui/morning-line.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const template = fs.readFileSync(path.join(root, 'src', 'ui', 'index.html'), 'utf8');

function hearth(html) {
  const start = html.indexOf('data-room="hearth"');
  const end = html.indexOf('data-room="night-desk"');
  assert.ok(start >= 0 && end > start);
  return html.slice(start, end);
}

test('morning is one line, and every other house hour is quiet', () => {
  assert.equal(morningLine('morning'), MORNING_LINE);
  assert.equal(MORNING_LINE.includes('\n'), false);
  assert.equal(MORNING_LINE.includes('@'), false);
  for (const phase of ['afternoon', 'last-light', 'night', 'evening', '']) {
    assert.equal(morningLine(phase), '');
  }
});

test('the hearth shows the line at morning and hides it for the other hours', (t) => {
  const dom = installDom(t);
  const house = dom.add('section', 'house');
  const line = dom.add('p', 'hearth-morning', house);
  line.className = 'hearth-line';
  line.hidden = true;

  const morning = new Date('2026-12-02T18:00:00Z'); // 10:00 AM PST
  assert.equal(paintMorningLine(dom.body, morning), MORNING_LINE);
  assert.equal(line.textContent, MORNING_LINE);
  assert.equal(line.hidden, false);
  assert.equal(line.hasAttribute('hidden'), false);

  const edges = [
    ['2026-12-02T14:59:00Z', 'night'], // 6:59 AM PST
    ['2026-12-02T15:00:00Z', 'morning'], // 7:00 AM PST
    ['2026-12-02T19:59:00Z', 'morning'], // 11:59 AM PST
    ['2026-12-02T20:00:00Z', 'afternoon'], // noon PST
    ['2026-12-03T00:59:00Z', 'afternoon'], // 4:59 PM PST
    ['2026-12-03T01:00:00Z', 'last-light'], // 5:00 PM PST
    ['2026-12-03T02:00:00Z', 'night'], // 6:00 PM PST
    ['2026-07-02T13:59:00Z', 'night'], // 6:59 AM PDT
    ['2026-07-02T14:00:00Z', 'morning'], // 7:00 AM PDT
    ['2026-07-02T18:59:00Z', 'morning'], // 11:59 AM PDT
    ['2026-07-02T19:00:00Z', 'afternoon'], // noon PDT
  ];
  for (const [iso, phase] of edges) {
    const text = paintMorningLine(dom.body, new Date(iso));
    assert.equal(text, phase === 'morning' ? MORNING_LINE : '', iso);
    assert.equal(line.hidden, phase !== 'morning', iso);
    assert.equal(line.hasAttribute('hidden'), phase !== 'morning', iso);
  }
  assert.equal(paintMorningLine(dom.add('section', 'other'), morning), '');
});

test('the first page puts the line on the hearth in the morning and leaves it quiet later', () => {
  const morning = stampMorningLine(template, { now: new Date('2026-12-02T15:00:00Z') });
  const slice = hearth(morning);
  assert.match(slice, /<p id="hearth-morning" class="hearth-line">The morning is on the hearth\.<\/p>/);
  assert.ok(slice.indexOf('id="hearth-morning"') < slice.indexOf('id="hearth-paper"'));
  assert.doesNotMatch(slice, /id="hearth-morning"[^>]*hidden/);
  assert.equal(morning.split('id="hearth-morning"').length, 2);

  const quiet = stampMorningLine(morning, { now: new Date('2026-12-02T20:00:00Z') });
  assert.match(hearth(quiet), /<p id="hearth-morning" class="hearth-line" hidden><\/p>/);
  assert.equal(quiet.includes(MORNING_LINE), false);
  assert.throws(() => stampMorningLine('<section data-room="hearth"></section>'), /hearth morning line missing/);
});

test('the line follows the house hour and does not speak, fetch, or keep a timer', (t) => {
  const src = fs.readFileSync(new URL('../src/ui/morning-line.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /registerPoll|setInterval|setTimeout|EventSource|child_process|launchd|\bsay\b|\bfetch\(|\/api\/voice|speak\(/);

  const dom = installDom(t);
  const house = dom.add('section', 'house');
  house.dataset.phase = 'morning';
  const line = dom.add('p', 'hearth-morning', house);
  const dates = [new Date('2026-12-02T16:00:00Z'), new Date('2026-12-03T02:00:00Z')]; // 8:00 AM, then 6:00 PM PST
  let cursor = 0;
  let paints = 0;
  let tick;
  startMorningLine(globalThis.document, {
    now: () => dates[cursor],
    observe(node, paint) {
      assert.equal(node, house);
      tick = paint;
      paints += 1;
    },
  });
  assert.equal(line.textContent, MORNING_LINE);
  assert.equal(line.hidden, false);
  cursor = 1;
  tick();
  assert.equal(line.textContent, '');
  assert.equal(line.hidden, true);
  startMorningLine(globalThis.document, {
    now: () => dates[0],
    observe() { paints += 1; },
  });
  assert.equal(paints, 1);
  assert.equal(line.textContent, '');
});

test('the served hearth carries the morning line only while the house hour is morning', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-line-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const html = await (await fetch(`${base}/`)).text();
  const clock = html.match(/<time id="house-clock" datetime="(\d{2}):(\d{2})">/);
  assert.ok(clock);
  const phase = phaseOf(Number(clock[1]), Number(clock[2]));
  const slice = hearth(html);
  if (phase === 'morning') {
    assert.match(slice, new RegExp(`<p id="hearth-morning" class="hearth-line">${MORNING_LINE.replace('.', '\\.')}</p>`));
  } else {
    assert.match(slice, /<p id="hearth-morning" class="hearth-line" hidden><\/p>/);
    assert.equal(slice.includes(MORNING_LINE), false);
  }
  const script = await fetch(`${base}/ui/morning-line.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') ?? '', /javascript/);
});
