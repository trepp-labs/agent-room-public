// Regressions for external review v3 of the settings lane (PR #258):
//   1. with the real W0 store, a save that fails, then storage back, then an edit to another seat
//      keeps the pending rename and the pending voice (checklist 14);
//   2. Test Voice goes through the room's own origin with the seat's Kokoro voice, so it never
//      needs Kokoro to allow CORS, and a Kokoro answer that stalls mid-body hands over to the
//      browser voice inside the 4 s deadline (checklists 8, 9, 16).
// The Chrome test runs with CHROME set, as the other Chrome tests in this lane.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { KOKORO_DEADLINE_MS, SPEAK_PATH } from '../src/api/extra/wave-settings-voice.js';
import { createServer, HOST } from '../src/server.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createSettings } from '../src/ui/wave/core/settings.js';
import { CORE_PREFS, createPrefs, validPref } from '../src/ui/wave/settings/index.js';
import { CORE_NAMES, createNames, isNameMap } from '../src/ui/wave/settings/names.js';
import { BROWSER_VOICE, createSpeak, kokoroVoice, SPEAK_URL } from '../src/ui/wave/settings/speak.js';

const CORE_KEY = 'agentRoom.settings.v1';

// ---- 1. Pending saves with the real W0 store ------------------------------------------------------

// Core's registry of lane keys lives for the module, so each key is defined with one check.
const voicesCheck = (value) => validPref('voices', value);
const NONE = Object.freeze({});
// The real core settings on a page whose storage can be made to refuse writes.
function realStore() {
  const record = new Map([[CORE_KEY, JSON.stringify({ displayNames: { scout: 'Existing scout' }, seatVoices: { scout: 'af_heart' } })]]);
  const fixture = { failing: false };
  const storage = {
    getItem: (key) => record.get(key) ?? null,
    setItem: (key, value) => { if (fixture.failing) throw new Error('fixture: storage unavailable'); record.set(key, value); },
  };
  const page = Object.assign(new EventTarget(), {
    localStorage: storage,
    document: { documentElement: { dataset: {} } },
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
  });
  const bus = createBus();
  const core = createSettings(bus, page);
  core.define(CORE_NAMES, NONE, isNameMap);
  core.define(CORE_PREFS.voices, NONE, voicesCheck);
  const failures = [];
  const names = createNames({ storage, bus, core, onSaveFail: () => failures.push('names') });
  const prefs = createPrefs({ storage, bus, core, onSaveFail: () => failures.push('prefs') });
  const saved = () => JSON.parse(storage.getItem(CORE_KEY));
  return { fixture, names, prefs, saved, failures };
}

test('real W0 store: a rename and a voice that failed to save survive the next save of another seat (rename first)', () => {
  const { fixture, names, prefs, saved, failures } = realStore();
  fixture.failing = true;
  names.set('claude', 'Pending Claude');
  prefs.setVoice('claude', 'af_bella');
  assert.deepEqual(failures, ['names', 'prefs'], 'each failed save is reported');
  fixture.failing = false;
  names.set('architect', 'Saved Architect');
  prefs.setVoice('architect', 'bm_george');
  assert.deepEqual([names.get('claude'), prefs.get('voices').claude], ['Pending Claude', 'af_bella']);
  assert.deepEqual(saved().displayNames, { scout: 'Existing scout', claude: 'Pending Claude', architect: 'Saved Architect' });
  assert.deepEqual(saved().seatVoices, { scout: 'af_heart', claude: 'af_bella', architect: 'bm_george' });
});

test('real W0 store: the same holds when the voice is saved first after storage returns', () => {
  const { fixture, names, prefs, saved } = realStore();
  fixture.failing = true;
  names.set('claude', 'Pending Claude');
  prefs.setVoice('claude', 'af_bella');
  fixture.failing = false;
  prefs.setVoice('architect', 'bm_george');
  names.set('architect', 'Saved Architect');
  assert.deepEqual([names.get('claude'), prefs.get('voices').claude], ['Pending Claude', 'af_bella']);
  assert.deepEqual(saved().displayNames, { scout: 'Existing scout', claude: 'Pending Claude', architect: 'Saved Architect' });
  assert.deepEqual(saved().seatVoices, { scout: 'af_heart', claude: 'af_bella', architect: 'bm_george' });
  // Clearing a pending seat while storage fails, then saving another, clears it for real.
  fixture.failing = true;
  prefs.setVoice('claude', null);
  names.reset('claude');
  fixture.failing = false;
  prefs.setVoice('scout', 'bf_emma');
  names.set('scout', 'Scout again');
  assert.deepEqual(saved().seatVoices, { scout: 'bf_emma', architect: 'bm_george' });
  assert.deepEqual(saved().displayNames, { scout: 'Scout again', architect: 'Saved Architect' });
});

