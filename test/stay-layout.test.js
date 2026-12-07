// A conversation opened from home (the held view) gets a usable width.
// Part 1 reads src/ui/stay.css. Part 2 drives headless Chrome over DevTools when a
// Chrome binary is on this machine (CHROME, google-chrome, chromium); it skips otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const raw = fs.readFileSync(path.join(root, 'src/ui/stay.css'), 'utf8');
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

// The body of the first block that opens with `head` (balanced braces).
function blockAfter(sheet, head) {
  const at = sheet.indexOf(head);
  if (at < 0) return null;
  const open = sheet.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < sheet.length; i++) {
    if (sheet[i] === '{') depth++;
    else if (sheet[i] === '}' && --depth === 0) return sheet.slice(open + 1, i);
  }
  return null;
}

function rulesIn(sheet) {
  return [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selector: m[1].trim().replace(/\s+/g, ' '),
    body: m[2],
  }));
}

const PANEL = /html\.is-held #view-agent:not\(\[hidden\]\), html\.is-held #view-thread:not\(\[hidden\]\)/;

test('the held stage is a named inline-size container with a 420px floor for the panel', () => {
  const stage = rulesIn(css).find((r) => r.selector === 'html.is-held .stage');
  assert.ok(stage, 'html.is-held .stage rule');
  assert.match(stage.body, /container:\s*stage\s*\/\s*inline-size/);
  const panel = stage.body.match(/--held-panel:\s*([^;]+);/);
  assert.ok(panel, '--held-panel is set on the held stage');
  assert.match(panel[1], /^clamp\(\s*420px\s*,/, 'the panel never drops below 420px');
});

test('the floating panel takes its width from --held-panel, and no 46%-only width is left', () => {
  const top = css.slice(0, css.indexOf('@'));
  const panel = rulesIn(top).find((r) => PANEL.test(r.selector));
  assert.ok(panel, 'held panel rule');
  assert.match(panel.body, /width:\s*var\(--held-panel\)/);
  assert.doesNotMatch(css, /width:\s*min\(\s*520px\s*,\s*46%\s*\)/);
  assert.doesNotMatch(css, /width:\s*[^;]*\b46%[^;]*;/);
});

test('a wide stage keeps the house beside the panel, not under it', () => {
  const wide = blockAfter(css, '@container stage (min-width: 960px)');
  assert.ok(wide, 'wide stage container query');
  const home = rulesIn(wide).find((r) => r.selector === 'html.is-held #view-home');
  assert.ok(home, 'the house gives up the panel width');
  assert.match(home.body, /margin-right:\s*calc\(\s*var\(--held-panel\)\s*\+\s*2 \* var\(--held-gap\)\s*\)/);
});

test('a narrower desktop stage covers the whole stage with the held page, like a direct load', () => {
  const desktop = blockAfter(css, '@media (min-width: 721px)');
  assert.ok(desktop, 'the full-page fallback is desktop only; phone keeps its own sheet');
  const narrow = blockAfter(desktop, '@container stage (max-width: 959.98px)');
  assert.ok(narrow, 'narrow stage container query');
  const rules = rulesIn(narrow);
  const panel = rules.find((r) => PANEL.test(r.selector));
  assert.ok(panel);
  assert.match(panel.body, /inset:\s*0/);
  assert.match(panel.body, /width:\s*auto/);
  assert.match(panel.body, /border:\s*0/);
  assert.match(panel.body, /border-radius:\s*0/);
  const agent = rules.find((r) => r.selector === 'html.is-held #view-agent:not([hidden])');
  assert.ok(agent, 'the artifact page is opaque over the house');
  assert.match(agent.body, /background:\s*var\(--bg\)/);
  // The house is covered, never hidden (test/stay.test.js, test/house-together.test.js).
  assert.doesNotMatch(css, /#view-home[^{]*\{[^}]*(display:\s*none|visibility:\s*hidden)/);
});

// ---------- Layout in a real browser ----------

function findChrome() {
  if (process.env.CHROME) return fs.existsSync(process.env.CHROME) ? process.env.CHROME : null;
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const name of names) {
      const file = path.join(dir, name);
      try { fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* next */ }
    }
  }
  return null;
}

const chrome = findChrome();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function stop(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const gone = new Promise((r) => child.once('exit', r));
  try { process.kill(child.pid); } catch { return; }
  const late = await Promise.race([gone.then(() => false), sleep(3000).then(() => true)]);
  if (late) try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
}

