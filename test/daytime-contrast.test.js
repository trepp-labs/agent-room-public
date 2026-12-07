// Daytime contrast on the roster and Home (Dec 4 UI QA bug 10). Same cascade as test/text-contrast.test.js:
// app.css → cockpit-tokens.css → cockpit-a11y.css, :root then :root[data-house="<phase>"].
// The browser measurement behind these pairs is in the c2-f2 pull request body and docs/screenshots/c2-f2/.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const ui = (file) => read(`src/ui/${file}`);
const PHASES = ['morning', 'afternoon', 'evening', 'night'];
const LIT = ['morning', 'afternoon'];

function tokens(css, selector) {
  const out = {};
  const head = selector.replace(/[[\]"]/g, '\\$&');
  for (const block of css.matchAll(new RegExp(`(?:^|\\n)${head}\\s*\\{([^}]*)\\}`, 'g'))) {
    for (const [, name, value] of block[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[name] = value.trim();
  }
  return out;
}

function phaseTokens(phase) {
  const sheets = ['app.css', 'cockpit-tokens.css', 'cockpit-a11y.css'].map(ui);
  const all = Object.assign({}, ...sheets.map((css) => tokens(css, ':root')),
    ...sheets.map((css) => tokens(css, `:root[data-house="${phase}"]`)));
  const resolve = (value, depth = 0) => {
    const ref = value?.match(/^var\((--[\w-]+)\)$/);
    return ref && depth < 8 ? resolve(all[ref[1]], depth + 1) : value;
  };
  return (name) => resolve(all[name]);
}

const rgb = (hex) => {
  assert.match(hex, /^#[0-9a-fA-F]{6}$/, `expected #rrggbb, got ${hex}`);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
};
// color-mix(in srgb, a p%, b), and an alpha layer composited over a ground: both are per-channel sRGB mixes.
const mix = (a, b, p) => a.map((v, i) => v * p + b[i] * (1 - p));
const hex = (c) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

function luminance(c) {
  const [r, g, b] = c.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const SEATS = [...read('config/agents.yaml').matchAll(/^\s+color:\s*"(#[0-9a-fA-F]{6})"/gm)].map((m) => m[1]);
const A11Y = ui('cockpit-a11y.css');

test('the registry still has the seven seat colors this test covers', () => {
  assert.equal(SEATS.length, 7, `config/agents.yaml colors: ${SEATS.join(', ')}`);
});

test('seat-colored text (roster lines, voice names) clears 4.5:1 at every house hour, resting and hovered', () => {
  // One rule writes all of it in the seat color mixed toward --text by that hour's --seat-mix.
  const rule = A11Y.match(/\.agent-row \.tell,\n([^{]*)\{ color: color-mix\(in srgb, var\(--agent, var\(--dim\)\) var\(--seat-mix, 100%\), var\(--text\)\); \}/);
  assert.ok(rule, 'the seat-mix color rule is in cockpit-a11y.css');
  for (const sel of ['.agent-row .seat-side', '.agent-row .seat-fight', '.house-seat[data-voice]::after', '.agent-row[data-voice]::after', '.glance-seat[data-voice]::after']) {
    assert.ok(rule[1].includes(sel), `${sel} takes the seat-mix color`);
  }
  assert.match(ui('app.css'), /\.chip \{[^}]*background: color-mix\(in srgb, var\(--field\) 70%, var\(--card\)\);/);
  const failures = [];
  for (const phase of PHASES) {
    const token = phaseTokens(phase);
    const rest = token('--seat-mix') ?? '100%';
    const hovered = tokens(A11Y, `:root[data-house="${phase}"] .agent-row:hover`)['--seat-mix'] ?? rest;
    const side = rgb(token('--side'));
    const grounds = {
      '--side': [side, rest],
      '--panel': [rgb(token('--panel')), rest],
      // .chip: color-mix(in srgb, var(--field) 70%, var(--card)).
      chip: [mix(rgb(token('--field')), rgb(token('--card')), 0.7), rest],
      // .agent-row:hover lays --text at 8% over the sidebar.
      hover: [mix(rgb(token('--text')), side, 0.08), hovered],
    };
    for (const seat of SEATS) {
      for (const [name, [ground, pct]] of Object.entries(grounds)) {
        assert.match(pct, /^\d+%$/, `${phase} ${name} --seat-mix is ${pct}`);
        const ink = mix(rgb(seat), rgb(token('--text')), parseFloat(pct) / 100);
        const ratio = contrast(ink, ground);
        if (ratio < 4.5) failures.push(`${phase} seat ${seat} as ${hex(ink)} on ${name} ${hex(ground)}: ${ratio.toFixed(2)}:1`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('evening and night keep the seat color itself on the resting roster', () => {
  for (const phase of ['evening', 'night']) assert.equal(phaseTokens(phase)('--seat-mix'), undefined, phase);
});

test('a small seat keeps its initials circle on the roster', () => {
  assert.match(A11Y, /\.agent-row \.mini \{ flex: none; \}/);
});

test('Home text clears 4.5:1 over the brightest point of the lit hours\' wash', () => {
  const app = ui('app.css');
  const glow = app.match(/\.stage::after \{[^}]*color-mix\(in srgb, var\(--house-wash\) (\d+)%, transparent\)/);
  assert.ok(glow, '.stage::after paints --house-wash through color-mix');
  const ground = A11Y.match(/\[data-house="afternoon"\]\) #view-home \{ background: color-mix\(in srgb, var\(--bg\) (\d+)%, transparent\); \}/);
  assert.ok(ground, 'Home keeps the --bg ground in the lit hours');
  const hint = ui('steer.css').match(/\.steer-hint \{[^}]*color: (#[0-9a-fA-F]{6})/)[1];
  const failures = [];
  for (const phase of LIT) {
    const token = phaseTokens(phase);
    const opacity = Number(app.match(new RegExp(`:root\\[data-house="${phase}"\\] \\.stage::after \\{[^}]*opacity: ([\\d.]+)`))[1]);
    // Peak of the wash: --house-wash at the gradient's center, times the hour's opacity, over the stage --bg.
    const bg = rgb(token('--bg'));
    const lit = mix(rgb(token('--house-wash')), bg, (Number(glow[1]) / 100) * opacity);
    const painted = mix(bg, lit, Number(ground[1]) / 100);
    const texts = { '--text': token('--text'), '--dim': token('--dim'), '--faint': token('--faint'), '--gold': token('--gold'), '.steer-hint': hint };
    for (const [name, value] of Object.entries(texts)) {
      const ratio = contrast(rgb(value), painted);
      if (ratio < 4.5) failures.push(`${phase} ${name} ${value} on the washed Home ground ${hex(painted)}: ${ratio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});

test('the lit room\'s kicker and "Lit" badge clear 4.5:1 on its gold top in the lit hours', () => {
  assert.match(A11Y, /:root\[data-house="morning"\] \.house-room\[data-lit="true"\] \.kicker,\n:root\[data-house="morning"\] \.mcp-flow-row\.acked \.mcp-state \{ color: var\(--text\); \}/);
  const badge = A11Y.match(/\[data-house="afternoon"\]\) \.house-room\[data-lit="true"\] \.house-lit \{ color: color-mix\(in srgb, var\(--gold\) (\d+)%, var\(--text\)\); \}/);
  assert.ok(badge, 'the lit-hours "Lit" badge rule is in cockpit-a11y.css');
  const top = ui('house-hours.css').match(/\.house-room\[data-lit="true"\] \{[^}]*linear-gradient\(180deg, color-mix\(in srgb, var\(--gold\) (\d+)%, transparent\)/);
  assert.ok(top, 'the lit room paints a --gold gradient over --panel');
  const failures = [];
  for (const phase of LIT) {
    const token = phaseTokens(phase);
    const gold = rgb(token('--gold'));
    const text = rgb(token('--text'));
    // The gradient's first stop, where the header sits: --gold at that strength over --panel.
    const ground = mix(gold, rgb(token('--panel')), Number(top[1]) / 100);
    const inks = { badge: mix(gold, text, Number(badge[1]) / 100) };
    if (phase === 'morning') inks.kicker = text;
    for (const [name, ink] of Object.entries(inks)) {
      const ratio = contrast(ink, ground);
      if (ratio < 4.5) failures.push(`${phase} ${name} ${hex(ink)} on ${hex(ground)}: ${ratio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});

test('the morning acked Flow state uses --text, which clears 4.5:1 on the morning card', () => {
  const token = phaseTokens('morning');
  assert.ok(contrast(rgb(token('--text')), rgb(token('--card'))) >= 4.5);
});

// The profile badge's --badge-mix per hour: a rule with no seat list covers every seat, otherwise only the seat
// colors named in its [style*="--agent: #rrggbb"] list. Anything not covered keeps the seat color (100%).
function badgeMixes(phase) {
  const out = new Map();
  const rules = A11Y.matchAll(new RegExp(`:root\\[data-house="${phase}"\\] #profile-presence > \\.badge([^{]*)\\{ --badge-mix: (\\d+)%; \\}`, 'g'));
  for (const [, picks, pct] of rules) {
    const named = [...picks.matchAll(/--agent: (#[0-9a-f]{6})/g)].map((m) => m[1]);
    for (const seat of named.length ? named : SEATS) out.set(seat, Number(pct));
  }
  return out;
}

test('the profile seat badge clears 4.5:1 on the profile card (--card) at every house hour', () => {
  assert.match(A11Y, /#profile-presence > \.badge \{ color: color-mix\(in srgb, var\(--agent, var\(--dim\)\) var\(--badge-mix, 100%\), var\(--text\)\); \}/);
  const failures = [];
  for (const phase of PHASES) {
    const token = phaseTokens(phase);
    const mixes = badgeMixes(phase);
    for (const seat of SEATS) {
      const ink = mix(rgb(seat), rgb(token('--text')), (mixes.get(seat) ?? 100) / 100);
      const ratio = contrast(ink, rgb(token('--card')));
      if (ratio < 4.5) failures.push(`${phase} profile badge ${seat} as ${hex(ink)} on --card ${token('--card')}: ${ratio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});

test('only profile badges that fail in their own seat color are mixed', () => {
  const recolored = [];
  for (const phase of PHASES) {
    const token = phaseTokens(phase);
    for (const seat of badgeMixes(phase).keys()) {
      if (contrast(rgb(seat), rgb(token('--card'))) >= 4.5) recolored.push(`${phase} ${seat}`);
    }
  }
  assert.deepEqual(recolored, [], 'these already pass on --card and should keep the seat color');
  assert.equal(badgeMixes('morning').size, SEATS.length, 'every seat fails on the morning card');
});

test('thread message badges keep the plain seat color, which clears 4.5:1 on the thread\'s own ground', () => {
  assert.doesNotMatch(A11Y, /\.badge:not\(\.quiet\)|#log[^{]*\.badge/);
  const ground = ui('comm-ground.css').match(/#view-thread \{[^}]*background: (#[0-9a-fA-F]{6});/)[1];
  for (const seat of SEATS) assert.ok(contrast(rgb(seat), rgb(ground)) >= 4.5, `${seat} on ${ground}`);
});

// The badge's --agent is set inline by app.js, so only a browser sees the color it really paints. Same skip as the
// phone layout tests: it runs when CHROME (or /usr/bin/google-chrome, /usr/bin/chromium) is present.
const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(fs.existsSync);

async function waitFor(read, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await read().catch(() => null);
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Seat badges in the open view (the hidden thread view keeps its badges in the DOM).
const SHOWN = "[...document.querySelectorAll('#profile-presence > .badge, #log .msg .badge:not(.quiet)')].filter((b) => !b.closest('[hidden]'))";
// Each visible badge's computed color and box. The ground is read from painted pixels with all text hidden, since
// thread grounds are gradients and translucent layers that no single background-color describes.
const BADGES = `(() => {
  const parse = (s) => {
    let m = s.match(/^rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?\\)$/);
    if (m) return [+m[1], +m[2], +m[3]];
    m = s.match(/^color\\(srgb ([\\d.e-]+) ([\\d.e-]+) ([\\d.e-]+)(?: \\/ [\\d.]+)?\\)$/);
    return m ? [m[1] * 255, m[2] * 255, m[3] * 255] : null;
  };
  return ${SHOWN}.map((badge) => {
    const r = badge.getBoundingClientRect();
    const visible = r.width > 2 && r.top >= 0 && r.bottom <= innerHeight;
    return { where: badge.closest('#profile-presence') ? 'profile' : 'thread', text: badge.textContent, ink: parse(getComputedStyle(badge).color), visible,
      box: [Math.round(r.left + 3), Math.round(r.top + 3), Math.max(1, Math.round(r.width - 6)), Math.max(1, Math.round(r.height - 6))] };
  });
})()`;

async function paintedBadges(tab) {
  const rows = [];
  // One badge at a time in view, so a long thread cannot push one off screen.
  const count = await tab.eval(`${SHOWN}.length`);
  // Let one-shot transitions (the hash-move fade) finish first; a paused fade shows the stage light through the view.
  await tab.eval(`(async () => {
    // Reduced motion gives every property a .01ms transition, so hiding and showing text would start color
    // transitions that the pause below freezes mid-way. No transitions while this check reads colors.
    if (!document.getElementById('no-transitions')) {
      const s = document.createElement('style'); s.id = 'no-transitions';
      s.textContent = '*, *::before, *::after { transition: none !important; }';
      document.head.append(s);
    }
    const once = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.race([Promise.allSettled(once.map((a) => a.finished)), new Promise((r) => setTimeout(r, 3000))]);
    return true;
  })()`);
  for (let i = 0; i < count; i += 1) {
    // Hold the looping light still for the two captures.
    await tab.eval(`(() => { ${SHOWN}[${i}].scrollIntoView({ block: 'center', behavior: 'instant' }); document.getAnimations().forEach((a) => a.pause()); return true; })()`);
    const row = (await tab.eval(BADGES))[i];
    assert.ok(row.visible, `${row.where} "${row.text}" did not scroll into view`);
    await tab.eval("(() => { const s = document.createElement('style'); s.id = 'hide-text'; s.textContent = '*, *::before, *::after { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; }'; document.head.append(s); return true; })()");
    const [x, y, w, h] = row.box;
    const [sx, sy] = await tab.eval('[scrollX, scrollY]');
    const shot = await tab.send('Page.captureScreenshot', { format: 'png', clip: { x: x + sx, y: y + sy, width: w, height: h, scale: 1 } });
    await tab.eval("(() => { document.getElementById('hide-text').remove(); document.getAnimations().forEach((a) => a.play()); return true; })()");
    row.ground = await tab.eval(`(async () => {
      const img = new Image(); img.src = 'data:image/png;base64,${shot.data}'; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, img.width, img.height).data; const px = [];
      for (let i = 0; i < d.length; i += 4) px.push([d[i], d[i + 1], d[i + 2]]);
      const lum = ([r, gr, b]) => 0.2126 * r + 0.7152 * gr + 0.0722 * b;
      px.sort((a, b) => lum(a) - lum(b));
      return px[Math.floor(px.length / 2)];
    })()`);
    rows.push(row);
  }
  return rows;
}

test('Chrome: every seat badge on the profile and in a thread clears 4.5:1 at the four house hours', {
  skip: chrome ? false : 'set CHROME to run the badge contrast check',
  timeout: 90_000,
}, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'daytime-badges-'));
  const dataDir = join(dir, 'data');
  fs.mkdirSync(dataDir);
  const at = '2026-12-04T17:00:00.000Z';
  const registry = loadRegistry({ dataDir, env: {} });
  const ids = registry.list().map(({ id }) => id);
  fs.writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{
    id: 'badges', agent: ids[0], project: { kind: 'new', name: 'Badges' }, createdAt: at,
    messages: ids.map((id, i) => ({ id: `b${i}`, role: 'agent', agent: id, text: `A line from ${id}.`, at })),
  }]));
  const boardClient = { async getJson() { throw new Error('Board unavailable in contrast test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  const failures = [];
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(async () => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    // Reduced motion makes the hash-move fade instant (cockpit-a11y.css); the badge's ground is the opaque card.
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const base = `http://${HOST}:${server.address().port}`;
    const HOURS = { 9: 'morning', 14: 'afternoon', 17.5: 'evening', 22: 'night' };
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
      for (const hour of [9, 14, 17.5, 22]) {
        // Pin the page clock to a Pacific hour in December (UTC-8) before any app script runs.
        const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
        const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
          const Real = Date; const shift = ${target} - Real.now();
          class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
          globalThis.Date = Pinned; })();` });
        await tab.send('Page.navigate', { url: 'about:blank' });
        await tab.send('Page.navigate', { url: `${base}/?entry=room#/threads/badges` });
        await waitFor(() => tab.eval(`document.querySelectorAll('#log .msg .badge:not(.quiet)').length === ${ids.length}`), 'the thread badges');
        // The clock pin must have reached the page, or every hour would quietly test the real one.
        const phase = await waitFor(() => tab.eval(`document.documentElement.dataset.house === '${HOURS[hour]}' && '${HOURS[hour]}'`), `the ${HOURS[hour]} house at ${hour}:00`);
        const rows = await paintedBadges(tab);
        assert.equal(rows.length, ids.length, 'one thread badge per seat');
        for (const id of ids) {
          await tab.eval(`location.hash = '#/agents/${id}'; true`);
          await waitFor(() => tab.eval(`document.querySelector('#view-agent:not([hidden]) #profile-presence > .badge') !== null && document.querySelector('#profile .identity h2')?.textContent === ${JSON.stringify(registry.list().find((a) => a.id === id).name)}`), `the ${id} profile`);
          const profileRows = await paintedBadges(tab);
          assert.equal(profileRows.length, 1, `one badge on the ${id} profile`);
          rows.push(...profileRows);
        }
        for (const { where, text, ink, ground } of rows) {
          assert.ok(ink && ground, `${where} ${text}: unreadable color`);
          const ratio = contrast(ink, ground);
          if (ratio < 4.5) failures.push(`${width}x${height} ${hour} (${phase}) ${where} "${text}" ${hex(ink)} on ${hex(ground)}: ${ratio.toFixed(2)}:1`);
        }
        await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    }
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(failures, []);
});