// ---- 2. Voice through the room's origin ------------------------------------------------------------

// 0.25 s of a quiet 440 Hz tone, 16 kHz mono PCM.
function toneWav() {
  const samples = 4000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) wav.writeInt16LE(Math.round(800 * Math.sin((2 * Math.PI * 440 * i) / 16000)), 44 + i * 2);
  return wav;
}

// A stand-in Kokoro (POST /tts) that sends no CORS headers at all. Modes: ok, stall (WAV headers
// and the first bytes, then nothing), down (503).
async function startKokoro(t) {
  const wav = toneWav();
  const kokoro = { mode: 'ok', asked: [] };
  const server = httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    kokoro.asked.push({ path: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    if (kokoro.mode === 'down') { res.writeHead(503).end(); return; }
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
    if (kokoro.mode === 'stall') { res.write(wav.subarray(0, 64)); return; }
    res.end(wav);
  });
  await once(server.listen(0, HOST), 'listening');
  const before = process.env.KOKORO_URL;
  process.env.KOKORO_URL = `http://${HOST}:${server.address().port}`;
  t.after(() => {
    if (before === undefined) delete process.env.KOKORO_URL; else process.env.KOKORO_URL = before;
    server.closeAllConnections();
    server.close();
  });
  return kokoro;
}

