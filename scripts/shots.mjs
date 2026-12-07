// Before/after screenshots of the room with headless Chrome. No new dependency: Chrome over the DevTools socket.
// node scripts/shots.mjs --out shots [--views thread,brief,tableau] [--phases morning,afternoon,last-light,night]
//   [--ground black|gunmetal|glass] [--flood] [--crop .tableau-window] [--width 1280 --height 900]
// Starts the room on 127.0.0.1 with a temp DATA_DIR on a free port, and stops it and Chrome by exact PID.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST } from '../src/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VIEWS = ['thread', 'brief', 'tableau'];
export const PHASES = { morning: 9, afternoon: 14, 'last-light': 17.5, night: 22 };
const GROUNDS = ['black', 'gunmetal', 'glass'];

export function parseArgs(argv) {
  const opts = { out: 'shots', views: [...VIEWS], phases: Object.keys(PHASES), ground: null, flood: false, crop: null, width: 1280, height: 900 };
  const list = (value, allowed, name) => {
    const items = String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const item of items) if (!allowed.includes(item)) throw new Error(`unknown ${name} ${item}`);
    if (!items.length) throw new Error(`--${name}s needs a value`);
    return items;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[++i]; };
    if (flag === '--out') opts.out = next();
    else if (flag === '--views') opts.views = list(next(), VIEWS, 'view');
    else if (flag === '--phases') opts.phases = list(next(), Object.keys(PHASES), 'phase');
    else if (flag === '--ground') opts.ground = list(next(), GROUNDS, 'ground')[0];
    else if (flag === '--flood') opts.flood = true;
    else if (flag === '--crop') opts.crop = next();
    else if (flag === '--width' || flag === '--height') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 200 || n > 4000) throw new Error(`bad ${flag}`);
      opts[flag.slice(2)] = n;
    } else throw new Error(`unknown flag ${flag}`);
  }
  return opts;
}

export const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().once('error', reject);
  probe.listen(0, HOST, () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function seed(dir) {
  const at = '2026-12-04T17:00:00.000Z';
  const messages = [
    { id: 's1', role: 'user', at, text: 'Can you open up the conversation view?' },
    { id: 's2', role: 'agent', agent: 'claude', at, text: 'Yes. More room between messages, a readable measure, and a quiet header.' },
  ];
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: at, messages }]));
}

