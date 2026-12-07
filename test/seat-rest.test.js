import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { installDom } from './helpers.js';
import { REST_MS, beginSpokenLine, restAfterLine } from '../src/ui/seat-rest.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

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

test('a spoken line holds that seat, and the end of the line returns it to rest', () => {
  const dom = installDom(test);
  const room = dom.add('div');
  const grok = chair(dom, room, 'grok');
  const scout = chair(dom, room, 'scout');

  const speaking = beginSpokenLine(room, 'grok');
  assert.equal(speaking, grok);
  assert.equal(grok.classList.contains('is-line'), true);
  assert.equal(grok.getAttribute('data-rest'), null);
  assert.equal(grok.style.getPropertyValue('--seat-rest'), `${REST_MS}ms`);
  assert.equal(scout.classList.contains('is-line'), false);
  assert.equal(grok.querySelector('.cushion').classList.contains('is-line'), false);
  assert.equal(grok.querySelector('.tableau-person').classList.contains('is-line'), false);

  assert.equal(restAfterLine(room, 'scout'), null);
  assert.equal(grok.classList.contains('is-line'), true);

  const rested = restAfterLine(room, 'grok');
  assert.equal(rested, grok);
  assert.equal(grok.classList.contains('is-line'), false);
  assert.equal(grok.getAttribute('data-rest'), 'true');
  assert.equal(grok.style.getPropertyValue('--seat-rest'), `${REST_MS}ms`);
  assert.equal(scout.getAttribute('data-rest'), null);

  beginSpokenLine(room, 'grok');
  beginSpokenLine(room, 'scout');
  assert.equal(restAfterLine(room), null);
  assert.equal(grok.classList.contains('is-line'), false);
  assert.equal(scout.classList.contains('is-line'), false);
  assert.equal(scout.getAttribute('data-rest'), 'true');
});

test('a missing seat is left alone, including a mark that is only an attribute', () => {
  const dom = installDom(test);
  const room = dom.add('div');
  const claude = chair(dom, room, 'claude', { dataset: false });
  assert.equal(beginSpokenLine(room, 'claude'), claude);
  assert.equal(claude.classList.contains('is-line'), true);
  assert.equal(beginSpokenLine(room, 'nobody'), null);
  assert.equal(beginSpokenLine(null, 'claude'), null);
  assert.equal(restAfterLine(null), null);
  assert.equal(restAfterLine(room, 'nobody'), null);
  assert.equal(claude.classList.contains('is-line'), true);
  assert.equal(restAfterLine(room, 'claude'), claude);
  assert.equal(claude.classList.contains('is-line'), false);
});

test('the return is under half a second, and the WT mark and red trim do not move', () => {
  const css = read('src/ui/seat-rest.css');
  const voice = read('src/ui/lane12-voice.js');
  const html = read('src/ui/index.html');
  assert.ok(REST_MS > 0 && REST_MS < 500);
  const declared = Number(css.match(/--seat-rest,\s*(\d+)ms/)[1]);
  assert.equal(declared, REST_MS);
  assert.ok(declared < 500);
  assert.match(css, /\.tableau-seat \.tableau-person \{[^}]*translate:\s*0 0;[^}]*transition:\s*translate var\(--seat-rest, 480ms\) ease-out;/);
  assert.match(css, /\.tableau-seat\.is-line \.tableau-person \{[^}]*translate:\s*0 -4px;/);
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*translate:\s*none;[\s\S]*transition:\s*none;/);
  for (const word of ['cushion', '::before', '::after', '.post', '.back', '.armrest', 'seat-trim', 'WT', 'opacity', 'filter']) {
    assert.equal(css.includes(word), false, word);
  }
  assert.match(html, /href="\/ui\/seat-rest\.css"/);

  const play = voice.slice(voice.indexOf('async function play'), voice.indexOf('return { stop'));
  const beginAt = play.indexOf('beginSpokenLine');
  const loopAt = play.indexOf('for (const chunk');
  const restAt = play.indexOf('restAfterLine');
  assert.ok(beginAt >= 0 && loopAt > beginAt);
  assert.ok(restAt > loopAt);
  assert.equal(play.split('beginSpokenLine').length - 1, 1);
  assert.equal(play.split('restAfterLine').length - 1, 1);
  const stop = voice.slice(voice.indexOf('function stop()'), voice.indexOf('async function unlock'));
  assert.ok(stop.includes('restAfterLine'));
  assert.ok(stop.indexOf('restAfterLine') < stop.indexOf('controller.abort'));
});

test('the room serves the rest stylesheet and the hook', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-rest-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const css = await fetch(`${base}/ui/seat-rest.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    assert.match(await css.text(), /--seat-rest, 480ms/);
    const js = await fetch(`${base}/ui/seat-rest.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /export function restAfterLine/);
    const page = await fetch(`${base}/`);
    assert.match(await page.text(), /href="\/ui\/seat-rest\.css"/);
  } finally {
    server.close();
  }
});
