#!/usr/bin/env node
// Whole-room click sweep. Every visible control in every view, at 1280x900 and 390x844, must do something real.
// No new dependency: Chrome over the DevTools socket, as in shots.mjs and ui-smoke.mjs.
//
//   node scripts/qa-sweep.mjs [--root <checkout>] [--label main] [--out <dir>] [--shots <dir>]
//                             [--views entrance,home,...] [--sizes 1280x900,390x844] [--owners owned.txt] [--warn]
//
// Safety: the room runs on 127.0.0.1 from a scratch DATA_DIR and a scratch HOME, with a PATH that holds only node and
// the system bins, so no seat CLI can start. In the browser every request that is not GET is answered by a stub unless
// it is on SAFE_MUTATIONS (local scratch writes only). Chrome cannot resolve any host but 127.0.0.1.
// Chrome: CHROME_PATH, else CHROME, else the first one found on this machine. Always --use-mock-keychain --password-store=basic.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Tab, freePort } from './shots.mjs';
import { seed as smokeSeed } from './ui-smoke.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1'; // loopback only, like the room (src/server.js HOST)

// 1600x1000 is looked at, not clicked: a screenshot and the sideways-scroll check for every view.
export const SIZES = [{ width: 1280, height: 900, mobile: false }, { width: 390, height: 844, mobile: true }, { width: 1600, height: 1000, mobile: false, shotsOnly: true }];
export const CHROME_FLAGS = ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--use-mock-keychain',
  '--password-store=basic', '--no-first-run', '--no-default-browser-check',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
// Request failures that come from the sweep's own Chrome running short, not from the room.
export const INFRA_NET = /ERR_INSUFFICIENT_RESOURCES|ERR_OUT_OF_MEMORY|ERR_NETWORK_IO_SUSPENDED|ERR_NO_BUFFER_SPACE/;
export const WINDOW_MS = 1000; // a control has this long to show any effect; later is a failure
export const SLOW_MS = 3000; // watched this long, so a late effect is reported as late rather than dead
export const COME_BACK_MS = 6000; // a control listed earlier gets this long to come back after a reload before it counts as left
export const REVEAL_BUDGET_MS = 45000; // per room, for replaying openers before a fresh room
export const MAX_FRESH_STARTS = 30; // fresh rooms per view to reach controls a click hid
export const NAV_SETTLE_MS = 1500; // a navigation is measured for this long
export const CLS_LIMIT = 0.05;
export const FRAME_GAP_MS = 50;

// ---------------------------------------------------------------------------------------------------------------
// Pure parts (unit-tested in test/qa-sweep.test.js)
// ---------------------------------------------------------------------------------------------------------------

// Never clicked: by label, or by a data attribute a lane can set on purpose.
export const DESTRUCTIVE_LABEL = /\b(delete|withdraw|remove|forget|revoke|erase|wipe|purge|kill|unpublish)\b/i;
export const DESTRUCTIVE_ATTRS = ['data-destructive', 'data-danger', 'data-qa-skip'];
// Clicked last inside their surface, so the surface's other controls are swept first.
export const CLOSING_LABEL = /^(close|cancel|dismiss|done|back|hide|not now|×|✕|x)\b/i;
// Needs text first; the sweep fills empty fields in the same form before clicking.
export const NEEDS_INPUT_LABEL = /^(add|save|send|open chat|start|create|post|ask|submit|steer|leave|note|search|go|rename|set|confirm)\b/i;

export function normalizeName(name) {
  return String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

// desc: { tag, type, role, name, href, attrs: {name: value}, disabled, pageOrigin }
// -> { kind, action, reason }. action: click | skip-destructive | skip-disabled | check-link
export function classifyControl(desc) {
  const tag = String(desc.tag ?? '').toLowerCase();
  const role = String(desc.role ?? '').toLowerCase();
  const kind = tag === 'a' ? 'link'
    : tag === 'summary' ? 'summary'
      : tag === 'input' && /^(checkbox|radio)$/i.test(desc.type ?? '') ? desc.type.toLowerCase()
        : tag === 'button' || (tag === 'input' && /^(button|submit|reset)$/i.test(desc.type ?? '')) ? 'button'
          : role ? `role-${role}` : 'other';
  const attrs = desc.attrs ?? {};
  const marked = DESTRUCTIVE_ATTRS.find((a) => a in attrs && attrs[a] !== 'false');
  if (marked) return { kind, action: 'skip-destructive', reason: `${marked} attribute` };
  const name = normalizeName(desc.name);
  if (DESTRUCTIVE_LABEL.test(name)) return { kind, action: 'skip-destructive', reason: `label "${name}"` };
  if (desc.disabled) return { kind, action: 'skip-disabled', reason: 'disabled' };
  if (kind === 'link') {
    const href = String(desc.href ?? '');
    if (/^javascript:/i.test(href)) return { kind, action: 'click', reason: 'script link' };
    let url;
    try { url = new URL(href, desc.pageOrigin || 'http://127.0.0.1/'); } catch { return { kind, action: 'check-link', reason: 'unparseable href' }; }
    // Another port on this machine (a shelf page) is clicked for real: the sweep records where it would open
    // and blocks the load, so nothing leaves the scratch room. Any other host is only listed.
    if (desc.pageOrigin && url.origin !== new URL(desc.pageOrigin).origin) {
      return LOOPBACK.test(url.hostname) ? { kind, action: 'click', reason: `opens ${url.origin}` } : { kind, action: 'check-link', reason: `other origin ${url.origin}` };
    }
    if ('download' in attrs) return { kind, action: 'check-link', reason: 'download link' };
    return { kind, action: 'click', reason: 'same-origin link' };
  }
  return { kind, action: 'click', reason: '' };
}

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;

// A family is a repeated control: same section, same structural path with indexes and digits removed.
export function familyOf(section, exactPath) {
  return `${section}|${String(exactPath).replace(/:nth-of-type\(\d+\)/g, '').replace(/\d+/g, '#')}`;
}

// Order: controls inside the open top layer first, then by document order, closing controls last.
export function pickNext(candidates, seen) {
  const open = candidates.filter((c) => !seen.has(c.key));
  if (!open.length) return null;
  const rank = (c) => (c.inTop ? 0 : 2) + (CLOSING_LABEL.test(normalizeName(c.name)) ? 1 : 0);
  return open.reduce((best, c) => (rank(c) < rank(best) ? c : best), open[0]);
}

// Requests in the browser. GET reads go through; writes go through only when they touch scratch data and nothing else.
export const SAFE_MUTATIONS = [
  /^\/api\/shelf(?:\/|$)/,
  /^\/api\/chats$/, // a new chat or the shared thread: one scratch record, no seat is contacted until a message is sent
  /^\/api\/house\/while-away\/dismiss$/,
  /^\/api\/chats\/[^/]+\/(?:archive|restore|read)$/,
  /^\/api\/inbox\/(?:park|unpark)$/,
  /^\/api\/voice\/speak$/, // the room's KOKORO_URL is the sweep's fake Kokoro; the scratch HOME's read-aloud CLI is a tripwire
  /^\/api\/slate\/(?:memory|taste|corrections)$/,
];
export function requestPolicy(method, pathname) {
  const m = String(method).toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'pass';
  if (m !== 'DELETE' && SAFE_MUTATIONS.some((re) => re.test(pathname))) return 'pass';
  return 'stub';
}
// Stubs whose caller renders the response: answer with the room's current state from a read-only route instead.
export const STUB_MIRRORS = [[/^\/api\/inbox\/act$/, '/api/inbox']];
export function stubMirror(pathname) {
  return STUB_MIRRORS.find(([re]) => re.test(pathname))?.[1] ?? null;
}
export function stubResponse(method, pathname, accept = '') {
  if (/text\/event-stream/.test(accept)) {
    return { status: 200, type: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'error', error: 'QA sweep stub: nothing was sent to a seat.' })}\n\n` };
  }
  return { status: 200, type: 'application/json', body: JSON.stringify({ ok: true, qaStub: true, method, path: pathname }) };
}

// Background reads that interaction itself can trigger (focus, pointerdown) and that never prove a control works.
export const BACKGROUND_GETS = [/^\/api\/house\/while-away$/, /^\/api\/events(?:\/|$)/, /\/stream$/, /^\/api\/room-scene$/];

// obs: what changed between the mark before the click and now. -> { alive, signals: [string] }
export function didSomething(obs, ambient = { muts: new Set(), gets: new Set() }) {
  const signals = [];
  if (obs.navigated) signals.push('navigated');
  if (obs.hrefChanged) signals.push('url');
  if (obs.histDelta > 0) signals.push('history');
  if (obs.jsDialog) signals.push('js-dialog');
  if (obs.newTarget) signals.push(`new-tab ${obs.newTarget}`);
  if (obs.blockedLoad) signals.push(`opens ${obs.blockedLoad}`);
  if (obs.opens) signals.push(`window.open ${obs.openUrl ?? ''}`.trim());
  if (obs.toggles) signals.push('toggle');
  if (obs.ariaChanged?.length) signals.push(`state ${obs.ariaChanged.join(',')}`);
  if (obs.focusMoved) signals.push('focus');
  if (obs.clip) signals.push('clipboard');
  if (obs.audio) signals.push('audio');
  if (obs.speech) signals.push('speech');
  if (obs.downloads) signals.push('download');
  if (obs.scrolled) signals.push('scroll');
  const writes = (obs.requests ?? []).filter((r) => !/^(GET|HEAD|OPTIONS)$/i.test(r.method));
  const reads = (obs.requests ?? []).filter((r) => /^(GET|HEAD)$/i.test(r.method)
    && !ambient.gets.has(r.path) && !BACKGROUND_GETS.some((re) => re.test(r.path)));
  if (writes.length) signals.push(`request ${writes.map((r) => `${r.method} ${r.path}`).join(' ')}`);
  if (reads.length) signals.push(`read ${reads.map((r) => r.path).join(' ')}`);
  const muts = (obs.mutations ?? []).filter((s) => !ambient.muts.has(s) && !/@data-qa/.test(s));
  if (muts.length) signals.push(`dom ${muts.slice(0, 3).join(' ')}${muts.length > 3 ? ` +${muts.length - 3}` : ''}`);
  return { alive: signals.length > 0, signals };
}

// The page's own time from the click's first trusted input event to the first DOM change that counts (the
// sweep's polling adds up to ~100 ms to the wall clock, which matters at the 1 s line). Null when unknown.
export function firstEffectMs(obs, ambient = { muts: new Set() }) {
  if (obs.inputT == null || !obs.mutationAt) return null;
  const times = Object.entries(obs.mutationAt).filter(([s]) => !ambient.muts.has(s) && !/@data-qa/.test(s)).map(([, t]) => t);
  return times.length ? Math.max(0, Math.round(Math.min(...times) - obs.inputT)) : null;
}

// m: { shifts: [{value, input}], longTasks: [ms], frameGaps: [ms], readyMs } -> problems
export function transitionProblems(m) {
  const problems = [];
  const all = (m.shifts ?? []).reduce((s, x) => s + x.value, 0);
  const cls = (m.shifts ?? []).filter((x) => !x.input).reduce((s, x) => s + x.value, 0);
  const movers = [...new Set((m.shifts ?? []).flatMap((x) => x.sources ?? []).map((src) => src.split(' ')[0]))].slice(0, 3);
  const moved = movers.length ? `; moved: ${movers.join(', ')}` : '';
  if (cls > CLS_LIMIT) problems.push({ severity: 'error', problem: `layout shift (CLS) ${cls.toFixed(3)} > ${CLS_LIMIT}${moved}` });
  else if (all > CLS_LIMIT) problems.push({ severity: 'error', problem: `layout shift right after the click ${all.toFixed(3)} > ${CLS_LIMIT} (CLS ignores input-adjacent shifts; a person still sees it)${moved}` });
  const longs = (m.longTasks ?? []).filter((d) => d > 50);
  if (longs.length) problems.push({ severity: 'warn', problem: `long task${longs.length > 1 ? 's' : ''} ${longs.map((d) => `${Math.round(d)} ms`).join(', ')}` });
  const gaps = (m.frameGaps ?? []).filter((g) => g > FRAME_GAP_MS);
  if (gaps.length) problems.push({ severity: 'warn', problem: `dropped frames: ${gaps.length} gap(s) > ${FRAME_GAP_MS} ms, worst ${Math.round(Math.max(...gaps))} ms` });
  return problems;
}

// One read-aloud click, judged against the Kokoro contract: the page asks for audio (Accept: audio/wav),
// the room gets it from Kokoro (POST /tts) and the page plays it; with Kokoro down the room answers 503
// and the page speaks the same line with Web Speech. The desktop read-aloud CLI is never used.
// r: { kokoroUp, timeout: null|'request'|'response', status, type, askedAudio, played, silent, playFailed,
//      kokoroLines: [string], speechLines: [string], cliLines: [string], expectText, uiText }
export function readAloudVerdict(r) {
  const expected = normalizeName(r.expectText).slice(0, 40);
  const heard = (lines) => { const text = normalizeName((lines ?? []).join(' ')); return Boolean(text) && (!expected || text.includes(expected)); };
  const problems = [];
  if ((r.cliLines ?? []).length) problems.push('the room ran the read-aloud CLI (Kokoro only)');
  const answered = !r.timeout && r.status != null;
  if (!answered) {
    problems.push(r.timeout === 'response' ? 'no answer from /api/voice/speak within 20 s' : 'no POST /api/voice/speak after the click');
  } else {
    if (!r.askedAudio) problems.push('the page never asked for audio (no Accept: audio/wav)');
    const wav = r.status === 200 && /^audio\/wav\b/i.test(r.type ?? '');
    if (r.kokoroUp) {
      if (!wav) problems.push(`Kokoro is up but the room answered ${r.status}${r.type ? ` ${r.type}` : ''} with no audio`);
      else {
        if (!heard(r.kokoroLines)) problems.push(`Kokoro never got "${expected}"`);
        if (!r.played) problems.push(r.playFailed ? 'the browser refused to play the WAV' : r.silent ? 'the page started the WAV but its clock never moved (a suspended audio context plays nothing)' : 'Kokoro audio came back but the page never played it');
      }
    } else if (r.status !== 503) {
      problems.push(`Kokoro is down but the room answered ${r.status}${wav ? ' with audio that did not come from Kokoro' : ''}, not 503`);
    } else if (!heard(r.speechLines)) {
      problems.push(r.speechLines?.length ? `Web Speech said "${normalizeName(r.speechLines[0]).slice(0, 40)}", not "${expected}"` : '503 and the page did not fall back to Web Speech');
    }
  }
  if (!problems.length) return { ok: true, how: r.kokoroUp ? '200 audio/wav from Kokoro, played by the page' : '503, Web Speech spoke the line' };
  if (answered && !r.played && !(r.speechLines ?? []).length) problems.push(r.uiText ? `the page only said "${r.uiText}"` : 'nothing played and the page said nothing (silent no-op)');
  return { ok: false, problem: problems.join('; ') };
}

// A short valid PCM WAV (mono, 16-bit, 24 kHz) of silence, the shape Kokoro answers with.
export function silentWave(ms = 250, rate = 24000) {
  const data = Math.round((rate * ms) / 1000) * 2;
  const wave = Buffer.alloc(44 + data);
  wave.write('RIFF', 0, 'ascii'); wave.writeUInt32LE(36 + data, 4); wave.write('WAVE', 8, 'ascii');
  wave.write('fmt ', 12, 'ascii'); wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24); wave.writeUInt32LE(rate * 2, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36, 'ascii'); wave.writeUInt32LE(data, 40);
  return wave;
}

// A stand-in Kokoro on 127.0.0.1: POST /tts {text, voice} -> audio/wav, and a log of what it was asked to say.
// down() closes the port (Kokoro not running); up() opens it again on the same port.
export async function fakeKokoro() {
  const lines = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/tts') { res.writeHead(404).end(); return; }
      let text = ''; let voice = '';
      try { ({ text = '', voice = '' } = JSON.parse(body)); } catch { /* logged as empty */ }
      lines.push({ text: String(text), voice: String(voice) });
      const wave = silentWave();
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wave.length }).end(wave);
    });
  });
  const listen = (port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, HOST, () => { server.off('error', reject); resolve(); }); });
  await listen(0);
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    lines,
    async down() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); },
    async up() { if (!server.listening) await listen(port); },
    async close() { if (server.listening) await this.down(); },
  };
}

// Where each part of the page lives, nearest ancestor wins. [selector, section, file]
export const SECTIONS = [
  ['#tableau', 'entrance', 'src/ui/tableau.js'],
  ['#steer', 'steer desk', 'src/ui/steer.js'],
  ['#shelf', 'shelf', 'src/ui/shelf.js'],
  ['#mcp-flow', 'flow', 'src/ui/mcp-flow.js'],
  ['morning-brief', 'morning brief', 'src/ui/morning-brief.js'],
  ['#house', 'morning screen / house', 'src/ui/morning-screen.js'],
  ['#house-glance', 'house glance', 'src/ui/house-glance.js'],
  ['#office-strip', 'office strip', 'src/ui/office-strip.js'],
  ['#archived-chats', 'archive', 'src/ui/chat-archive.js'],
  ['.away-paper', 'while-away', 'src/ui/while-away.js'],
  ['#artifact-room', 'artifact room', 'src/ui/artifact-room.js'],
  ['#view-acp', 'ACP', 'src/ui/acp.js'],
  ['#composer', 'composer', 'src/ui/app.js'],
  ['#view-thread', 'thread', 'src/ui/app.js'],
  ['#lane9-inbox', 'inbox dialog', 'src/ui/lane9-inbox.js'],
  ['#view-room-inbox', 'inbox', 'src/ui/app.js'],
  ['#rail-inbox', 'inbox rail', 'src/ui/app.js'],
  ['#rail-mentions', 'mentions rail', 'src/ui/app.js'],
  ['#view-agent', 'seat profile', 'src/ui/app.js'],
  ['#now-strip', 'now strip', 'src/ui/now-strip.js'],
  ['#panel-coordinator', 'coordinator rail', 'src/ui/app.js'],
  ['#panel-slate', 'slate rail', 'src/ui/app.js'],
  ['#add-dialog', 'add agent', 'src/ui/app.js'],
  ['#voice-call', 'voice call', 'src/ui/lane12-voice.js'],
  ['.palette, #palette, [data-palette]', 'palette', 'src/ui/lane4-palette.js'],
  ['#room-threads, #threads, #agent-list', 'sidebar', 'src/ui/app.js'],
  ['[data-wave], [id^="wave-"], [class^="wave-"]', 'wave', 'src/ui/wave/'],
];

export function sectionFile(section) {
  return SECTIONS.find(([, name]) => name === section)?.[2] ?? null;
}

// owned: lines "<pr> <file>" from `gh pr diff --name-only`; -> "#248" style owners for a file (prefix match for folders)
export function parseOwned(text) {
  const map = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const [pr, file] = line.trim().split(/\s+/);
    if (!pr || !file) continue;
    if (!map.has(file)) map.set(file, new Set());
    map.get(file).add(/^\d+$/.test(pr) ? `#${pr}` : pr);
  }
  return map;
}
export function ownerFor(file, owned) {
  if (!file || !owned) return 'unowned';
  const hits = new Set();
  for (const [f, prs] of owned) if (f === file || (file.endsWith('/') && f.startsWith(file))) for (const p of prs) hits.add(p);
  return hits.size ? [...hits].sort().join(' ') : 'unowned';
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
export function findingsTable(findings) {
  const rows = ['| Sev | Control | View | Size | Problem | Owner / file |', '|---|---|---|---|---|---|'];
  for (const f of findings) {
    rows.push(`| ${cell(f.severity)} | ${cell(f.control)} | ${cell(f.view)} | ${cell(f.size)} | ${cell(f.problem)} | ${cell([f.owner, f.file].filter(Boolean).join(' '))} |`);
  }
  return rows.join('\n');
}

// Collapse the same problem on the same control across views into one row, keeping every view and size it hit.
export function mergeFindings(findings) {
  const out = new Map();
  for (const f of findings) {
    const k = `${f.severity}|${f.control}|${f.problem}`;
    const prev = out.get(k);
    if (!prev) { out.set(k, { ...f, views: new Set([f.view]), sizes: new Set([f.size]) }); continue; }
    prev.views.add(f.view); prev.sizes.add(f.size);
  }
  const rank = { error: 0, warn: 1, info: 2 };
  return [...out.values()].map((f) => ({ ...f, view: [...f.views].join(', '), size: [...f.sizes].join(', ') }))
    .sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3) || a.control.localeCompare(b.control));
}

