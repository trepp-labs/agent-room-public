// Lane C3-D3: a thread reads like a set page. Part 1 reads the CSS: the rules sit under
// #view-thread, the measure is in ch, long runs wrap, and every row keeps its full header.
// Part 2 opens a seeded thread in headless Chrome when CHROME is set and measures it; it skips otherwise.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const strip = (sheet) => sheet.replace(/\/\*[\s\S]*?\*\//g, '');
const space = strip(readFileSync(new URL('../src/ui/conversation-space.css', import.meta.url), 'utf8'));
const mobile = strip(readFileSync(new URL('../src/ui/mobile.css', import.meta.url), 'utf8'));
const agentsFile = new URL('../config/agents.yaml', import.meta.url);
const agents = readFileSync(agentsFile, 'utf8');
const app = readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
const rules = [...space.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] }));
const rule = (pattern) => rules.find((r) => pattern.test(r.selector));
const seats = [...agents.matchAll(/^- id: (\S+)\n(?:  .*\n)*?  name: (.+)\n(?:  .*\n)*?  color: "(#[0-9a-fA-F]{6})"/gm)]
  .map(([, id, name, color]) => ({ id, name: name.trim(), color }));

function contrast(a, b) {
  const lum = (hex) => hex.slice(1).match(/../g).map((p) => parseInt(p, 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Splits a selector list at top-level commas only; commas inside :is()/:not() stay with their selector.
function selectorList(list) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === '(') depth += 1;
    else if (list[i] === ')') depth -= 1;
    else if (list[i] === ',' && depth === 0) { parts.push(list.slice(start, i).trim()); start = i + 1; }
  }
  return [...parts, list.slice(start).trim()];
}

