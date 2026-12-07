// Keyboard-only walk (C3-D11). Static checks on the focus block in cockpit-a11y.css and the walker's pixel maths
// run everywhere; the headless Chrome walk runs when CHROME (or /usr/bin/google-chrome, /usr/bin/chromium) is set.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MIN_CHROME_MAJOR, REQUIRED_STEPS, chromeArgs, chromeEnv, chromeMajor, chromeRefusal, colorAlpha, connect, cueBands, dropChromeEnv, inBands, paintedShadows, decodePng, findChrome, incompleteWalks, indicator, markdown, offLoopback, parseArgs, run, seedProfile, start, stop, tabCycle } from '../scripts/keyboard-walk.mjs';
import { alive } from './helpers.js';

const css = fs.readFileSync(new URL('../src/ui/cockpit-a11y.css', import.meta.url), 'utf8');
const START = '/* ---- C3-D11 keyboard walk';
const block = css.slice(css.indexOf(START));

// Rules as [selector, body] pairs, with @media / @container wrappers kept in the selector.
function rules(text) {
  const out = [];
  const walk = (src, prefix) => {
    let depth = 0, start = 0, head = '';
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '{') { if (depth++ === 0) { head = src.slice(start, i).replace(/\/\*[\s\S]*?\*\//g, '').trim(); start = i + 1; } }
      else if (src[i] === '}' && --depth === 0) {
        const body = src.slice(start, i);
        if (head.startsWith('@')) walk(body, `${prefix}${head} `);
        else out.push([prefix + head, body]);
        start = i + 1;
      }
    }
  };
  walk(text, '');
  return out;
}

test('the keyboard block is appended to cockpit-a11y.css', () => {
  assert.ok(css.includes(START), 'marked block present');
  assert.ok(css.indexOf(START) > css.indexOf('.stage > .sr'), 'block comes after the existing rules');
});

test('the room ring stays: a 2px solid :focus-visible outline with an offset', () => {
  const ring = rules(css).find(([sel]) => sel.includes(':focus-visible') && !sel.startsWith('@'));
  assert.ok(ring, 'a :focus-visible rule');
  assert.match(ring[1], /outline:\s*2px solid var\(--focus/);
  assert.match(ring[1], /outline-offset:\s*2px/);
});

test('the entrance cue gets the ring tableau.css takes away', () => {
  const cue = rules(block).find(([sel]) => /#tableau-enter:focus-visible \.tableau-cue/.test(sel));
  assert.ok(cue, 'cue rule');
  assert.match(cue[1], /outline:\s*2px solid/);
  // tableau.css loads later with #tableau-enter:focus-visible .tableau-cue (1,2,0); this rule must outrank it.
  assert.match(cue[0], /^#tableau #tableau-enter/);
});

test('forced colors keep a solid outline on every focus stop', () => {
  const forced = rules(block).filter(([sel]) => sel.startsWith('@media (forced-colors: active)'));
  assert.ok(forced.length, 'forced-colors block present');
  assert.ok(forced.some(([sel, body]) => sel.includes(':focus-visible') && /outline:\s*2px solid \w+ !important/.test(body)));
});

test('no outline: none without a replacement indicator, anywhere in cockpit-a11y.css', () => {
  for (const [sel, body] of rules(css)) {
    if (!/outline(-style)?:\s*(none|0)\b/.test(body)) continue;
    assert.match(body, /(box-shadow|border(-\w+)*-color|background):/, `${sel} drops its outline with nothing in its place`);
  }
});

test('covered controls leave the Tab order only while a held page covers them', () => {
  const inert = rules(block).filter(([, body]) => /interactivity:\s*inert/.test(body));
  assert.ok(inert.length >= 2, 'phone and narrow-stage rules');
  for (const [sel] of inert) {
    assert.match(sel, /html\.is-held/, `${sel} is scoped to a held page`);
    assert.match(sel, /:has\([^)]*#view-thread:not\(\[hidden\]\)/, `${sel} needs an open held view`);
  }
  // The wide stage keeps the house beside the panel and usable.
  assert.ok(inert.every(([sel]) => /max-width: (720px|959\.98px)/.test(sel)));
  // stay.test.js: the house is never display: none.
  assert.doesNotMatch(block, /#view-home[^{]*\{[^}]*display:\s*none/);
});

test('reduced motion keeps the frozen door leaves off the room', () => {
  const door = rules(block).find(([sel]) => sel.startsWith('@media (prefers-reduced-motion: reduce)') && /\.doorway$/.test(sel));
  assert.ok(door, 'reduced-motion doorway rule');
  assert.match(door[1], /display:\s*none/);
});

test('target sizes use zero-specificity :where() so passing controls keep their own size', () => {
  const sized = rules(block).filter(([, body]) => /min-height:\s*24px/.test(body));
  assert.ok(sized.length, 'min-height rules');
  for (const [sel] of sized) assert.match(sel.replace(/^@\S+[^{]*?\)\s*/, ''), /^:where\(/, sel);
});

// --- the walker's pixel maths ---

function png(width, height, pixel, filter = 0) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, body) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length); head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(Buffer.concat([Buffer.from(type, 'latin1'), body])));
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = [];
  let prev = Buffer.alloc(width * 4);
  for (let y = 0; y < height; y++) {
    const raw = Buffer.alloc(width * 4);
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), x * 4);
    const out = Buffer.alloc(width * 4);
    for (let i = 0; i < raw.length; i++) {
      const a = i >= 4 ? raw[i - 4] : 0, b = prev[i], c = i >= 4 ? prev[i - 4] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      out[i] = (raw[i] - pred) & 255;
    }
    rows.push(Buffer.from([filter]), out);
    prev = raw;
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

const DARK = [12, 12, 14, 255], RING = [255, 102, 116, 255], DIM = [40, 40, 46, 255];
// A 20x10 box with a 1px ring drawn round it in a 24x14 clip.
const ringAt = (x, y) => (x === 1 || y === 1 || x === 22 || y === 12) && x >= 1 && x <= 22 && y >= 1 && y <= 12;

test('decodePng reads every PNG row filter Chrome writes', () => {
  for (const filter of [0, 1, 2, 3, 4]) {
    const img = decodePng(png(24, 14, (x, y) => (ringAt(x, y) ? RING : [x * 10, y * 15, 7, 255]), filter));
    assert.equal(img.width, 24);
    assert.deepEqual([...img.px.subarray((1 * 24 + 1) * 4, (1 * 24 + 1) * 4 + 4)], RING, `filter ${filter} ring`);
    assert.deepEqual([...img.px.subarray((5 * 24 + 7) * 4, (5 * 24 + 7) * 4 + 4)], [70, 75, 7, 255], `filter ${filter} ground`);
  }
});

test('indicator: a ring at 3:1 or more is visible, a faint one is weak, none is none', () => {
  const blurred = decodePng(png(24, 14, () => DARK));
  const need = 2 * (20 + 10);
  assert.equal(indicator(decodePng(png(24, 14, (x, y) => (ringAt(x, y) ? RING : DARK))), blurred, need).verdict, 'visible');
  assert.equal(indicator(decodePng(png(24, 14, (x, y) => (ringAt(x, y) ? DIM : DARK))), blurred, need).verdict, 'weak');
  assert.equal(indicator(blurred, blurred, need).verdict, 'none');
});

test('parseArgs, and Markdown reports end in one newline (git diff --check)', () => {
  assert.deepEqual(parseArgs(['--hours', '9,17.5', '--viewports', '390x844']).viewports, [{ width: 390, height: 844, mobile: true }]);
  assert.throws(() => parseArgs(['--hours', '25']));
  const step = { step: 'home', stops: [{ where: '#x', role: 'button', name: 'X', rect: { w: 10, h: 10 }, indicator: { verdict: 'visible', best: 5 }, hidden: [] }] };
  const md = markdown({ label: 't', generatedAt: 'now', runs: [{ viewport: '390x844', hour: '09:00', forcedColors: false, steps: [step], findings: [{ step: 'home', where: '#x', check: 'target-size', detail: '10x10px' }] }] });
  assert.match(md, /\| target-size \| home \| `#x` \|/);
  assert.match(md, /[^\n]\n$/);
  assert.doesNotMatch(md, /[ \t]+$/m);
});

test('incompleteWalks: a run missing any required step, or with a walk error, is not a full walk', () => {
  const steps = (names) => names.map((step) => ({ step, stops: [] }));
  const full = { viewport: '390x844', hour: '09:00', steps: steps(REQUIRED_STEPS), findings: [] };
  assert.deepEqual(incompleteWalks({ runs: [full] }), []);
  const noSteer = { ...full, steps: steps(REQUIRED_STEPS.filter((s) => s !== 'steer')), findings: [{ step: 'steer', where: '#steer .steer-form input', check: 'unreachable', detail: 'the steer note field is not reachable with Tab' }] };
  assert.deepEqual(incompleteWalks({ runs: [noSteer] }), ['390x844 09:00: missing steer (steer: the steer note field is not reachable with Tab)']);
  const broke = { viewport: '1280x900', hour: '22:00', steps: [], findings: [{ step: 'entrance', where: 'document', check: 'walk', detail: 'timed out' }] };
  assert.match(incompleteWalks({ runs: [broke] })[0], /^1280x900 22:00: missing entrance, home, steer, inbox, thread, leave \(entrance: timed out\)$/);
  assert.deepEqual(incompleteWalks({ runs: [] }), ['no runs']);
});

// --- loopback-only Chrome, its scratch environment, Chrome detection, signals ---

test('Chrome is launched loopback-only, QUIC, crash reporting and the macOS keychain off', () => {
  const args = chromeArgs('/p', '/n.json');
  for (const flag of ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=127.0.0.1;localhost', '--disable-quic', '--remote-debugging-address=127.0.0.1', '--disable-background-networking',
    '--no-pings', '--disable-sync', '--disable-component-update', '--disable-domain-reliability', '--disable-crash-reporter', '--no-crashpad',
    '--use-mock-keychain', '--password-store=basic']) {
    assert.ok(args.includes(flag), flag);
  }
  const off = args.find((a) => a.startsWith('--disable-features='));
  // AimEnabled: the AI-mode eligibility fetch to www.google.com, the last thing that made Chrome open a socket.
  for (const feature of ['NetworkTimeServiceQuerying', 'OptimizationHints', 'MediaRouter', 'DnsOverHttps', 'AsyncDns', 'PrivacySandboxSettings4', 'AimEnabled']) assert.ok(off.includes(feature), feature);
  assert.ok(args.includes('--user-data-dir=/p') && args.includes('--log-net-log=/n.json'));
});

test('Chrome gets HOME, XDG and TMPDIR inside the scratch dir, and a profile with no preconnect or sign-in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-env-'));
  let env;
  try {
    env = chromeEnv(dir);
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']);
    for (const name of ['HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
      assert.ok(env[name].startsWith(dir + path.sep) && fs.statSync(env[name]).isDirectory(), name);
    }
    // TMPDIR is the scratch dir, or, when that path is too long for Chrome's socket, a private /tmp/k-XXXXXX.
    const socketFits = Buffer.byteLength(path.join(dir, 'org.chromium.Chromium.XXXXXX', 'SingletonSocket')) <= 100;
    if (socketFits) assert.equal(env.TMPDIR, dir);
    else assert.match(env.TMPDIR, /^\/tmp\/k-\w{6}$/);
    assert.ok(fs.statSync(env.TMPDIR).isDirectory());
    seedProfile(path.join(dir, 'profile'));
    const prefs = JSON.parse(fs.readFileSync(path.join(dir, 'profile', 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.net.network_prediction_options, 2);
    assert.equal(prefs.signin.allowed, false);
  } finally { dropChromeEnv(env, dir); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('offLoopback names every non-loopback socket connect or send, TCP and UDP, as Chrome writes its NetLog', () => {
  const ev = (type, address) => `{${address ? `"params":{"address":"${address}"},` : ''}"phase":0,"source":{"id":1,"start_time":"1","type":1},"time":"2","type":${type}},`;
  const log = [
    '{"constants":{"logEventTypes":{"TCP_CONNECT_ATTEMPT":1,"UDP_CONNECT":2,"UDP_BYTES_SENT":3,"NETWORK_MAC_OS_CONFIG_CHANGED":4}},',
    '"events": [',
    ev(1, '127.0.0.1:9'), ev(1, '[::1]:80'),
    ev(4, '192.168.4.23'), // the Mac's own address in a config event, not a socket
    ev(2, '[2001:4860:4860::8888]:443'), // Chrome's IPv6 route probe: a connect() even with nothing sent
    ev(2, '8.8.8.8:53'), ev(3),
    ev(1, '10.0.0.2:443'),
  ].join('\n'); // no closing brackets: Chrome was stopped mid-write
  assert.deepEqual(offLoopback(log), ['UDP_CONNECT [2001:4860:4860::8888]:443', 'UDP_CONNECT 8.8.8.8:53', 'TCP_CONNECT_ATTEMPT 10.0.0.2:443']);
});

test('findChrome: an executable path, a name on PATH, or null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-find-'));
  try {
    const exe = path.join(dir, 'fake-chrome');
    fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'not-exec'), '');
    assert.equal(findChrome({ CHROME: exe }), exe);
    assert.equal(findChrome({ CHROME_PATH: exe, CHROME: '/nope' }), exe);
    assert.equal(findChrome({ CHROME: 'fake-chrome', PATH: dir }), exe);
    assert.equal(findChrome({ CHROME: path.join(dir, 'not-exec') }), null);
    assert.equal(findChrome({ CHROME: '/nope/chrome' }), null);
    assert.equal(findChrome({ PATH: dir }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const SCRIPT = new URL('../scripts/keyboard-walk.mjs', import.meta.url).pathname;
const cleanEnv = (extra) => ({ PATH: path.dirname(process.execPath), HOME: os.tmpdir(), TMPDIR: os.tmpdir(), ...extra });

test('no Chrome: the CLI prints a clean skip, exits 0 and starts nothing', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-skip-'));
  try {
    const child = spawn(process.execPath, [SCRIPT, '--out', out], { env: cleanEnv({ CHROME: '/nonexistent/chrome' }) });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0);
    assert.match(stdout, /skipped: no Chrome/);
    assert.doesNotMatch(stdout, /room pid/);
    assert.deepEqual(fs.readdirSync(out), []);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});


for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} to the walker stops the room and Chrome by PID`, { timeout: 30_000 }, async () => {
    // A stand-in Chrome that never opens DevTools, so the walker sits waiting with both children up.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-sig-'));
    const fake = path.join(dir, 'chrome');
    // It answers --version like Chrome 158, since the walker refuses a browser it cannot date (round 4).
    fs.writeFileSync(fake, `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('Google Chrome 158.0.0.0'); process.exit(0); }\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [SCRIPT, '--out', dir, '--hours', '9', '--viewports', '390x844'], { env: cleanEnv({ CHROME: fake }) });
    try {
      const pids = await new Promise((resolve, reject) => {
        let text = '';
        child.stdout.on('data', (d) => {
          text += d;
          const m = text.match(/room pid (\d+) .*chrome pid (\d+)/);
          if (m) resolve([+m[1], +m[2]]);
        });
        child.on('exit', () => reject(new Error(`walker exited early: ${text}`)));
      });
      assert.ok(pids.every(alive), 'both children started');
      child.kill(signal);
      const code = await new Promise((resolve) => child.on('exit', (c, s) => resolve(c ?? s)));
      assert.equal(code, signal === 'SIGINT' ? 130 : 143);
      for (let i = 0; i < 40 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(pids.filter(alive), [], 'no child left behind');
    } finally {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}


// --- headless Chrome ---

const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(fs.existsSync);

// Tab cycles on small fixture pages, loaded as data: URLs in the walker's loopback-only Chrome.
test('tabCycle: clean cycles pass; A -> B -> A that skips C is a trap, C in the page or in a shadow root; a modal cycles inside itself', {
  skip: chrome ? false : 'set CHROME to run the Tab cycle fixtures',
  timeout: 60_000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-cycle-'));
  const profile = path.join(dir, 'profile');
  seedProfile(profile);
  const env = chromeEnv(dir);
  const browser = await start(chrome, chromeArgs(profile), { stdio: 'ignore', env, detached: true });
  try {
    const { tab } = await connect(profile);
    await Promise.all(['Page.enable', 'Accessibility.enable'].map((m) => tab.send(m)));
    const cycle = async (body) => {
      await tab.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(`<!doctype html><body>${body}</body>`)}` });
      for (let i = 0; i < 50 && !(await tab.eval('document.readyState === "complete" && !!document.getElementById("a")').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
      return tabCycle(tab, { max: 20 });
    };
    const trapB = `<script>document.getElementById('b').addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); document.getElementById('a').focus(); } });</script>`;
    const buttons = '<button id="a">A</button><button id="b">B</button><button id="c">C</button>';
    const shadowC = `<button id="a">A</button><button id="b">B</button><div id="host"></div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button id="c">C</button>';</script>`;

    const clean = await cycle(buttons);
    assert.equal(clean.trap, null);
    assert.deepEqual(clean.missing, []);
    assert.deepEqual(clean.stops.map((s) => s.name), ['A', 'B', 'C']);

    // B sends Tab back to A, so C is never reached.
    const trapped = await cycle(buttons + trapB);
    assert.match(trapped.trap ?? '', /never reached/);
    assert.deepEqual(trapped.missing.map((m) => m.where), ['#c']);

    // The same with C in an open shadow root (the Morning Brief keeps its links in one).
    const shadowClean = await cycle(shadowC);
    assert.equal(shadowClean.trap, null);
    assert.deepEqual(shadowClean.missing, []);
    assert.deepEqual(shadowClean.stops.map((s) => s.name), ['A', 'B', 'C']);
    const shadowTrapped = await cycle(shadowC + trapB);
    assert.match(shadowTrapped.trap ?? '', /never reached/);
    assert.deepEqual(shadowTrapped.missing.map((m) => m.where), ['#c']);

    // A trap that never returns to the first stop: C -> B.
    const loop = await cycle(`${buttons}<script>document.getElementById('c').addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); document.getElementById('b').focus(); } });</script>`);
    assert.match(loop.trap ?? '', /came back to #b .*before the cycle ended/);

    const modal = await cycle(`<button id="a">Outside</button><dialog id="d"><button id="x">X</button><button id="y">Y</button></dialog><script>document.getElementById('d').showModal();</script>`);
    assert.equal(modal.trap, null);
    assert.equal(modal.modal, true);
    assert.deepEqual(modal.missing, []);
    assert.deepEqual(modal.stops.map((s) => s.name).sort(), ['X', 'Y'], 'only the dialog stops');
    tab.ws.close();
  } finally {
    await stop(browser, { group: true });
    dropChromeEnv(env, dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Findings the walk is known to report until the owning files fix them (PR #245 out-of-lane follow-ups).
// Anything else in any step fails.
const KNOWN = [
  { check: 'focus-lost', step: 'leave', where: '#thread-head a[href="#/"]' }, // app.js show(): focus after leaving a thread
  { check: 'focus-lost', step: 'inbox', where: '#lane9-open' }, // lane9-inbox.js close: phone sidebar popover
  { check: 'target-size', step: 'home', where: 'header > span.links > a' }, // morning-brief.js shadow CSS
];

// One full walk through the CLI, as a person runs it, with HOME and XDG pointed at directories that must stay empty.
const walk = { dir: null, netLog: null };
after(() => { if (walk.dir) fs.rmSync(walk.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

test('keyboard walk (CLI): every step runs, every Home and thread stop shows a ring, nothing hidden or trapped, nothing written outside scratch', {
  skip: chrome ? false : 'set CHROME to run the keyboard walk',
  timeout: 600_000,
}, async () => {
  // Short paths: Linux Chrome's singleton socket must fit 107 bytes under TMPDIR.
  walk.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k-'));
  const outer = { HOME: 'outer-home', XDG_CONFIG_HOME: 'outer-config', XDG_CACHE_HOME: 'outer-cache', XDG_DATA_HOME: 'outer-data', TMPDIR: 't' };
  for (const [name, sub] of Object.entries(outer)) { outer[name] = path.join(walk.dir, sub); fs.mkdirSync(outer[name]); }
  walk.netLog = path.join(walk.dir, 'netlog.json');
  const out = path.join(walk.dir, 'out');
  const child = spawn(process.execPath, [SCRIPT, '--out', out, '--label', 'test', '--hours', '9,22', '--net-log', walk.netLog],
    { env: { PATH: process.env.PATH, CHROME: chrome, ...outer } });
  let text = '';
  child.stdout.on('data', (d) => { text += d; process.stdout.write(`# ${d}`); });
  child.stderr.on('data', (d) => { text += d; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0, text);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'test-keyboard-walk.json'), 'utf8'));
  assert.equal(report.runs.length, 4);
  assert.deepEqual(incompleteWalks(report), []);
  const bad = [];
  for (const r of report.runs) {
    for (const step of ['home', 'thread']) {
      if (!(r.steps.find((s) => s.step === step)?.stops.length > 5)) bad.push(`${r.viewport} ${r.hour} ${step} has too few stops`);
    }
    for (const f of r.findings) {
      if (KNOWN.some((k) => k.check === f.check && k.step === f.step && k.where === f.where)) continue;
      bad.push(`${r.viewport} ${r.hour} ${f.step} ${f.check} ${f.where}: ${f.detail}`);
    }
  }
  assert.deepEqual(bad, []);
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'TMPDIR']) {
    assert.deepEqual(fs.readdirSync(outer[name], { recursive: true }), [], `nothing written under the caller's ${name}`);
  }
});

test('Chrome opened no non-loopback socket, TCP or UDP, during that walk', {
  skip: chrome ? false : 'set CHROME to run the keyboard walk',
}, () => {
  assert.ok(walk.netLog && fs.existsSync(walk.netLog), 'the walk wrote a NetLog');
  assert.deepEqual(offLoopback(fs.readFileSync(walk.netLog, 'utf8')), []);
});

// --- round 4: the Chrome version gate, and a focus indicator tied to the control's own focus cue ---

test('chromeMajor and chromeRefusal: Chrome below the minimum, or with no readable version, is refused with a fix', () => {
  assert.equal(MIN_CHROME_MAJOR, 158);
  assert.equal(chromeMajor('Google Chrome 158.0.8127.108 \n'), 158);
  assert.equal(chromeMajor('Google Chrome for Testing 158.0.8127.107'), 158);
  assert.equal(chromeMajor('Chromium 151.0.7922.108 snap'), 151);
  assert.equal(chromeMajor(''), null);
  assert.equal(chromeMajor('Chrome 158'), null);
  assert.equal(chromeRefusal('/c', 'Google Chrome 158.0.8127.108'), null);
  assert.equal(chromeRefusal('/c', 'Google Chrome 160.0.1.2'), null);
  assert.match(chromeRefusal('/c', 'Chromium 151.0.7922.108'), /Chrome 151 \(\/c\) is older than 158.*Point CHROME \(or CHROME_PATH\) at Chrome 158 or newer/);
  assert.match(chromeRefusal('/c', 'Opening in existing browser session.'), /could not read a version from "\/c --version".*Point CHROME/);
});

test('an old Chrome: the CLI refuses it before starting anything and exits non-zero', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-old-'));
  try {
    const old = path.join(dir, 'chrome');
    // Answers --version like the reviewer's Chrome 151; anything else would mean the walker launched it.
    fs.writeFileSync(old, `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('Chromium 151.0.7922.108'); process.exit(0); }\nrequire('fs').writeFileSync(${JSON.stringify(path.join(dir, 'launched'))}, '');\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [SCRIPT, '--out', path.join(dir, 'out')], { env: cleanEnv({ CHROME: old }) });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 1, out);
    assert.match(out, /Chrome 151 .* is older than 158.*Point CHROME/);
    assert.doesNotMatch(out, /room pid/);
    assert.equal(fs.existsSync(path.join(dir, 'launched')), false, 'Chrome was not launched');
    assert.equal(fs.existsSync(path.join(dir, 'out')), false, 'no report');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cueBands: only a focus style that changes and paints is a cue; its band is the ring round the box', () => {
  const el = (over = {}) => {
    const c = { x: 10, y: 10, w: 20, h: 10, os: 'none', ow: 0, oc: 'rgb(0, 0, 0)', oo: 0, sh: 'none', bc: 'b', bw: 0, bg: 'rgba(0, 0, 0, 0)', ...over };
    c.sig = [c.os, c.ow, c.oc, c.oo, c.sh, c.bc, c.bg].join('|');
    return c;
  };
  // No style change (the reviewer's plain button next to a strip that repaints on blur): no cue at all.
  assert.deepEqual(cueBands([el()], [el()]), []);
  // An outline that turns transparent or zero-width on focus is not a cue.
  assert.deepEqual(cueBands([el({ os: 'solid', ow: 2, oc: 'rgba(0, 0, 0, 0)' })], [el()]), []);
  assert.deepEqual(cueBands([el({ os: 'solid', ow: 0, oc: 'rgb(255, 0, 0)' })], [el()]), []);
  // A 2px ring at a 2px offset: its band runs from 1px outside the box to 5px outside, not over the box or beyond.
  const [ring] = cueBands([el({ os: 'solid', ow: 2, oc: 'rgb(255, 102, 116)', oo: 2 })], [el()]);
  assert.ok(ring);
  assert.equal(inBands([ring], 15, 15), false, 'inside the box');
  assert.equal(inBands([ring], 7, 15), true, '3px left of the box: the ring');
  assert.equal(inBands([ring], 3, 15), false, '7px out: past the ring');
  // A box-shadow ring, a border change and a background change are cues too.
  assert.equal(cueBands([el({ sh: 'rgb(255, 0, 0) 0px 0px 0px 3px' })], [el()]).length, 1);
  assert.equal(cueBands([el({ bc: 'c', bw: 2 })], [el({ bw: 2 })]).length, 1);
  assert.equal(cueBands([el({ bg: 'rgb(40, 40, 46)' })], [el()]).length, 1);
});

test('a plain button next to a strip that repaints on blur has no visible focus indicator; a ringed one does', {
  skip: chrome ? false : 'set CHROME to run the focus-cue fixture',
  timeout: 60_000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-cue-'));
  const profile = path.join(dir, 'profile');
  seedProfile(profile);
  const env = chromeEnv(dir);
  const browser = await start(chrome, chromeArgs(profile), { stdio: 'ignore', env, detached: true });
  try {
    const { tab } = await connect(profile);
    await Promise.all(['Page.enable', 'Accessibility.enable'].map((m) => tab.send(m)));
    // Each button sits flush against a strip that flips between black and white whenever the button blurs.
    const page = (buttonCss) => `<!doctype html><style>body { margin: 20px; background: #0c0c0e; } button { ${buttonCss} }
      .row { display: flex; } .strip { width: 60px; height: 40px; background: #000; }</style>
      <div class="row"><button id="a">Plain</button><div class="strip" id="s"></div></div>
      <script>document.getElementById('a').addEventListener('blur', () => { const s = document.getElementById('s'); s.style.background = s.style.background === 'white' ? '#000' : 'white'; });</script>`;
    const measure = async (css) => {
      await tab.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(page(css))}` });
      for (let i = 0; i < 50 && !(await tab.eval('document.readyState === "complete" && !!document.getElementById("a")').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
      const cycle = await tabCycle(tab, { max: 6 });
      return cycle.stops.find((s) => s.name === 'Plain')?.indicator;
    };
    const plain = await measure('outline: none !important;');
    assert.ok(plain, 'the plain button was reached');
    assert.notEqual(plain.verdict, 'visible', JSON.stringify(plain));
    assert.equal(plain.cues, 0);
    const ringed = await measure('outline: none; } button:focus-visible { outline: 2px solid #ff6674; outline-offset: 2px;');
    assert.equal(ringed?.verdict, 'visible', JSON.stringify(ringed));
    tab.ws.close();
  } finally {
    await stop(browser, { group: true });
    dropChromeEnv(env, dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// --- round 5: a focus style that paints nothing is not a cue ---

test('paintedShadows and cueBands: transparent, zero-size or inset-zero shadows and transparent borders are not cues', () => {
  assert.deepEqual(paintedShadows('none'), []);
  assert.deepEqual(paintedShadows('rgba(0, 0, 0, 0) 0px 0px 0px 4px'), []);
  assert.deepEqual(paintedShadows('rgb(255, 102, 116) 0px 0px 0px 0px'), []);
  assert.deepEqual(paintedShadows('rgb(255, 102, 116) 0px 0px 0px 0px inset'), []);
  assert.deepEqual(paintedShadows('rgba(0, 0, 0, 0) 0px 0px 0px 4px, rgb(255, 102, 116) 0px 0px 0px 2px').map((s) => s.reach), [2]);
  assert.deepEqual(paintedShadows('rgb(0, 0, 0) 0px 2px 0px 0px').map((s) => s.reach), [2]);
  const el = (over = {}) => {
    const c = { x: 10, y: 10, w: 20, h: 10, os: 'none', ow: 0, oc: 'rgb(0, 0, 0)', oo: 0, sh: 'none', bc: 'b', bcol: ['rgb(0, 0, 0)'], bw: 0, bg: 'rgba(0, 0, 0, 0)', ...over };
    c.sig = [c.os, c.ow, c.oc, c.oo, c.sh, c.bc, c.bg].join('|');
    return c;
  };
  assert.deepEqual(cueBands([el({ sh: 'rgba(0, 0, 0, 0) 0px 0px 0px 4px' })], [el()]), []);
  assert.deepEqual(cueBands([el({ sh: 'rgb(255, 102, 116) 0px 0px 0px 0px inset' })], [el()]), []);
  // A transparent layer added next to the same painted layer changes nothing that paints.
  assert.deepEqual(cueBands([el({ sh: 'rgba(0, 0, 0, 0) 0px 0px 0px 4px, rgb(1, 2, 3) 0px 0px 0px 2px' })], [el({ sh: 'rgb(1, 2, 3) 0px 0px 0px 2px' })]), []);
  assert.deepEqual(cueBands([el({ bc: 'c', bw: 2, bcol: ['rgba(0, 0, 0, 0)'] })], [el({ bw: 2 })]), []);
  assert.equal(cueBands([el({ sh: 'rgb(255, 102, 116) 0px 0px 0px 3px' })], [el()]).length, 1);
});

test('transparent focus styles next to a strip that repaints on blur are not visible; a real ring is', {
  skip: chrome ? false : 'set CHROME to run the focus-cue fixture',
  timeout: 90_000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-clear-'));
  const profile = path.join(dir, 'profile');
  seedProfile(profile);
  const env = chromeEnv(dir);
  const browser = await start(chrome, chromeArgs(profile), { stdio: 'ignore', env, detached: true });
  try {
    const { tab } = await connect(profile);
    await Promise.all(['Page.enable', 'Accessibility.enable'].map((m) => tab.send(m)));
    const page = (focusCss) => `<!doctype html><style>body { margin: 20px; background: #0c0c0e; } button { outline: none; }
      button:focus-visible { ${focusCss} } .row { display: flex; } .strip { width: 60px; height: 40px; background: #000; }</style>
      <div class="row"><button id="a">Plain</button><div class="strip" id="s"></div></div>
      <script>document.getElementById('a').addEventListener('blur', () => { const s = document.getElementById('s'); s.style.background = s.style.background === 'white' ? '#000' : 'white'; });</script>`;
    const measure = async (css) => {
      await tab.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(page(css))}` });
      for (let i = 0; i < 50 && !(await tab.eval('document.readyState === "complete" && !!document.getElementById("a")').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
      return (await tabCycle(tab, { max: 6 })).stops.find((s) => s.name === 'Plain')?.indicator;
    };
    for (const css of [
      'box-shadow: 0 0 0 4px transparent;',
      'box-shadow: 0 0 0 4px rgba(255, 102, 116, 0);',
      'box-shadow: inset 0 0 0 0 #ff6674;',
      'outline: 2px solid transparent; outline-offset: 2px;',
      'outline: 0px solid #ff6674; outline-offset: 2px;',
    ]) {
      const got = await measure(css);
      assert.ok(got, `reached the button (${css})`);
      assert.notEqual(got.verdict, 'visible', `${css} ${JSON.stringify(got)}`);
      assert.equal(got.cues, 0, css);
    }
    for (const css of ['outline: 2px solid #ff6674; outline-offset: 2px;', 'box-shadow: 0 0 0 3px #ff6674;']) {
      const got = await measure(css);
      assert.equal(got?.verdict, 'visible', `${css} ${JSON.stringify(got)}`);
      assert.ok(got.best >= 3, css);
    }
    tab.ws.close();
  } finally {
    await stop(browser, { group: true });
    dropChromeEnv(env, dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// --- round 5 addendum: every Chrome launch passes the version gate; an 8px transparent shadow is no cue ---

test('every headless Chrome launch goes through the version gate: a Chrome 151 stand-in is never launched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-gate-'));
  try {
    const log = path.join(dir, 'calls.log');
    // Answers --version as the given build and logs every other call: each logged line is a launch.
    const standIn = (name, version) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, `#!${process.execPath}\nconst fs = require('fs');\nif (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\nfs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + ' ' + process.argv.slice(2).join(' ') + '\\n');\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
      return file;
    };
    const old = standIn('chrome151', 'Chromium 151.0.7922.108');
    // The same call the test fixtures make.
    await assert.rejects(start(old, chromeArgs(path.join(dir, 'p151')), { stdio: 'ignore', detached: true }), /Chrome 151 .* is older than 158/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', '', 'zero headless launches of Chrome 151');

    // A supported build is launched once, with the walker's headless flags.
    const ok = standIn('chrome158', 'Google Chrome 158.0.8127.108');
    const child = await start(ok, chromeArgs(path.join(dir, 'p158')), { stdio: 'ignore', detached: true });
    for (let i = 0; i < 40 && !fs.existsSync(log); i++) await new Promise((r) => setTimeout(r, 50));
    await stop(child, { group: true });
    const launches = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(launches.length, 1);
    assert.match(launches[0], /^chrome158 --headless=new .*--use-mock-keychain --password-store=basic/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an 8px transparent focus shadow next to a strip that repaints on blur is not a visible indicator', {
  skip: chrome ? false : 'set CHROME to run the focus-cue fixture',
  timeout: 60_000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-clear8-'));
  const profile = path.join(dir, 'profile');
  seedProfile(profile);
  const env = chromeEnv(dir);
  const browser = await start(chrome, chromeArgs(profile), { stdio: 'ignore', env, detached: true });
  try {
    const { tab } = await connect(profile);
    await Promise.all(['Page.enable', 'Accessibility.enable'].map((m) => tab.send(m)));
    const html = `<!doctype html><style>body { margin: 20px; background: #0c0c0e; } button { outline: none; }
      button:focus-visible { box-shadow: 0 0 0 8px transparent; } .row { display: flex; } .strip { width: 60px; height: 40px; background: #000; }</style>
      <div class="row"><button id="a">Plain</button><div class="strip" id="s"></div></div>
      <script>document.getElementById('a').addEventListener('blur', () => { const s = document.getElementById('s'); s.style.background = s.style.background === 'white' ? '#000' : 'white'; });</script>`;
    await tab.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(html)}` });
    for (let i = 0; i < 50 && !(await tab.eval('document.readyState === "complete" && !!document.getElementById("a")').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
    const got = (await tabCycle(tab, { max: 6 })).stops.find((s) => s.name === 'Plain')?.indicator;
    assert.ok(got, 'reached the button');
    assert.equal(got.verdict, 'none', JSON.stringify(got));
    assert.equal(got.cues, 0);
    tab.ws.close();
  } finally {
    await stop(browser, { group: true });
    dropChromeEnv(env, dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// --- round 6: Chrome's other computed colour forms; the version gate holds for every fixture in this file ---

test('colorAlpha reads the alpha of every colour form Chrome computes; oklch shadows and outlines are cues', () => {
  for (const [text, alpha] of [
    ['rgb(255, 102, 116)', 1], ['rgba(0, 0, 0, 0)', 0], ['rgba(1, 2, 3, 0.5)', 0.5], ['rgb(1 2 3 / 0)', 0], ['transparent', 0],
    ['oklch(0.72 0.17 18)', 1], ['oklch(0.72 0.17 18 / 0)', 0], ['oklch(0.72 0.17 18 / 0.5)', 0.5], ['oklch(0.72 0.17 18 / 40%)', 0.4],
    ['oklch(0.7 none 20)', 1], ['oklch(0.7 0.2 20 / none)', 0], ['oklab(0.7 0.1 0.1)', 1], ['oklab(0.7 0.1 0.1 / 0)', 0],
    ['lab(50 40 30)', 1], ['lab(50 40 30 / 0)', 0], ['lch(50 40 30)', 1], ['lch(50 40 30 / 0)', 0],
    ['color(srgb 1 0 0)', 1], ['color(srgb 1 0 0 / 0)', 0], ['color(display-p3 1 0 0 / 0.25)', 0.25], ['color(xyz-d65 0.4 0.2 0.1)', 1],
  ]) assert.equal(colorAlpha(text), alpha, text);
  // Not a colour Chrome computes: null, which no caller counts as a cue.
  for (const text of ['', 'none', 'red', 'rgb(1, 2)', 'oklch(1, 2, 3)', 'color-mix(in srgb, red, blue)', 'oklch(1 2 3 / 0 / 1)']) assert.equal(colorAlpha(text), null, text);

  assert.deepEqual(paintedShadows('oklch(0.72 0.17 18) 0px 0px 0px 3px').map((s) => s.reach), [3]);
  assert.deepEqual(paintedShadows('oklch(0.72 0.17 18 / 0) 0px 0px 0px 4px'), []);
  assert.deepEqual(paintedShadows('lab(50 40 30 / 0) 0px 0px 0px 4px, color(display-p3 1 0 0) 0px 0px 0px 2px').map((s) => s.reach), [2]);
  const el = (over = {}) => {
    const c = { x: 10, y: 10, w: 20, h: 10, os: 'none', ow: 0, oc: 'rgb(0, 0, 0)', oo: 0, sh: 'none', bc: 'b', bcol: ['rgb(0, 0, 0)'], bw: 0, bg: 'rgba(0, 0, 0, 0)', ...over };
    c.sig = [c.os, c.ow, c.oc, c.oo, c.sh, c.bc, c.bg].join('|');
    return c;
  };
  assert.equal(cueBands([el({ sh: 'oklch(0.72 0.17 18) 0px 0px 0px 3px' })], [el()]).length, 1);
  assert.equal(cueBands([el({ os: 'solid', ow: 2, oc: 'oklch(0.72 0.17 18)', oo: 2 })], [el()]).length, 1);
  assert.equal(cueBands([el({ bg: 'oklab(0.3 0 0)' })], [el()]).length, 1);
  assert.deepEqual(cueBands([el({ sh: 'oklch(0.72 0.17 18 / 0) 0px 0px 0px 4px' })], [el()]), []);
  assert.deepEqual(cueBands([el({ os: 'solid', ow: 2, oc: 'oklch(0.72 0.17 18 / 0)' })], [el()]), []);
  assert.deepEqual(cueBands([el({ bc: 'c', bw: 2, bcol: ['color(srgb 1 0 0 / 0)'] })], [el({ bw: 2 })]), []);
});

test('oklch, lab and display-p3 focus rings are visible from their painted pixels; their transparent twins are not', {
  skip: chrome ? false : 'set CHROME to run the focus-cue fixture',
  timeout: 120_000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-oklch-'));
  const profile = path.join(dir, 'profile');
  seedProfile(profile);
  const env = chromeEnv(dir);
  const browser = await start(chrome, chromeArgs(profile), { stdio: 'ignore', env, detached: true });
  try {
    const { tab } = await connect(profile);
    await Promise.all(['Page.enable', 'Accessibility.enable'].map((m) => tab.send(m)));
    // Every colour form a stylesheet can write comes back from getComputedStyle in a form colorAlpha reads.
    const forms = ['#ff6674', 'hsl(355 100% 70% / 0)', 'hwb(355 40% 0%)', 'oklch(0.72 0.17 18)', 'oklch(0.72 0.17 18 / 0)', 'oklch(0.7 0.2 20 / none)',
      'oklab(0.7 0.1 0.1)', 'lab(60% 60 30 / 0)', 'lch(60% 60 30)', 'color(display-p3 1 0.4 0.45)', 'color(srgb 1 0 0 / 0)', 'color(xyz 0.4 0.2 0.1)',
      'color-mix(in oklch, #ff6674, blue)', 'color-mix(in srgb, red 50%, transparent)', 'oklch(from #ff6674 l c h / 0)', 'light-dark(#ff6674, oklch(0.5 0.1 100))', 'currentcolor', 'transparent'];
    const computed = await tab.eval(`(${JSON.stringify(forms)}).map((v) => { const d = document.createElement('div'); document.body.append(d);
      d.style.boxShadow = '0 0 0 3px ' + v; d.style.outlineColor = v; d.style.backgroundColor = v; d.style.borderTopColor = v;
      const s = getComputedStyle(d); const out = [s.boxShadow, s.outlineColor, s.backgroundColor, s.borderTopColor]; d.remove(); return out; })`);
    computed.forEach(([shadow, ...colors], i) => {
      for (const c of colors) assert.notEqual(colorAlpha(c), null, `${forms[i]} computes to ${c}`);
      assert.equal(paintedShadows(shadow).length, colorAlpha(colors[0]) > 0 ? 1 : 0, `${forms[i]}: ${shadow}`);
    });

    // A button flush against a strip that flips black/white whenever the button blurs: a repaint next to the button
    // that is not its cue.
    const page = (focusCss) => `<!doctype html><style>body { margin: 20px; background: #0c0c0e; } button { outline: none; }
      button:focus-visible { ${focusCss} } .row { display: flex; } .strip { width: 60px; height: 40px; background: #000; }</style>
      <div class="row"><button id="a">Plain</button><div class="strip" id="s"></div></div>
      <script>document.getElementById('a').addEventListener('blur', () => { const s = document.getElementById('s'); s.style.background = s.style.background === 'white' ? '#000' : 'white'; });</script>`;
    const measure = async (css) => {
      await tab.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(page(css))}` });
      for (let i = 0; i < 50 && !(await tab.eval('document.readyState === "complete" && !!document.getElementById("a")').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
      return (await tabCycle(tab, { max: 6 })).stops.find((s) => s.name === 'Plain')?.indicator;
    };
    for (const css of [
      'box-shadow: 0 0 0 3px oklch(0.72 0.17 18);',
      'outline: 2px solid oklch(0.72 0.17 18); outline-offset: 2px;',
      'box-shadow: 0 0 0 3px lab(60% 60 30);',
      'box-shadow: 0 0 0 3px color(display-p3 1 0.4 0.45);',
      'box-shadow: 0 0 0 3px color-mix(in oklch, #ff6674, white 10%);',
    ]) {
      const got = await measure(css);
      assert.equal(got?.verdict, 'visible', `${css} ${JSON.stringify(got)}`);
      assert.ok(got.best >= 3, `${css} ${JSON.stringify(got)}`);
      assert.ok(got.cues >= 1, css);
    }
    for (const css of [
      'box-shadow: 0 0 0 4px oklch(0.72 0.17 18 / 0);',
      'box-shadow: 0 0 0 8px oklch(0.7 0.2 20 / none);',
      'outline: 2px solid oklab(0.7 0.1 0.1 / 0); outline-offset: 2px;',
      'box-shadow: 0 0 0 4px lch(60% 60 30 / 0);',
      'box-shadow: 0 0 0 4px color(srgb 1 0.4 0.45 / 0);',
    ]) {
      const got = await measure(css);
      assert.ok(got, `reached the button (${css})`);
      assert.equal(got.verdict, 'none', `${css} ${JSON.stringify(got)}`);
      assert.equal(got.cues, 0, css);
    }
    tab.ws.close();
  } finally {
    await stop(browser, { group: true });
    dropChromeEnv(env, dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Runs this whole file again in a child with CHROME pointing at a Chrome 151 stand-in that logs every call but
// --version. The Tab-cycle and focus-cue fixtures must each fail on the version gate, and nothing may be launched.
test('with a Chrome 151 stand-in, no fixture in this file launches Chrome: each fails on the version gate', {
  skip: process.env.KW_GATE_CHILD ? 'runs in the parent only' : false,
  timeout: 120_000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kw-gate151-'));
  try {
    const log = path.join(dir, 'launches.log');
    const old = path.join(dir, 'chrome151');
    fs.writeFileSync(old, `#!${process.execPath}\nconst fs = require('fs');\nif (process.argv.includes('--version')) { console.log('Chromium 151.0.7922.108'); process.exit(0); }\nfs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1', fileURLToPath(import.meta.url)], {
      env: cleanEnv({ CHROME: old, KW_GATE_CHILD: '1' }), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.notEqual(code, 0, 'the fixtures fail on the old Chrome');
    const launches = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    assert.equal(launches, '', 'zero headless launches of Chrome 151');
    for (const name of [
      'tabCycle: clean cycles pass',
      'a plain button next to a strip that repaints on blur',
      'transparent focus styles next to a strip that repaints on blur',
      'an 8px transparent focus shadow next to a strip',
      'oklch, lab and display-p3 focus rings are visible',
    ]) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(out, new RegExp(`^\\s*not ok \\d+ - ${escaped}`, 'm'), `${name}: failed on the gate, not passed or skipped`);
    }
    assert.match(out, /Chrome 151 .* is older than 158/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
