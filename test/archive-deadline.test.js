// Lane C3-E1, review round 4: a stalled archive read never blocks the archive. A refresh asked for
// while the first read hangs goes out at once and paints; a read that never settles turns into the
// failed line with Retry within the deadline; an old answer that lands late is never painted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ARCHIVE_DEADLINE_MS, renderArchived } from '../src/ui/chat-archive.js';
import { Tab, freePort } from '../scripts/shots.mjs';
import { installDom } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARCHIVE_GET = /\/api\/chats\?archived=1$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('the archive read gives up within its deadline even when the body stalls', { timeout: 10_000 }, async (t) => {
  assert.ok(ARCHIVE_DEADLINE_MS <= 4000, 'a stalled read settles within a few seconds');
  // A real server and Node's real fetch: the headers arrive, the body starts and never ends.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('[');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, opts) => realFetch(base + url, opts));
  const { add } = installDom(t);
  const host = add('div', 'archived-chats');
  host.contains = () => false; // the fake DOM has no focus; nothing in the archive holds it
  const started = Date.now();
  await renderArchived(host);
  const took = Date.now() - started;
  assert.ok(took >= ARCHIVE_DEADLINE_MS - 50 && took < ARCHIVE_DEADLINE_MS + 1500, `settled after ${took} ms`);
  assert.equal(host.querySelector('.f3-toggle').textContent, 'Archived (did not load)');
  const state = host.querySelector('#archived-state');
  assert.equal(state.getAttribute('data-quiet'), 'failed');
  assert.equal(state.querySelector('.quiet-words').textContent, 'Archived chats did not load: the room server did not answer in time.');
  assert.ok(state.querySelector('.quiet-retry'), 'Retry is offered');
});

// Real browser: the room on 127.0.0.1, headless Chrome over the DevTools socket, and Chrome's Fetch
// domain holding the first GET /api/chats?archived=1. Everything else reaches the real server.
const chrome = { skip: process.env.CHROME ? false : 'set CHROME to a headless Chrome binary', timeout: 120_000 };

async function room(t, first) {
  const at = '2026-12-04T17:00:00.000Z';
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'room-deadline-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'room-deadline-chrome-'));
  fs.writeFileSync(path.join(data, 'chats.json'), JSON.stringify([
    { id: 'live', agent: 'claude', project: { kind: 'new', name: 'Live' }, createdAt: at, messages: [] },
    { id: 'old', agent: 'codex', project: { kind: 'new', name: 'Last week' }, createdAt: at, archivedAt: at, messages: [] },
  ]));
  const port = await freePort();
  const server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
  const browser = spawn(process.env.CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--use-mock-keychain', '--password-store=basic', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    for (const child of [server, browser]) {
      if (child.exitCode != null || child.signalCode != null) continue;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      try { process.kill(child.pid); } catch { /* already gone */ }
      await Promise.race([gone, sleep(2000)]);
    }
    for (const dir of [data, profile]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(`${base}/`).then((r) => r.ok), 15000, 'Agent Room');
  const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
  const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((list) => list.find((x) => x.type === 'page')), 15000, 'a tab');
  const tab = new Tab(target.webSocketDebuggerUrl, 30000);
  await tab.open();
  // gets: every archive GET the page sent, in order; the first is handed to first(requestId).
  const gets = [];
  const inner = tab.ws.onmessage;
  tab.ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method !== 'Fetch.requestPaused') return inner(event);
    const { requestId, request } = msg.params;
    if (request.method === 'GET' && ARCHIVE_GET.test(request.url)) {
      gets.push(Date.now());
      if (gets.length === 1) return first(requestId);
    }
    return tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
  };
  await tab.send('Page.enable');
  await tab.send('Runtime.enable');
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }] });
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
  // Open the Archived list as soon as its toggle is there, while the first read is still out.
  await waitFor(() => tab.eval(`(() => { const t = document.querySelector('#archived-chats .f3-toggle'); if (!t) return false;
    if (t.getAttribute('aria-expanded') === 'false') t.click(); return !document.getElementById('archived-list').hidden; })()`), 15000, 'the Archived toggle');
  const screen = () => tab.eval(`(() => ({ toggle: document.querySelector('#archived-chats .f3-toggle')?.textContent,
    words: document.querySelector('#archived-state .quiet-words')?.textContent ?? '',
    rows: [...document.querySelectorAll('#archived-chats .f3-archived strong')].map((n) => n.textContent) }))()`);
  return { tab, gets, screen, fulfill: (requestId, body, code = 200) => tab.send('Fetch.fulfillRequest', { requestId, responseCode: code,
    responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: Buffer.from(body).toString('base64') }) };
}