export function parseArgs(argv) {
  const opts = { root: HERE, label: 'local', out: null, shots: null, views: null, sizes: SIZES, owners: null, warn: false, maxClicks: 400 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[++i]; };
    if (flag === '--root') opts.root = path.resolve(next());
    else if (flag === '--label') opts.label = next();
    else if (flag === '--out') opts.out = next();
    else if (flag === '--shots') opts.shots = next();
    else if (flag === '--views') opts.views = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (flag === '--owners') opts.owners = next();
    else if (flag === '--warn') opts.warn = true;
    else if (flag === '--max-clicks') opts.maxClicks = Number(next());
    else if (flag === '--sizes') {
      opts.sizes = next().split(',').map((s) => {
        const [w, h] = s.split('x').map(Number);
        if (!(w >= 200 && h >= 200)) throw new Error(`bad size ${s}`);
        return { width: w, height: h, mobile: w <= 720 };
      });
    } else throw new Error(`unknown flag ${flag}`);
  }
  return opts;
}

// Seat CLIs that must never resolve on the scratch room's PATH.
export const SEAT_CLIS = ['claude', 'codex', 'grok', 'gemini', 'cursor-agent', 'opencode', 'agy', 'kiro', 'pi', 'aider'];
export function seatOnPath(pathVar, exists = fs.existsSync) {
  for (const dir of String(pathVar ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of SEAT_CLIS) if (exists(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

export function findChrome(env = process.env, exists = fs.existsSync) {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  if (env.CHROME) return env.CHROME;
  const home = os.homedir();
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    path.join(home, '.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell'),
  ];
  return candidates.find((c) => exists(c)) ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Browser side. Each function is serialised into the page, so it must not close over anything.
// ---------------------------------------------------------------------------------------------------------------

// Runs before any app script: pins the Pacific clock, then records everything a click could cause.
function pagePreload(target) {
  const Real = Date; const shift = target - Real.now();
  class Pinned extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } }
  globalThis.Date = Pinned;
  let seedValue = 0.5; Math.random = () => (seedValue = (seedValue * 9301 + 49297) % 233280 / 233280);
  const qa = { muts: [], shifts: [], longs: [], gaps: [], speech: [], opens: [], toggles: 0, clip: 0, audio: 0, playing: 0, ended: 0, silent: 0, stops: 0, starts: [], playFailed: 0, hist: 0, downloads: 0, cands: [] };
  Object.defineProperty(globalThis, '__qa', { value: qa });
  const sig = (node) => {
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return '?';
    const parts = [];
    for (let a = el; a && parts.length < 4 && a.nodeType === 1; a = a.parentElement || a.getRootNode?.().host) {
      const cls = typeof a.className === 'string' && a.className.trim() ? '.' + a.className.trim().split(/\s+/)[0] : '';
      parts.unshift(a.id ? '#' + a.id : a.localName + cls);
      if (a.id) break;
    }
    return parts.join('>');
  };
  const record = (list) => {
    const t = performance.now();
    for (const m of list) {
      if (m.type === 'attributes' && /^data-qa/.test(m.attributeName)) continue;
      qa.muts.push([t, sig(m.target) + (m.type === 'attributes' ? '@' + m.attributeName : m.type === 'childList' ? '+' : '~')]);
    }
    if (qa.muts.length > 40000) qa.muts.splice(0, 20000);
  };
  const observe = (root) => new MutationObserver(record).observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  observe(document);
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) { const root = attach.call(this, init); try { observe(root); } catch { /* closed */ } return root; };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) qa.shifts.push([e.startTime, e.value, e.hadRecentInput, (e.sources ?? []).slice(0, 3).map((x) => `${x.node ? sig(x.node) : '?'} ${Math.round(x.previousRect.y)}->${Math.round(x.currentRect.y)}`)]); }).observe({ type: 'layout-shift', buffered: true }); } catch { /* unsupported */ }
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) qa.longs.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true }); } catch { /* unsupported */ }
  let last = null;
  const tick = (t) => { if (last != null && t - last > 50 && !document.hidden) qa.gaps.push([t, t - last]); last = t; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  if (globalThis.speechSynthesis) {
    // A deterministic stand-in: record the line and finish it, so the machine running the sweep stays quiet
    // and a missing native voice cannot stall the page.
    speechSynthesis.speak = (u) => {
      qa.speech.push(String(u?.text ?? ''));
      setTimeout(() => { try { u.dispatchEvent(new Event('start')); u.dispatchEvent(new Event('end')); } catch { /* not an utterance */ } }, 60);
    };
    speechSynthesis.cancel = () => {};
  }
  globalThis.open = (url) => { qa.opens.push(String(url ?? '')); return null; };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText = async () => { qa.clip++; };
  }
  // Sound counts as played only when its clock moves: a media element's currentTime, or a running audio
  // context's currentTime 250 ms after start. A start on a suspended context (no user activation) is silent,
  // and is counted as such. Every start is also logged with its time, for the one-cue-per-move check.
  const PLAY_CHECK_MS = 250;
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...a) {
    qa.audio++;
    qa.starts.push([performance.now(), 'media', String(this.currentSrc || this.src || '').split('/').pop()]);
    const el = this;
    this.addEventListener('playing', () => {
      const t0 = el.currentTime;
      setTimeout(() => { if (el.currentTime > t0 || el.ended) qa.playing++; else qa.silent++; }, PLAY_CHECK_MS);
    }, { once: true });
    this.addEventListener('ended', () => { qa.ended++; }, { once: true });
    const result = play.apply(this, a);
    result.catch(() => { qa.playFailed++; });
    return result;
  };
  for (const Node of [globalThis.AudioBufferSourceNode, globalThis.OscillatorNode].filter(Boolean)) {
    const start = Node.prototype.start;
    Node.prototype.start = function (...a) {
      qa.audio++;
      const ctx = this.context;
      const t0 = ctx.currentTime;
      qa.starts.push([performance.now(), 'context', ctx.state]);
      setTimeout(() => { if (ctx.state === 'running' && ctx.currentTime > t0) qa.playing++; else qa.silent++; }, PLAY_CHECK_MS);
      return start.apply(this, a);
    };
    const halt = Node.prototype.stop;
    Node.prototype.stop = function (...a) { qa.stops++; return halt.apply(this, a); };
  }
  for (const name of ['pushState', 'replaceState']) {
    const fn = history[name].bind(history);
    history[name] = (...a) => { qa.hist++; return fn(...a); };
  }
  document.addEventListener('toggle', () => { qa.toggles++; }, true);
  document.addEventListener('close', () => { qa.toggles++; }, true);
  document.addEventListener('click', (e) => { if (e.target?.closest?.('a[download]')) qa.downloads++; }, true);
  // The time of the click's own first trusted input event, so the 1 s deadline is measured in the page.
  for (const type of ['pointerdown', 'touchstart', 'mousedown']) addEventListener(type, (e) => { if (e.isTrusted && qa.inputT == null) qa.inputT = e.timeStamp; }, true);
}

// The centre of the first visible match, scrolled into view. With opener, the centre of the visible button
// that opens the closed popover holding the first match instead (null when there is none).
function pageLocate(sel, opener) {
  const centre = (e) => {
    e.scrollIntoView({ block: 'center' });
    const r = e.getBoundingClientRect(); const x = r.x + r.width / 2; const y = r.y + r.height / 2;
    const at = document.elementFromPoint(x, y);
    return { x, y, hit: !!at && (e === at || e.contains(at)) };
  };
  if (!opener) { const e = [...document.querySelectorAll(sel)].find((x) => x.checkVisibility()); return e ? centre(e) : null; }
  const pop = document.querySelector(sel)?.closest('[popover]');
  if (!pop) return null;
  const b = [...document.querySelectorAll('button, input')].find((x) => x.popoverTargetElement === pop && x.popoverTargetAction !== 'hide' && x.checkVisibility());
  return b ? centre(b) : null;
}