// Pin the page clock to a Pacific hour (December, UTC-8) and the tableau seed, before any app script runs.
function preload(hour, flood) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
    ${flood ? `setInterval(() => { const f = document.getElementById('house-flood'); if (f && f.hidden) { f.hidden = false; f.textContent = 'Flash flood.'; } }, 100);` : ''}
  })();`;
}

export const SEND_TIMEOUT_MS = 15000;

export class Tab {
  constructor(ws, timeout = SEND_TIMEOUT_MS) {
    this.id = 0;
    this.waiting = new Map();
    this.timeout = timeout;
    this.ws = typeof ws === 'string' ? new WebSocket(ws) : ws;
  }
  failWaiting(error) {
    const pending = [...this.waiting.values()];
    this.waiting.clear();
    for (const wait of pending) wait.reject(error);
  }
  async open() {
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      const wait = this.waiting.get(msg.id);
      if (!wait) return;
      this.waiting.delete(msg.id);
      msg.error ? wait.reject(new Error(msg.error.message)) : wait.resolve(msg.result);
    };
    this.ws.onerror = () => this.failWaiting(new Error('DevTools socket error'));
    this.ws.onclose = () => this.failWaiting(new Error('DevTools socket closed'));
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.waiting.get(id)?.reject(new Error(`timed out waiting for ${method}`)), this.timeout);
      const finish = (fn, value) => { clearTimeout(timer); this.waiting.delete(id); fn(value); };
      this.waiting.set(id, { resolve: (value) => finish(resolve, value), reject: (error) => finish(reject, error) });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (error) { this.waiting.get(id)?.reject(error); }
    });
  }
  async eval(expression) {
    const { result } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return result.value;
  }
}

const ROUTES = { thread: '/#/threads/shots', brief: '/?entry=room#/', tableau: '/#/' };
const READY = {
  thread: "!!document.querySelector('#log .msg')",
  brief: "!!document.querySelector('morning-brief')",
  tableau: "document.documentElement.classList.contains('tableau-open')",
};

function wait(ms) {
  let id;
  const promise = new Promise((resolve) => { id = setTimeout(resolve, ms); });
  promise.clear = () => clearTimeout(id);
  return promise;
}

function whenSpawned(child) {
  return new Promise((resolve, reject) => {
    const fail = (err) => { child.off('spawn', ok); reject(err); };
    const ok = () => { child.off('error', fail); child.on('error', () => {}); resolve(); };
    child.once('error', fail);
    child.once('spawn', ok);
  });
}

async function stopChild(child) {
  if (!child || child.pid == null || child.exitCode != null || child.signalCode != null) return;
  const ended = new Promise((resolve) => child.once('exit', resolve));
  try { process.kill(child.pid); } catch (err) { if (err.code !== 'ESRCH') { /* keep cleaning */ } }
  if (child.exitCode != null || child.signalCode != null) return;
  const timeout = wait(2000);
  const gone = await Promise.race([ended.then(() => true), timeout.then(() => false)]);
  timeout.clear();
  if (!gone) {
    try { process.kill(child.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') { /* keep cleaning */ } }
    const last = wait(1000);
    await Promise.race([ended, last]);
    last.clear();
  }
}

function rmDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep cleaning */ }
}

export async function captureCrop(tab, opts) {
  const box = await tab.eval(`(() => {
    const element = document.querySelector(${JSON.stringify(opts.crop)});
    if (!element) return null;
    let rect = element.getBoundingClientRect();
    if (rect.left < 0 || rect.top < 0 || rect.right > window.innerWidth || rect.bottom > window.innerHeight) {
      element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      rect = element.getBoundingClientRect();
    }
    return {
      left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
      scrollX: window.scrollX, scrollY: window.scrollY,
    };
  })()`);
  if (!box) return null;
  const pad = 80;
  const left = Math.max(0, Math.floor(box.left - pad));
  const top = Math.max(0, Math.floor(box.top - pad));
  const width = Math.min(opts.width, Math.ceil(box.right + pad)) - left;
  const height = Math.min(opts.height, Math.ceil(box.bottom + pad)) - top;
  if (width <= 0 || height <= 0) return null;
  // CDP takes page coordinates. Clamp in viewport coordinates before translating.
  const clip = { x: left + box.scrollX, y: top + box.scrollY, width, height, scale: 1 };
  return tab.send('Page.captureScreenshot', { format: 'png', clip });
}

export async function run(opts, chrome = process.env.CHROME || 'google-chrome') {
  let data, profile, room, browser;
  try {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'room-shots-'));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'room-chrome-'));
    seed(data);
    fs.mkdirSync(opts.out, { recursive: true });
    const port = opts.port ?? await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--use-mock-keychain', '--password-store=basic', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    const started = await Promise.allSettled([whenSpawned(room), whenSpawned(browser)]);
    const failed = started.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    const written = [];
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(base + '/').then((r) => r.ok), 15000, 'Agent Room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const targets = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(targets.webSocketDebuggerUrl, opts.sendTimeout);
    await tab.open();
    await tab.send('Page.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: opts.width, height: opts.height, deviceScaleFactor: 1, mobile: false });
    for (const phase of opts.phases) {
      const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(PHASES[phase], opts.flood) });
      for (const view of opts.views) {
        await tab.send('Page.navigate', { url: 'about:blank' });
        await tab.send('Page.navigate', { url: base + ROUTES[view] });
        await waitFor(() => tab.eval(READY[view]), 15000, view);
        if (opts.ground && view === 'thread') await tab.eval(`document.getElementById('view-thread').setAttribute('data-comm-ground', '${opts.ground}')`);
        await new Promise((r) => setTimeout(r, 1500));
        const name = [view, phase, opts.ground && view === 'thread' ? opts.ground : null, opts.flood ? 'flood' : null].filter(Boolean).join('-');
        const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(opts.out, `${name}.png`), Buffer.from(shot.data, 'base64'));
        written.push(`${name}.png`);
        if (opts.crop) {
          const crop = await captureCrop(tab, opts);
          if (crop) {
            fs.writeFileSync(path.join(opts.out, `${name}-crop.png`), Buffer.from(crop.data, 'base64'));
            written.push(`${name}-crop.png`);
          }
        }
      }
      await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    }
    tab.ws.close();
    return written;
  } finally {
    await Promise.all([stopChild(room), stopChild(browser)]);
    rmDir(data);
    rmDir(profile);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  run(opts).then((files) => {
    for (const file of files) console.log(path.join(opts.out, file));
  }, (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