test('in Chrome, a refresh while the first archive read hangs goes out at once and paints', chrome, async (t) => {
  // The first read is held and never answered.
  const { tab, gets, screen } = await room(t, () => {});
  await waitFor(async () => gets.length === 1, 10000, 'the first archive GET');
  assert.equal((await screen()).toggle, 'Archived (loading)');
  const asked = Date.now();
  assert.equal(await tab.eval(`fetch('/api/chats/live/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.ok)`), true);
  const shown = await waitFor(async () => { const s = await screen(); return s.toggle === 'Archived (2)' ? s : null; }, 2500, 'the refreshed count');
  assert.equal(gets.length, 2, 'a second GET went out');
  assert.ok(gets[1] - asked < 1500, `the second GET left ${gets[1] - asked} ms after the archive, without waiting on the first`);
  assert.deepEqual(shown.rows.sort(), ['Last week', 'Live']);
  assert.equal(shown.words, '');
});

test('in Chrome, an archive read that never settles says so with Retry, and Retry brings the rows', chrome, async (t) => {
  const { tab, gets, screen } = await room(t, () => {});
  await waitFor(async () => gets.length === 1, 10000, 'the first archive GET');
  const failed = await waitFor(async () => { const s = await screen(); return s.toggle === 'Archived (did not load)' ? s : null; },
    ARCHIVE_DEADLINE_MS + 2000, 'the failed line');
  assert.equal(Date.now() - gets[0] < ARCHIVE_DEADLINE_MS + 2000, true);
  assert.equal(failed.words, 'Archived chats did not load: the room server did not answer in time.');
  assert.equal(await tab.eval(`(() => { const b = document.querySelector('#archived-state .quiet-retry'); b.focus(); b.click(); return true; })()`), true);
  const loaded = await waitFor(async () => { const s = await screen(); return s.toggle === 'Archived (1)' ? s : null; }, 3000, 'the rows after Retry');
  assert.deepEqual(loaded.rows, ['Last week']);
  assert.equal(await tab.eval(`document.getElementById('archived-chats').contains(document.activeElement)`), true, 'focus stays in the archive');
});

test('in Chrome, an old archive answer that lands after a newer one is never painted', chrome, async (t) => {
  let held;
  const { tab, gets, screen, fulfill } = await room(t, (requestId) => { held = requestId; });
  await waitFor(async () => gets.length === 1, 10000, 'the first archive GET');
  await tab.eval(`fetch('/api/chats/live/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.ok)`);
  await waitFor(async () => (await screen()).toggle === 'Archived (2)', 2500, 'the newer answer');
  // The old read now answers: an empty archive, then (had it been painted) a server error.
  await fulfill(held, '[]').catch(() => {});
  await sleep(800);
  const after = await screen();
  assert.equal(after.toggle, 'Archived (2)', 'the stale empty answer is dropped');
  assert.deepEqual(after.rows.sort(), ['Last week', 'Live']);
  assert.doesNotMatch(after.words, /did not load|Nothing archived/);
  await sleep(ARCHIVE_DEADLINE_MS + 500);
  assert.equal((await screen()).toggle, 'Archived (2)', 'no deadline fires on a read that already painted');
});
