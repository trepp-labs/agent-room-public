import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { installDom } from './helpers.js';
import { SPEAK_LEAN_MS, leanSpeakingSeat, settleSpeakingSeat } from '../src/ui/seat-lean.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function chair(dom, parent, id, { dataset = true } = {}) {
  const seat = dom.add('li', '', parent);
  seat.className = 'tableau-seat';
  if (dataset) seat.dataset.seat = id;
  seat.setAttribute('data-seat', id);
  const person = dom.add('div', '', seat);
  person.className = 'tableau-person';
  const cushion = dom.add('i', '', seat);
  cushion.className = 'cushion pillow';
  return seat;
}

test('a spoken line leans that seat toward the room, then settles back', () => {
  const dom = installDom(test);
  const room = dom.add('div');
  const grok = chair(dom, room, 'grok');
  const scout = chair(dom, room, 'scout');
  const timers = [];
  const cleared = [];
  const clock = {
    setTimer(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimer(id) { cleared.push(id); },
  };

  const leaned = leanSpeakingSeat(room, 'grok', clock);
  assert.equal(leaned, grok);
  assert.equal(grok.classList.contains('is-speaking'), true);
  assert.equal(scout.classList.contains('is-speaking'), false);
  assert.equal(grok.querySelector('.cushion').classList.contains('is-speaking'), false);
  assert.equal(timers.length, 1);

  leanSpeakingSeat(room, 'grok', clock);
  assert.deepEqual(cleared, [1]);
  assert.equal(grok.classList.contains('is-speaking'), true);
  timers[0]();
  assert.equal(grok.classList.contains('is-speaking'), true, 'a stale hold does not drop the new lean');
  timers[1]();
  assert.equal(grok.classList.contains('is-speaking'), false);

  leanSpeakingSeat(room, 'scout', clock);
  settleSpeakingSeat(room, 'scout', clock);
  assert.equal(scout.classList.contains('is-speaking'), false);
  assert.equal(cleared.at(-1), 3);

  leanSpeakingSeat(room, 'grok', clock);
  leanSpeakingSeat(room, 'scout', clock);
  settleSpeakingSeat(room, undefined, clock);
  assert.equal(grok.classList.contains('is-speaking'), false);
  assert.equal(scout.classList.contains('is-speaking'), false);
});

test('a missing seat is left alone, including a mark that is only an attribute', () => {
  const dom = installDom(test);
  const room = dom.add('div');
  const claude = chair(dom, room, 'claude', { dataset: false });
  let armed = false;
  assert.equal(leanSpeakingSeat(room, 'claude', {
    setTimer() { armed = true; return 1; },
  }), claude);
  assert.equal(claude.classList.contains('is-speaking'), true);
  assert.equal(armed, true);
  assert.equal(leanSpeakingSeat(room, 'nobody', {
    setTimer() { throw new Error('no seat to lean'); },
  }), null);
  assert.equal(leanSpeakingSeat(null, 'claude'), null);
  assert.equal(settleSpeakingSeat(null), null);
  assert.equal(settleSpeakingSeat(room, 'nobody'), null);
  assert.equal(claude.classList.contains('is-speaking'), true);
});

test('the lean is four pixels on the sitter, with no flash, and the plate stays', () => {
  const css = fs.readFileSync(path.join(root, 'src/ui/seat-lean.css'), 'utf8');
  const voice = fs.readFileSync(path.join(root, 'src/ui/lane12-voice.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  assert.equal(SPEAK_LEAN_MS, 420);
  assert.match(css, /\.tableau-seat\.is-speaking \.tableau-person \{[^}]*translate:\s*0 -4px;/);
  assert.doesNotMatch(css, /\.tableau-seat \.tableau-person \{/);
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*\.is-speaking \.tableau-person \{[^}]*translate:\s*none;[\s\S]*transition:\s*none;/);
  assert.doesNotMatch(css, /cushion|::before|::after|\.post|\.back|\.armrest|opacity|filter|flash|steps\(/i);
  assert.match(html, /href="\/ui\/seat-lean\.css"/);

  const play = voice.slice(voice.indexOf('async function play'), voice.indexOf('return { stop'));
  const leanAt = play.indexOf('leanSpeakingSeat');
  const loopAt = play.indexOf('for (const chunk');
  assert.ok(leanAt >= 0 && loopAt > leanAt);
  assert.equal(play.split('leanSpeakingSeat').length - 1, 1);
  const stop = voice.slice(voice.indexOf('function stop'), voice.indexOf('async function unlock'));
  assert.ok(stop.indexOf('settleSpeakingSeat') < stop.indexOf('controller.abort'));
});

test('the room serves the lean stylesheet and the hook', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-lean-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const css = await fetch(`${base}/ui/seat-lean.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    assert.match(await css.text(), /translate:\s*0 -4px/);
    const js = await fetch(`${base}/ui/seat-lean.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /export function leanSpeakingSeat/);
    const page = await fetch(`${base}/`);
    assert.match(await page.text(), /href="\/ui\/seat-lean\.css"/);
  } finally {
    server.close();
  }
});