// Every visible control inside the open top layer (modal dialog or popover) if there is one, else inside scope.
// A scope inside the open top layer (the archive inside the phone sidebar) stays the scope.
function pageEnumerate(scopeSel, sections, selector) {
  const qa = globalThis.__qa;
  const scope = document.querySelector(scopeSel) || document.body;
  const tops = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal'))
    .concat([...document.querySelectorAll('[popover]')].filter((p) => { try { return p.matches(':popover-open'); } catch { return false; } }));
  const top = tops.filter((t) => t.checkVisibility()).pop() || null;
  const root = top && !(scope !== document.body && top.contains(scope)) ? top : scope;
  const found = [];
  const walk = (node) => {
    for (const el of node.querySelectorAll('*')) {
      if (el.matches(selector)) found.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(root);
  // The canaries may sit outside the scope (see pageCanaries); they are always listed.
  for (const el of document.querySelectorAll('[data-qa-canary]')) if (!found.includes(el)) found.push(el);
  const up = (a) => a.parentElement || a.getRootNode?.().host || null;
  const name = (el) => {
    const label = el.getAttribute('aria-label');
    if (label) return label;
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)?.textContent ?? '').join(' ').trim(); if (t) return t; }
    if (el.localName === 'input' && el.labels?.[0]) return el.labels[0].textContent;
    return el.textContent?.trim() || el.getAttribute('title') || el.value || el.querySelector?.('img[alt]')?.alt || el.localName;
  };
  const step = (a) => {
    if (a.id) return `${a.localName}#${a.id}`;
    const cls = typeof a.className === 'string' && a.className.trim() ? '.' + a.className.trim().split(/\s+/)[0] : '';
    const parent = a.parentElement;
    const same = parent ? [...parent.children].filter((c) => c.localName === a.localName) : [];
    return a.localName + cls + (same.length > 1 ? `:nth-of-type(${same.indexOf(a) + 1})` : '');
  };
  const pathOf = (el) => { const parts = []; for (let a = el; a && parts.length < 6; a = up(a)) { parts.unshift(step(a)); if (a.id) break; } return parts.join('>'); };
  const sectionOf = (el) => {
    for (let a = el; a; a = up(a)) {
      for (const [sel, section] of sections) { try { if (a.matches(sel)) return section; } catch { /* bad selector */ } }
    }
    for (let a = el; a; a = up(a)) if (a.id) return '#' + a.id;
    return 'page';
  };
  qa.cands = [];
  const out = [];
  for (const el of found) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (!top && el.closest('[inert]')) continue;
    const attrs = {};
    for (const a of el.attributes) if (/^(data-|download|target|type|aria-)/.test(a.name)) attrs[a.name] = a.value;
    const index = qa.cands.push(el) - 1;
    out.push({
      index, tag: el.localName, type: el.getAttribute('type') || '', role: el.getAttribute('role') || '',
      name: name(el).replace(/\s+/g, ' ').trim().slice(0, 80), href: el.getAttribute('href') || '', attrs,
      disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('fieldset[disabled]')),
      path: pathOf(el), section: sectionOf(el), inTop: !!top, canary: el.dataset.qaCanary || null,
    });
  }
  return { pageOrigin: location.origin, top: top ? (top.id ? '#' + top.id : top.localName) : null, controls: out };
}

// Bring one control into view, fill empty fields it needs, and say where to click and whether it is reachable there.
function pagePrepare(index, fill) {
  const el = globalThis.__qa.cands[index];
  if (!el || !el.isConnected || !el.checkVisibility()) return { gone: true };
  if (document.activeElement !== el && typeof el.focus === 'function') el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (fill) {
    const box = el.form || el.closest('form, dialog, fieldset, [role=dialog], section, details') || el.parentElement;
    for (const f of box ? box.querySelectorAll('input, textarea') : []) {
      if (f.readOnly || f.disabled || f.value || !f.checkVisibility()) continue;
      const t = (f.type || 'text').toLowerCase();
      if (!/^(text|url|search|email|number|tel|date|time|datetime-local|)$/.test(t) && f.localName !== 'textarea') continue;
      if (t === 'datetime-local' || t === 'date' || t === 'time') {
        f.value = t === 'date' ? '2026-12-31' : t === 'time' ? '10:00' : '2026-12-31T10:00';
        f.dispatchEvent(new Event('input', { bubbles: true }));
        f.dispatchEvent(new Event('change', { bubbles: true }));
        continue;
      }
      const hint = `${f.name} ${f.id} ${f.placeholder}`.toLowerCase();
      f.value = t === 'url' || /url|link|address/.test(hint) ? 'http://127.0.0.1:4310/qa' : t === 'number' ? (f.min || '1') : t === 'email' ? 'qa@example.invalid' : 'QA sweep check';
      f.dispatchEvent(new Event('input', { bubbles: true }));
      f.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  const r = el.getBoundingClientRect();
  const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
  const y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
  let reach = false;
  for (let a = hit; a; a = a.parentElement || a.getRootNode?.().host) if (a === el) { reach = true; break; }
  const desc = (n) => (n ? n.localName + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/)[0] : '') : 'nothing');
  return { x, y, reach, cover: reach ? null : desc(hit), inView: r.bottom > 0 && r.top < innerHeight };
}

function pageHit(index) {
  const el = globalThis.__qa.cands[index];
  if (!el || !el.isConnected) return { reach: false, cover: 'gone' };
  const r = el.getBoundingClientRect();
  const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
  const y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
  for (let a = hit; a; a = a.parentElement || a.getRootNode?.().host) if (a === el) return { reach: true };
  return { reach: false, cover: hit ? hit.localName + (hit.id ? '#' + hit.id : '') : 'nothing' };
}

