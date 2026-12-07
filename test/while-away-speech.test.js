import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';
import { LINE_LIMIT, VOICE_AGENT, VOICE_PATH } from '../src/ui/house-voice.js';
import { readAloud, speechChunks } from '../src/ui/while-away-speech.js';

const words = (count, word = 'shelf') => Array.from({ length: count }, (_, i) => `${word}${i}`).join(' ');
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('chunks break at sentence ends and at the paper line breaks', () => {
  assert.deepEqual(speechChunks('While you were away.\nDone. Fixed the shelf! Next?  Yes…  ok\nWaiting on you. Nothing'), [
    'While you were away.', 'Done.', 'Fixed the shelf!', 'Next?', 'Yes…', 'ok', 'Waiting on you.', 'Nothing',
  ]);
});

test('no chunk passes the house line limit, and a long sentence is cut only at a space', () => {
  assert.equal(LINE_LIMIT, 160);
  const sentence = `${words(60)}.`;
  const chunks = speechChunks(`Short one. ${sentence}`);
  assert.equal(chunks[0], 'Short one.');
  assert.ok(chunks.length > 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= LINE_LIMIT, chunk);
    assert.equal(chunk, chunk.trim());
  }
  // Rejoining at spaces gives back the sentence, so no word was split.
  assert.equal(chunks.slice(1).join(' '), sentence);
  // Each cut is the longest run that fits before a space.
  const second = chunks[1];
  assert.ok(second.length + 1 + chunks[2].split(' ')[0].length > LINE_LIMIT);
});

test('a sentence of exactly the limit stays whole; one more character cuts at the last space', () => {
  const exact = `${'a'.repeat(LINE_LIMIT - 5)} bcd.`;
  assert.equal(exact.length, LINE_LIMIT);
  assert.deepEqual(speechChunks(exact), [exact]);
  const over = `${'a'.repeat(LINE_LIMIT - 5)} bcde.`;
  assert.deepEqual(speechChunks(over), ['a'.repeat(LINE_LIMIT - 5), 'bcde.']);
});

test('empty and non-text input speaks nothing', () => {
  for (const text of ['', '   ', '\n\n \t\n', '\0', null, undefined, 42, {}]) assert.deepEqual(speechChunks(text), []);
});

test('whitespace and NUL collapse to single spaces', () => {
  assert.deepEqual(speechChunks('Done.\tthe\0\0shelf   moved.'), ['Done.', 'the shelf moved.']);
});

test('a single word longer than the limit is the only thing cut mid-word', () => {
  const long = 'x'.repeat(LINE_LIMIT + 40);
  assert.deepEqual(speechChunks(`See ${long} now.`), ['See', 'x'.repeat(LINE_LIMIT), `${'x'.repeat(40)} now.`]);
});

test('readAloud speaks each chunk in order and nothing after a stop', async () => {
  const said = [];
  const controller = new AbortController();
  assert.equal(await readAloud('One. Two. Three.', controller.signal, async (chunk) => { said.push(chunk); }), true);
  assert.deepEqual(said, ['One.', 'Two.', 'Three.']);

  said.length = 0;
  const stop = new AbortController();
  const done = await readAloud('One. Two. Three.', stop.signal, async (chunk, signal) => {
    said.push(chunk);
    assert.equal(signal, stop.signal);
    stop.abort();
  });
  assert.equal(done, false);
  assert.deepEqual(said, ['One.']);
});

test('the real room server serves while-away-speech.js and every module the paper card imports', async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'while-away-speech-'));
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  await once(server.listen(0, HOST), 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://${HOST}:${server.address().port}`;
  // A missing module 404s in the browser and the whole card never loads.
  const seen = new Set();
  const queue = ['/ui/while-away.js'];
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    const response = await fetch(base + url);
    assert.equal(response.status, 200, url);
    for (const [, file] of (await response.text()).matchAll(/from '\.\/([\w-]+\.js)'/g)) queue.push(`/ui/${file}`);
  }
  assert.ok(seen.has('/ui/while-away-speech.js'));
  assert.ok(seen.has('/ui/house-voice.js'));
});

