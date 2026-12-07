// Contact sheets for the seat figure kit (src/ui/wave/figures/): every seat, plus an unknown seat,
// in every pose and every portrait size, on the dark cockpit and on the warm study floor, at 1x and 2x.
// Serves the kit and a generated page from 127.0.0.1 in this process, drives headless Chrome over the
// DevTools socket, and stops Chrome by its exact PID.
//
//   node scripts/figures-sheet.mjs [--out docs/screenshots/w1-figures] [--chrome <path>]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST } from '../src/server.js';
import { Tab } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KIT = path.join(ROOT, 'src/ui/wave/figures');
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

// The sheet page. Names are HTML; the art comes from the kit's own exports.
const PAGE = `<!doctype html><html lang="en" data-motion="reduced"><head><meta charset="utf-8">
<title>Seat figures</title><link rel="stylesheet" href="/kit/index.css"><style>
body { margin: 0; padding: 28px 32px; font: 13px/1.4 ui-sans-serif, system-ui, sans-serif; color: #f4f1ea; }
body.dark { background: #0b0c0f; }
body.study { background: radial-gradient(120% 80% at 0% 0%, rgb(255 190 120 / .16), transparent 55%), linear-gradient(180deg, #2f333a, #23262c 40%, #16181c); }
h1 { font-size: 15px; font-weight: 600; margin: 0 0 4px; } p { margin: 0 0 18px; color: #c8c6d0; }
.grid { display: grid; grid-template-columns: 112px repeat(7, 84px) 1fr; gap: 6px 10px; align-items: end; }
.head { color: #c8c6d0; font-size: 11px; align-self: end; padding-bottom: 6px; }
.name { align-self: center; font-weight: 600; }
.name small { display: block; font-weight: 400; color: #c8c6d0; }
.cell { display: flex; justify-content: center; }
.minis { display: flex; gap: 12px; align-items: center; padding-left: 8px; align-self: center; }
.hero { display: flex; gap: 18px; margin-top: 24px; align-items: end; }
</style></head><body><main></main><script type="module">
import { figure, portrait, seats, POSE_NAMES, PORTRAIT_SIZES } from '/kit/index.js';
const q = new URLSearchParams(location.search);
document.body.className = q.get('bg');
if (q.get('house')) document.documentElement.dataset.house = q.get('house');
const main = document.querySelector('main');
const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
main.append(h('h1', '', 'Seat figures: seven poses and five portrait sizes'), h('p', '', (q.get('bg') === 'dark' ? 'Dark cockpit #0b0c0f' : 'Study, gunmetal charcoal with the lamp on the left') + (q.get('house') ? ', house hour: ' + q.get('house') : '') + '. Portraits at 16, 20, 24, 32 and 48 px.'));
const grid = h('div', 'grid');
grid.append(h('span', 'head', 'Seat'), ...POSE_NAMES.map((p) => h('span', 'head', p)), h('span', 'head', 'Portraits'));
const rows = [...seats, { id: 'field-agent', name: 'Unknown seat', color: '' }];
for (const seat of rows) {
  const name = h('span', 'name', seat.name); name.append(h('small', '', seat.id));
  grid.append(name);
  for (const pose of POSE_NAMES) { const c = h('span', 'cell'); c.append(figure(seat.id, { pose, size: 168 })); grid.append(c); }
  const minis = h('span', 'minis');
  for (const size of PORTRAIT_SIZES) minis.append(portrait(seat.id, { size }));
  grid.append(minis);
}
main.append(grid);
const hero = h('div', 'hero');
for (const [id, pose] of [['grok', 'seated-circle'], ['claude', 'standing'], ['eggbot', 'pointing'], ['gpt', 'working-at-desk']]) hero.append(figure(id, { pose, size: 220 }));
main.append(hero);
main.append(h('p', '', 'Active presence (motion frozen for the sheet, so this is the static colour reduced motion keeps):'));
const active = h('div', 'hero');
for (const seat of seats) active.append(figure(seat.id, { pose: 'standing', size: 168, active: true, label: true }));
main.append(active);
document.documentElement.dataset.ready = '1';
</script></body></html>`;

const TYPES = { '.js': 'text/javascript', '.css': 'text/css' };
function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(PAGE);
    }
    const m = /^\/kit\/([a-z0-9][a-z0-9.-]*\.(js|css))$/.exec(url.pathname);
    const file = m && path.join(KIT, m[1]);
    if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] });
    return res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve(server)));
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const SHEETS = [
  { name: 'sheet-dark', bg: 'dark', scales: [1, 2] },
  { name: 'sheet-study', bg: 'study', house: 'afternoon', scales: [1, 2] },
  { name: 'sheet-study-evening', bg: 'study', house: 'evening', scales: [1, 2] },
  { name: 'sheet-study-night', bg: 'study', house: 'night', scales: [1, 2] },
];

async function main() {
  const out = path.resolve(ROOT, arg('out', 'docs/screenshots/w1-figures'));
  const chrome = arg('chrome', process.env.CHROME || (fs.existsSync(MAC_CHROME) ? MAC_CHROME : 'google-chrome'));
  fs.mkdirSync(out, { recursive: true });
  const server = await serve();
  const { port } = server.address();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'figures-chrome-'));
  let browser;
  try {
    // The keychain flags keep headless Chrome from prompting for the macOS keychain.
    browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--use-mock-keychain',
      '--password-store=basic', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    // A missing Chrome surfaces here as an error, inside the cleanup below.
    await new Promise((resolve, reject) => { browser.once('spawn', resolve); browser.once('error', reject); });
    console.log(`chrome pid ${browser.pid}, sheet server 127.0.0.1:${port}`);
    const devtools = await waitFor(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'), 15000, 'Chrome');
    const list = await waitFor(async () => (await fetch(`http://127.0.0.1:${devtools[0]}/json/list`)).json(), 5000, 'tab list');
    const tab = new Tab(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    for (const sheet of SHEETS) {
      for (const scale of sheet.scales) {
        await tab.send('Emulation.setDeviceMetricsOverride', { width: 1240, height: 900, deviceScaleFactor: scale, mobile: false });
        const query = new URLSearchParams({ bg: sheet.bg, ...(sheet.house ? { house: sheet.house } : {}) });
        await tab.send('Page.navigate', { url: `http://127.0.0.1:${port}/?${query}` });
        await waitFor(() => tab.eval("document.documentElement.dataset.ready === '1'"), 10000, 'sheet');
        const height = await tab.eval('Math.ceil(document.documentElement.scrollHeight)');
        const { data } = await tab.send('Page.captureScreenshot', {
          format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1240, height, scale: 1 },
        });
        const file = path.join(out, `${sheet.name}-${scale}x.png`);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        console.log(path.relative(ROOT, file));
      }
    }
    tab.ws.close();
  } finally {
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise((r) => browser.once('exit', r));
      try { process.kill(browser.pid); } catch { /* already gone */ }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    }
    server.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