// Snapshot just before the click; diff after it.
function pageMark(index) {
  const qa = globalThis.__qa;
  const el = qa.cands[index];
  if (el && document.activeElement !== el && typeof el.focus === 'function') el.focus({ preventScroll: true });
  const state = (e) => (e ? ['aria-expanded', 'aria-pressed', 'aria-checked', 'aria-selected', 'aria-current', 'open', 'hidden']
    .map((a) => `${a}=${e.getAttribute(a)}`).concat(`checked=${e.checked}`, `text=${(e.textContent || '').trim().slice(0, 40)}`) : []);
  qa.inputT = null;
  qa.mark = {
    t: performance.now(), href: location.href, hist: history.length + qa.hist, active: document.activeElement,
    state: state(el), el, toggles: qa.toggles, opens: qa.opens.length, clip: qa.clip, audio: qa.audio, speech: qa.speech.length,
    downloads: qa.downloads, scrollY: scrollY, stateOf: state,
  };
  return true;
}
function pageDiff() {
  const qa = globalThis.__qa; const m = qa.mark;
  if (!m) return null;
  const now = m.stateOf(m.el.isConnected ? m.el : null);
  const ariaChanged = m.el.isConnected ? now.filter((s, i) => s !== m.state[i]).map((s) => s.split('=')[0]) : ['replaced'];
  const active = document.activeElement;
  const inside = (a, b) => { for (let x = a; x; x = x.parentElement || x.getRootNode?.().host) if (x === b) return true; return false; };
  return {
    hrefChanged: location.href !== m.href, histDelta: history.length + qa.hist - m.hist,
    focusMoved: active !== m.active && active !== document.body && !inside(active, m.el) && !inside(m.el, active),
    ariaChanged, toggles: qa.toggles - m.toggles, opens: qa.opens.length - m.opens, openUrl: qa.opens[qa.opens.length - 1],
    clip: qa.clip - m.clip, audio: qa.audio - m.audio, speech: qa.speech.length - m.speech, downloads: qa.downloads - m.downloads,
    scrolled: Math.abs(scrollY - m.scrollY) > 40,
    mutations: [...new Set(qa.muts.filter(([t]) => t >= m.t).map(([, s]) => s))],
    mutationAt: qa.muts.filter(([t]) => t >= m.t).reduce((o, [t, s]) => { if (!(s in o)) o[s] = t; return o; }, {}),
    inputT: qa.inputT,
    elapsed: performance.now() - m.t,
  };
}
function pageMetricsSince(t0, t1) {
  const qa = globalThis.__qa;
  const inWin = ([t]) => t >= t0 && t <= t1;
  return {
    shifts: qa.shifts.filter(inWin).map(([, value, input, sources]) => ({ value, input, sources })),
    longTasks: qa.longs.filter(inWin).map(([, d]) => d),
    frameGaps: qa.gaps.filter(inWin).map(([, g]) => g),
  };
}
function pageAmbient(t0) {
  return [...new Set(globalThis.__qa.muts.filter(([t]) => t >= t0).map(([, s]) => s))];
}
// The canaries sit on top of everything: in the open top layer if there is one (a modal makes the rest inert),
// else on the body, so a fixed sheet inside the page (the phone's away paper) cannot cover them. A page that
// hides the rest of the body (the entrance) gets them inside the view's scope. They stay in the first place
// where a person could see and hit them.
function pageCanaries(scopeSel) {
  const tops = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal'))
    .concat([...document.querySelectorAll('[popover]')].filter((p) => { try { return p.matches(':popover-open'); } catch { return false; } }));
  const places = [tops.filter((t) => t.checkVisibility()).pop(), document.body, scopeSel && document.querySelector(scopeSel)].filter(Boolean);
  const host = document.createElement('div');
  host.setAttribute('data-qa-canary-host', '');
  host.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;display:flex;gap:4px';
  const dead = document.createElement('button');
  dead.type = 'button'; dead.textContent = 'qa dead canary'; dead.dataset.qaCanary = 'dead';
  const live = document.createElement('button');
  live.type = 'button'; live.textContent = 'qa live canary'; live.dataset.qaCanary = 'live';
  live.addEventListener('click', () => { live.setAttribute('aria-pressed', String(live.getAttribute('aria-pressed') !== 'true')); });
  host.append(dead, live);
  const hits = (el) => {
    if (!el.checkVisibility({ visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
  };
  for (const place of places) {
    place.append(host);
    if (hits(dead) && hits(live)) return true;
  }
  return false;
}

const call = (fn, ...args) => `(${fn})(${args.map((a) => JSON.stringify(a)).join(',')})`;

// ---------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const v = await check(); if (v) return v; } catch (e) { last = e; }
    await sleep(60);
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ''}`);
}

function start(cmd, args, options) {
  const child = spawn(cmd, args, options);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.on('error', () => {}); resolve(child); });
  });
}

// Stop by exact PID only. SIGTERM, then SIGKILL after 2 s.
async function stop(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const gone = new Promise((r) => child.once('exit', r));
  try { process.kill(child.pid); } catch { return; }
  if (await Promise.race([gone.then(() => true), sleep(2000).then(() => false)])) return;
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  await Promise.race([gone, sleep(1000)]);
}

const visible = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.checkVisibility(); })()`;
const threadReady = `${visible('#view-thread')} && !!document.querySelector('#log .msg')`;

const homeReady = `!document.documentElement.classList.contains('tableau-open') && ${visible('#view-home')}`;
// The entrance can take a while to come up on a busy machine: wait for it (or for home), then press Enter
// with a real click.
async function enterRoom(act) {
  const at = await act.waitFor(`${visible('#tableau-enter')} ? 'entrance' : (${homeReady}) ? 'home' : ''`, 15000, 'the entrance or home').catch(() => '');
  if (at === 'entrance') { await act.click('#tableau-enter'); await act.waitFor(homeReady, 15000, 'home after Enter'); }
}
// A surface that only exists in some builds (another lane's) is noted as absent, not failed.
function absent(what) { const err = new Error(`${what} is not in this build`); err.absent = true; return err; }
const openTop = "[...document.querySelectorAll('dialog[open]')].some((d) => d.checkVisibility())";

// Each view: where it starts, how to get there (setup gets real input: act.click, act.key), when it is
// ready, and what part of the page belongs to it. A surface view sweeps only its scope; when a click
// closes the surface the sweep opens it again, and the sweep fails if any eligible control in it is
// left unclicked.
export const VIEWS = {
  entrance: { url: '/', ready: `document.documentElement.classList.contains('tableau-open') && ${visible('#tableau-enter')}`, scope: '#tableau' },
  home: { url: '/', scope: 'body', setup: enterRoom, ready: homeReady },
  inbox: { url: '/#/inbox', ready: visible('#view-room-inbox'), scope: 'body' },
  thread: { url: '/#/threads/smoke-a', ready: threadReady, scope: 'body' },
  profile: { url: '/#/agents/claude', ready: visible('#view-agent'), scope: 'body' },
  acp: { url: '/#/acp', ready: visible('#view-acp'), scope: 'body' },
  slate: { url: '/slate', ready: "document.readyState === 'complete' && document.body.childElementCount > 0", scope: 'body' },
  coordinator: { url: '/coordinator', ready: "document.readyState === 'complete' && document.body.childElementCount > 0", scope: 'body' },
  // The Artifact Room, opened from an office door on home.
  artifact: {
    url: '/', scope: '#artifact-room', surface: true, ready: visible('#artifact-room'),
    setup: async (act) => { await enterRoom(act); await act.waitFor(visible('.office[data-door="artifact"]'), 15000, 'an office door'); await act.click('.office[data-door="artifact"]'); },
  },
  // The chat archive in the sidebar (the seed archives one chat), opened.
  archive: {
    url: '/', scope: '#archived-chats', surface: true, ready: visible('#archived-list'),
    setup: async (act) => { await enterRoom(act); await act.waitFor("!!document.querySelector('#archived-chats .f3-toggle')", 15000, 'the Archived toggle'); await act.click('#archived-chats .f3-toggle'); },
  },
  // The shelf's archived pages (the seed archives one page), opened.
  'shelf-archive': {
    url: '/', scope: '#shelf-archive', surface: true, ready: `!!document.querySelector('#shelf-archive')?.open && ${visible('#shelf-archived-rows')}`,
    setup: async (act) => { await enterRoom(act); await act.waitFor(visible('#shelf-archive > summary'), 15000, 'Archived pages'); await act.click('#shelf-archive > summary'); },
  },
  // Settings (W1-settings): only in builds that have its button.
  settings: {
    url: '/#/inbox', scope: 'dialog[open]', surface: true, ready: openTop,
    setup: async (act) => {
      if (!await act.waitFor(visible('#wave-settings-open'), 5000, 'the settings button').catch(() => false)) throw absent('Settings (#wave-settings-open)');
      await act.click('#wave-settings-open');
    },
  },
};
// Every one of these must be swept (clicked at least once, nothing eligible left) at each clicking size.
export const REQUIRED_VIEWS = ['entrance', 'home', 'inbox', 'thread', 'profile', 'acp', 'slate', 'coordinator', 'artifact', 'archive', 'shelf-archive', 'settings'];
const CONTROL_SELECTOR = 'button, [role=button], a[href], summary, input[type=checkbox], input[type=radio], [role=switch], [role=tab], [role=menuitem], [role=option][tabindex]';

// Requests that fail on purpose in the scratch room. Each needs a reason.
export const ALLOWED_FAILURES = [
  { path: /^\/api\/agents\/[a-z][a-z0-9-]*\/replay$/, status: [503], why: 'replay reads Board run events; the Board is pointed at a closed port' },
  { path: /^\/api\/(board|deck)(\/|$)/, status: [502, 503, 504], why: 'Board/Deck are pointed at a closed port' },
  { path: /^\/api\/inbox\/park$/, status: [400], body: /Choose a time in the future/, why: 'the page clock is pinned to 9:00 Pacific but the server runs on the real clock, so a 5 PM preset can already be past for the server (it answers "Choose a time in the future." and the dialog shows it)' },
];
export function allowedFailure({ path: p, status }) {
  return ALLOWED_FAILURES.find((a) => a.path.test(p) && (!a.status || a.status.includes(status))) ?? null;
}

function seedRoom(dir, home, readerLog) {
  smokeSeed(dir);
  // One archived chat and one archived shelf page, so both archives have something to sweep.
  const add = (file, row) => { const f = path.join(dir, file); fs.writeFileSync(f, JSON.stringify([...JSON.parse(fs.readFileSync(f, 'utf8')), row])); };
  const at = new Date(Date.UTC(2026, 11, 3, 17)).toISOString();
  add('chats.json', { id: 'smoke-old', agent: 'claude', project: { kind: 'new', name: 'Smoke old' }, createdAt: at, archivedAt: at,
    messages: [{ id: 'smoke-old-1', role: 'user', at, text: 'An old question.' }, { id: 'smoke-old-2', role: 'agent', agent: 'claude', at, text: 'An old answer.' }] });
  add('shelf.json', { id: 'shelf-old', name: 'Old status page', pitch: 'Retired last week', localUrl: 'http://127.0.0.1:4310/old', parked: false, archivedAt: at });
  // A while-away paper: the last visit was six hours ago.
  fs.writeFileSync(path.join(dir, 'while-away.json'), JSON.stringify({ lastSeenAt: new Date(Date.now() - 6 * 3600e3).toISOString(), dismissedGapStart: null }));
  // A tripwire in the scratch HOME where the desktop read-aloud CLI lives. Read aloud is Kokoro only,
  // so any line in this log is a finding.
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const reader = path.join(bin, 'read-aloud');
  fs.writeFileSync(reader, `#!/bin/sh\n{ printf '%s\\t' "$2"; cat; printf '\\n'; } >> ${JSON.stringify(readerLog)}\n`);
  fs.chmodSync(reader, 0o755);
  return reader;
}

// Clean environment for a scratch room: no hub keys, no seat binaries, Board and Deck on a closed port.
// node is linked into a scratch bin of its own, so whatever sits beside it (npm globals) stays out.
async function scratchRoomEnv({ tmp, data, home, port, kokoroUrl }) {
  const nowhere = `http://127.0.0.1:${await freePort()}`;
  const bin = path.join(tmp, 'bin');
  if (!fs.existsSync(path.join(bin, 'node'))) { fs.mkdirSync(bin, { recursive: true }); fs.symlinkSync(process.execPath, path.join(bin, 'node')); }
  const PATH = [bin, '/usr/bin', '/bin'].join(path.delimiter);
  const seat = seatOnPath(PATH);
  if (seat) throw new Error(`refusing to start: a seat CLI resolves on the scratch PATH (${seat})`);
  return {
    PATH, HOME: home, TMPDIR: tmp,
    PORT: String(port), DATA_DIR: data, ROOM_BOARD_URL: nowhere, ROOM_DECK_URL: nowhere, BOARD_BASE_URL: nowhere, DECK_BASE_URL: nowhere,
    AGENT_ROOM_DOT_CODEX_BIN: '/nonexistent/qa-sweep-no-seat', KOKORO_URL: kokoroUrl,
  };
}

// Chrome's singleton socket path must stay short; long worktree TMPDIRs break it.
function scratchTmp() {
  const tmpRoot = process.env.QA_TMP || (os.tmpdir().length > 40 ? path.join(os.homedir(), '.cache', 'qa-sweep') : os.tmpdir());
  fs.mkdirSync(tmpRoot, { recursive: true });
  return fs.mkdtempSync(path.join(tmpRoot, 'qa-'));
}

// onSpawn gets the child the moment it exists, so a signal during startup still stops it by its exact PID.
async function openChrome(chrome, profile, { onSpawn = () => {}, flags = CHROME_FLAGS } = {}) {
  const browser = await start(chrome, [...flags, '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' })
    .catch((err) => { throw new Error(`Chrome did not start (${chrome}): ${err.code ?? err.message}`); });
  onSpawn(browser);
  try {
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(target.webSocketDebuggerUrl, 20000);
    await tab.open();
    let pageId = target.id;
    let allowPages = 0; // pages the sweep opens itself (a fresh tab per room) are let through the guard
    // Every new tab (target=_blank, even with noopener) is held before its first request and closed, so a
    // link to another port can be clicked without anything loading. The page session still sees
    // Target.targetCreated, which is how a sweep records the effect.
    const version = await fetch(`http://127.0.0.1:${devtools}/json/version`).then((r) => r.json());
    const guard = new Tab(version.webSocketDebuggerUrl, 20000);
    await guard.open();
    const hear = guard.ws.onmessage;
    guard.ws.onmessage = (event) => {
      hear(event);
      const { method, params: p } = JSON.parse(event.data);
      if (method !== 'Target.attachedToTarget' || !p.waitingForDebugger) return;
      if (p.targetInfo.type === 'page' && allowPages > 0) allowPages--;
      else if (p.targetInfo.type === 'page') { guard.send('Target.closeTarget', { targetId: p.targetInfo.targetId }).catch(() => {}); return; }
      // Anything else held at start (a worker, a frame) runs on at once.
      guard.ws.send(JSON.stringify({ id: 1e9 + Math.floor(Math.random() * 1e6), sessionId: p.sessionId, method: 'Runtime.runIfWaitingForDebugger' }));
    };
    await guard.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    // A fresh tab in place of the old one: the same Tab object (and every handler on it) now talks to a new
    // page, and the old page is closed, so nothing one room's page held carries into the next. The caller
    // enables its domains again.
    const renew = async () => {
      const old = tab.ws;
      allowPages++;
      const { targetId } = await guard.send('Target.createTarget', { url: 'about:blank' });
      const ws = new WebSocket(`ws://127.0.0.1:${devtools}/devtools/page/${targetId}`);
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
      Object.assign(ws, { onmessage: old.onmessage, onerror: old.onerror, onclose: old.onclose });
      Object.assign(old, { onmessage: null, onerror: null, onclose: null });
      tab.ws = ws;
      await guard.send('Target.closeTarget', { targetId: pageId }).catch(() => {});
      try { old.close(); } catch { /* already closed */ }
      pageId = targetId;
    };
    return { browser, tab, renew };
  } catch (err) { await stop(browser); throw err; }
}

// Real input through CDP, not synthetic DOM events: the page sees isTrusted keys and a real history move.
export const KEYS = {
  Backquote: { key: '`', windowsVirtualKeyCode: 192, text: '`' },
  Escape: { key: 'Escape', windowsVirtualKeyCode: 27 },
  Enter: { key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', windowsVirtualKeyCode: 9 },
};
async function pressKey(tab, code) {
  const k = KEYS[code];
  if (!k) throw new Error(`no key ${code}`);
  await tab.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', code, ...k });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key: k.key, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
}
async function tapAt(tab, at, mobile) {
  if (mobile) {
    await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
    await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return;
  }
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await tab.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
  }
}
async function historyBack(tab) {
  const { currentIndex, entries } = await tab.send('Page.getNavigationHistory');
  if (currentIndex < 1) return false;
  await tab.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Transitions with real input. Every move is a click, a key or the browser's Back; none assigns location.hash.
// ---------------------------------------------------------------------------------------------------------------
const WORK_VIEWS = '#view-thread, #view-acp, #view-room-inbox, [data-room-view="work"]';
const workShown = `[...document.querySelectorAll(${JSON.stringify(WORK_VIEWS)})].some((v) => v.checkVisibility())`;
export const isWorkHash = (hash) => /^#\/(threads\/[^/]+|acp|inbox)(\/|$)/.test(String(hash));
const pageState = `({ hash: location.hash, mode: document.documentElement.dataset.roomMode ?? null, artifact: !!document.querySelector('#artifact-room')?.checkVisibility(), home: ${visible('#view-home')}, work: ${workShown}, veil: document.documentElement.classList.contains('crossing-vt') })`;
// The first text field in the Work view that is showing, marked and centred.
const workField = `(() => { const v = [...document.querySelectorAll(${JSON.stringify(WORK_VIEWS)})].find((x) => x.checkVisibility()); if (!v) return null; const f = [...v.querySelectorAll('textarea, input[type=text], input:not([type]), [contenteditable="true"]')].find((x) => x.checkVisibility() && !x.disabled && !x.readOnly); if (!f) return null; f.setAttribute('data-qa-field', ''); f.scrollIntoView({ block: 'center' }); const r = f.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`;
const typedLanded = `(() => { const f = document.querySelector('[data-qa-field]'); if (!f) return false; const text = 'value' in f ? f.value : f.textContent; const ok = document.activeElement === f && text.includes('q'); if (ok) { if ('value' in f) f.value = text.replace('q', ''); else f.textContent = text.replace('q', ''); } f.removeAttribute('data-qa-field'); return ok; })()`;

// The invariants after quick moves: the mode matches the address, the matching view shows, and no veil is left.
export function settledProblems(st) {
  const problems = [];
  const want = isWorkHash(st.hash) ? 'work' : 'place';
  if (st.mode && st.mode !== want) problems.push(`mode ${st.mode} does not match the address ${st.hash || '(none)'}`);
  if (want === 'work' && !st.work) problems.push(`no Work view shows at ${st.hash}`);
  if (want === 'work' && st.artifact) problems.push('the Artifact Room is still open in Work');
  if (want === 'place' && !st.home && !st.artifact) problems.push(`home does not show at ${st.hash || '(none)'}`);
  if (st.veil) problems.push('the crossing veil stayed on');
  return problems;
}

async function transitionPass({ tab, act, size, sizeLabel, add, transitions, log, label, startRoom }) {
  const base = await startRoom();
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: `${base}/` });
  await waitFor(() => tab.eval(VIEWS.entrance.ready), 15000, 'the entrance');
  await sleep(1000);
  // Asked from here, not the page, so a build without crossing logs no failed request.
  const crossing = await fetch(`${base}/ui/wave/crossing/index.js`).then((r) => r.ok, () => false);
  const record = (name, problems, extra, file) => {
    transitions.push({ view: 'transitions', size: sizeLabel, via: name, problems, ...extra });
    for (const p of problems) add({ severity: p.severity ?? 'error', control: name, view: 'transitions', size: sizeLabel, problem: `transition: ${p.problem}`, file: p.file ?? file });
  };
  // How soon after the move starts can a person type in Work: click the field, type, see the character land.
  // ms is when the attempt that landed began (the sweep's own round trips are not the page's delay), and
  // tries counts the attempts: a field that is ready at once takes the first.
  const fieldReady = async (wall) => {
    let found = false; let tries = 0;
    while (Date.now() < wall + 5000) {
      const began = Date.now();
      const at = await tab.eval(workField).catch(() => null);
      if (at) {
        found = true; tries++;
        await tapAt(tab, at, size.mobile);
        await tab.send('Input.insertText', { text: 'q' });
        if (await tab.eval(typedLanded).catch(() => false)) return { ms: began - wall, tries };
      }
      await sleep(50);
    }
    return { ms: null, found, tries };
  };
  // One measured move: layout shift, long tasks, frames, readiness within 1 s, at most one sound cue, and
  // for a move into Work, a silent Work whose text field takes typing at once.
  const move = async ({ name, prep, go, ready, file = 'src/ui/app.js', toWork = false }) => {
    try {
      if (prep) await prep();
      const t0p = await tab.eval('performance.now()');
      const cues0 = await tab.eval('__qa.starts.length');
      const wall = Date.now();
      await go();
      let readyMs = null;
      try { await waitFor(() => tab.eval(ready), 5000, name); readyMs = Date.now() - wall; } catch { /* reported below */ }
      const field = toWork && readyMs != null ? await fieldReady(wall) : null;
      await sleep(NAV_SETTLE_MS);
      const m = await tab.eval(`(${pageMetricsSince})(${t0p}, performance.now())`);
      const problems = transitionProblems(m);
      if (readyMs == null) problems.push({ severity: 'error', problem: 'destination never became ready within 5 s' });
      else if (readyMs > WINDOW_MS) problems.push({ severity: 'error', problem: `destination ready after ${readyMs} ms; the limit is ${WINDOW_MS} ms` });
      if (field && field.ms == null) problems.push(field.found ? { severity: 'error', problem: 'the Work text field never took a typed character within 5 s' } : { severity: 'warn', problem: 'no text field in the Work view to type into' });
      else if (field && (field.ms > WINDOW_MS || field.tries > 1)) problems.push({ severity: 'error', problem: `the Work text field took typing only on try ${field.tries}, ${field.ms} ms after the move began; it must take the first try within ${WINDOW_MS} ms` });
      const cues = await tab.eval(`__qa.starts.slice(${cues0})`);
      if (cues.length > 1) problems.push({ severity: 'error', problem: `${cues.length} sound cues for one move (one cue per move): ${cues.map((c) => c.slice(1).join(' ')).join(', ')}`, file: 'src/ui/wave/crossing/sound.js' });
      if (toWork && readyMs != null) {
        const late = cues.filter(([t]) => t > t0p + readyMs + 100);
        if (late.length) problems.push({ severity: 'error', problem: `a sound started after Work showed (Work is silent): ${late.map((c) => c.slice(1).join(' ')).join(', ')}`, file: 'src/ui/wave/crossing/sound.js' });
      }
      record(name, problems, { readyMs, typeMs: field?.ms ?? null, cues: cues.length, metrics: m }, file);
      log(`  ${label} ${sizeLabel} transition ${name}: ready ${readyMs ?? 'never'} ms${field ? `, typing ${field.ms ?? 'never'} ms (try ${field.tries})` : ''}, ${cues.length} cue(s), CLS ${m.shifts.filter((x) => !x.input).reduce((a, x) => a + x.value, 0).toFixed(3)}`);
    } catch (err) {
      record(name, [{ severity: 'error', problem: `move failed: ${err.message}` }], {}, file);
    }
  };
  // Escape closes the open surface and never moves the page.
  const escape = async (name, opener, shown, file) => {
    try {
      if (!await tab.eval(homeReady)) { await act.click('a.brand[href="#/"]'); await act.waitFor(homeReady, 5000, 'home'); }
      await act.click(opener);
      await act.waitFor(shown, 3000, name);
      const before = await tab.eval(pageState);
      await pressKey(tab, 'Escape');
      const problems = [];
      if (!await act.waitFor(`!(${shown})`, 2000, `${name} to close`).catch(() => false)) problems.push({ severity: 'error', problem: `Escape did not close the ${name}` });
      await sleep(500);
      const after = await tab.eval(pageState);
      if (after.hash !== before.hash || after.mode !== before.mode) problems.push({ severity: 'error', problem: `Escape on the ${name} moved the page: ${before.hash || '(none)'} ${before.mode ?? ''} -> ${after.hash || '(none)'} ${after.mode ?? ''}` });
      record(`Escape on the ${name}`, problems, { before, after }, file);
      log(`  ${label} ${sizeLabel} Escape on the ${name}: ${problems.length ? problems.map((p) => p.problem).join('; ') : `closed, stayed at ${after.hash || '(none)'} ${after.mode ?? ''}`}`);
    } catch (err) {
      record(`Escape on the ${name}`, [{ severity: 'error', problem: `check failed: ${err.message}` }], {}, file);
    }
  };

  await move({ name: 'Enter (entrance -> home)', go: () => act.click('#tableau-enter'), ready: homeReady, file: 'src/ui/tableau.js' });
  await move({ name: 'home -> thread (sidebar)', go: () => act.click('#threads [data-key="thread:smoke-a"], #room-threads [data-key="thread:smoke-a"], a[href="#/threads/smoke-a"]'), ready: threadReady, toWork: true });
  await move({ name: 'thread -> home (Back)', go: () => historyBack(tab), ready: homeReady });
  await move({ name: 'home -> inbox (Honest Now link)', go: () => act.click('#now-strip [data-now-part="inbox"]'), ready: visible('#view-room-inbox') });
  await move({ name: 'inbox -> ACP (sidebar link)', go: () => act.click('a.acp-link[href="#/acp"]'), ready: visible('#view-acp') });
  // A roster seat opens the Artifact Room; its Open profile link is the move.
  await move({
    name: 'ACP -> seat profile (roster, Open profile)', ready: visible('#view-agent'), file: 'src/ui/artifact-room.js',
    prep: async () => { await act.click('#agent-list [data-key="agent:claude"]'); await act.waitFor(visible('.artifact-room-profile'), 3000, 'Open profile'); },
    go: () => act.click('.artifact-room-profile'),
  });
  await move({ name: 'seat profile -> home (brand)', go: () => act.click('a.brand[href="#/"]'), ready: homeReady });
  await escape('Artifact Room', '.office[data-door="artifact"]', visible('#artifact-room'), 'src/ui/artifact-room.js');
  if (await tab.eval(visible('#wave-settings-open'))) await escape('Settings', '#wave-settings-open', "[...document.querySelectorAll('dialog[open]')].some((d) => d.checkVisibility())", 'src/ui/wave/settings/');
  else transitions.push({ view: 'transitions', size: sizeLabel, via: 'Escape on Settings', notRun: 'no Settings in this build (W1-settings)', problems: [] });
  if (!crossing) {
    log(`  ${label} ${sizeLabel} transitions: no crossing in this build; Backquote checks not run`);
    transitions.push({ view: 'transitions', size: sizeLabel, via: 'Backquote into Work and back, quick hands, Work silent, one cue per crossing', notRun: 'no crossing in this build (W1-crossing)', problems: [] });
    return;
  }

  const file = 'src/ui/wave/crossing/';
  if (!await tab.eval(homeReady)) await act.click('a.brand[href="#/"]');
  await act.waitFor(homeReady, 5000, 'home');
  await move({ name: 'Backquote: home -> Work', go: () => pressKey(tab, 'Backquote'), ready: `document.documentElement.dataset.roomMode === 'work' && ${workShown}`, toWork: true, file });
  await move({ name: 'Backquote: Work -> home', go: () => pressKey(tab, 'Backquote'), ready: `document.documentElement.dataset.roomMode === 'place' && ${homeReady}`, file });
  // Quick hands: Backquote twice, an office door the moment it shows, then Back. The page must settle
  // somewhere consistent.
  try {
    const cues0 = await tab.eval('__qa.starts.length');
    await pressKey(tab, 'Backquote');
    await pressKey(tab, 'Backquote');
    await act.waitFor(visible('.office[data-door="artifact"]'), 3000, 'an office door');
    await act.click('.office[data-door="artifact"]');
    await historyBack(tab);
    await sleep(NAV_SETTLE_MS);
    const st = await tab.eval(pageState);
    const cues = await tab.eval(`__qa.starts.slice(${cues0})`);
    const problems = settledProblems(st).map((problem) => ({ severity: 'error', problem: `after Backquote, Backquote, an office door and Back: ${problem}` }));
    if (cues.length > 3) problems.push({ severity: 'error', problem: `${cues.length} sound cues for three moves`, file: 'src/ui/wave/crossing/sound.js' });
    record('quick: Backquote, Backquote, office door, Back', problems, { state: st, cues: cues.length }, file);
    log(`  ${label} ${sizeLabel} transition quick sequence: ${JSON.stringify(st)}, ${cues.length} cue(s)`);
  } catch (err) {
    record('quick: Backquote, Backquote, office door, Back', [{ severity: 'error', problem: `check failed: ${err.message}` }], {}, file);
  }
}

// A seeded scratch room and one headless Chrome tab on it, for real-browser regression tests. The sweep's
// guards apply: only the scratch origin loads, and writes outside SAFE_MUTATIONS get a stub.
// onSpeak({ headers, body }) answers POST /api/voice/speak in the browser with { status, type, body: Buffer },
// so a test can play the Kokoro contract (audio/wav, or a 503) whatever the room under test does.
// Chrome runs under its normal autoplay policy, so playback needs a real click's user activation.
// Returns null when no Chrome is found.
export async function openRoom({ root = HERE, size = SIZES[0], onSpeak } = {}) {
  const chrome = findChrome();
  if (!chrome) return null;
  const tmp = scratchTmp();
  const data = fs.mkdtempSync(path.join(tmp, 'data-'));
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const profile = path.join(tmp, 'chrome');
  fs.mkdirSync(profile);
  seedRoom(data, home, path.join(home, 'reader.log'));
  const port = await freePort();
  let room; let browser;
  const close = async () => { await stop(browser); await stop(room); fs.rmSync(tmp, { recursive: true, force: true }); };
  try {
    const env = await scratchRoomEnv({ tmp, data, home, port, kokoroUrl: `http://127.0.0.1:${await freePort()}` });
    room = await start(process.execPath, ['src/server.js'], { cwd: root, env, stdio: 'ignore' });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(`${base}/`).then((r) => r.ok), 45000, 'Agent Room'); // a loaded machine can take a while to start node
    let tab;
    ({ browser, tab } = await openChrome(chrome, profile, { onSpawn: (child) => { browser = child; } }));
    const speakCalls = [];
    const stubbed = [];
    const answer = tab.ws.onmessage;
    const fulfil = (requestId, reply) => tab.send('Fetch.fulfillRequest', {
      requestId, responseCode: reply.status,
      responseHeaders: [{ name: 'content-type', value: reply.type ?? 'application/json' }],
      body: Buffer.from(reply.body ?? '').toString('base64'),
    }).catch(() => {});
    tab.ws.onmessage = (event) => {
      answer(event);
      const { method, params: p } = JSON.parse(event.data);
      if (method !== 'Fetch.requestPaused') return;
      const u = new URL(p.request.url);
      if (u.host !== new URL(base).host) { tab.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => {}); return; }
      const headers = Object.fromEntries(Object.entries(p.request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      if (onSpeak && p.request.method === 'POST' && u.pathname === '/api/voice/speak') {
        const req = { headers, body: p.request.postData ?? '' };
        speakCalls.push(req);
        fulfil(p.requestId, onSpeak(req));
        return;
      }
      if (requestPolicy(p.request.method, u.pathname) === 'pass') { tab.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {}); return; }
      stubbed.push(`${p.request.method} ${u.pathname}`);
      fulfil(p.requestId, stubResponse(p.request.method, u.pathname, headers.accept ?? ''));
    };
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    await tab.send('Fetch.enable', { patterns: ['Document', 'XHR', 'Fetch', 'Ping', 'Other'].map((resourceType) => ({ urlPattern: '*', resourceType, requestStage: 'Request' })) });
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: call(pagePreload, Date.UTC(2026, 11, 4, 9 + 8, 0)) });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.mobile });
    return {
      base, tab, speakCalls, stubbed, close,
      eval: (expr) => tab.eval(expr),
      async goto(url, ready, ms = 15000) {
        await tab.send('Page.navigate', { url: base + url });
        await waitFor(() => tab.eval(ready), ms, ready);
      },
      waitFor: (expr, ms = 8000) => waitFor(() => tab.eval(expr), ms, expr),
      // A real mouse click at the centre of the first match.
      // A real mouse click. modifiers is CDP's bitmask: Alt 1, Ctrl 2, Meta 4, Shift 8.
      async click(selector, { modifiers = 0 } = {}) {
        const at = await tab.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
        if (!at) throw new Error(`no ${selector}`);
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await tab.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1, modifiers });
        }
      },
      // A real key press, e.g. key('Backquote') or key('Escape').
      key: (code) => pressKey(tab, code),
      // The browser's own Back: the previous history entry, as the Back button would.
      back: () => historyBack(tab),
    };
  } catch (err) { await close(); throw err; }
}

