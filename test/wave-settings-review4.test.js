// Regressions for external review v4 of the settings lane (PR #258):
//   1. tab A's rename and voice fail to save, tab B saves other seats, tab A hears it, then tab A
//      saves an unrelated setting (Click sounds): core's flush keeps tab B's seats and tab A's
//      pending ones (checklist 14). Once on the real W0 store, once in two real Chrome tabs;
//      After the flush, tab A's live voice lookup (what Test Voice sends) matches storage (v5);
//   2. the room's speak route asks Kokoro only for a voice it has, answers an oversized request
//      with a clean 413, and falls back when KOKORO_URL names a port that cannot exist.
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
import { SPEAK_PATH } from '../src/api/extra/wave-settings-voice.js';
import { createServer, HOST } from '../src/server.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createSettings } from '../src/ui/wave/core/settings.js';
import { CORE_PREFS, createPrefs, validPref } from '../src/ui/wave/settings/index.js';
import { CORE_NAMES, createNames, isNameMap } from '../src/ui/wave/settings/names.js';
import { createSpeak, isKokoroVoice, kokoroVoiceFor } from '../src/ui/wave/settings/speak.js';

const CORE_KEY = 'agentRoom.settings.v1';
const chrome = process.env.CHROME;
const skip = chrome ? false : 'set CHROME to run the settings browser checks';

