import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { NOTICE_LIMIT, paintLocalNotice, startLocalNotice } from '../src/ui/local-notice.js';
import { installDom } from './helpers.js';

const LINE = 'The shelf can wait. This line stays.';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'notice-'));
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

async function call(server, method, body, headers) {
  const response = await fetch(`http://${HOST}:${server.address().port}/api/notice`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  return { status: response.status, data, allow: response.headers.get('allow') };
}

test('a kept line stays on disk after the page is gone', async () => {
  const dataDir = dir();
  const file = path.join(dataDir, 'notice.json');
  const server = await listen(dataDir);
  try {
    const empty = await call(server, 'GET');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data, { line: '' });
    assert.equal(fs.existsSync(file), false);

    const saved = await call(server, 'PUT', { line: `  ${LINE}  `, spend: true, push: true });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data, { line: LINE });
    assert.equal(JSON.stringify(saved.data).includes('spend'), false);
    assert.equal(JSON.stringify(saved.data).includes('push'), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { line: LINE });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(server.coord.listCards(), []);
    assert.deepEqual(server.coord.state.gates, { spend: false, contact: false, share: false });

    const replaced = await call(server, 'PUT', { line: 'One line only.' });
    assert.deepEqual(replaced.data, { line: 'One line only.' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { line: 'One line only.' });

    const cleared = await call(server, 'PUT', { line: '   ' });
    assert.deepEqual(cleared.data, { line: '' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { line: '' });
  } finally {
    await stop(server);
  }

  const again = await listen(dataDir);
  try {
    assert.deepEqual((await call(again, 'GET')).data, { line: '' });
    await call(again, 'PUT', { line: LINE });
  } finally {
    await stop(again);
  }

  const left = await listen(dataDir);
  try {
    assert.deepEqual((await call(left, 'GET')).data, { line: LINE });
    assert.deepEqual(left.coord.listCards(), []);
  } finally {
    await stop(left);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a second line and a foreign page are refused', async () => {
  const dataDir = dir();
  const file = path.join(dataDir, 'notice.json');
  const server = await listen(dataDir);
  try {
    assert.equal((await call(server, 'PUT', { line: LINE })).status, 200);
    const refused = [
      { line: `${LINE}\nmore` },
      { line: 'one\r\ntwo' },
      { line: 'x'.repeat(NOTICE_LIMIT + 1) },
      { line: 4 },
      { line: null },
      {},
      { spend: true },
    ];
    for (const body of refused) {
      const response = await call(server, 'PUT', body);
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { line: LINE });

    const posted = await call(server, 'POST', { line: 'no' });
    assert.equal(posted.status, 405);
    assert.equal(posted.allow, 'GET, PUT');

    const bare = await fetch(`http://${HOST}:${server.address().port}/api/notice`, {
      method: 'PUT',
      body: JSON.stringify({ line: 'plain' }),
    });
    assert.equal(bare.status, 415);

    const foreign = await fetch(`http://${HOST}:${server.address().port}/api/notice`, {
      method: 'PUT',
      headers: { origin: 'https://unrelated.invalid', 'content-type': 'application/json' },
      body: JSON.stringify({ line: 'from elsewhere' }),
    });
    assert.equal(foreign.status, 403);
    assert.deepEqual((await call(server, 'GET')).data, { line: LINE });

    fs.writeFileSync(file, '{');
    assert.equal((await call(server, 'GET')).status, 500);
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the header keeps the line when the page notice clears', async (t) => {
  const { add } = installDom(t);
  const form = add('form', 'local-notice');
  const kept = add('p', 'local-notice-kept', form);
  const input = add('input', 'local-notice-line', form);
  const err = add('p', 'local-notice-err', form);
  const page = add('p', 'notice');
  page.textContent = 'Could not open that page.';
  const calls = [];
  const api = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body });
    if (opts.method === 'PUT') {
      if (String(opts.body?.line ?? '').includes('\n')) throw new Error('Notice must be one line.');
      return { line: String(opts.body.line).trim() };
    }
    return { line: LINE };
  };

  await startLocalNotice({ api, root: document.body });
  assert.deepEqual(calls, [{ url: '/api/notice', method: 'GET', body: undefined }]);
  assert.equal(kept.textContent, LINE);
  assert.equal(kept.hidden, false);
  assert.equal(input.value, LINE);

  page.textContent = '';
  page.hidden = true;
  assert.equal(kept.textContent, LINE);
  assert.equal(input.value, LINE);

  input.value = '  Left on the Mac  ';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(calls.at(-1).url, '/api/notice');
  assert.equal(calls.at(-1).method, 'PUT');
  assert.deepEqual(calls.at(-1).body, { line: '  Left on the Mac  ' });
  assert.equal(kept.textContent, 'Left on the Mac');
  assert.equal(err.textContent, '');
  assert.equal(calls.every((item) => item.url === '/api/notice'), true);

  input.value = 'two\nlines';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(err.textContent, 'Notice must be one line.');
  assert.equal(kept.textContent, 'Left on the Mac');
});

test('a late read does not wipe a line just kept', async (t) => {
  const { add } = installDom(t);
  const form = add('form', 'local-notice');
  add('p', 'local-notice-kept', form);
  const input = add('input', 'local-notice-line', form);
  add('p', 'local-notice-err', form);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const api = async (url, opts = {}) => {
    if (opts.method === 'PUT') return { line: 'kept' };
    await gate;
    return { line: '' };
  };
  const pending = startLocalNotice({ api, root: document.body });
  input.value = 'kept';
  await form.onsubmit({ preventDefault() {} });
  const kept = document.body.querySelector('#local-notice-kept');
  assert.equal(kept.textContent, 'kept');
  release();
  await pending;
  assert.equal(kept.textContent, 'kept');
});

test('the notice is one header line and does not push', async () => {
  const dataDir = dir();
  const server = await listen(dataDir);
  try {
    const html = await (await fetch(`http://${HOST}:${server.address().port}/`)).text();
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    const main = html.indexOf('<main');
    assert.match(header, /id="local-notice"/);
    assert.match(header, /id="local-notice-line"/);
    assert.match(header, /id="local-notice-kept"/);
    assert.ok(html.indexOf('id="local-notice"') < main);
    for (const file of ['src/notice/line.js', 'src/ui/local-notice.js']) {
      const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      assert.equal(/Notification|serviceWorker|web-push|pushManager/i.test(text), false);
    }
  } finally {
    await stop(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('paint shows an empty line as no notice', () => {
  const kept = { textContent: 'old', hidden: false };
  const input = { value: 'old' };
  const root = {
    querySelector(selector) {
      if (selector === '#local-notice-kept') return kept;
      if (selector === '#local-notice-line') return input;
      return null;
    },
  };
  paintLocalNotice(root, { line: '' }, { fromServer: true });
  assert.equal(kept.textContent, '');
  assert.equal(kept.hidden, true);
  assert.equal(input.value, '');
});
