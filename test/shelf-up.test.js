import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { api } from '../src/ui/app-core.js';
import { startShelf } from '../src/ui/shelf.js';
import { installDom } from './helpers.js';

const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/ui/shelf.css', import.meta.url), 'utf8');

test('the home Shelf precedes the Table and Hearth', () => {
  const home = html.indexOf('id="view-home"');
  const shelf = html.indexOf('id="shelf"');
  assert.ok(home >= 0 && home < shelf);
  for (const room of ['table', 'hearth']) {
    assert.ok(shelf < html.indexOf(`data-room="${room}"`), `Shelf precedes ${room}`);
  }
});

test('the Shelf has a keyboard-scrollable single row and labeled form controls', () => {
  assert.match(html, /id="shelf-toggle"[^>]*aria-controls="shelf-rows" aria-expanded="false" hidden/);
  assert.match(html, /id="shelf-rows"[^>]*data-collapsed tabindex="0"/);
  assert.match(css, /\.shelf-rows\[data-collapsed\]\s*\{[^}]*display:\s*flex;[^}]*overflow-x:\s*auto;/);
  assert.match(css, /\.shelf-rows\[data-collapsed\] \.shelf-row\s*\{[^}]*flex:\s*0 0 auto;/);
  for (const name of ['color', 'folder', 'steer', 'parked']) {
    assert.match(html, new RegExp(`<label[^>]*for="shelf-${name}"[^>]*>[^<]*<input id="shelf-${name}" name="${name}"`));
  }
});

async function setupShelf(t) {
  const { body, add } = installDom(t);
  const section = add('section', 'shelf');
  const list = add('ul', 'shelf-rows', section);
  list.setAttribute('data-collapsed', '');
  list.setAttribute('tabindex', '0');
  const toggle = add('button', 'shelf-toggle', section);
  const empty = add('p', 'shelf-empty', section);
  const err = add('p', 'shelf-err', section);
  const form = add('form', 'shelf-form', section);
  const name = add('input', 'shelf-name', form);
  const pitch = add('input', 'shelf-pitch', form);
  const page = add('input', 'shelf-page', form);
  const color = add('input', 'shelf-color', form);
  const folder = add('input', 'shelf-folder', form);
  const steer = add('input', 'shelf-steer', form);
  const parked = add('input', 'shelf-parked', form);
  name.value = 'Agent Room';
  pitch.value = 'A place for the crew.';
  parked.checked = false;

  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    if (options.method === 'GET') return Response.json({ products: [] });
    const product = JSON.parse(options.body);
    return Response.json({ products: [{ id: 'room', ...product }] }, { status: 201 });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await startShelf({ api, root: body, origin: 'http://127.0.0.1:4310' });
  return { list, toggle, empty, err, pitch, page, color, folder, steer, parked, requests, submit: () => form.onsubmit() };
}

test('the form POSTs color, folder, steer and a boolean parked through the existing API', async (t) => {
  const { color, folder, steer, parked, submit, requests, list, toggle, empty } = await setupShelf(t);
  assert.equal(empty.hidden, false);
  assert.equal(toggle.hidden, true);
  color.value = '#ab12CD';
  folder.value = '/Projects/Room with spaces';
  steer.value = 'Review the latest note.';
  parked.checked = true;
  await submit();
  assert.equal(requests[1].url, '/api/shelf');
  assert.equal(requests[1].method, 'POST');
  assert.deepEqual(JSON.parse(requests[1].body), {
    name: 'Agent Room',
    pitch: 'A place for the crew.',
    localUrl: 'http://127.0.0.1:4310/',
    color: '#ab12CD',
    folder: '/Projects/Room with spaces',
    steer: 'Review the latest note.',
    parked: true,
  });
  assert.equal(list.querySelector('.shelf-folder').textContent, 'Folder: /Projects/Room with spaces');
  assert.equal(list.querySelector('.shelf-row').classList.contains('is-parked'), true);
  assert.equal(empty.hidden, true);
  assert.equal(toggle.hidden, false);
  toggle.onclick();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(list.hasAttribute('data-collapsed'), false);
  assert.equal(list.hasAttribute('tabindex'), false);
  toggle.onclick();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(list.hasAttribute('data-collapsed'), true);
  assert.equal(list.getAttribute('tabindex'), '0');
});

test('blank details and an unchecked Parked keep the old POST shape', async (t) => {
  const { pitch, page, submit, requests } = await setupShelf(t);
  await submit();
  assert.deepEqual(JSON.parse(requests[1].body), {
    name: 'Agent Room', pitch: 'A place for the crew.', localUrl: 'http://127.0.0.1:4310/',
  });

  page.value = '';
  pitch.value = 'A place for the crew.';
  await submit();
  assert.deepEqual(JSON.parse(requests[2].body), { name: 'Agent Room', pitch: 'A place for the crew.' });
});

test('invalid optional metadata is reported without a POST', async (t) => {
  const { color, folder, steer, submit, requests, err } = await setupShelf(t);
  for (const [field, value, message] of [
    [color, '#123', /#rrggbb/],
    [folder, '~/room', /absolute path/],
    [folder, '/Projects/Room\n', /one-line absolute path/],
    [steer, '  ', /must be one line/],
    [steer, 'x'.repeat(161), /160 characters/],
  ]) {
    field.value = value;
    await submit();
    assert.match(err.textContent, message);
    assert.equal(requests.length, 1);
    field.value = '';
  }
});
