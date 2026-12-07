import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { OFFICES, officeFor, paintOffices } from '../src/ui/office-strip.js';
import { installDom } from './helpers.js';

const WORDS = ['deal', 'record', 'proof', 'napkin', 'lead', 'stamp', 'specimen'];

test('seven offices, one word each, in seat order', () => {
  assert.deepEqual(OFFICES.map((office) => office.word), WORDS);
  assert.equal(new Set(OFFICES.map((office) => office.id)).size, 7);
  assert.equal(officeFor('grok').word, 'deal');
  assert.equal(officeFor('claude').word, 'record');
  assert.equal(officeFor('gpt').word, 'proof');
  assert.equal(officeFor('architect').word, 'napkin');
  assert.equal(officeFor('scout').word, 'lead');
  assert.equal(officeFor('steward').word, 'stamp');
  assert.equal(officeFor('eggbot').word, 'specimen');
  assert.equal(officeFor('meta'), null);
});

test('paint keeps the seven words and takes the seat color from the roster', (t) => {
  const { add } = installDom(t);
  const strip = add('section', 'office-strip');
  const list = add('ol', '', strip);
  list.className = 'offices';
  for (const office of OFFICES) {
    const item = add('li', '', list);
    const link = add('a', '', item);
    link.className = 'office';
    link.setAttribute('data-office', office.id);
    const name = add('span', '', link);
    name.className = 'office-name';
    const word = add('span', '', link);
    word.className = 'office-word';
    word.textContent = 'idle';
  }
  const strayItem = add('li', '', list);
  const stray = add('a', '', strayItem);
  stray.className = 'office';
  stray.setAttribute('data-office', 'meta');
  const strayWord = add('span', '', stray);
  strayWord.className = 'office-word';
  strayWord.textContent = 'game';

  paintOffices(document, [
    { id: 'claude', name: 'Claude Hub', color: '#d08a4c' },
    { id: 'gpt', name: 'Dot', color: '#3dbe86' },
    { id: 'stranger', name: 'Meta', color: '#ffffff' },
  ]);

  const known = [...strip.querySelectorAll('.office')]
    .filter((node) => officeFor(node.getAttribute('data-office')));
  assert.equal(known.length, 7);
  assert.deepEqual(known.map((node) => node.querySelector('.office-word').textContent), WORDS);
  assert.equal(strayWord.textContent, 'game');
  assert.equal(strip.querySelectorAll('.office').length, 8);
  const dot = known.find((node) => node.getAttribute('data-office') === 'gpt');
  assert.equal(dot.querySelector('.office-name').textContent, 'Dot');
  assert.equal(dot.style.getPropertyValue('--office'), '#3dbe86');
  assert.equal(dot.getAttribute('title'), 'Dot, proof');
  const deal = known.find((node) => node.getAttribute('data-office') === 'grok');
  assert.equal(deal.querySelector('.office-name').textContent, 'TOP DAWG');
  assert.equal(deal.style.getPropertyValue('--office'), '');
});

test('the home page serves a still strip of the seven words', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offices-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const html = await (await fetch(`${base}/`)).text();
    assert.equal((html.match(/id="office-strip"/g) ?? []).length, 1);
    assert.match(html, /href="\/ui\/office-strip\.css"/);
    const words = [...html.matchAll(/class="office-word">([^<]+)</g)].map((match) => match[1]);
    assert.deepEqual(words, WORDS);
    assert.deepEqual(
      [...html.matchAll(/data-office="([^"]+)"/g)].map((match) => match[1]),
      OFFICES.map((office) => office.id),
    );
    const cssResponse = await fetch(`${base}/ui/office-strip.css`);
    assert.equal(cssResponse.status, 200);
    assert.match(cssResponse.headers.get('content-type'), /css/);
    const css = await cssResponse.text();
    assert.match(css, /\.office-word/);
    assert.equal(css.includes('@keyframes'), false);
    assert.equal(/animation\s*:/.test(css), false);
    const js = await (await fetch(`${base}/ui/office-strip.js`)).text();
    assert.match(js, /export function paintOffices/);
    assert.equal(js.includes('setInterval'), false);
    assert.equal(js.includes('requestAnimationFrame'), false);
  } finally {
    server.close();
  }
});