class Element {
  constructor() {
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.children = [];
    this.found = new Map();
  }
  setAttribute() {}
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  after() {}
  focus() {}
  contains() { return false; }
  querySelector(selector) {
    if (!this.found.has(selector)) this.found.set(selector, new Element());
    return this.found.get(selector);
  }
}

test('the paper card never reads itself; the button reads through the house voice and every exit stops it', async (t) => {
  const listeners = { document: {}, window: {} };
  const on = (bag) => (type, fn) => { (bag[type] ??= []).push(fn); };
  const fire = (bag, type) => { for (const fn of bag[type] ?? []) fn({ isTrusted: true }); };
  const main = new Element();
  let paper;
  const saved = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.document = {
    hidden: false,
    body: new Element(),
    activeElement: null,
    getElementById: (id) => (id === 'main' ? main : null),
    createElement: () => {
      const element = new Element();
      paper ??= element;
      return element;
    },
    addEventListener: on(listeners.document),
  };
  globalThis.window = { addEventListener: on(listeners.window) };

  const spoken = [];
  const report = {
    since: '2026-12-05T08:00:00.000Z',
    sections: [{ label: 'Done', lines: ['Finished the shelf.'] }],
    readAloud: 'While you were away.\nDone. Finished the shelf.',
  };
  globalThis.fetch = async (url, { method = 'GET', body, signal } = {}) => {
    if (url === '/api/house/while-away') return Response.json(report);
    if (url.startsWith('/api/house/while-away/dismiss')) return new Response(null, { status: 204 });
    assert.equal(url, VOICE_PATH);
    assert.equal(method, 'POST');
    const line = { ...JSON.parse(body), signal };
    spoken.push(line);
    // The local reader answers when the line has been spoken; an abort ends the request.
    return new Promise((resolve, reject) => {
      line.finish = () => resolve(new Response(null, { status: 204 }));
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  };

  await import('../src/ui/while-away.js');
  await flush();
  const read = paper.querySelector('.away-paper-read');
  const dismiss = paper.querySelector('.away-paper-dismiss');
  assert.equal(paper.hidden, false);
  assert.equal(read.hidden, false);
  assert.equal(read.textContent, 'Read it to me');
  for (const type of ['pageshow', 'focus']) fire(listeners.window, type);
  for (const type of ['visibilitychange', 'pointerdown', 'keydown', 'wheel']) fire(listeners.document, type);
  await flush();
  assert.deepEqual(spoken, [], 'showing the paper and moving around the page speaks nothing');

  // Read it to me: one line at a time, in order, as TOP DAWG's house voice.
  const reading = read.onclick();
  await flush();
  assert.equal(read.textContent, 'Stop');
  assert.deepEqual(spoken.map(({ agent, text }) => [agent, text]), [[VOICE_AGENT, 'While you were away.']]);
  for (const expected of ['Done.', 'Finished the shelf.']) {
    spoken.at(-1).finish();
    await flush();
    assert.equal(spoken.at(-1).text, expected);
  }
  spoken.at(-1).finish();
  await reading;
  assert.equal(spoken.length, 3);
  assert.equal(read.textContent, 'Read it to me');

  // Stop ends the line in flight and speaks nothing more.
  spoken.length = 0;
  const stopped = read.onclick();
  await flush();
  read.onclick();
  await stopped;
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].signal.aborted, true);
  assert.equal(read.textContent, 'Read it to me');

  // A hidden page stops it.
  spoken.length = 0;
  const hiding = read.onclick();
  await flush();
  globalThis.document.hidden = true;
  fire(listeners.document, 'visibilitychange');
  await hiding;
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].signal.aborted, true);
  globalThis.document.hidden = false;

  // Dismissing the paper stops it.
  spoken.length = 0;
  const dismissing = read.onclick();
  await flush();
  await dismiss.onclick();
  await dismissing;
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].signal.aborted, true);
  assert.equal(paper.hidden, true);
  assert.equal(read.hidden, true);
  assert.equal(read.textContent, 'Read it to me');
});