async function startRoom(t, name) {
  const dataDir = mkdtempSync(join(tmpdir(), `wave-settings-${name}-`));
  const at = '2026-12-05T14:00:00.000Z';
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: at, messages: [
    { id: 's1', role: 'user', at, text: 'Settings check.' },
  ] }]));
  const boardClient = { async getJson() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const server = createServer({ dataDir, boardClient });
  await once(server.listen(0, HOST), 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { server, dataDir, origin: `http://${HOST}:${server.address().port}` };
}

test('the room route forwards the chosen Kokoro voice, refuses other origins, and cuts a stalled Kokoro at its deadline', async (t) => {
  const kokoro = await startKokoro(t);
  const { origin } = await startRoom(t, 'route');
  assert.equal(SPEAK_URL, SPEAK_PATH);
  const speak = (body, headers = {}) => fetch(`${origin}${SPEAK_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'audio/wav', ...headers }, body: JSON.stringify(body),
  });

  const ok = await speak({ agent: 'architect', text: 'This is Architect.', voice: 'af_bella' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'audio/wav');
  assert.equal((await ok.arrayBuffer()).byteLength, toneWav().length);
  assert.deepEqual(kokoro.asked.at(-1), { path: '/tts', method: 'POST', body: { text: 'This is Architect.', voice: 'af_bella' } });

  // No voice, or one that is not a Kokoro id, asks for af_heart.
  for (const voice of [undefined, 'Rishi']) {
    await (await speak({ agent: 'scout', text: 'This is Scout.', voice })).arrayBuffer();
    assert.equal(kokoro.asked.at(-1).body.voice, 'af_heart');
  }

  kokoro.mode = 'stall';
  const started = Date.now();
  const stalled = await speak({ agent: 'architect', text: 'This is Architect.', voice: 'af_bella' });
  const took = Date.now() - started;
  assert.equal(stalled.status, 503);
  assert.deepEqual(await stalled.json(), { error: 'Kokoro did not answer.', fallback: true, voice: 'af_bella' });
  assert.ok(took >= KOKORO_DEADLINE_MS - 100 && took < 4000, `a stalled body is cut at ${KOKORO_DEADLINE_MS} ms, inside the page's 4 s (took ${took} ms)`);

  kokoro.mode = 'down';
  assert.equal((await speak({ agent: 'architect', text: 'x' })).status, 503);

  const asked = kokoro.asked.length;
  assert.equal((await speak({ agent: 'architect', text: 'x' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await speak({ agent: 'nobody', text: 'x' })).status, 404);
  assert.equal((await speak({ agent: 'architect', text: '' })).status, 400);
  assert.equal((await fetch(`${origin}${SPEAK_PATH}`)).status, 405);
  assert.equal(kokoro.asked.length, asked, 'nothing refused reaches Kokoro');
});

test('engine: a WAV whose body stalls after its headers is read by the browser voice inside the deadline', async () => {
  const spoken = [];
  const page = {
    Audio: class { load() {} },
    Blob,
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: { speak(line) { spoken.push(line.text); queueMicrotask(() => line.onend?.()); }, cancel() {} },
  };
  // Headers arrive at once; the body never does, and this fetch ignores the abort while reading.
  const stalling = async () => ({ ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: () => new Promise(() => {}) });
  const speak = createSpeak({ fallback: kokoroVoice(stalling, page, { answerMs: 150 }) });
  const started = Date.now();
  assert.equal(await speak.speak('Fight stopped.', { seatId: 'steward' }), true);
  const took = Date.now() - started;
  assert.deepEqual(spoken, ['Fight stopped.']);
  assert.equal(speak.spokenBy(), BROWSER_VOICE);
  assert.ok(took >= 140 && took < 1000, `handed over at the deadline (took ${took} ms)`);
  assert.equal(speak.speaking(), false);
});

// ---- Chrome: Test Voice through the room, no CORS, stalled Kokoro --------------------------------

const chrome = process.env.CHROME;

async function waitFor(readValue, what) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const value = await readValue();
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('Chrome: Test Voice speaks through the room in the seat’s Kokoro voice with no CORS, and recovers inside 4 s when Kokoro stalls', {
  skip: chrome ? false : 'set CHROME to run the settings browser checks', timeout: 120_000,
}, async (t) => {
  const kokoro = await startKokoro(t);
  const { origin, dataDir } = await startRoom(t, 'voice3');
  const profile = join(dataDir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  t.after(async () => { tab?.ws.close(); browser.kill(); await stopped; });
  await waitFor(() => existsSync(portFile), 'Chrome');
  const [port] = readFileSync(portFile, 'utf8').split('\n');
  const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
  tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 30_000);
  await tab.open();
  const errors = [];
  await tab.send('Runtime.enable');
  await tab.send('Log.enable');
  tab.ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(msg.params.entry.text);
  });
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await tab.send('Page.navigate', { url: `${origin}/#/threads/shots` });
  await waitFor(() => tab.eval("!!document.querySelector('#log .msg') && !!window.__agentRoomWave?.names"), 'the room');
  await tab.eval(`(() => {
    window.__agentRoomWave.bus.emit('settings:open');
    document.getElementById('ws-tab-voice').click();
  })()`);
  await waitFor(() => tab.eval("!!document.getElementById('ws-voice-architect')"), 'the voice rows');
  await tab.eval(`(() => {
    const input = document.getElementById('ws-voice-architect');
    input.focus(); input.value = 'af_bella'; input.dispatchEvent(new Event('input')); input.blur();
    // The browser voice, recorded instead of spoken.
    window.__spoken = [];
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
      speak(line) { window.__spoken.push(line.text); setTimeout(() => line.onend?.(), 20); }, cancel() {},
    } });
  })()`);
  const button = '#ws-panel-voice button[aria-label="Test Architect voice"]';
  // A trusted click, timed in the page from the press until the button lets go.
  const test = async () => {
    await tab.eval(`(() => {
      const button = document.querySelector('${button}');
      window.__took = null;
      button.addEventListener('pointerdown', () => {
        const started = performance.now();
        const watch = new MutationObserver(() => {
          if (button.getAttribute('aria-pressed') === 'false') { window.__took = performance.now() - started; watch.disconnect(); }
        });
        watch.observe(button, { attributes: true, attributeFilter: ['aria-pressed'] });
      }, { once: true });
    })()`);
    const { x, y } = await tab.eval(`(() => { const r = document.querySelector('${button}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    await waitFor(() => tab.eval('window.__took !== null'), 'Test to finish');
    await delay(1600); // the status line speaks at most once every 1.5 s
    return { took: await tab.eval('window.__took'), status: await tab.eval("document.querySelector('dialog.wave-settings .ws-status').textContent") };
  };

  const good = await test();
  assert.equal(good.status, 'Test line done through Kokoro af_bella.');
  assert.deepEqual(kokoro.asked.at(-1), { path: '/tts', method: 'POST', body: { text: 'This is Architect.', voice: 'af_bella' } });
  assert.deepEqual(await tab.eval('window.__spoken'), [], 'Kokoro spoke, not the browser');

  kokoro.mode = 'stall';
  const stalled = await test();
  assert.equal(stalled.status, 'Test line done through the browser voice (Kokoro did not answer).');
  assert.deepEqual(await tab.eval('window.__spoken'), ['This is Architect.']);
  assert.ok(stalled.took < 4000, `the button recovers inside the 4 s deadline (took ${Math.round(stalled.took)} ms)`);
  assert.equal(await tab.eval(`document.querySelector('${button}').getAttribute('aria-pressed')`), 'false');

  // The stand-in Kokoro sends no CORS headers and the page never needed them: no CORS errors,
  // only the room's own 503 for the stalled line.
  assert.deepEqual(errors.filter((text) => !/status of 503/.test(text)), []);
});
