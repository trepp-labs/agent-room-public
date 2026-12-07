import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME;

function wave(samples) {
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF'); data.writeUInt32LE(36 + samples * 2, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24); data.writeUInt32LE(48000, 28); data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(samples * 2, 40);
  return data;
}

async function listen(t, server) {
  server.listen(0, HOST);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://${HOST}:${server.address().port}`;
}

// Records what the page really does when Read aloud is clicked.
const PROBE = `(() => {
  window.__voice = { accept: [], started: 0, spoken: [] };
  const fetch0 = window.fetch;
  window.fetch = (url, options = {}) => {
    if (String(url).includes('/api/voice/speak')) window.__voice.accept.push(options.headers?.accept ?? null);
    return fetch0(url, options);
  };
  const start0 = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...args) {
    window.__voice.started += 1;
    return start0.apply(this, args);
  };
  speechSynthesis.speak = (utterance) => {
    window.__voice.spoken.push(utterance.text);
    setTimeout(() => utterance.onend?.(), 10);
  };
})();`;

test('clicking Read aloud in Chrome plays Kokoro audio, and falls back to browser speech when Kokoro is down or cut off', { skip: !chrome, timeout: 30000 }, async (t) => {
  let kokoro_ = 'up';
  const kokoro = await listen(t, httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { text } = JSON.parse(Buffer.concat(chunks));
    // 'cut': the first sentence plays, then Kokoro fails mid-stream after the 200.
    if (kokoro_ === 'down' || (kokoro_ === 'cut' && text !== 'The room is open.')) return res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(wave(2400));
  }));
  const dataDir = await mkdtemp(path.join(tmpdir(), 'ra-'));
  const profile = await mkdtemp(path.join(tmpdir(), 'rac-'));
  t.after(() => rm(dataDir, { force: true, recursive: true }));
  const at = '2026-12-05T22:00:00.000Z';
  await writeFile(path.join(dataDir, 'chats.json'), JSON.stringify([{
    id: 'read-aloud', agent: 'grok', project: { kind: 'new', name: 'Read aloud' }, createdAt: at,
    messages: [
      { id: 'q', role: 'user', at, text: 'Is the room open?' },
      { id: 'a', role: 'agent', agent: 'grok', at, text: 'The room is open. The house is quiet.' },
    ],
  }]));
  const base = await listen(t, createServer({
    dataDir, voiceOptions: { tempRoot: dataDir, env: { KOKORO_URL: kokoro } },
    boardClient: { async getJson() { throw new Error('Board unavailable in voice tests.'); } },
  }));
  const browser = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--use-mock-keychain', '--password-store=basic',
    '--autoplay-policy=no-user-gesture-required', '--disable-background-networking',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  await once(browser, 'spawn');
  const stopped = once(browser, 'exit');
  let tab;
  try {
    let devtools;
    for (let i = 0; i < 100 && !devtools; i++) {
      devtools = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
      if (!devtools) await delay(50);
    }
    assert.ok(devtools, 'Chrome started its DevTools listener');
    const targets = await fetch(`http://127.0.0.1:${devtools}/json/list`).then((res) => res.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
    await tab.send('Page.navigate', { url: `${base}/#/threads/read-aloud` });
    const button = `[...document.querySelectorAll('#log .msg button')].find((b) => b.classList.contains('voice-control') && b.textContent.includes('Read aloud'))`;
    for (let i = 0; i < 100 && !await tab.eval(`Boolean(${button})`); i++) await delay(50);
    assert.equal(await tab.eval(`Boolean(${button})`), true, 'the reply shows a Read aloud button');

    const settle = async (check) => {
      for (let i = 0; i < 100 && !await tab.eval(check); i++) await delay(50);
      return tab.eval('JSON.stringify(window.__voice)').then(JSON.parse);
    };
    await tab.eval(`${button}.click()`);
    const played = await settle('window.__voice.started > 0');
    assert.deepEqual(played, { accept: ['audio/wav'], started: 1, spoken: [] });

    const idle = `${button}.getAttribute('aria-pressed') !== 'true'`;
    kokoro_ = 'down';
    await settle(idle);
    await tab.eval(`${button}.click()`);
    const fallback = await settle('window.__voice.spoken.length > 0');
    assert.deepEqual(fallback.spoken, ['The room is open. The house is quiet.']);
    assert.equal(fallback.started, 1, 'no audio played on the fallback');

    kokoro_ = 'cut';
    await settle(idle);
    await tab.eval(`${button}.click()`);
    const cut = await settle('window.__voice.spoken.length > 1');
    assert.deepEqual(cut.spoken, ['The room is open. The house is quiet.', 'The room is open. The house is quiet.']);
    assert.equal(cut.started, 1, 'a cut-off WAV is not played half-way');
    assert.equal(await tab.eval("document.getElementById('voice-status')?.textContent ?? 'missing'"), '');
  } finally {
    tab?.ws.close();
    browser.kill();
    await stopped;
    await rm(profile, { recursive: true, force: true });
  }
});
