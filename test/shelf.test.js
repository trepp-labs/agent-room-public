import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { LOCAL_PAGE, SHELF_NAME_LIMIT, SHELF_PITCH_LIMIT, isLocalPage, localPageUrl, paintShelf, startShelf } from '../src/ui/shelf.js';
import { installDom } from './helpers.js';

const NAME = 'Agent Room';
const PITCH = 'A front door for Warren, on this Mac.';
const PAGE = 'http://127.0.0.1:4310/';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-'));
}

function listen(dataDir) {
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  return new Promise((resolve) => {
    server.listen(0, HOST, () => resolve(server));
  });
}

function stop(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

async function call(server, method, body) {
  const response = await fetch(`http://${HOST}:${server.address().port}/api/shelf`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  return { status: response.status, data, allow: response.headers.get('allow') };
}

function row(localUrl = PAGE) {
  return { name: NAME, pitch: PITCH, localUrl };
}

test('a local page is http on 127.0.0.1 or localhost', () => {
  assert.equal(localPageUrl('http://127.0.0.1:4310'), 'http://127.0.0.1:4310/');
  assert.equal(localPageUrl('  http://127.0.0.1:4310/room  '), 'http://127.0.0.1:4310/room');
  assert.equal(localPageUrl('http://localhost:4310/path?tab=shelf'), 'http://localhost:4310/path?tab=shelf');
  assert.equal(localPageUrl('HTTP://LocalHost/room'), 'http://localhost/room');
  assert.equal(isLocalPage('http://127.0.0.1/'), true);
  for (const value of [
    'https://127.0.0.1:4310/',
    'https://localhost/',
    'http://example.com/',
    'http://127.0.0.1.example.com/',
    'http://8.8.8.8/',
    'http://0.0.0.0/',
    'http://[::1]/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://127.1/',
    'http://user:pass@127.0.0.1/',
    'http://127.0.0.1:4310@evil.com/',
    'file:///tmp/room',
    'javascript:alert(1)',
    '//127.0.0.1/',
    'http://127.0.0.1:4310/\nhttp://evil.com/',
    '',
    '   ',
    null,
    4310,
  ]) {
    assert.equal(isLocalPage(value), false, String(value));
    assert.throws(() => localPageUrl(value), { message: LOCAL_PAGE, statusCode: 400 });
  }
});

test('a shelf row shows the name, the pitch, and a local page link', (t) => {
  const { body, add } = installDom(t);
  const empty = add('p', 'shelf-empty');
  add('ul', 'shelf-rows');
  paintShelf(body, [{ id: '1', name: NAME, pitch: PITCH, localUrl: PAGE }]);
  const row = body.querySelector('.shelf-row');
  assert.equal(row.querySelector('strong').textContent, NAME);
  assert.equal(row.querySelector('p').textContent, PITCH);
  const link = row.querySelector('a');
  assert.equal(link.getAttribute('href'), PAGE);
  assert.equal(link.textContent, 'Open it');
  assert.equal(empty.hidden, true);

  paintShelf(body, [{ id: '2', name: '<img src=x>', pitch: '<b>no</b>', localUrl: 'https://evil.test/pay' }]);
  const refused = body.querySelector('.shelf-row');
  assert.equal(refused.querySelector('a'), null);
  assert.equal(body.querySelector('img'), null);
  assert.equal(refused.querySelector('strong').textContent, '<img src=x>');
  assert.equal(refused.querySelector('p').textContent, '<b>no</b>');
  assert.equal(empty.hidden, true);
});

test('parked products follow unparked products and show their mark and steer as text', (t) => {
  const { body, add } = installDom(t);
  const list = add('ul', 'shelf-rows');
  const steer = '<button>Send it</button>';
  const products = [
    { name: 'Parked first', parked: true, color: '#a1b2c3', steer, localUrl: PAGE },
    { name: 'Old row' },
    { name: 'Parked second', parked: true },
    { name: 'Active', parked: false },
  ];
  paintShelf(body, products);
  assert.deepEqual(list.children.map((item) => item.querySelector('strong').textContent),
    ['Old row', 'Active', 'Parked first', 'Parked second']);
  assert.equal(products[0].name, 'Parked first');
  assert.equal(list.children[0].querySelector('.shelf-mark'), null);
  const parked = list.children[2];
  assert.equal(parked.classList.contains('is-parked'), true);
  assert.equal(parked.querySelector('.shelf-mark').style.getPropertyValue('background-color'), '#a1b2c3');
  assert.equal(parked.querySelector('.shelf-steer').textContent, steer);
  assert.equal(parked.querySelector('button'), null);
  assert.equal(parked.querySelector('a').getAttribute('href'), PAGE);
});

test('the form posts a name, a pitch, and a page, and shows a refusal', async (t) => {
  const { add } = installDom(t);
  // Each save places a fade banner with a real 4.2 s timer. Keep it real during the test, then clear
  // what is left, or it holds this file open 4 s after its last test.
  const realSetTimeout = globalThis.setTimeout;
  const banners = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = realSetTimeout(fn, ms, ...args);
    banners.push(timer);
    return timer;
  });
  t.after(() => banners.forEach(clearTimeout));
  const section = add('section', 'shelf');
  const empty = add('p', 'shelf-empty', section);
  add('ul', 'shelf-rows', section);
  const form = add('form', 'shelf-form', section);
  const name = add('input', 'shelf-name', form);
  const pitch = add('input', 'shelf-pitch', form);
  const page = add('input', 'shelf-page', form);
  const err = add('p', 'shelf-err', form);
  let posted = null;
  const api = async (url, opts) => {
    if (opts?.method === 'POST') {
      posted = { url, body: opts.body };
      const localUrl = opts.body.localUrl === undefined ? null : localPageUrl(opts.body.localUrl);
      return { products: [{ id: '1', ...opts.body, localUrl }] };
    }
    return { products: [] };
  };

  page.value = '';
  await startShelf({ api, root: section, origin: 'https://room.example' });
  assert.equal(page.value, '');
  await startShelf({ api, root: section, origin: 'http://127.0.0.1:4310' });
  assert.equal(page.value, PAGE);
  assert.equal(empty.hidden, false);

  name.value = NAME;
  pitch.value = PITCH;
  page.value = 'https://pay.example/checkout';
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(posted, {
    url: '/api/shelf',
    body: { name: NAME, pitch: PITCH, localUrl: 'https://pay.example/checkout' },
  });
  assert.equal(err.textContent, LOCAL_PAGE);
  assert.equal(section.querySelector('a'), null);

  page.value = 'http://localhost:4310/room';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(posted.body.localUrl, 'http://localhost:4310/room');
  assert.equal(Object.keys(posted.body).join(','), 'name,pitch,localUrl');
  assert.equal(section.querySelector('a').getAttribute('href'), 'http://localhost:4310/room');
  assert.equal(err.textContent, '');
  assert.equal(pitch.value, '');
  assert.equal(page.value, PAGE);
  assert.equal(empty.hidden, true);

  page.value = '';
  pitch.value = PITCH;
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(posted.body, { name: NAME, pitch: PITCH });
  assert.equal(section.querySelector('a'), null);
});