export async function run(opts, log = console.log) {
  const chrome = findChrome();
  if (!chrome) return { skipped: 'no Chrome found (set CHROME_PATH)', findings: [], ok: false };
  const t0 = Date.now();
  const loadStart = os.loadavg().map((n) => +n.toFixed(1));
  const owned = opts.owners ? parseOwned(fs.readFileSync(opts.owners, 'utf8')) : null;
  const tmp = scratchTmp();
  const profile = path.join(tmp, 'chrome');
  fs.mkdirSync(profile);
  const findings = [];
  const coverage = [];
  const transitions = [];
  const speech = [];
  const stubbed = [];
  let tabRef = null; let here = null; let win = null; let base = '';
  let renewTab = null; let setupTab = null; // a fresh tab for every room (see startRoom)
  const infra = []; // requests the sweep's own Chrome failed (out of resources): never the room's fault
  let browser; let room; let roomPort; let data; let home; let readerLog;
  const kokoro = await fakeKokoro();
  const children = new Set();
  const onSignal = (sig) => {
    for (const c of children) { try { process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* keep going */ }
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const add = (f) => {
    const file = f.file ?? sectionFile(f.section) ?? null;
    findings.push({ ...f, file, owner: f.owner ?? ownerFor(file, owned) });
  };

  async function startRoom() {
    // Leave the page first, so the old room's event streams are not cut under a live page.
    here = null;
    if (tabRef) await tabRef.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
    await stop(room); children.delete(room);
    // Every room gets a fresh tab, so requests, sockets or memory one page held cannot starve the next.
    if (renewTab) { await renewTab(); await setupTab(); }
    data = fs.mkdtempSync(path.join(tmp, 'data-'));
    home = fs.mkdtempSync(path.join(tmp, 'home-'));
    readerLog = path.join(home, 'reader.log');
    seedRoom(data, home, readerLog);
    await kokoro.up();
    roomPort = await freePort();
    const env = await scratchRoomEnv({ tmp, data, home, port: roomPort, kokoroUrl: kokoro.url });
    room = await start(process.execPath, ['src/server.js'], { cwd: opts.root, env, stdio: 'ignore' });
    children.add(room);
    // A loaded machine can take a while to start node; a room that exits is reported at once.
    const exited = new Promise((resolve, reject) => room.once('exit', (code, signal) => reject(new Error(`the room exited (${code ?? signal}) before it answered`))));
    await Promise.race([waitFor(() => fetch(`http://127.0.0.1:${roomPort}/`).then((r) => r.ok), 45000, 'Agent Room'), exited]);
    return `http://127.0.0.1:${roomPort}`;
  }

  try {
    let tab;
    let renew;
    ({ browser, tab, renew } = await openChrome(chrome, profile, { onSpawn: (child) => { browser = child; children.add(child); } }));
    tabRef = tab;
    log(`qa-sweep ${opts.label}: root ${opts.root}, chrome ${chrome} pid ${browser.pid}`);

    // Event plumbing: everything is charged to `here` (the view and size being swept) and `win` (the click in flight).
    win = null; base = '';
    const requests = new Map();
    const inflight = new Set(); // finite room requests not yet finished (streams and polls excluded)
    const speakSeen = []; // every POST /api/voice/speak, kept past the click window
    let speakCheck = false;
    const pendingBody = new Map();
    const answer = tab.ws.onmessage;
    const seenErrors = new Set();
    const where = (frames) => {
      const f = (frames ?? []).find((x) => x.url && !x.url.startsWith('about:'));
      return f ? ` at ${new URL(f.url).pathname}:${f.lineNumber + 1}` : '';
    };
    const consoleFinding = (kind, text) => {
      if (!here) return;
      const key = `${here.view}|${here.size}|${text}`;
      if (seenErrors.has(key)) return;
      seenErrors.add(key);
      add({ severity: kind === 'warning' ? 'warn' : 'error', control: win?.control ? `${win.control} (after click)` : '(page load)', view: here.view, size: here.size, section: win?.section, problem: `console ${kind}: ${text.slice(0, 220)}${win?.stubbed ? ' [a stubbed request was in flight]' : ''}` });
    };
    tab.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.method) return answer(event);
      const p = msg.params;
      switch (msg.method) {
        case 'Runtime.consoleAPICalled':
          if (p.type === 'error' || p.type === 'warning') consoleFinding(p.type, p.args.map((a) => a.value ?? a.description ?? a.type).join(' ').split('\n')[0] + where(p.stackTrace?.callFrames));
          break;
        case 'Runtime.exceptionThrown':
          consoleFinding('error', (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).split('\n')[0] + where(p.exceptionDetails.stackTrace?.callFrames ?? [{ url: p.exceptionDetails.url, lineNumber: p.exceptionDetails.lineNumber }]));
          break;
        case 'Log.entryAdded':
          if ((p.entry.level === 'error' || p.entry.level === 'warning') && p.entry.source !== 'network') consoleFinding(p.entry.level === 'error' ? 'error' : 'warning', p.entry.text);
          break;
        case 'Network.requestWillBeSent': {
          const u = new URL(p.request.url);
          const accept = Object.entries(p.request.headers ?? {}).find(([k]) => k.toLowerCase() === 'accept')?.[1] ?? '';
          requests.set(p.requestId, { url: p.request.url, method: p.request.method, path: u.pathname, type: p.type, accept });
          if (u.host === new URL(base || 'http://x').host && !BACKGROUND_GETS.some((re) => re.test(u.pathname)) && p.type !== 'EventSource') inflight.add(p.requestId);
          if (p.request.method === 'POST' && u.pathname === '/api/voice/speak') speakSeen.push({ requestId: p.requestId, accept, status: null, type: '', failed: null });
          if (win && u.host === new URL(base).host) win.requests.push({ method: p.request.method, path: u.pathname });
          break;
        }
        case 'Network.responseReceived': {
          const r = requests.get(p.requestId); const u = new URL(p.response.url);
          if (r) r.status = p.response.status;
          const spoke = speakSeen.find((x) => x.requestId === p.requestId);
          if (spoke) Object.assign(spoke, { status: p.response.status, type: p.response.headers['content-type'] ?? p.response.headers['Content-Type'] ?? '' });
          const allow = p.response.status >= 400 ? allowedFailure({ path: u.pathname, status: p.response.status }) : null;
          if (allow?.body && here) pendingBody.set(p.requestId, { allow, ctx: { control: win?.control ?? '(page load)', view: here.view, size: here.size, section: win?.section }, what: `${r?.method ?? 'GET'} ${u.pathname} -> ${p.response.status}` });
          // During a read-aloud check the speak answer (a 503 with Kokoro down is the contract) is judged by the speech verdict.
          if (p.response.status >= 400 && here && !allow && !(speakCheck && spoke)) {
            add({ severity: 'error', control: win?.control ?? '(page load)', view: here.view, size: here.size, section: win?.section, problem: `request failed: ${r?.method ?? 'GET'} ${u.pathname} -> ${p.response.status}` });
          }
          break;
        }
        case 'Network.loadingFinished': {
          const r = requests.get(p.requestId);
          inflight.delete(p.requestId);
          const pend = pendingBody.get(p.requestId);
          if (pend) {
            pendingBody.delete(p.requestId);
            tab.send('Network.getResponseBody', { requestId: p.requestId }).then((b) => b.body, () => '').then((body) => {
              if (!pend.allow.body.test(body)) add({ severity: 'error', ...pend.ctx, problem: `request failed: ${pend.what} (${String(body).slice(0, 120)})` });
            });
          }
          break;
        }
        case 'Network.loadingFailed': {
          const r = requests.get(p.requestId);
          inflight.delete(p.requestId);
          const lost = speakSeen.find((x) => x.requestId === p.requestId);
          if (lost) lost.failed = p.errorText;
          if (p.canceled || /ERR_ABORTED/.test(p.errorText) || !here) break;
          // The sweep's own browser ran out of something: an infrastructure fault, never a room finding.
          if (INFRA_NET.test(p.errorText)) { infra.push({ view: here.view, size: here.size, control: win?.control ?? '(page load)', error: p.errorText, path: r ? new URL(r.url).pathname : '' }); break; }
          if (r && base && new URL(r.url).host !== new URL(base).host) break; // blocked egress is the point
          add({ severity: r?.type === 'EventSource' ? 'warn' : 'error', control: win?.control ?? '(page load)', view: here.view, size: here.size, section: win?.section, problem: `request failed: ${r?.method ?? ''} ${r ? new URL(r.url).pathname : p.requestId} (${p.errorText})` });
          break;
        }
        case 'Fetch.requestPaused': {
          const u = new URL(p.request.url);
          if (!base || u.host !== new URL(base).host) {
            // A page or frame load elsewhere (a shelf page on another port) is the click's effect: record it, block it.
            if (win && p.resourceType === 'Document') win.blockedLoad = `${u.origin}${u.pathname}`;
            tab.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
            break;
          }
          const policy = requestPolicy(p.request.method, u.pathname);
          if (policy === 'pass') { tab.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {}); break; }
          const accept = p.request.headers.accept ?? p.request.headers.Accept ?? '';
          const mirror = stubMirror(u.pathname);
          stubbed.push({ view: here?.view, size: here?.size, control: win?.control, method: p.request.method, path: u.pathname, mirror });
          if (win) win.stubbed = true;
          const stubbedBody = mirror
            ? fetch(base + mirror).then(async (r) => ({ status: 200, type: 'application/json', body: await r.text() }), () => stubResponse(p.request.method, u.pathname, accept))
            : Promise.resolve(stubResponse(p.request.method, u.pathname, accept));
          stubbedBody.then((stub) => tab.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: stub.status, responseHeaders: [{ name: 'content-type', value: stub.type }], body: Buffer.from(stub.body).toString('base64') })).catch(() => {});
          break;
        }
        case 'Page.javascriptDialogOpening':
          if (win) win.jsDialog = p.message;
          tab.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {}); // never confirm anything
          break;
        case 'Page.frameNavigated':
          if (win && !p.frame.parentId) win.navigated = p.frame.url;
          break;
        case 'Target.targetCreated':
          if (p.targetInfo.type === 'page' && p.targetInfo.openerId) {
            if (win) win.newTarget = p.targetInfo.url || 'about:blank';
            tab.send('Target.closeTarget', { targetId: p.targetInfo.targetId }).catch(() => {});
          }
          break;
        default:
      }
    };
    const pinned = Date.UTC(2026, 11, 4, 9 + 8, 0); // 9:00 Pacific, a lit morning room
    let curSize = null;
    setupTab = async () => {
      await tab.send('Page.enable');
      await tab.send('Runtime.enable');
      await tab.send('Log.enable');
      await tab.send('Network.enable');
      await tab.send('Fetch.enable', { patterns: ['Document', 'XHR', 'Fetch', 'Ping', 'Other'].map((resourceType) => ({ urlPattern: '*', resourceType, requestStage: 'Request' })) });
      await tab.send('Target.setDiscoverTargets', { discover: true });
      await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: call(pagePreload, pinned) });
      if (curSize) {
        await tab.send('Emulation.setDeviceMetricsOverride', { width: curSize.width, height: curSize.height, deviceScaleFactor: 1, mobile: curSize.mobile });
        await tab.send('Emulation.setTouchEmulationEnabled', { enabled: curSize.mobile, maxTouchPoints: curSize.mobile ? 5 : 1 });
      }
    };
    await setupTab();
    renewTab = renew;

    // --views may also name the two passes: read-aloud and transitions.
    const viewNames = (opts.views ?? Object.keys(VIEWS)).filter((v) => v !== 'read-aloud' && v !== 'transitions');
    for (const size of opts.sizes) {
      const sizeLabel = `${size.width}x${size.height}`;
      try {
      curSize = size;
      await tab.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.mobile });
      await tab.send('Emulation.setTouchEmulationEnabled', { enabled: size.mobile, maxTouchPoints: size.mobile ? 5 : 1 });
      const cur = { ambient: { muts: new Set(), gets: new Set() }, viewName: null };
      // Real input for view setups: a click (a tap on a phone) on the first visible match, and keys.
      const act = {
        tab,
        eval: (expr) => tab.eval(expr),
        waitFor: (expr, ms = 15000, what = expr) => waitFor(() => tab.eval(expr), ms, what),
        key: (code) => pressKey(tab, code),
        async click(sel) {
          let at = await tab.eval(call(pageLocate, sel, false));
          if (!at) {
            // Inside a closed popover (the phone sidebar): open it with its own button, as a person would.
            const opener = await tab.eval(call(pageLocate, sel, true));
            if (opener) { await tapAt(tab, opener, size.mobile); at = await waitFor(() => tab.eval(call(pageLocate, sel, false)), 3000, `${sel} after opening its popover`).catch(() => null); }
          }
          if (!at) throw new Error(`no visible ${sel}`);
          // Something on its way out (the entrance leaving) may still sit over the target: wait for it to go.
          if (!at.hit) at = await waitFor(async () => { const a = await tab.eval(call(pageLocate, sel, false)); return a?.hit ? a : null; }, 3000, `${sel} uncovered`).catch(() => at);
          await tapAt(tab, at, size.mobile);
        },
      };
      // One click with full observation. Returns { verdict, obs, prep } or { gone }.
      const clickOnce = async (c, { fill = false } = {}) => {
        const prep = await tab.eval(call(pagePrepare, c.index, fill));
        if (prep?.gone) return { gone: true };
        if (!prep.reach && opts.shots) {
          // Evidence for a covered control: the screen exactly as the click would meet it.
          const dir = path.join(opts.shots, opts.label, 'covered');
          fs.mkdirSync(dir, { recursive: true });
          const shot = await tab.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
          if (shot) fs.writeFileSync(path.join(dir, `${String(cur.viewName).replace(/[^a-z0-9]+/gi, '-')}-${sizeLabel}-${normalizeName(c.name).replace(/[^a-z0-9]+/gi, '-').slice(0, 30)}.png`), Buffer.from(shot.data, 'base64'));
        }
        await sleep(80);
        if (!size.mobile) {
          await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: prep.x, y: prep.y });
          await sleep(120);
        }
        // Hover can open an overlay over the target: hit-test again right before the input lands.
        const again = await tab.eval(call(pageHit, c.index)).catch(() => null);
        if (again && !again.reach) Object.assign(prep, { reach: false, cover: again.cover });
        await tab.eval(call(pageMark, c.index));
        win = { control: `${c.name} [${c.section}]`, section: c.section, requests: [], stubbed: false };
        const markT = await tab.eval('performance.now()');
        if (prep.reach) {
          if (size.mobile) {
            await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: prep.x, y: prep.y }] });
            await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else {
            await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: prep.x, y: prep.y, button: 'left', clickCount: 1 });
            await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: prep.x, y: prep.y, button: 'left', clickCount: 1 });
          }
        } else {
          await tab.eval(`globalThis.__qa.cands[${c.index}]?.click()`).catch(() => {});
        }
        const clickedAt = Date.now();
        const end = clickedAt + SLOW_MS;
        let obs = {}; let verdict = { alive: false, signals: [] }; let tookMs = null;
        while (Date.now() < end && !(c.speak && Date.now() > clickedAt + WINDOW_MS)) {
          await sleep(70);
          let d = null;
          try { d = await tab.eval(call(pageDiff)); } catch { /* the page went away */ }
          obs = { ...(d ?? {}), navigated: win.navigated, jsDialog: win.jsDialog, newTarget: win.newTarget, blockedLoad: win.blockedLoad, requests: win.requests };
          verdict = didSomething(obs, cur.ambient);
          if (verdict.alive && tookMs == null) {
            // A DOM-only effect is timed in the page; anything else (a request, a navigation) by the wall clock.
            const inPage = firstEffectMs(obs, cur.ambient);
            const domOnly = verdict.signals.every((x) => /^(dom|state) /.test(x));
            tookMs = inPage != null && domOnly ? inPage : Math.min(Date.now() - clickedAt, inPage ?? Infinity);
          }
          if (verdict.alive && !c.speak) break;
        }
        if (obs.hrefChanged || obs.navigated) {
          await sleep(NAV_SETTLE_MS);
          try {
            const m = await tab.eval(`(${pageMetricsSince})(${markT}, performance.now())`);
            const probs = transitionProblems(m);
            transitions.push({ view: cur.viewName, size: sizeLabel, via: c.name, metrics: m, problems: probs });
            for (const p of probs) add({ ...p, control: c.name, view: cur.viewName, size: sizeLabel, section: c.section, problem: `transition: ${p.problem}` });
          } catch { /* full navigation: metrics went with the old page */ }
        }
        const result = { verdict, obs, prep, stubbed: win.stubbed, tookMs };
        win = null;
        return result;
      };

      // A view whose requests the sweep's own Chrome failed (out of resources) is swept once more in a fresh
      // tab; its first findings are dropped, since they may be knock-on effects. A second such run marks the
      // view invalid instead of reporting anything about the room.
      const queue = viewNames.map((name) => ({ name, attempt: 0 }));
      for (let qi = 0; qi < queue.length; qi++) {
        const { name: viewName, attempt } = queue[qi];
        const view = VIEWS[viewName];
        if (!view) throw new Error(`unknown view ${viewName}`);
        const cov = { view: viewName, size: sizeLabel, clicked: 0, alive: 0, late: 0, dead: [], skipped: [], links: [], left: [], grown: [], gone: 0, restores: 0, log: [] };
        const seen = new Set(); // per view: a control swept in one view is swept again in the next
        coverage.push(cov);
        const marks = { findings: findings.length, transitions: transitions.length, stubbed: stubbed.length, infra: infra.length };
        try {
        try {
        // Inside the try: a room that fails to start costs this view, never the findings so far.
        base = await startRoom();
        inflight.clear();
        await tab.send('Storage.clearDataForOrigin', { origin: base, storageTypes: 'all' }).catch(() => {});
        here = { view: viewName, size: sizeLabel };

        let lastOpen = Date.now();
        const open = async () => {
          lastOpen = Date.now();
          await tab.send('Page.navigate', { url: 'about:blank' });
          const navT = Date.now();
          await tab.send('Page.navigate', { url: base + view.url });
          await waitFor(() => tab.eval('document.readyState !== "loading" && !!globalThis.__qa'), 15000, `${viewName} document`);
          if (view.setup) { await sleep(400); await view.setup(act); }
          await waitFor(() => tab.eval(view.ready), 15000, `${viewName} ready`);
          return Date.now() - navT;
        };
        let readyMs;
        try { readyMs = await open(); } catch (err) {
          // A surface another lane has not shipped yet is noted, not failed.
          if (err.absent) { cov.absent = err.message; log(`  ${opts.label} ${sizeLabel} ${viewName}: ${err.message}`); continue; }
          add({ severity: 'error', control: '(view)', view: viewName, size: sizeLabel, problem: `view did not open: ${err.message}` });
          continue;
        }
        await sleep(1200);
        // A busy machine can still be loading the view's first data here. Wait (up to 15 s) for an
        // 800 ms window with no request and no new kind of DOM change (a ticking clock repeats the same
        // change, so it counts as quiet), so first loads are not mistaken for clicks.
        let quiet = false;
        for (let seen = new Set(), settleEnd = Date.now() + 15000; Date.now() < settleEnd;) {
          const t = await tab.eval('performance.now()');
          const reqs = [];
          win = { requests: reqs, control: null };
          await sleep(800);
          win = null;
          const muts = await tab.eval(call(pageAmbient, t));
          const fresh = muts.filter((s) => !seen.has(s));
          for (const s of muts) seen.add(s);
          if (!reqs.some((r) => !BACKGROUND_GETS.some((re) => re.test(r.path))) && fresh.length === 0 && inflight.size === 0) { quiet = true; break; }
        }
        if (!quiet) add({ severity: 'warn', control: '(view)', view: viewName, size: sizeLabel, problem: 'the view never went quiet within 15 s of opening (requests in flight or the DOM kept changing); click verdicts here may credit page loads', file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
        if (opts.shots) {
          const dir = path.join(opts.shots, opts.label);
          fs.mkdirSync(dir, { recursive: true });
          const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(dir, `${viewName}-${sizeLabel}.png`), Buffer.from(shot.data, 'base64'));
        }
        const sideways = await tab.eval('document.documentElement.scrollWidth - innerWidth');
        if (sideways > 0) add({ severity: 'error', control: '(page)', view: viewName, size: sizeLabel, problem: `sideways scroll: page is ${sideways}px wider than the viewport` });

        if (size.shotsOnly) { cov.shotsOnly = true; continue; }

        // Ambient: what changes with nobody touching anything.
        const ambient = { muts: new Set(), gets: new Set() };
        const idleT = await tab.eval('performance.now()');
        const idleReq = [];
        win = { requests: idleReq, control: null };
        await sleep(1000);
        win = null;
        for (const s of await tab.eval(call(pageAmbient, idleT))) ambient.muts.add(s);
        for (const r of idleReq) if (/^GET$/i.test(r.method)) ambient.gets.add(r.path);
        cur.ambient = ambient; cur.viewName = viewName;
        log(`  ${opts.label} ${sizeLabel} ${viewName}: ready in ${readyMs} ms, ${ambient.muts.size} ambient change(s)`);

        // Canaries: a handlerless button must read dead and a wired one alive, or this view's verdicts mean nothing.
        await tab.eval(call(pageCanaries, view.scope));
        // Round 1 learns what the first trusted input wakes on its own (interaction gates). Round 2 may also
        // learn, but only background reads (a poll that happened to land in the window). Round 3 is the verdict.
        for (let round = 0; round < 3; round++) {
          const { controls } = await tab.eval(call(pageEnumerate, view.scope, SECTIONS, CONTROL_SELECTOR));
          const deadC = controls.find((c) => c.canary === 'dead');
          if (!deadC) break;
          const r = await clickOnce({ ...deadC, name: 'qa dead canary' });
          if (!r.verdict.alive) break;
          const readsOnly = r.verdict.signals.every((x) => /^read /.test(x));
          if (round === 0 || (round === 1 && readsOnly)) {
            for (const s of r.obs.mutations ?? []) ambient.muts.add(s);
            for (const q of r.obs.requests ?? []) if (/^GET$/i.test(q.method)) ambient.gets.add(q.path);
          } else {
            add({ severity: 'error', control: 'qa dead canary', view: viewName, size: sizeLabel, problem: `detector unreliable: a button with no handler read alive (${r.verdict.signals.join('; ')})`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
            break;
          }
        }
        {
          const { controls } = await tab.eval(call(pageEnumerate, view.scope, SECTIONS, CONTROL_SELECTOR));
          const liveC = controls.find((c) => c.canary === 'live');
          const r = liveC ? await clickOnce({ ...liveC, name: 'qa live canary' }) : null;
          if (!r?.verdict.alive || !r.prep.reach) add({ severity: 'error', control: 'qa live canary', view: viewName, size: sizeLabel, problem: `detector unreliable: a wired button read dead${r?.prep && !r.prep.reach ? ` (covered by ${r.prep.cover})` : ''}`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
          await tab.eval('document.querySelector("[data-qa-canary-host]")?.remove()');
        }

        // The sweep.
        let clicks = 0; let failedRestores = 0;
        const viewEnd = Date.now() + 8 * 60e3;
        let stopped = null; let waitSince = null;
        // Every eligible control any listing showed must be clicked: `listed` remembers them all, so a control
        // that a reload or a re-render takes away for a while is waited for, and counted as left if it never
        // comes back. A control that appears later as one more copy of a family the sweep already clicked (a
        // Save that adds a row with its own Save) was made by the sweep itself: one such copy per family is
        // clicked (a new row's handler may never have been bound), the rest are listed as grown.
        let initial = null; const clickedFamilies = new Set(); const grownPick = new Map();
        const listed = new Map(); const clickedKeys = new Set(); const goneTries = new Map();
        let freshStarts = 0; let clicksAtFresh = 0;
        // How each control was reached: `via` is the click that first showed it (a dialog's buttons, a form a
        // Leave a note opened). A control a later click hid is shown again by replaying that chain of openers.
        let lastKey = null; const revealTried = new Map();
        // Per room: a chain that failed once is not replayed again for another control, and replays share a
        // time budget, so a view with many hidden controls moves on to a fresh room instead of its time limit.
        const failedChains = new Set(); let revealBudgetEnd = Date.now() + REVEAL_BUDGET_MS;
        // A control is known by its place in the page, which moves when rows are added or archived. One whose
        // name is never shared within its section is the same control wherever it moves.
        const lookAlike = new Set();
        const clickedNames = new Set(); const moved = new Set();
        const sameAsClicked = (key, x) => clickedKeys.has(key) || (!lookAlike.has(`${x.section}|${normalizeName(x.name)}`) && clickedNames.has(`${x.section}|${normalizeName(x.name)}`));
        const keyOf = (c) => `${c.section}|${c.path}|${normalizeName(c.name)}`;
        const listNow = () => tab.eval(call(pageEnumerate, view.scope, SECTIONS, CONTROL_SELECTOR)).catch(() => null);
        const reveal = async () => {
          for (const m of [...listed].filter(([k, x]) => !seen.has(k) && !sameAsClicked(k, x) && (revealTried.get(k) ?? 0) < 2).map(([k]) => k)) {
            revealTried.set(m, (revealTried.get(m) ?? 0) + 1);
            if (Date.now() > revealBudgetEnd) return false;
            const chain = [];
            for (let x = listed.get(m)?.via; x && chain.length < 5 && !chain.includes(x); x = listed.get(x)?.via) chain.unshift(x);
            if (!chain.length || failedChains.has(chain.join('\n'))) continue;
            let now = await listNow();
            if (!now) return false;
            // Openers are matched with their numbers ignored: "Archived (2)" is the same toggle as "Archived (1)".
            const loose = (k) => k.replace(/\d+/g, '#');
            const find = (k) => now.controls.find((c) => keyOf(c) === k) ?? now.controls.find((c) => loose(keyOf(c)) === loose(k));
            let from = -1; // the deepest opener on the page now
            for (let i = chain.length - 1; i >= 0 && from < 0; i--) if (find(chain[i])) from = i;
            if (from < 0) continue;
            const present = (k) => (k === m ? now.controls.some((c) => keyOf(c) === k) : !!find(k));
            // Tap the deepest opener on the page, then go on from the deepest one that tap showed. An opener
            // that is a toggle may already be open (a tap closes it), so a step that shows nothing is tapped twice.
            let i = from; let again = false;
            while (i < chain.length) {
              const step = find(chain[i]);
              if (!step) break;
              const fill = NEEDS_INPUT_LABEL.test(normalizeName(step.name)) || step.type === 'submit';
              const prep = await tab.eval(call(pagePrepare, step.index, fill)).catch(() => null);
              if (!prep || prep.gone) break;
              if (prep.reach) await tapAt(tab, prep, size.mobile);
              else await tab.eval(`globalThis.__qa.cands[${step.index}]?.click()`).catch(() => {});
              lastKey = chain[i];
              // Give the tap up to 2 s to show the target or a deeper opener (a Send waits for its answer).
              let next = -1;
              for (const end = Date.now() + 2000; Date.now() < end;) {
                await sleep(250);
                // An opener that leaves the view (a link) cannot be replayed here.
                if (!await tab.eval(view.ready).catch(() => false)) { await open(); cov.restores++; return false; }
                now = await listNow();
                if (!now) return false;
                if (present(m)) return true;
                for (let j = chain.length - 1; j > i && next < 0; j--) if (present(chain[j])) next = j;
                if (next >= 0) break;
              }
              if (next < 0) { if (again) break; again = true; continue; }
              i = next; again = false;
            }
            if (present(m)) return true;
            failedChains.add(chain.join('\n'));
          }
          return false;
        };
        while (clicks < opts.maxClicks && Date.now() < viewEnd) {
          // A surface that a click closed is opened again before anything else is listed.
          if (view.surface && !await tab.eval(view.ready).catch(() => false)) {
            try { await open(); cov.restores++; } catch (err) { stopped = `the surface could not be opened again (${err.message})`; break; }
          }
          let listing;
          try { listing = await tab.eval(call(pageEnumerate, view.scope, SECTIONS, CONTROL_SELECTOR)); } catch { listing = null; }
          if (!listing) { try { await open(); cov.restores++; continue; } catch (err) { stopped = `the view could not be opened again (${err.message})`; break; } }
          const candidates = [];
          if (!initial) initial = new Set(listing.controls.map((c) => `${c.section}|${c.path}|${normalizeName(c.name)}`));
          const counts = new Map();
          for (const c of listing.controls) { const n = `${c.section}|${normalizeName(c.name)}`; counts.set(n, (counts.get(n) ?? 0) + 1); }
          for (const [n, k] of counts) if (k > 1) lookAlike.add(n);
          // The grown copy worth clicking is the newest: the last one in the list (an earlier one may be a row
          // the sweep already clicked, keyed again once it had siblings).
          const newest = new Map();
          for (const c of listing.controls) {
            const key = `${c.section}|${c.path}|${normalizeName(c.name)}`;
            if (!initial.has(key)) newest.set(`${familyOf(c.section, c.path)}|${normalizeName(c.name)}`, key);
          }
          for (const c of listing.controls) {
            if (c.canary) continue;
            c.key = `${c.section}|${c.path}|${normalizeName(c.name)}`;
            if (seen.has(c.key)) continue;
            if (sameAsClicked(c.key, c)) { seen.add(c.key); moved.add(c.key); continue; } // the same control, moved
            const family = `${familyOf(c.section, c.path)}|${normalizeName(c.name)}`;
            if (!initial.has(c.key) && !c.inTop && clickedFamilies.has(family)) {
              if (!grownPick.has(family)) grownPick.set(family, newest.get(family));
              if (grownPick.get(family) !== c.key) { seen.add(c.key); listed.delete(c.key); cov.grown.push({ name: c.name, section: c.section, path: c.path }); continue; }
            }
            const cls = classifyControl({ ...c, pageOrigin: listing.pageOrigin });
            if (cls.action === 'skip-disabled') continue; // may enable later; not marked seen
            if (cls.action === 'skip-destructive') {
              seen.add(c.key);
              const wired = await tab.eval(`(() => { const el = globalThis.__qa.cands[${c.index}]; return !!el && (typeof el.onclick === 'function' || !!el.form || el.localName === 'a'); })()`);
              cov.skipped.push({ name: c.name, section: c.section, reason: cls.reason, wiredHint: wired });
              continue;
            }
            if (cls.action === 'check-link') {
              seen.add(c.key);
              cov.links.push({ name: c.name, section: c.section, href: c.href, reason: cls.reason });
              continue;
            }
            if (!listed.has(c.key)) listed.set(c.key, { name: c.name, section: c.section, path: c.path, via: initial.has(c.key) ? null : lastKey });
            candidates.push(c);
          }
          // What the last click showed goes next (an outcome line can hide on the next click anywhere), then
          // oldest first: a control listed long ago is clicked before newer ones can hide it again.
          const order = new Map([...listed.keys()].map((k, i) => [k, i]));
          const rank = (x) => (lastKey && listed.get(x.key)?.via === lastKey ? -1e9 : 0) + (order.get(x.key) ?? 1e9);
          candidates.sort((a, b) => rank(a) - rank(b));
          const c = pickNext(candidates, seen);
          // Nothing left on screen: look again before moving on. The last click's answer may still be repainting
          // (Restore relabels the archive toggle), and a control listed earlier may not be back yet after a
          // reload; those are waited for up to COME_BACK_MS.
          if (!c) {
            const missing = [...listed].some(([k, x]) => !seen.has(k) && !sameAsClicked(k, x));
            waitSince ??= Date.now();
            // Missing controls get until COME_BACK_MS after the view last opened (a late render), and at least 700 ms.
            const until = missing ? Math.max(waitSince + 700, lastOpen + COME_BACK_MS) : waitSince + 700;
            if (Date.now() < until) { await sleep(missing ? 400 : 700); continue; }
            if (missing && await reveal()) { waitSince = null; continue; }
            // Still missing: one of the sweep's own clicks hid them and the room remembers (a section collapsed,
            // a tab chosen, a row added above them). Start a fresh room and look again, for as long as each
            // fresh start leads to a new click.
            if (missing && freshStarts < MAX_FRESH_STARTS && clicks > clicksAtFresh) {
              freshStarts++; clicksAtFresh = clicks; waitSince = null; revealTried.clear(); failedChains.clear(); revealBudgetEnd = Date.now() + REVEAL_BUDGET_MS;
              base = await startRoom(); inflight.clear(); here = { view: viewName, size: sizeLabel };
              await open(); cov.restores++; cov.freshStarts = freshStarts;
              continue;
            }
          }
          waitSince = null;
          if (!c) {
            if (!listing.top) break;
            // Everything inside the open surface is done: close it the way a person would.
            await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            await sleep(250);
            const still = await tab.eval(`(() => { const t = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal')).concat([...document.querySelectorAll('[popover]')].filter((p) => p.matches(':popover-open'))); for (const x of t) { x.close?.(); try { x.hidePopover?.(); } catch {} } return t.length; })()`);
            if (still) add({ severity: 'warn', control: `Escape in ${listing.top}`, view: viewName, size: sizeLabel, problem: 'Escape did not close the open dialog or popover' });
            if (view.surface) break; // the surface was the dialog: done
            continue;
          }
          seen.add(c.key); lastKey = c.key;
          clickedFamilies.add(`${familyOf(c.section, c.path)}|${normalizeName(c.name)}`);
          clicks++;
          const fill = NEEDS_INPUT_LABEL.test(normalizeName(c.name)) || c.type === 'submit';
          const r = await clickOnce(c, { fill });
          if (r.gone) {
            // Gone between the listing and the click: list it again later (twice at most), never just drop it.
            cov.gone++; clicks--;
            const tries = (goneTries.get(c.key) ?? 0) + 1;
            goneTries.set(c.key, tries);
            if (tries < 3) { seen.delete(c.key); await sleep(300); }
            continue;
          }
          cov.clicked++; clickedKeys.add(c.key); clickedNames.add(`${c.section}|${normalizeName(c.name)}`);
          if (!r.prep.reach) {
            add({ severity: 'error', control: c.name, view: viewName, size: sizeLabel, section: c.section, problem: `not clickable where it is drawn: covered by ${r.prep.cover}` });
          }
          cov.log.push({ name: c.name, section: c.section, signals: r.verdict.signals });
          if (r.verdict.alive && r.tookMs > WINDOW_MS) {
            cov.late++;
            add({ severity: 'error', control: c.name, view: viewName, size: sizeLabel, section: c.section, problem: `too slow: first visible effect after ${r.tookMs} ms; the limit is ${WINDOW_MS} ms (check the machine load in the report)` });
          } else if (r.verdict.alive) cov.alive++;
          else {
            cov.dead.push({ name: c.name, section: c.section, path: c.path });
            add({ severity: 'error', control: c.name, view: viewName, size: sizeLabel, section: c.section, problem: `dead control: no visible effect within ${SLOW_MS} ms (${c.tag}${c.path ? ` ${c.path}` : ''})` });
          }
          // Back to the view if the click left it.
          let ok = false;
          try { ok = !r.obs.hrefChanged && !r.obs.navigated && await tab.eval(view.ready); } catch { ok = false; }
          if (!ok) {
            try { await open(); await sleep(500); cov.restores++; } catch (err) {
              if (++failedRestores > 2) { add({ severity: 'error', control: c.name, view: viewName, size: sizeLabel, problem: `could not return to the view: ${err.message}` }); stopped = 'the view could not be opened again'; break; }
            }
          }
        }
        // Coverage: every eligible control any listing showed, and every one still on the view, must have been clicked.
        if (!stopped) stopped = clicks >= opts.maxClicks ? `the click cap (${opts.maxClicks})` : Date.now() >= viewEnd ? 'the 8-minute view limit' : null;
        const left = new Map();
        for (const [key, x] of listed) {
          if (sameAsClicked(key, x) || moved.has(key)) continue;
          const family = `${familyOf(x.section, x.path)}|${normalizeName(x.name)}`;
          // A copy the sweep made (not there at the start, of a family it clicked) that went away again: grown.
          if (!initial?.has(key) && clickedFamilies.has(family) && grownPick.get(family) !== key) { cov.grown.push({ name: x.name, section: x.section, path: x.path }); continue; }
          left.set(key, { ...x, why: 'listed, then not there to click' });
        }
        if (!view.surface || await tab.eval(view.ready).catch(() => false)) {
          const listing = await tab.eval(call(pageEnumerate, view.scope, SECTIONS, CONTROL_SELECTOR)).catch(() => null);
          for (const c of listing?.controls ?? []) {
            const key = `${c.section}|${c.path}|${normalizeName(c.name)}`;
            if (c.canary || left.has(key) || moved.has(key) || sameAsClicked(key, c)) continue;
            const family = `${familyOf(c.section, c.path)}|${normalizeName(c.name)}`;
            if (!initial?.has(key) && clickedFamilies.has(family) && grownPick.get(family) !== key) continue; // grown
            if (classifyControl({ ...c, pageOrigin: listing.pageOrigin }).action === 'click') left.set(key, { name: c.name, section: c.section, path: c.path, why: 'on the view, never clicked' });
          }
        }
        cov.left = [...left.values()];
        if (cov.left.length) add({ severity: 'error', control: '(view)', view: viewName, size: sizeLabel, problem: `coverage: ${cov.left.length} eligible control(s) never clicked${stopped ? ` (stopped by ${stopped})` : ''}: ${cov.left.slice(0, 6).map((x) => `${x.name} (${x.why})`).join(', ')}${cov.left.length > 6 ? ' …' : ''}`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
        else if (stopped && !cov.clicked) add({ severity: 'error', control: '(view)', view: viewName, size: sizeLabel, problem: `coverage: nothing was clicked (stopped by ${stopped})`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
        log(`  ${opts.label} ${sizeLabel} ${viewName}: ${cov.clicked} clicked, ${cov.alive} alive, ${cov.late} too slow, ${cov.dead.length} dead, ${cov.skipped.length} destructive skipped, ${cov.links.length} links listed, ${cov.grown.length} grown, ${cov.left.length} left`);
        } catch (err) {
          // A hung page or a lost socket stops this view only; the rest of the sweep still runs.
          add({ severity: 'error', control: '(view)', view: viewName, size: sizeLabel, problem: `sweep stopped: ${err.message}${/Runtime.evaluate/.test(err.message) ? ' (the page did not answer for 20 s: main thread blocked or renderer hung)' : ''}` });
          win = null;
        }
        } finally {
          const hits = infra.slice(marks.infra);
          if (hits.length) {
            findings.length = marks.findings; transitions.length = marks.transitions; stubbed.length = marks.stubbed;
            for (const k of [...seenErrors]) if (k.startsWith(`${viewName}|${sizeLabel}|`)) seenErrors.delete(k);
            const kinds = [...new Set(hits.map((h) => h.error))].join(', ');
            if (attempt === 0) {
              coverage.splice(coverage.indexOf(cov), 1);
              queue.splice(qi + 1, 0, { name: viewName, attempt: 1 });
              log(`  ${opts.label} ${sizeLabel} ${viewName}: the sweep's Chrome failed ${hits.length} request(s) (${kinds}); sweeping the view again in a fresh tab`);
            } else {
              cov.invalid = `the sweep's Chrome failed ${hits.length} request(s) (${kinds}) twice`;
              add({ severity: 'error', control: '(view)', view: viewName, size: sizeLabel, problem: `run invalid for this view: ${cov.invalid}; nothing it found is reported against the room`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
            }
          }
        }
      }

      // Every required surface in this run was swept at this size (or is absent from this build).
      if (!size.shotsOnly) {
        for (const name of REQUIRED_VIEWS.filter((v) => viewNames.includes(v))) {
          const c = coverage.find((x) => x.view === name && x.size === sizeLabel);
          if (!c?.absent && !(c?.clicked > 0)) add({ severity: 'error', control: '(view)', view: name, size: sizeLabel, problem: `coverage: required surface ${name} was never swept`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
        }
      }

      // Read aloud and transitions run in fresh tabs too; if the sweep's Chrome still runs short there, say so.
      const passMark = infra.length;
      // Read aloud, both places it lives, with Kokoro up and then down.
      if (!size.shotsOnly && (!opts.views || ['thread', 'home', 'read-aloud'].some((v) => opts.views.includes(v)))) {
        for (const kokoroUp of [true, false]) {
          for (const where of ['thread', 'home']) {
            try {
            base = await startRoom();
            if (!kokoroUp) await kokoro.down();
            here = { view: `read aloud (${where})`, size: sizeLabel };
            cur.ambient = { muts: new Set(), gets: new Set() }; cur.viewName = here.view;
            const view = VIEWS[where];
            await tab.send('Page.navigate', { url: 'about:blank' });
            await tab.send('Page.navigate', { url: base + view.url });
            try {
              await waitFor(() => tab.eval('!!globalThis.__qa'), 15000, 'page');
              if (view.setup) { await sleep(400); await view.setup(act); }
              await waitFor(() => tab.eval(view.ready), 15000, `${where} ready`);
            } catch (err) { add({ severity: 'error', control: 'Read aloud', view: here.view, size: sizeLabel, problem: `view did not open: ${err.message}` }); continue; }
            const sel = where === 'thread' ? '#log .voice-control' : '.away-paper-read';
            let found = null;
            try {
              found = await waitFor(async () => {
                const { controls } = await tab.eval(call(pageEnumerate, 'body', SECTIONS, CONTROL_SELECTOR));
                const list = await tab.eval(`[...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.checkVisibility()).length`);
                return list ? controls.find((c) => (where === 'thread' ? /read aloud/i.test(c.name) : /read it to me/i.test(c.name))) : null;
              }, 6000, sel);
            } catch { found = null; }
            if (!found) {
              add({ severity: 'error', control: where === 'thread' ? 'Read aloud' : 'Read it to me', view: here.view, size: sizeLabel, problem: `no visible read-aloud control (${sel})`, file: where === 'thread' ? 'src/ui/lane12-voice.js' : 'src/ui/while-away.js' });
              continue;
            }
            // The paper's spoken text is its own field, not its DOM text: read it from the same route the page uses.
            const expectText = where === 'thread' ? 'Here is the short answer, then the detail.'
              : await tab.eval('fetch("/api/house/while-away").then((r) => r.json()).then((j) => String(j?.readAloud ?? "").split(/\\n|(?<=[.!?…])\\s+/)[0])').catch(() => '');
            const before = fs.existsSync(readerLog) ? fs.readFileSync(readerLog, 'utf8') : '';
            const kokoroFrom = kokoro.lines.length;
            const speakFrom = speakSeen.length;
            const q0 = await tab.eval('({ playing: __qa.playing, silent: __qa.silent, failed: __qa.playFailed, speech: __qa.speech.length })');
            speakCheck = true;
            let first = null; let timeout = null;
            try {
              await clickOnce({ ...found, speak: true });
              // The room has 20 s to answer (its Kokoro deadline); then the page has 5 s to start the sound.
              try { await waitFor(() => speakSeen.length > speakFrom, 3000, 'POST'); } catch { timeout = 'request'; }
              if (!timeout) {
                try { first = await waitFor(() => { const x = speakSeen[speakFrom]; return x.status != null || x.failed ? x : null; }, 22000, 'answer'); } catch { timeout = 'response'; }
              }
              if (first && first.status != null) {
                await waitFor(() => tab.eval(`__qa.playing > ${q0.playing} || __qa.silent > ${q0.silent} || __qa.playFailed > ${q0.failed} || __qa.speech.length > ${q0.speech}`), 5000, 'sound').catch(() => {});
                await sleep(300);
              }
            } finally { speakCheck = false; }
            if (first?.failed && first.status == null) timeout = 'response';
            const after = fs.existsSync(readerLog) ? fs.readFileSync(readerLog, 'utf8') : '';
            const cliLines = after.slice(before.length).split('\n').filter(Boolean);
            const kokoroLines = kokoro.lines.slice(kokoroFrom).map((l) => l.text);
            const status = await tab.eval(`(() => { const s = document.querySelector(${JSON.stringify(where === 'thread' ? '#voice-status, .voice-status, [data-voice-status]' : '.away-paper-status')}); return s ? s.textContent.trim() : ''; })()`).catch(() => '');
            const q1 = await tab.eval(`({ playing: __qa.playing, silent: __qa.silent, failed: __qa.playFailed, speech: __qa.speech.slice(${q0.speech}) })`).catch(() => ({ playing: q0.playing, silent: q0.silent, failed: q0.failed, speech: [] }));
            const verdict = readAloudVerdict({
              kokoroUp, timeout, status: first?.status ?? null, type: first?.type, askedAudio: /audio\/wav/i.test(first?.accept ?? ''),
              played: q1.playing > q0.playing, silent: q1.silent > q0.silent, playFailed: q1.failed > q0.failed, kokoroLines, speechLines: q1.speech, cliLines, expectText, uiText: status,
            });
            speech.push({ where, size: sizeLabel, kokoroUp, request: first, timeout, kokoroLines, cliLines, speechLines: q1.speech, uiText: status, verdict });
            log(`  ${opts.label} ${sizeLabel} read aloud ${where}, Kokoro ${kokoroUp ? 'up' : 'down'}: ${verdict.ok ? `ok (${verdict.how})` : verdict.problem}`);
            if (!verdict.ok) {
              add({ severity: 'error', control: where === 'thread' ? 'Read aloud' : 'Read it to me', view: here.view, size: sizeLabel, problem: `${verdict.problem}${kokoroUp ? '' : ' [scenario: Kokoro down]'}`, file: where === 'thread' ? 'src/ui/lane12-voice.js + src/api/lane12-voice.js' : 'src/ui/while-away-speech.js + src/api/lane12-voice.js', owner: ownerFor(where === 'thread' ? 'src/ui/lane12-voice.js' : 'src/api/lane12-voice.js', owned) });
            }
            } catch (err) {
              add({ severity: 'error', control: where === 'thread' ? 'Read aloud' : 'Read it to me', view: `read aloud (${where})`, size: sizeLabel, problem: `read-aloud check stopped: ${err.message}` });
              win = null;
            }
          }
        }
      }

      // Transitions: the main moves made with real input (clicks, keys, the browser's Back), each measured
      // from the moment it starts. A room that fails to start costs this pass, never the findings so far.
      if (!size.shotsOnly && (!opts.views || opts.views.includes('transitions'))) {
        try {
          await transitionPass({ tab, act, size, sizeLabel, add, transitions, log, label: opts.label, startRoom: async () => { base = await startRoom(); here = { view: 'transitions', size: sizeLabel }; return base; } });
        } catch (err) {
          add({ severity: 'error', control: '(transitions)', view: 'transitions', size: sizeLabel, problem: `transition pass stopped: ${err.message}`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
        }
      }
      for (const pass of [...new Set(infra.slice(passMark).map((h) => h.view))]) {
        const hits = infra.slice(passMark).filter((h) => h.view === pass);
        add({ severity: 'error', control: `(${pass})`, view: pass, size: sizeLabel, problem: `run invalid for this pass: the sweep's Chrome failed ${hits.length} request(s) (${[...new Set(hits.map((h) => h.error))].join(', ')}); re-run before routing anything it found`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
      }
      } catch (err) {
        // A lost socket or a broken size stops this size only; the report keeps everything found so far.
        add({ severity: 'error', control: '(size)', view: '(all)', size: sizeLabel, problem: `size pass stopped: ${err.message}`, file: 'scripts/qa-sweep.mjs', owner: 'W1-QA' });
      }
      here = null;
    }
    tab.ws.close();
  } finally {
    await stop(room); await stop(browser); await kokoro.close();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* keep going */ }
  }
  const merged = mergeFindings(findings);
  const errors = merged.filter((f) => f.severity === 'error').length;
  return { label: opts.label, root: opts.root, chrome, load: { start: loadStart, end: os.loadavg().map((n) => +n.toFixed(1)), cpus: os.cpus().length }, ms: Date.now() - t0, ok: errors === 0, errors, findings: merged, coverage, transitions, speech, stubbed, infra: summarizeInfra(infra) };
}

// The sweep's own Chrome failures, counted per view, size and error (there can be thousands).
export function summarizeInfra(hits) {
  const by = new Map();
  for (const h of hits) {
    const k = `${h.view}|${h.size}|${h.error}`;
    const x = by.get(k) ?? { view: h.view, size: h.size, error: h.error, count: 0, paths: [] };
    x.count++;
    if (x.paths.length < 5 && !x.paths.includes(h.path)) x.paths.push(h.path);
    by.set(k, x);
  }
  return [...by.values()];
}

export function reportMarkdown(result, when = new Date()) {
  const lines = [];
  lines.push(`### ${result.label} — ${when.toISOString().replace(/\.\d+Z$/, 'Z')}`);
  lines.push('');
  if (result.skipped) { lines.push(`Skipped: ${result.skipped}.`); return lines.join('\n'); }
  const clicked = result.coverage.reduce((s, c) => s + c.clicked, 0);
  const alive = result.coverage.reduce((s, c) => s + c.alive, 0);
  const late = result.coverage.reduce((s, c) => s + (c.late ?? 0), 0);
  lines.push(`Root \`${result.root}\`. ${clicked} controls clicked, ${alive} did something within 1 s, ${late} too slow, ${clicked - alive - late} dead. ${result.errors} error finding(s), ${result.findings.length - result.errors} warning(s). ${result.stubbed.length} write request(s) stubbed. ${(result.ms / 1000).toFixed(0)} s. Load average ${result.load?.start?.[0]} -> ${result.load?.end?.[0]} on ${result.load?.cpus} CPUs${result.load?.start?.[0] > (result.load?.cpus ?? 8) ? ' (machine busy: re-run quiet before trusting too-slow, long-task and dropped-frame rows)' : ''}.`);
  lines.push('');
  lines.push('| View | Size | Clicked | Alive within 1 s | Too slow | Dead | Eligible left | Grown by the sweep | Destructive skipped | Other-host links listed | Restores |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const c of result.coverage) {
    lines.push(c.shotsOnly ? `| ${c.view} | ${c.size} | screenshot and layout check only | | | | | | | | |`
      : c.absent ? `| ${c.view} | ${c.size} | ${c.absent} | | | | | | | | |`
        : c.invalid ? `| ${c.view} | ${c.size} | run invalid: ${c.invalid} | | | | | | | | |`
        : `| ${c.view} | ${c.size} | ${c.clicked} | ${c.alive} | ${c.late ?? 0} | ${c.dead.length} | ${c.left?.length ?? 0} | ${c.grown?.length ?? 0} | ${c.skipped.length} | ${c.links.length} | ${c.restores} |`);
  }
  lines.push('');
  if (result.speech?.length) {
    lines.push('| Read aloud | Size | Kokoro | Result |');
    lines.push('|---|---|---|---|');
    for (const s of result.speech) lines.push(`| ${s.where === 'thread' ? 'thread Read aloud' : 'while-away Read it to me'} | ${s.size} | ${s.kokoroUp ? 'up' : 'down'} | ${String(s.verdict.ok ? `ok: ${s.verdict.how}` : s.verdict.problem).replaceAll('|', '\\|')} |`);
    lines.push('');
  }
  const notRun = (result.transitions ?? []).filter((t) => t.notRun);
  if (notRun.length) {
    lines.push('| Check not run | Size | Why |');
    lines.push('|---|---|---|');
    for (const t of notRun) lines.push(`| ${t.via} | ${t.size} | ${t.notRun} |`);
    lines.push('');
  }
  lines.push(findingsTable(result.findings));
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  run(opts).then((result) => {
    const md = reportMarkdown(result);
    console.log(md);
    if (opts.out) {
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, `qa-sweep-${opts.label}.json`), JSON.stringify(result, null, 2));
      fs.writeFileSync(path.join(opts.out, `qa-sweep-${opts.label}.md`), md + '\n');
    }
    process.exitCode = result.ok || opts.warn ? 0 : 1;
  }, (err) => {
    console.error(`qa-sweep: ${err.stack || err.message}`);
    process.exitCode = 1;
  });
}