const MEASURE = `(() => {
  const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width }; };
  const lines = (el) => { if (!el) return 0; const range = document.createRange(); range.selectNodeContents(el); return new Set([...range.getClientRects()].map((x) => Math.round(x.top))).size; };
  const head = document.getElementById('thread-head');
  // One row when every visible action overlaps every other vertically (they are centred, not top-aligned).
  const actions = [...(head?.querySelectorAll('.voice-actions > *') ?? [])].map((el) => el.getBoundingClientRect()).filter((b) => b.width > 0);
  const floor = Math.min(...actions.map((b) => b.bottom));
  return {
    held: document.documentElement.classList.contains('is-held'),
    stage: box(document.querySelector('.stage')),
    home: box(document.getElementById('view-home')),
    thread: box(document.getElementById('view-thread')),
    composer: box(document.getElementById('composer')),
    headingLines: lines(head?.querySelector('h2')),
    actionCount: actions.length,
    actionsOneRow: actions.every((b) => b.top < floor),
    composerOnTop: (() => { const b = document.getElementById('text').getBoundingClientRect(); return !!document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.closest('#composer'); })(),
    homeOnTop: (() => { const b = document.getElementById('view-home').getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(b.height / 2, 200)); return !!hit && !hit.closest('#view-thread'); })(),
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth, innerHeight,
  };
})()`;

test('a thread opened from home fits the stage at 1280, 1024 and 1600 wide', { skip: chrome ? false : 'no Chrome on this machine', timeout: 120000 }, async () => {
  const { Tab, freePort } = await import(path.join(root, 'scripts', 'shots.mjs'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'stay-layout-data-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'stay-layout-chrome-'));
  const at = '2026-12-04T17:00:00.000Z';
  fs.writeFileSync(path.join(data, 'chats.json'), JSON.stringify([{
    id: 'fit', agent: 'claude', project: { kind: 'new', name: 'Fit' }, createdAt: at,
    messages: [{ id: 'f1', role: 'user', at, text: 'Does the conversation fit?' }],
  }]));
  let room, browser, tab;
  try {
    const port = await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: root, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(base + '/').then((r) => r.ok), 20000, 'the room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 20000, 'Chrome');
    const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((list) => list.find((t) => t.type === 'page')), 20000, 'a tab');
    tab = new Tab(target.webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');

    for (const [width, height] of [[1280, 900], [1024, 768], [1600, 1000]]) {
      const size = `${width}x${height}`;
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: base + '/#/' });
      await waitFor(() => tab.eval("document.documentElement.classList.contains('tableau-open')"), 20000, 'the tableau');
      // Press Enter until the tableau lets go; the first press can land before its handler binds.
      await waitFor(() => tab.eval("document.getElementById('tableau-enter')?.click(), !document.documentElement.classList.contains('tableau-open')"), 20000, 'Enter');
      await tab.eval("location.hash = '#/threads/fit'");
      await waitFor(() => tab.eval("document.documentElement.classList.contains('is-held') && !!document.querySelector('#log .msg')"), 20000, `held thread at ${size}`);
      await sleep(1200); // let the doorway animation settle
      const m = await tab.eval(MEASURE);

      assert.equal(m.held, true, `${size}: opened from home is held`);
      assert.ok(m.scrollWidth <= m.innerWidth, `${size}: no sideways scroll (${m.scrollWidth} > ${m.innerWidth})`);
      assert.ok(m.composer.l >= 0 && m.composer.r <= m.innerWidth && m.composer.b <= m.innerHeight, `${size}: composer inside the viewport ${JSON.stringify(m.composer)}`);
      assert.ok(m.composer.w >= 320, `${size}: composer at least 320px wide (${m.composer.w})`);
      if (m.stage.w >= 960) {
        assert.ok(m.thread.w >= 420, `${size}: panel at least 420px (${m.thread.w})`);
        assert.ok(m.home.w > 0 && m.home.r <= m.thread.l, `${size}: the house sits beside the panel ${JSON.stringify({ home: m.home, thread: m.thread })}`);
        assert.equal(m.homeOnTop, true, `${size}: the middle of the house is not under the panel`);
      } else {
        for (const side of ['l', 'r', 't', 'b']) assert.equal(Math.round(m.thread[side]), Math.round(m.stage[side]), `${size}: held page covers the whole stage (${side})`);
        assert.ok(m.home.w > 0, `${size}: the house stays rendered under the page`);
        assert.equal(m.composerOnTop, true, `${size}: the composer is on top, not the house`);
      }
      if (width === 1280) {
        assert.equal(m.headingLines, 1, '1280: the thread title does not wrap');
        assert.ok(m.actionCount >= 2, '1280: header actions are measured');
        assert.equal(m.actionsOneRow, true, '1280: the header actions stay on one row');
      }

      await tab.eval("document.querySelector('#thread-head a[href=\"#/\"]').click()");
      await waitFor(() => tab.eval("!document.documentElement.classList.contains('is-held') && document.getElementById('view-thread').hidden && document.getElementById('view-home').getBoundingClientRect().width > 0"), 20000, `Entrance back to the house at ${size}`);
    }
  } finally {
    try { tab?.ws.close(); } catch { /* closed */ }
    await Promise.all([stop(room), stop(browser)]);
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