test('GET /api/shelf is empty until he saves, then the row survives a restart', async () => {
  const dataDir = dir();
  const server = await listen(dataDir);
  try {
    const empty = await call(server, 'GET');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data, { products: [] });
    assert.equal(fs.existsSync(path.join(dataDir, 'shelf.json')), false);

    const saved = await call(server, 'POST', {
      id: 'client-picked',
      name: `  ${NAME}  `,
      pitch: PITCH,
      localUrl: 'http://127.0.0.1:4310',
      spend: 40,
      approval: true,
      kind: 'spend',
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.data.product.id === 'client-picked', false);
    assert.match(saved.data.product.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(saved.data.product, { id: saved.data.product.id, name: NAME, pitch: PITCH, localUrl: PAGE, parked: false });
    assert.deepEqual(saved.data.products, [saved.data.product]);
    assert.equal(JSON.stringify(saved.data).includes('spend'), false);
    assert.equal(JSON.stringify(saved.data).includes('approval'), false);

    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'shelf.json'), 'utf8'));
    assert.deepEqual(disk, [saved.data.product]);
    assert.equal(fs.existsSync(path.join(dataDir, 'shelf.json.tmp')), false);
    assert.deepEqual(server.coord.listCards(), []);
    assert.deepEqual(server.coord.state.gates, { spend: false, contact: false, share: false });
    assert.equal(server.coord.state.settings.budgetEnabled, false);

    const second = await call(server, 'POST', row('http://localhost:4400/tool'));
    assert.equal(second.status, 201);
    assert.equal(second.data.products.length, 2);
    assert.equal(second.data.products[0].name, NAME);
    assert.equal(second.data.products[1].localUrl, 'http://localhost:4400/tool');
  } finally {
    await stop(server);
  }

  const again = await listen(dataDir);
  try {
    const kept = await call(again, 'GET');
    assert.equal(kept.status, 200);
    assert.equal(kept.data.products.length, 2);
    assert.equal(kept.data.products[0].name, NAME);
    assert.equal(kept.data.products[0].pitch, PITCH);
    assert.equal(kept.data.products[0].localUrl, PAGE);
    assert.equal(kept.data.products[1].localUrl, 'http://localhost:4400/tool');
    assert.deepEqual(again.coord.listCards(), []);
  } finally {
    await stop(again);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a non-local page, a second line, and a spend field are refused', async () => {
  const dataDir = dir();
  const server = await listen(dataDir);
  const file = path.join(dataDir, 'shelf.json');
  try {
    const refused = [
      row('https://127.0.0.1:4310/'),
      row('http://example.com/'),
      row('http://127.0.0.1.example.com/'),
      row('file:///tmp/room'),
      row('http://user:secret@localhost/'),
      { name: '', pitch: PITCH, localUrl: PAGE },
      { name: NAME, pitch: '', localUrl: PAGE },
      { name: `${NAME}\nmore`, pitch: PITCH, localUrl: PAGE },
      { name: NAME, pitch: `${PITCH}\r\nspend $20`, localUrl: PAGE },
      { name: 'x'.repeat(SHELF_NAME_LIMIT + 1), pitch: PITCH, localUrl: PAGE },
      { name: NAME, pitch: 'y'.repeat(SHELF_PITCH_LIMIT + 1), localUrl: PAGE },
      [],
      null,
      ...[
        { color: '#123' }, { color: '#123456\n' }, { color: 'red' }, { color: null },
        { folder: 'relative/path' }, { folder: '~/Projects/room' }, { folder: 'C:\\room' },
        { folder: '/tmp/room\n' }, { folder: '/tmp/room\0' }, { folder: 12 },
        { steer: '  ' }, { steer: 'Try again\r' }, { steer: 'x'.repeat(SHELF_PITCH_LIMIT + 1) }, { steer: 1 },
        { parked: 'true' }, { parked: 1 }, { parked: null },
        { color: '#123456', steer: 'Take a look', localUrl: 'http://example.com/' },
      ].map((fields) => ({ ...row(), ...fields })),
    ];
    for (const body of refused) {
      const response = await call(server, 'POST', body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(typeof response.data.error, 'string');
    }
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual((await call(server, 'GET')).data.products, []);

    const ok = await call(server, 'POST', {
      name: 'x'.repeat(SHELF_NAME_LIMIT),
      pitch: 'A paid notebook for one writer.',
      localUrl: PAGE,
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.product.pitch, 'A paid notebook for one writer.');
    assert.deepEqual(server.coord.listCards(), []);

    const patched = await call(server, 'PATCH', row());
    assert.equal(patched.status, 405);
    assert.equal(patched.allow, 'GET, POST');
    const raw = await fetch(`http://${HOST}:${server.address().port}/api/shelf`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(raw.status, 400);
    assert.equal((await raw.json()).error, 'invalid JSON');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 1);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the Shelf stores product details and leaves the folder path alone', async (t) => {
  const dataDir = dir();
  const folder = path.join(dataDir, 'Uncreated Product Folder');
  const originalExists = fs.existsSync;
  const touched = [];
  for (const [target, suffix] of [[fs, 'Sync'], [fs.promises, '']]) {
    for (const operation of ['access', 'stat', 'lstat', 'realpath', 'opendir', 'readdir', 'readFile', 'open']) {
      const method = `${operation}${suffix}`;
      const original = target[method];
      t.mock.method(target, method, function (file, ...args) {
        if (file === folder) touched.push(method);
        return original.call(this, file, ...args);
      });
    }
  }
  t.mock.method(fs, 'existsSync', (file) => {
    if (file === folder) touched.push('existsSync');
    return originalExists(file);
  });

  const server = await listen(dataDir);
  try {
    const steer = 'x'.repeat(SHELF_PITCH_LIMIT);
    const saved = await call(server, 'POST', { name: NAME, pitch: PITCH, color: '#A1b2C3', folder, steer, parked: true });
    assert.equal(saved.status, 201);
    assert.deepEqual(saved.data.product, {
      id: saved.data.product.id, name: NAME, pitch: PITCH, localUrl: null, color: '#A1b2C3', folder, steer, parked: true,
    });
    assert.deepEqual((await call(server, 'GET')).data.products, [saved.data.product]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'shelf.json'))), [saved.data.product]);
    assert.deepEqual(touched, []);
    assert.equal(originalExists(folder), false);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a page edited into the file off this machine is not handed back', async () => {
  const dataDir = dir();
  fs.writeFileSync(path.join(dataDir, 'shelf.json'), JSON.stringify([
    {
      id: 'kept',
      name: 'Room',
      pitch: 'For Warren',
      localUrl: 'https://pay.example/checkout',
      spend: 20,
      approval: true,
    },
    { id: 'local', name: 'Tool', pitch: 'On this Mac', localUrl: 'http://localhost:9/tool' },
  ]));
  const server = await listen(dataDir);
  try {
    const listed = await call(server, 'GET');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data.products, [
      { id: 'kept', name: 'Room', pitch: 'For Warren', localUrl: null, parked: false },
      { id: 'local', name: 'Tool', pitch: 'On this Mac', localUrl: 'http://localhost:9/tool', parked: false },
    ]);
    assert.equal(JSON.stringify(listed.data).includes('spend'), false);
    assert.equal(JSON.stringify(listed.data).includes('pay.example'), false);
    assert.deepEqual(server.coord.listCards(), []);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an unreadable shelf is isolated and its file is preserved', async () => {
  const dataDir = dir();
  const file = path.join(dataDir, 'shelf.json');
  fs.writeFileSync(file, '{');
  const server = await listen(dataDir);
  try {
    assert.equal((await fetch(`http://${HOST}:${server.address().port}/`)).status, 200);
    assert.equal((await call(server, 'GET')).status, 500);
    assert.equal((await call(server, 'POST', row())).status, 500);
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('archive and restore keep the saved row and other on-disk data', async () => {
  const dataDir = dir();
  const file = path.join(dataDir, 'shelf.json');
  const server = await listen(dataDir);
  try {
    const saved = (await call(server, 'POST', row())).data.product;
    const unknown = { extra: 'a future record' };
    const annotated = { ...saved, extra: 'preserve me' };
    fs.writeFileSync(file, JSON.stringify([annotated, unknown]));
    const base = `http://${HOST}:${server.address().port}/api/shelf/${saved.id}`;
    const archived = await fetch(`${base}/archive`, { method: 'POST' });
    assert.equal(archived.status, 200);
    assert.deepEqual((await archived.json()).products, []);
    const rejected = await fetch(`${base}/restore`, {
      method: 'POST',
      headers: { origin: 'https://unrelated.invalid' },
    });
    assert.equal(rejected.status, 403);
    assert.equal((await call(server, 'GET')).data.archived[0].id, saved.id);
    const archiveFile = JSON.parse(fs.readFileSync(file));
    assert.deepEqual(archiveFile[1], unknown);
    assert.equal(archiveFile[0].extra, annotated.extra);
    assert.ok(archiveFile[0].archivedAt);

    fs.mkdirSync(`${file}.${process.pid}.tmp`);
    const failed = await fetch(`${base}/restore`, { method: 'POST' });
    assert.equal(failed.status, 503);
    assert.equal((await call(server, 'GET')).data.archived[0].id, saved.id);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), archiveFile);
    fs.rmdirSync(`${file}.${process.pid}.tmp`);

    const restored = await fetch(`${base}/restore`, { method: 'POST' });
    assert.equal(restored.status, 200);
    assert.deepEqual((await restored.json()).products, [saved]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), [annotated, unknown]);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the home page puts The Shelf above the morning brief', async () => {
  const dataDir = dir();
  const server = await listen(dataDir);
  try {
    const base = `http://${HOST}:${server.address().port}`;
    const html = await (await fetch(`${base}/`)).text();
    const briefAt = html.indexOf('<morning-brief></morning-brief>');
    const shelfAt = html.indexOf('id="shelf"');
    const roomAt = html.indexOf('id="panel-room"');
    assert.ok(briefAt >= 0);
    assert.ok(shelfAt >= 0 && shelfAt < briefAt, 'The Shelf sits above the morning brief');
    assert.ok(roomAt > shelfAt);
    assert.match(html, /The Shelf/);
    assert.match(html, /Put this room up first/);
    assert.match(html, /id="shelf-name"/);
    assert.match(html, /id="shelf-pitch"/);
    assert.match(html, /id="shelf-page"/);
    assert.match(html, /maxlength="80"/);
    assert.match(html, /maxlength="160"/);
    assert.match(html, />Put it on the shelf</);
    assert.doesNotMatch(html, /spend|approval|checkout/i);
    const js = await fetch(`${base}/ui/shelf.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.match(await js.text(), /export function localPageUrl/);
    const css = await fetch(`${base}/ui/shelf.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies, undefined);
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