async function waitFor(readValue, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await readValue();
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// ---- 1a. The flush, on the real W0 store ---------------------------------------------------------

// Core's registry of lane keys lives for the module, so each key is defined with one check (the
// same references wave-settings-review3.test.js uses would be needed if both ran in one process;
// node --test runs each file in its own).
const voicesCheck = (value) => validPref('voices', value);
const NONE = Object.freeze({});

// Two tabs of the real core settings over one storage, each with the settings lane on top.
// `fresh` starts with no saved core record at all, as a new browser profile does.
function twoTabs({ fresh = false } = {}) {
  const record = new Map(fresh ? [] : [[CORE_KEY, JSON.stringify({ displayNames: { scout: 'Scout' }, seatVoices: { scout: 'af_heart' } })]]);
  const fixture = { failing: false };
  const storage = {
    getItem: (key) => record.get(key) ?? null,
    setItem: (key, value) => { if (fixture.failing) throw new Error('fixture: write failed'); record.set(key, value); },
  };
  const tab = () => {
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
    // What the room does when another tab writes: core first, then the lane's own listener.
    const hear = () => {
      page.dispatchEvent(Object.assign(new Event('storage'), { storageArea: storage, key: CORE_KEY }));
      names.reload();
    };
    return { core, names, prefs, failures, hear };
  };
  const saved = () => {
    const { displayNames, seatVoices, sound } = JSON.parse(storage.getItem(CORE_KEY));
    return { displayNames, seatVoices, sound };
  };
  return { fixture, a: tab(), b: tab(), saved };
}

test('real W0 store: a stale tab saving an unrelated setting keeps the other tab’s seats and its own pending ones', async () => {
  const { fixture, a, b, saved } = twoTabs();
  // 1. Tab A's rename and voice fail to save.
  fixture.failing = true;
  a.names.set('claude', 'Pending Claude');
  a.prefs.setVoice('claude', 'af_bella');
  assert.deepEqual(a.failures, ['names', 'prefs']);
  fixture.failing = false;
  // 2. Tab B saves other seats.
  b.names.set('architect', 'Saved Architect');
  b.prefs.setVoice('architect', 'bm_george');
  // 3. Tab A hears it, and shows tab B's seats with its own pending ones on top.
  a.hear();
  assert.equal(a.names.get('architect'), 'Saved Architect');
  assert.equal(a.names.get('claude'), 'Pending Claude');
  assert.deepEqual(a.prefs.get('voices'), { scout: 'af_heart', architect: 'bm_george', claude: 'af_bella' });
  // 4. Tab A changes Click sounds: core flushes everything it holds unsaved.
  a.core.set('sound', true);
  assert.deepEqual(saved(), {
    displayNames: { scout: 'Scout', architect: 'Saved Architect', claude: 'Pending Claude' },
    seatVoices: { scout: 'af_heart', architect: 'bm_george', claude: 'af_bella' },
    sound: true,
  });
  // Tab A's live lookups match what was written, now that nothing is pending.
  assert.deepEqual({ ...a.prefs.get('voices') }, { scout: 'af_heart', architect: 'bm_george', claude: 'af_bella' });
  assert.deepEqual({ ...a.core.get(CORE_NAMES) }, { scout: 'Scout', architect: 'Saved Architect', claude: 'Pending Claude' });
  assert.equal(a.names.get('architect'), 'Saved Architect');
  // And Test Voice for tab B's seat asks for tab B's voice.
  const sent = [];
  const speak = createSpeak({
    voiceFor: (seatId) => a.prefs.get('voices')[seatId],
    fallback: { name: 'fixture', async speak(text, { voice }) { sent.push(kokoroVoiceFor(voice)); } },
  });
  await speak.speak('This is Architect.', { seatId: 'architect' });
  await speak.speak('This is Claude.', { seatId: 'claude' });
  assert.deepEqual(sent, ['bm_george', 'af_bella']);

  // The flush carried tab A's seats, so they are no longer pending: tab B's later edits to them
  // stand when tab A saves something unrelated again.
  b.names.set('claude', 'Claude from B');
  b.prefs.setVoice('claude', 'bf_emma');
  b.prefs.setVoice('architect', null);
  a.hear();
  a.core.set('sound', false);
  assert.deepEqual(saved(), {
    displayNames: { scout: 'Scout', architect: 'Saved Architect', claude: 'Claude from B' },
    seatVoices: { scout: 'af_heart', claude: 'bf_emma' },
    sound: false,
  });
});

test('real W0 store: the same sequence from a new profile with no saved record keeps every seat', () => {
  const { fixture, a, b, saved } = twoTabs({ fresh: true });
  fixture.failing = true;
  a.names.set('claude', 'Pending Claude');
  a.prefs.setVoice('claude', 'af_bella');
  fixture.failing = false;
  b.names.set('architect', 'Saved Architect');
  b.prefs.setVoice('architect', 'bm_george');
  a.hear();
  assert.equal(a.names.get('claude'), 'Pending Claude', 'core’s own copy of the failed write does not count as saved');
  assert.deepEqual(a.prefs.get('voices'), { architect: 'bm_george', claude: 'af_bella' });
  a.core.set('sound', true);
  assert.deepEqual(saved(), {
    displayNames: { architect: 'Saved Architect', claude: 'Pending Claude' },
    seatVoices: { architect: 'bm_george', claude: 'af_bella' },
    sound: true,
  });
  assert.deepEqual({ ...a.prefs.get('voices') }, { architect: 'bm_george', claude: 'af_bella' });
});

test('real W0 store: a flush that happens before the stale tab hears the other tab still writes the newest seats', () => {
  const { fixture, a, b, saved } = twoTabs();
  fixture.failing = true;
  a.names.set('claude', 'Pending Claude');
  a.prefs.setVoice('claude', 'af_bella');
  fixture.failing = false;
  b.names.set('architect', 'Saved Architect');
  b.prefs.setVoice('architect', 'bm_george');
  // No storage event yet: core's copy in tab A is as stale as it gets.
  a.core.set('sound', true);
  assert.deepEqual(saved().displayNames, { scout: 'Scout', architect: 'Saved Architect', claude: 'Pending Claude' });
  assert.deepEqual(saved().seatVoices, { scout: 'af_heart', architect: 'bm_george', claude: 'af_bella' });
});

// ---- 1b. The flush, in two real Chrome tabs ------------------------------------------------------

// A DevTools tab that also hands protocol events to a handler.
class EventTab extends Tab {
  async open() {
    await super.open();
    const replies = this.ws.onmessage;
    this.handlers = new Map();
    this.ws.onmessage = (message) => {
      const msg = JSON.parse(message.data);
      if (msg.method) this.handlers.get(msg.method)?.(msg.params);
      else replies(message);
    };
  }
  on(method, fn) { this.handlers.set(method, fn); }
}

async function startBrowserRoom(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'wave-settings-flush-'));
  const at = '2026-12-05T14:00:00.000Z';
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: at, messages: [
    { id: 's1', role: 'user', at, text: 'Settings check.' },
    { id: 's2', role: 'agent', agent: 'claude', at, text: 'Here.' },
  ] }]));
  const boardClient = { async getJson() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const server = createServer({ dataDir, boardClient });
  await once(server.listen(0, HOST), 'listening');
  const profile = join(dataDir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const tabs = [];
  t.after(async () => {
    for (const tab of tabs) tab.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
    rmSync(dataDir, { recursive: true, force: true });
  });
  await waitFor(() => existsSync(portFile), 'Chrome');
  const [port] = readFileSync(portFile, 'utf8').split('\n');
  const origin = `http://${HOST}:${server.address().port}`;
  const errors = [];
  async function openTab() {
    const target = tabs.length
      ? await fetch(`http://${HOST}:${port}/json/new?about:blank`, { method: 'PUT' }).then((response) => response.json())
      : (await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json())).find(({ type }) => type === 'page');
    // A target made a moment ago can miss its first command; connect again until it answers.
    let tab;
    for (let attempt = 1; ; attempt += 1) {
      tab = new EventTab(target.webSocketDebuggerUrl, 5000);
      await tab.open();
      try {
        await tab.send('Runtime.enable');
        tab.timeout = 30000;
        break;
      } catch (error) {
        tab.ws.close();
        if (attempt === 4) throw error;
        await delay(250);
      }
    }
    tabs.push(tab);
    tab.on('Runtime.exceptionThrown', (params) => errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text));
    await tab.send('Page.enable');
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await tab.send('Page.navigate', { url: `${origin}/#/threads/shots` });
    await waitFor(() => tab.eval("!!document.querySelector('#log .msg') && !!document.getElementById('wave-settings-open') && !!window.__agentRoomWave?.names"), 'the room');
    return tab;
  }
  return { openTab, errors };
}