// Review of #237, round 3 (nit): every selector in a list, not just the first, must sit under #view-thread.
function unscoped(sheet) {
  return [...sheet.matchAll(/([^{}]+)\{[^{}]*\}/g)]
    .flatMap((m) => selectorList(m[1].trim().replace(/\s+/g, ' ')))
    .filter((selector) => !/^#view-thread\b/.test(selector));
}

test('every selector in every transcript rule is scoped to the thread view', () => {
  assert.ok(rules.length >= 10);
  assert.deepEqual(unscoped(space), []);
  assert.deepEqual(selectorList('#view-thread #log .msg header :is(time, .badge.quiet)'), ['#view-thread #log .msg header :is(time, .badge.quiet)']);
  // The review's mutation: a second selector outside the thread must be caught.
  const mutated = `${space}\n#view-thread #log .msg, #view-home .msg { color: #f4f1ea; }`;
  assert.deepEqual(unscoped(mutated), ['#view-home .msg']);
  assert.doesNotMatch(mobile, /data-speaker|#log \.msg/, 'transcript rules live in conversation-space.css');
});

test('the measure is in ch and long runs wrap inside it', () => {
  const measure = rule(/^#view-thread #log \.msg$/).body.match(/max-width:\s*min\(100%,\s*(\d+)ch\)/);
  assert.ok(measure, 'message measure in ch');
  assert.ok(+measure[1] >= 60 && +measure[1] <= 80, `${measure[1]}ch`);
  const text = rule(/^#view-thread #log \.msg p:not\(\.tell\)$/).body;
  assert.match(text, /white-space:\s*pre-wrap/);
  assert.match(text, /overflow-wrap:\s*anywhere/);
  assert.match(rule(/^#view-thread #log \.msg > div > p:not\(\.tell\)$/).body, /font-variant-ligatures:\s*none/);
});

// Review of #237, rounds 1 and 2 (P1): the markup names the speaker (data-speaker), not the seat id, so
// two seats can share a name, initials, color and badge. Folding any part of a header away by name
// merged them, so no rule may key on the speaker or hide a header part.
test('every row keeps its full header: nothing folds by speaker', () => {
  for (const { selector, body } of rules) {
    assert.doesNotMatch(selector, /data-speaker|\.msg[^,]*\+\s*\.msg|\.msg[^,]*~\s*\.msg/, selector);
    if (/header|\.avatar|\.badge|\bb\b/.test(selector)) {
      assert.doesNotMatch(body, /clip|visibility|display:\s*none|position:\s*absolute|opacity/, selector);
    }
  }
  assert.doesNotMatch(space, /margin-top:\s*(-|calc|var)/, 'no row is pulled into the one above');
});

// Review of #237 (P2): the renderer writes text only, so there is no <pre>, <code> or <blockquote> to
// style. Dead rules for them stay out until app.js renders markup.
test('no rule targets markup the renderer never emits', () => {
  assert.match(app, /paragraph\.textContent = text;/);
  for (const { selector } of rules) assert.doesNotMatch(selector, /\b(pre|code|blockquote|ul|ol|li)\b/, selector);
});

test('pending and failed rows read clearly and keep contrast', () => {
  assert.match(rule(/\.msg:is\(\.pending, \[data-delivery="pending"\]\)/).body, /color:\s*#c8c6d0/);
  assert.ok(contrast('#c8c6d0', '#0c0c0e') >= 4.5);
  assert.match(rule(/\.msg\[data-delivery="failed"\]/).body, /border-left:\s*2px solid var\(--red-2\)/);
  assert.ok(contrast('#ff6674', '#0c0c0e') >= 3, 'the failed rule is a 3:1 non-text mark');
});

test('every seat accent clears 4.5:1 on the black thread ground', () => {
  assert.ok(seats.length >= 7);
  for (const seat of seats) assert.ok(contrast(seat.color, '#0c0c0e') >= 4.5, `${seat.name} ${seat.color}`);
});

const chrome = process.env.CHROME;

async function waitFor(check, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await check().catch(() => null);
    if (value) return value;
    await delay(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Seen means painted: visible, wider than 1px, and no clip-path on it or any ancestor up to the row.
const MEASURE = `(() => {
  const log = document.getElementById('log');
  const ps = [...log.querySelectorAll('.msg > div > p:not(.tell)')];
  const probe = document.createElement('span');
  probe.textContent = '0'.repeat(100);
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  ps[0].append(probe);
  const ch = probe.getBoundingClientRect().width / 100;
  probe.remove();
  const seen = (el) => {
    if (!el || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || el.getBoundingClientRect().width <= 1) return false;
    for (let a = el; a && a !== log; a = a.parentElement) if (getComputedStyle(a).clipPath !== 'none') return false;
    return true;
  };
  const rows = [...log.querySelectorAll('.msg')];
  const header = (row) => ({
    id: row.dataset.messageId,
    avatar: seen(row.querySelector(':scope > .avatar')) && row.querySelector(':scope > .avatar').textContent,
    name: seen(row.querySelector('header b')) && row.querySelector('header b').textContent,
    badge: row.classList.contains('agent') ? seen(row.querySelector('header .badge:not(.quiet)')) && row.querySelector('header .badge:not(.quiet)').textContent : null,
    grade: row.classList.contains('agent') ? seen(row.querySelector('header .badge.quiet')) && row.querySelector('header .badge.quiet').textContent : null,
  });
  const boxes = rows.map((r) => r.getBoundingClientRect());
  const composer = document.getElementById('composer').getBoundingClientRect();
  return {
    pageFits: document.documentElement.scrollWidth <= innerWidth,
    pageTall: document.documentElement.scrollHeight - innerHeight,
    logFits: log.scrollWidth <= log.clientWidth,
    rowsFit: ps.every((p) => p.scrollWidth <= p.clientWidth + 1),
    measure: Math.max(...ps.map((p) => p.clientWidth)) / ch,
    headers: rows.map(header),
    gaps: [...new Set(boxes.slice(1).map((b, i) => Math.round(b.top - boxes[i].bottom)))],
    ligatures: getComputedStyle(ps[0]).fontVariantLigatures,
    composerInside: composer.top >= 0 && composer.bottom <= innerHeight + 0.5 && composer.right <= innerWidth + 0.5,
  };
})()`;

test('Chrome: long runs wrap, and two seats that share a name, initials, color and badge stay two', {
  skip: chrome ? false : 'set CHROME to run the transcript check',
  timeout: 60_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transcript-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  // A second real seat that matches Architect in every cue but its grade (the review's reproduction).
  const architect = agents.slice(agents.indexOf('- id: architect\n'), agents.indexOf('\n- id: scout'));
  const twinFile = join(dir, 'agents.yaml');
  writeFileSync(twinFile, `${agents.trimEnd()}\n\n${architect.replace('- id: architect', '- id: architect2').replace('grades: [B]', 'grades: [A]')}\n`);
  const at = (m) => new Date(Date.UTC(2026, 11, 4, 17, m)).toISOString();
  const url = `https://example.com/agent-room/${'a1b2c3d4e5f6'.repeat(24)}?view=full`;
  const code = '```js\nconst line = rows.map((row) => `${row.agent}: ${row.text}`).join("\\n"); // ' + 'x'.repeat(140) + '\n```';
  const texts = [
    ['user', null, `Here is the code:\n${code}`],
    ['agent', 'gpt', 'One.'],
    ['agent', 'gpt', `Two: ${url}`],
    ['agent', 'architect', 'The B seat.'],
    ['agent', 'architect2', 'The A seat.'],
    ['user', null, 'Thanks.'],
  ];
  const messages = texts.map(([role, agent, text], i) => ({ id: `r${i}`, role, ...(agent && { agent }), at: at(i), text }));
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'read', agent: 'claude', project: { kind: 'new', name: 'Read' }, createdAt: at(0), messages }]));
  const registry = loadRegistry({ agentsFile: twinFile, dataDir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in layout test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(async () => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const base = `http://${HOST}:${server.address().port}`;
    for (const [width, height, phone] of [[1280, 900, false], [390, 844, true]]) {
      const size = `${width}x${height}`;
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/threads/read` });
      await waitFor(() => tab.eval("document.querySelectorAll('#log .msg').length === 6"), `the thread at ${size}`);
      await delay(800);
      const m = await tab.eval(MEASURE);
      assert.equal(m.pageFits, true, `${size} no sideways scroll`);
      assert.equal(m.logFits, true, `${size} log fits`);
      assert.equal(m.rowsFit, true, `${size} every row wraps`);
      assert.equal(m.composerInside, true, `${size} composer in view`);
      assert.equal(m.ligatures, 'none');
      for (const h of m.headers) {
        assert.ok(h.avatar && h.name, `${size} ${h.id} shows its avatar and name`);
        if (h.badge !== null) assert.ok(h.badge && h.grade, `${size} ${h.id} shows its seat badge and grade`);
      }
      const [b, a] = ['r3', 'r4'].map((id) => m.headers.find((h) => h.id === id));
      assert.deepEqual([b.name, b.avatar, b.badge], [a.name, a.avatar, a.badge], 'the twin matches every cue but the grade');
      assert.notEqual(b.grade, a.grade, `${size} the grade still tells the two Architect seats apart`);
      assert.deepEqual(m.gaps, [phone ? 22 : 28], `${size} one even gap between every row`);
      if (!phone) {
        assert.equal(m.pageTall, 0, 'the page is not taller than the viewport');
        assert.ok(m.measure >= 55 && m.measure <= 80, `measure ${m.measure.toFixed(1)}ch`);
      }
    }
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});
