import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

const root = path.join(import.meta.dirname, '..');
const { parseArgs, PHASES, VIEWS, captureCrop, freePort, run, Tab } = await import(path.join(root, 'scripts', 'shots.mjs'));

test('the shot script shoots every view and phase by default', () => {
  const opts = parseArgs([]);
  assert.deepEqual(opts.views, VIEWS);
  assert.deepEqual(opts.phases, ['morning', 'afternoon', 'last-light', 'night']);
  assert.deepEqual(Object.keys(PHASES), opts.phases);
  assert.equal(opts.out, 'shots');
});

test('the shot script reads its flags and refuses unknown ones', () => {
  const opts = parseArgs(['--out', 'x', '--views', 'tableau', '--phases', 'morning,night', '--ground', 'gunmetal', '--flood', '--crop', '.tableau-window']);
  assert.deepEqual(opts, { out: 'x', views: ['tableau'], phases: ['morning', 'night'], ground: 'gunmetal', flood: true, crop: '.tableau-window', width: 1280, height: 900 });
  assert.throws(() => parseArgs(['--views', 'porch']), /unknown view porch/);
  assert.throws(() => parseArgs(['--phases', 'noon']), /unknown phase noon/);
  assert.throws(() => parseArgs(['--ground', 'red']), /unknown ground red/);
  assert.throws(() => parseArgs(['--out']), /needs a value/);
  assert.throws(() => parseArgs(['--wat']), /unknown flag/);
});

function listening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => { sock.end(); resolve(true); });
    sock.on('error', () => resolve(false));
  });
}

function tempShotDirs() {
  return new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('room-shots-') || name.startsWith('room-chrome-')));
}

function childPids() {
  const kids = [];
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (Number.isInteger(pid) && ppid === process.pid) kids.push(pid);
  }
  return kids;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { if (err.code === 'ESRCH') return false; throw err; }
}

test('a missing Chrome rejects without leaking the room server or temp dirs', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-out-'));
  const opts = { ...parseArgs([]), views: ['tableau'], phases: ['night'], out, port: await freePort() };
  const beforeDirs = tempShotDirs();
  const beforeKids = new Set(childPids());
  try {
    await assert.rejects(() => run(opts, '/nonexistent/chrome'), (err) => err.code === 'ENOENT');
    assert.equal(await listening(opts.port), false);
    const leftoverKids = childPids().filter((pid) => !beforeKids.has(pid) && alive(pid));
    assert.deepEqual(leftoverKids, []);
    const leftoverDirs = [...tempShotDirs()].filter((name) => !beforeDirs.has(name));
    assert.deepEqual(leftoverDirs, []);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('Tab.send times out, clears the pending entry, and rejects when the socket drops', async () => {
  const silent = { send() {} };
  const tab = new Tab(silent, 20);
  await assert.rejects(() => tab.send('Page.navigate', { url: 'about:blank' }), /timed out waiting for Page.navigate/);
  assert.equal(tab.waiting.size, 0);

  const live = { send() {}, onopen: null, onmessage: null, onerror: null, onclose: null };
  const open = new Tab(live, 5000);
  const opening = open.open();
  live.onopen();
  await opening;
  const pending = open.send('Page.enable');
  live.onclose();
  await assert.rejects(() => pending, /DevTools socket closed/);
  assert.equal(open.waiting.size, 0);
});

test('a crop below the fold scrolls into view and stays within the viewport', { timeout: 1000 }, async () => {
  const opts = parseArgs(['--crop', '#hearth-paper']);
  const window = { scrollX: 0, scrollY: 0, innerWidth: opts.width, innerHeight: opts.height };
  const target = {
    scrollIntoView() { window.scrollY = 800; },
    getBoundingClientRect() {
      const top = 1000 - window.scrollY;
      return { x: 30, y: top, left: 30, top, right: 330, bottom: top + 100, width: 300, height: 100 };
    },
  };
  let clip;
  const socket = {
    send(message) {
      const { id, method, params } = JSON.parse(message);
      const reply = (result) => this.onmessage({ data: JSON.stringify({ id, result }) });
      if (method === 'Runtime.evaluate') {
        const document = { querySelector: (selector) => selector === '#hearth-paper' ? target : null };
        const value = runInNewContext(params.expression, { document, window });
        reply({ result: { value } });
      } else if (method === 'Page.captureScreenshot') {
        clip = params.clip;
        // Simulate Chrome giving no reply for a clip outside its visible viewport.
        if (clip.width > 0 && clip.height > 0 &&
            clip.x >= window.scrollX && clip.x + clip.width <= window.scrollX + opts.width &&
            clip.y >= window.scrollY && clip.y + clip.height <= window.scrollY + opts.height) {
          reply({ data: 'crop' });
        }
      }
    },
  };
  const tab = new Tab(socket, 100);
  const opening = tab.open();
  socket.onopen();
  await opening;

  assert.deepEqual(await captureCrop(tab, opts), { data: 'crop' });
  assert.deepEqual(clip, { x: 0, y: 920, width: 410, height: 260, scale: 1 });
});