// A stand-in Kokoro (POST /tts) that records the voice asked for and answers 503.
async function startKokoro(t) {
  const kokoro = { asked: [] };
  const server = httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    kokoro.asked.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(503).end();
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

async function openSection(tab, section, rowId) {
  await tab.eval(`(() => {
    if (!document.querySelector('dialog.wave-settings')?.open) window.__agentRoomWave.bus.emit('settings:open');
    document.getElementById('ws-tab-${section}').click();
  })()`);
  await waitFor(() => tab.eval(`!!document.getElementById('${rowId}')`), `the ${section} rows`);
}
const type = (tab, id, value) => tab.eval(`(() => {
  const input = document.getElementById('${id}');
  input.focus(); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input'));
  input.blur();
})()`);
const saved = (tab) => tab.eval(`JSON.parse(localStorage.getItem('${CORE_KEY}'))`);

test('Chrome: tab A’s failed rename and voice, tab B’s saved seats, then Click sounds in tab A keeps all of them, and Test Voice uses them', { skip, timeout: 120_000 }, async (t) => {
  const kokoro = await startKokoro(t);
  const { openTab, errors } = await startBrowserRoom(t);
  const a = await openTab();
  const b = await openTab();
  // Tab A's storage refuses writes while __fail is set, as a full or blocked store does.
  await a.eval(`(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (window.__fail) throw new DOMException('fixture: storage full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
    window.__fail = true;
  })()`);

  // 1. Tab A's rename and voice fail to save.
  await openSection(a, 'names', 'ws-name-claude');
  await type(a, 'ws-name-claude', 'Pending Claude');
  await openSection(a, 'voice', 'ws-voice-claude');
  await type(a, 'ws-voice-claude', 'af_bella');
  assert.equal((await saved(a))?.displayNames?.claude, undefined, 'tab A’s rename did not reach storage');
  await a.eval('window.__fail = false');

  // 2. Tab B saves other seats.
  await openSection(b, 'names', 'ws-name-architect');
  await type(b, 'ws-name-architect', 'Saved Architect');
  await openSection(b, 'voice', 'ws-voice-architect');
  await type(b, 'ws-voice-architect', 'bm_george');

  // 3. Tab A hears it: it shows tab B's seats, and still its own pending ones.
  await waitFor(() => a.eval("window.__agentRoomWave.names.get('architect') === 'Saved Architect'"), 'tab A to hear tab B');
  await waitFor(() => a.eval("document.getElementById('ws-voice-architect').value === 'bm_george'"), 'tab A’s voice row to show tab B’s voice');
  assert.equal(await a.eval("window.__agentRoomWave.names.get('claude')"), 'Pending Claude');
  assert.equal(await a.eval("document.getElementById('ws-voice-claude').value"), 'af_bella');

  // 4. Tab A changes Click sounds (the control's own change handler; it may be disabled when the
  //    crossing lane is not installed, which does not change what it saves).
  await openSection(a, 'motion', 'ws-sound');
  const sound = await a.eval(`(() => {
    const input = document.getElementById('ws-sound');
    input.checked = !input.checked;
    input.dispatchEvent(new Event('change'));
    return input.checked;
  })()`);
  const store = await saved(a);
  assert.equal(store.sound, sound);
  assert.deepEqual(
    [store.displayNames.architect, store.displayNames.claude, store.seatVoices.architect, store.seatVoices.claude],
    ['Saved Architect', 'Pending Claude', 'bm_george', 'af_bella'],
  );
  // And tab B hears tab A's seats now that they are saved.
  await waitFor(() => b.eval("window.__agentRoomWave.names.get('claude') === 'Pending Claude'"), 'tab B to hear tab A');

  // 5. Test Voice in tab A, after the flush, asks Kokoro for each seat's saved voice: tab B's
  //    bm_george for architect, tab A's af_bella for claude. The stand-in Kokoro answers 503, so the
  //    (recorded) browser voice reads the line.
  assert.deepEqual(await a.eval("({ ...window.__agentRoomWave.settings.get('seatVoices') })"), { architect: 'bm_george', claude: 'af_bella' });
  await openSection(a, 'voice', 'ws-voice-architect');
  await a.eval(`(() => {
    window.__spoken = [];
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
      speak(line) { window.__spoken.push(line.text); setTimeout(() => line.onend?.(), 20); }, cancel() {},
    } });
  })()`);
  for (const [seat, voice] of [['Saved Architect', 'bm_george'], ['Pending Claude', 'af_bella']]) {
    const button = `#ws-panel-voice button[aria-label="Test ${seat} voice"]`;
    const asked = kokoro.asked.length;
    const { x, y } = await waitFor(() => a.eval(`(() => {
      const r = document.querySelector('${button}')?.getBoundingClientRect();
      return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`), `the Test button for ${seat}`);
    for (const kind of ['mousePressed', 'mouseReleased']) await a.send('Input.dispatchMouseEvent', { type: kind, x, y, button: 'left', clickCount: 1 });
    await waitFor(() => kokoro.asked.length > asked, `Test Voice for ${seat} to reach Kokoro`);
    assert.equal(kokoro.asked.at(-1).voice, voice, `Test Voice for ${seat}`);
    await waitFor(() => a.eval(`document.querySelector('${button}').getAttribute('aria-pressed') === 'false'`), `Test for ${seat} to finish`);
  }
  assert.deepEqual(errors, []);
});

// ---- 2. The speak route's edges ------------------------------------------------------------------

test('the speak route asks Kokoro only for a voice it has, answers 413 to an oversized request, and falls back on a port that cannot exist', async (t) => {
  const asked = [];
  const kokoro = httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    asked.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(503).end();
  });
  await once(kokoro.listen(0, HOST), 'listening');
  const dataDir = mkdtempSync(join(tmpdir(), 'wave-settings-route-'));
  const boardClient = { async getJson() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const room = createServer({ dataDir, boardClient });
  await once(room.listen(0, HOST), 'listening');
  const before = process.env.KOKORO_URL;
  t.after(() => {
    if (before === undefined) delete process.env.KOKORO_URL; else process.env.KOKORO_URL = before;
    for (const server of [room, kokoro]) { server.closeAllConnections(); server.close(); }
    rmSync(dataDir, { recursive: true, force: true });
  });
  process.env.KOKORO_URL = `http://${HOST}:${kokoro.address().port}`;
  const speak = async (body) => {
    const response = await fetch(`http://${HOST}:${room.address().port}${SPEAK_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  // An id of Kokoro's shape that Kokoro does not have is not forwarded: af_heart is.
  assert.equal(isKokoroVoice('af_reviewfixture'), false);
  assert.equal(kokoroVoiceFor('af_reviewfixture'), 'af_heart');
  assert.equal((await speak({ text: 'A fixture sentence.', voice: 'af_reviewfixture' })).body.voice, 'af_heart');
  assert.equal((await speak({ text: 'A fixture sentence.', voice: 'af_bella' })).body.voice, 'af_bella');
  assert.deepEqual(asked.map(({ voice }) => voice), ['af_heart', 'af_bella']);

  // Past 8 KiB: a clean 413 answer, not a reset connection, and nothing reaches Kokoro.
  assert.deepEqual(await speak({ text: 'x', extra: 'x'.repeat(8300) }), { status: 413, body: { error: 'Speech request too large.' } });
  assert.equal(asked.length, 2);

  process.env.KOKORO_URL = 'http://localhost:65536';
  assert.deepEqual(await speak({ text: 'A fixture sentence.' }), { status: 503, body: { error: 'Kokoro is not configured on a loopback address.', fallback: true } });
});
