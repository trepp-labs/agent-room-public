// Text QA: finds words that overlap, repeat, get clipped, or sit on misaligned controls in the room.
// node scripts/text-qa.mjs [--out DIR] [--sections home,palette] [--viewports 1280x900,390x844]
//   [--hour 14] [--port 0] [--fail-on N]
// Runs the room in-process on 127.0.0.1 with fixture data, an offline Board and a fake ACP catalog, so no
// live service or network changes what it sees. Drives headless Chrome over the DevTools socket.
// Writes report.json, report.md, <section>-<viewport>.png and <section>-<viewport>-qa.png (boxes drawn).
// A reporter: exit 0 unless the run crashes, or --fail-on N and there are more than N findings.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Tab } from './shots.mjs';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_VIEWPORTS = ['1280x900', '1600x1000', '390x844'];
const PHONE_MAX_WIDTH = 480; // at or below this width the viewport is a touch phone (mobile:true, touch on)
export const MIN_HEIGHT = { desktop: 32, touch: 44 };
const THRESHOLD = 2; // px: overlaps, height and baseline differences must exceed this to count

// Each section: where to go, what to do there, when it is ready, and which element to scan.
// `hash` is set after Home is up, the way Warren moves (this is what gives the phone its held thread).
const HOME = '/?entry=room#/';
const HOME_READY = "!!document.querySelector('#agent-list > *') && !document.documentElement.classList.contains('tableau-open')";
const HEADER_READY = `${HOME_READY} && document.querySelector('.lane5-asks-health')?.dataset.state !== 'loading' && document.getElementById('now-strip')?.dataset.state !== 'loading'`;
const visibleView = (id) => `!document.getElementById('${id}').hidden && document.getElementById('${id}').children.length > 0`;
export const SECTIONS = {
  entrance: { url: '/#/', ready: "document.documentElement.classList.contains('tableau-open') && !!document.getElementById('tableau-enter')", root: '#tableau' },
  home: { url: HOME, ready: `${HOME_READY} && !!document.querySelector('morning-brief')`, root: 'body' },
  // The header row as it is, then with stand-ins for the controls other lanes will add (injectHeaderStandIns).
  // Both also run the header-fit checks (findHeaderFit). Desktop widths only: on a phone .top wraps by design.
  header: {
    url: HOME, ready: HEADER_READY, root: '.room-header', headerFit: true, viewports: ['1024x768', '1280x900', '1600x1000'],
  },
  'header-integrated': {
    url: HOME, action: `(${injectHeaderStandIns})()`, ready: HEADER_READY, root: '.room-header', headerFit: true, viewports: ['1024x768', '1280x900', '1600x1000'],
  },
  // Home again after joining a thread and leaving the page (a reload, another tab): the 60-second
  // "Joined the circle." scene (src/ui/banner-layers.js) plays over everything.
  'home-return': {
    url: HOME,
    hash: '#/threads/qa-shared',
    // The doorway raises the moment (app.js onEnter) on the hash move into the thread, with left: false, but it binds
    // late in app start, so a move made just after Home is up can raise nothing: then step out and back in, once.
    // banner-layers replays the scene only for a moment that was left (a hashchange or visibilitychange away from
    // the menu): mark the leave the way a tab switch does, then go home. No race with when the moment lands.
    action: `(() => {
      if (!document.querySelector('#log .msg')) return false;
      const moment = JSON.parse(localStorage.getItem('agent-room-moment') || 'null');
      if (!moment) {
        const qa = (window.__qaReturn ??= { seen: Date.now(), again: false });
        if (!qa.again && Date.now() - qa.seen > 1000) {
          qa.again = true;
          location.hash = '#/';
          setTimeout(() => { location.hash = '#/threads/qa-shared'; }, 300);
        }
        return false;
      }
      if (moment.scenePlayed) return false;
      if (!moment.left) { document.dispatchEvent(new Event('visibilitychange')); return false; }
      setTimeout(() => location.assign(${JSON.stringify(HOME)}), 50);
      return true;
    })()`,
    ready: "!!document.getElementById('banner-scene') && !document.getElementById('banner-scene').hidden",
    root: '#banner-scene',
    settle: 1200,
  },
  'thread-solo': { url: HOME, hash: '#/threads/qa-solo', ready: "document.querySelectorAll('#log .msg').length >= 4", root: '#view-thread', settle: 1200 },
  'thread-shared': { url: HOME, hash: '#/threads/qa-shared', ready: "document.querySelectorAll('#log .msg').length >= 4", root: '#view-thread', settle: 1200 },
  'thread-room': { url: HOME, hash: '#/threads/room-build', ready: "document.querySelectorAll('#log .msg').length >= 3", root: '#view-thread', settle: 1200 },
  acp: { url: HOME, hash: '#/acp', ready: visibleView('view-acp'), root: '#view-acp', settle: 1200 },
  steer: { url: HOME, ready: "document.querySelectorAll('#steer .steer-row').length > 0", root: '#steer' },
  inbox: { url: HOME, hash: '#/inbox', ready: visibleView('view-room-inbox'), root: '#view-room-inbox', settle: 1200 },
  'inbox-dialog': {
    url: HOME,
    action: "(() => { const b = document.getElementById('lane9-open'); if (!b) return false; b.click(); return true; })()",
    ready: "!!document.getElementById('lane9-inbox')?.open && document.getElementById('lane9-inbox').getAttribute('aria-busy') !== 'true'",
    root: '#lane9-inbox',
  },
  flow: { url: HOME, ready: "document.getElementById('mcp-flow').children.length > 0", root: '#mcp-flow' },
  awareness: { url: HOME, ready: "document.querySelector('.live-status-awareness')?.dataset.state !== 'loading'", root: '.live-status-awareness' },
  palette: {
    url: HOME,
    action: "(() => { document.getElementById('palette-trigger').click(); return true; })()",
    ready: "!!document.querySelector('dialog.palette')?.open && document.querySelector('.palette-box')?.dataset.state !== 'loading'",
    root: 'dialog.palette',
  },
  shelf: {
    url: HOME,
    action: `(() => {
      if (!document.querySelector('#shelf-rows li')) return false;
      const toggle = document.getElementById('shelf-toggle');
      if (toggle && !toggle.hidden && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
      for (const d of document.querySelectorAll('#shelf details:not([hidden])')) d.open = true;
      return true;
    })()`,
    ready: "document.querySelectorAll('#shelf-rows li').length > 0",
    root: '#shelf',
  },
  archive: {
    url: HOME,
    // On a phone the sidebar is a popover drawer (src/ui/app-core.js); open it the way the "Chats & agents" button does.
    action: `(() => {
      const side = document.getElementById('phone-sidebar');
      if (side?.popover && !side.matches(':popover-open')) side.showPopover();
      const b = document.querySelector('#archived-chats .f3-toggle');
      if (!b) return false;
      b.click();
      return true;
    })()`,
    ready: "!!document.querySelector('#archived-list:not([hidden]) .f3-archived')",
    root: '#archived-chats',
  },
  agent: { url: HOME, hash: '#/agents/claude', ready: "!document.getElementById('view-agent').hidden && document.getElementById('profile').children.length > 0", root: '#view-agent', settle: 1200 },
};
// Asked for but not in the product. Reported as skipped so nothing is dropped silently.
export const UNREACHABLE = {
  settings: 'The room has no settings view: route() in src/ui/app.js has no settings route and src/ui/index.html has no settings element.',
};

// Text stacked on purpose. Each entry: selector (matched on the element or any ancestor), why, and what inside it
// is still checked: words people read (the seat nameplates) never count as art.
export const OVERLAP_ALLOW = [
  ['#tableau .tableau-room', 'the tableau art is a drawn scene; its shapes overlap by design', '.tableau-name'],
];
// Controls that are not peers of the controls beside them, so height and baseline are not compared.
export const ALIGN_ALLOW = [
  ['#palette-trigger', 'the ⌘K hint sits inside the search field by design; it is not a peer of the input'],
];
// Home scans the whole page; these regions have their own sections, so Home leaves them to those.
const OWN_SECTION_ON_HOME = ['steer', 'shelf', 'flow', 'awareness', 'archive'];

export function parseArgs(argv, stamp = new Date().toISOString().replace(/[:.]/g, '-')) {
  const opts = {
    out: path.join(os.homedir(), 'Scratch', 'w1-polish', 'text-qa', `run-${stamp}`),
    sections: [...Object.keys(SECTIONS), ...Object.keys(UNREACHABLE)],
    // The defaults, plus any size a section asks for itself (the header at 1024x768); only that section runs there.
    viewports: [...new Set([...DEFAULT_VIEWPORTS, ...Object.values(SECTIONS).flatMap((s) => s.viewports ?? [])])].map(parseViewport),
    viewportsGiven: false,
    hour: 14,
    port: undefined,
    failOn: undefined,
  };
  const known = [...Object.keys(SECTIONS), ...Object.keys(UNREACHABLE)];
  const list = (value) => String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[++i]; };
    if (flag === '--out') opts.out = next();
    else if (flag === '--sections') {
      const items = list(next());
      for (const item of items) if (!known.includes(item)) throw new Error(`unknown section ${item}`);
      if (!items.length) throw new Error('--sections needs a value');
      opts.sections = items;
    } else if (flag === '--viewports') {
      const items = list(next());
      if (!items.length) throw new Error('--viewports needs a value');
      opts.viewports = items.map(parseViewport);
      opts.viewportsGiven = true;
    } else if (flag === '--hour') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 0 || n >= 24) throw new Error('--hour must be 0 to 23.99');
      opts.hour = n;
    } else if (flag === '--port' || flag === '--fail-on') {
      const n = Number(next());
      const max = flag === '--port' ? 65535 : Infinity;
      if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`bad ${flag}`);
      opts[flag === '--port' ? 'port' : 'failOn'] = n;
    } else throw new Error(`unknown flag ${flag}`);
  }
  return opts;
}

export function parseViewport(value) {
  const m = String(value).match(/^(\d{3,4})x(\d{3,4})$/);
  if (!m) throw new Error(`bad viewport ${value}: use WIDTHxHEIGHT`);
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (width < 200 || height < 200 || width > 4000 || height > 4000) throw new Error(`bad viewport ${value}`);
  return { name: `${width}x${height}`, width, height, mobile: width <= PHONE_MAX_WIDTH };
}

export function chromeArgs(profile) {
  return ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--disable-background-networking',
    '--use-mock-keychain', '--password-store=basic', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'];
}

// ---------- pure detectors: plain data in, findings out ----------
// A rect is [left, top, right, bottom] in CSS px. elements[i] = { sel, parent, control, row, header, list, allow }.

export const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const round = (n) => Math.round(n * 10) / 10;
const median = (values) => { const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

export function intersection(a, b) {
  return [Math.min(a[2], b[2]) - Math.max(a[0], b[0]), Math.min(a[3], b[3]) - Math.max(a[1], b[1])];
}

// One box per element per line: fragments on the same line (top and bottom within tol px) are joined.
export function mergeLineRects(rects, tol = 2) {
  const lines = [];
  for (const r of rects) {
    const line = lines.find((l) => Math.abs(l[1] - r[1]) <= tol && Math.abs(l[3] - r[3]) <= tol);
    if (!line) { lines.push([...r]); continue; }
    line[0] = Math.min(line[0], r[0]); line[1] = Math.min(line[1], r[1]);
    line[2] = Math.max(line[2], r[2]); line[3] = Math.max(line[3], r[3]);
  }
  return lines;
}

export function isAncestor(elements, a, b) {
  for (let p = elements[b]?.parent; p != null; p = elements[p].parent) if (p === a) return true;
  return false;
}

function allowed(elements, i) {
  for (let p = i; p != null; p = elements[p].parent) {
    if (elements[p].checked) return null; // carved out of the allowlist entry above it (a nameplate in the art)
    if (elements[p].allow) return elements[p].allow;
  }
  return null;
}

// texts[] = { el, text, lines: [{ raw, vis }], clip }; vis is the painted part of the line (null when clipped away).
const onScreen = (t) => t.lines.some((l) => l.vis);

export function ownTexts(texts) {
  const own = new Map();
  for (const t of texts.filter(onScreen)) own.set(t.el, (own.get(t.el) ?? '') + t.text);
  for (const [el, text] of own) own.set(el, text.replace(/\s+/g, ' ').trim());
  return own;
}

export function buildBoxes(texts) {
  const rects = new Map();
  for (const t of texts) for (const line of t.lines) if (line.vis) rects.set(t.el, [...(rects.get(t.el) ?? []), line.vis]);
  const own = ownTexts(texts);
  return [...rects].flatMap(([el, list]) => mergeLineRects(list).map((rect) => ({ el, text: own.get(el), rect })));
}

// (a) Text boxes from different elements that cover each other by more than `threshold` px both ways.
export function findOverlaps(boxes, elements, threshold = THRESHOLD) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.el === b.el) continue;
      const [w, h] = intersection(a.rect, b.rect);
      if (w <= threshold || h <= threshold) continue;
      if (isAncestor(elements, a.el, b.el) || isAncestor(elements, b.el, a.el)) continue;
      if (allowed(elements, a.el) || allowed(elements, b.el)) continue;
      const key = [a.el, b.el].sort((x, y) => x - y).join(':');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: 'overlap', els: [a.el, b.el], text: `${a.text} | ${b.text}`, rects: [a.rect, b.rect], detail: { overlapPx: [round(w), round(h)] } });
    }
  }
  return out;
}

// Visible text of every element, its descendants included, in DOM order.
export function fullTexts(texts, elements) {
  const full = new Map();
  for (const t of texts.filter(onScreen)) for (let p = t.el; p != null; p = elements[p].parent) full.set(p, (full.get(p) ?? '') + t.text);
  return full;
}

// (a) Words under a floating layer (position:fixed) that is not text, such as a picture that stays until clicked.
// The collector marks a line `coveredBy` when an opaque fixed box from another branch sits on it.
export function findCovered(texts) {
  const out = [];
  const seen = new Set();
  for (const t of texts) {
    const line = t.lines.find((l) => l.coveredBy);
    if (!line || seen.has(t.el)) continue;
    seen.add(t.el);
    // The layer is a party to the finding too: it counts in the section that scans that layer (the banner).
    const els = line.coverEl == null ? [t.el] : [t.el, line.coverEl];
    out.push({ kind: 'overlap', els, text: t.text.trim(), rects: [line.at], detail: { coveredBy: line.coveredBy } });
  }
  return out;
}

// The control, row and header an element sits in, nearest first.
export function slotsOf(elements, el) {
  const found = {};
  for (let p = el; p != null; p = elements[p].parent) {
    for (const kind of ['control', 'row', 'header']) if (elements[p][kind] && found[kind] == null) found[kind] = p;
  }
  return [...new Set(Object.values(found))];
}

// True when a and b sit in different items of one list: list rows legitimately repeat words ("Restore", "Enter").
export function splitByList(elements, a, b) {
  const itemsOf = (el) => {
    const items = new Map();
    for (let c = el; elements[c].parent != null; c = elements[c].parent) if (elements[c].item) items.set(elements[c].parent, c);
    return items;
  };
  const A = itemsOf(a);
  for (const [list, item] of itemsOf(b)) if (A.has(list) && A.get(list) !== item) return true;
  return false;
}

// (b) The same visible words twice inside one control, row or header. A slot is short by definition:
// one with more than `maxSlotText` characters of text is a layout region, not a row or a header.
export function findDuplicateLabels(texts, elements, maxSlotText = 160) {
  const out = [];
  const seen = new Set();
  const slots = new Map();
  const own = ownTexts(texts);
  const full = fullTexts(texts, elements);
  for (const [el, text] of own) {
    const key = norm(text);
    if (key.length < 2 || !/\p{L}/u.test(key)) continue;
    for (const slot of slotsOf(elements, el)) {
      if (norm(full.get(slot)).length > maxSlotText) continue;
      if (!slots.has(slot)) slots.set(slot, new Map());
      const words = slots.get(slot);
      words.set(key, [...(words.get(key) ?? []), el]);
    }
  }
  const boxes = buildBoxes(texts);
  for (const [slot, words] of slots) {
    for (const [, els] of words) {
      let pair = null;
      for (let i = 0; i < els.length && !pair; i++) {
        for (let j = i + 1; j < els.length && !pair; j++) if (!splitByList(elements, els[i], els[j])) pair = [els[i], els[j]];
      }
      if (!pair) continue;
      const id = pair.join(':');
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        kind: 'duplicate', els: pair, text: own.get(pair[0]),
        rects: pair.map((el) => boxes.find((b) => b.el === el)?.rect).filter(Boolean),
        detail: { form: 'twice-in-slot', slot: elements[slot].sel, count: els.length },
      });
    }
  }
  return out;
}

const SEPARATOR = /^[\s·:|,/–—-]*$/u;
// "Inbox Inbox" -> "inbox". Needs two letters; a phrase under four characters needs a visible separator ("bonbon").
export function repeatedPhrase(text) {
  const s = norm(text);
  const m = s.match(/^(.{2,}?)([\s·:|,/–—-]*)\1$/u);
  if (!m) return null;
  const phrase = m[1].trim();
  if ((phrase.match(/\p{L}/gu) ?? []).length < 2) return null;
  if (!m[2] && phrase.length < 4) return null;
  if (!SEPARATOR.test(m[2])) return null;
  return phrase;
}

// (b) An element whose whole visible text is one phrase said twice. Only the deepest such element is reported,
// and not when findDuplicateLabels already reported the pair inside it (`covered`).
export function findRepeatedPhrases(texts, elements, covered = new Set(), maxLength = 160) {
  const hits = [...fullTexts(texts, elements)].map(([el, text]) => ({ el, text: norm(text) }))
    .filter(({ text }) => text.length <= maxLength && repeatedPhrase(text));
  const out = [];
  for (const hit of hits) {
    if (hits.some((o) => o.el !== hit.el && o.text === hit.text && isAncestor(elements, hit.el, o.el))) continue;
    if ([...covered].some((c) => c === hit.el || isAncestor(elements, hit.el, c))) continue;
    const rects = buildBoxes(texts.filter((t) => t.el === hit.el || isAncestor(elements, hit.el, t.el))).map((b) => b.rect);
    out.push({ kind: 'duplicate', els: [hit.el], text: hit.text, rects: rects.slice(0, 4), detail: { form: 'repeated-phrase', phrase: repeatedPhrase(hit.text) } });
  }
  return out;
}

// How far (px) a line pokes out of its nearest overflow:hidden|clip box. clip = { x: [left, right] | null, y: [top, bottom] | null }.
export function clippedBy(rect, clip) {
  let over = 0;
  if (clip.x) over = Math.max(over, clip.x[0] - rect[0], rect[2] - clip.x[1]);
  if (clip.y) over = Math.max(over, clip.y[0] - rect[1], rect[3] - clip.y[1]);
  return over;
}

// (c) Text cut off by an overflow:hidden|clip box, with no ellipsis and no title/aria-label carrying the words.
// A line clipped away completely is hidden on purpose (a closed drawer) and is not reported.
export function findClipped(texts, tolerance = 1) {
  const out = [];
  const seen = new Set();
  for (const t of texts) {
    if (!t.clip || seen.has(t.el) || t.clip.ellipsis) continue;
    if (t.clip.label && norm(t.clip.label).includes(norm(t.text))) continue;
    const line = t.lines.find((l) => l.vis && clippedBy(l.raw, t.clip) > tolerance);
    if (!line) continue;
    seen.add(t.el);
    out.push({ kind: 'clipped', els: [t.el], text: t.text.trim(), rects: [line.vis], detail: { hiddenPx: round(clippedBy(line.raw, t.clip)), by: t.clip.by } });
  }
  return out;
}

// (d) controls[] = { el, row, rect, baseline }. Controls under the minimum height are reported on their own;
// peers in one row container and on one visual line (vertical ranges overlap) must share height and baseline.
export function findMisaligned(controls, { minHeight = MIN_HEIGHT.desktop, threshold = THRESHOLD } = {}) {
  const out = [];
  const height = (c) => c.rect[3] - c.rect[1];
  for (const c of controls) {
    if (height(c) < minHeight - 0.5) out.push({ kind: 'small-control', els: [c.el], text: c.text ?? '', rects: [c.rect], detail: { height: round(height(c)), min: minHeight } });
  }
  const rows = new Map();
  for (const c of controls) if (c.row != null) rows.set(c.row, [...(rows.get(c.row) ?? []), c]);
  for (const group of rows.values()) {
    const lines = [];
    for (const c of [...group].sort((a, b) => a.rect[1] - b.rect[1])) {
      const line = lines.find((l) => l.some((d) => Math.min(d.rect[3], c.rect[3]) - Math.max(d.rect[1], c.rect[1]) > 0));
      if (line) line.push(c); else lines.push([c]);
    }
    for (const line of lines) {
      if (line.length < 2) continue;
      const heights = line.map(height);
      const spread = Math.max(...heights) - Math.min(...heights);
      if (spread > threshold) {
        const mid = median(heights);
        const odd = line.filter((c) => Math.abs(height(c) - mid) > threshold);
        const shown = odd.length ? odd : line;
        out.push({ kind: 'misaligned', els: shown.map((c) => c.el), text: shown.map((c) => c.text ?? '').join(' | '), rects: line.map((c) => c.rect), detail: { metric: 'height', values: heights.map(round) } });
      }
      const based = line.filter((c) => c.baseline != null);
      if (based.length < 2) continue;
      const lows = based.map((c) => c.baseline);
      if (Math.max(...lows) - Math.min(...lows) > threshold) {
        const mid = median(lows);
        const odd = based.filter((c) => Math.abs(c.baseline - mid) > threshold);
        const shown = odd.length ? odd : based;
        out.push({ kind: 'misaligned', els: shown.map((c) => c.el), text: shown.map((c) => c.text ?? '').join(' | '), rects: based.map((c) => c.rect), detail: { metric: 'baseline', values: lows.map(round) } });
      }
    }
  }
  return out;
}

// (c) An empty input whose placeholder is wider than its content box: the hint is cut mid-word.
// items[] = { el, text, rect, textPx (canvas measureText in the input's font), roomPx (clientWidth - padding) }.
export function findPlaceholderClipped(items, tolerance = 1) {
  return items.filter((p) => p.textPx > p.roomPx + tolerance).map((p) => ({
    kind: 'clipped', els: [p.el], text: p.text, rects: [p.rect],
    detail: { placeholder: true, textPx: round(p.textPx), roomPx: round(p.roomPx) },
  }));
}

// Lines in a set of text rects: rects that share vertical space are one line.
export function lineCount(rects, tol = 1) {
  let count = 0;
  let bottom = -Infinity;
  for (const r of [...rects].sort((a, b) => a[1] - b[1])) {
    if (r[1] >= bottom - tol) { count += 1; bottom = r[3]; } else bottom = Math.max(bottom, r[3]);
  }
  return count;
}

// Header fit: every visible child of .room-header .top on one row, none of them wrapping its own words,
// the search placeholder whole, and no sideways page scroll. data comes from collectHeaderFit.
// Below ONE_ROW_MIN the header may wrap to a second row (the theme lets it), but still must not scroll sideways.
export const ONE_ROW_MIN = 1280;
export function findHeaderFit({ children, placeholder, scrollWidth, innerWidth }, tol = 1) {
  const out = [];
  const add = (selector, text, rect, detail) => out.push({ kind: 'header-fit', selector, text: clip80(text), rects: rect ? [toXYWH(rect)] : [], detail });
  if (children.length > 1 && innerWidth >= ONE_ROW_MIN) {
    const firstRowBottom = Math.min(...children.map((c) => c.rect[3]));
    for (const c of children) {
      if (c.rect[1] > firstRowBottom - tol) add(c.sel, c.text, c.rect, { problem: 'second row', top: round(c.rect[1]), firstRowBottom: round(firstRowBottom) });
    }
  }
  for (const c of children) {
    const lines = lineCount(c.lines);
    if (lines > 1) add(c.sel, c.text, c.rect, { problem: 'wraps', lines });
  }
  if (placeholder && placeholder.textPx > placeholder.roomPx + tol) {
    add(placeholder.sel, placeholder.text, placeholder.rect, { problem: 'placeholder cut', textPx: round(placeholder.textPx), roomPx: round(placeholder.roomPx) });
  }
  if (scrollWidth > innerWidth) add('html', '', null, { problem: 'page scrolls sideways', scrollWidth, innerWidth });
  return out;
}

const clip80 = (s) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > 80 ? `${t.slice(0, 79)}…` : t; };
const toXYWH = (r) => ({ x: round(r[0]), y: round(r[1]), w: round(r[2] - r[0]), h: round(r[3] - r[1]) });

// A finding belongs to the section when it touches the section's element (and not a region another section
// scans). An overlap also counts when a floating layer (a fixed banner) lands on text anywhere on the page.
export function inScope(elements, finding) {
  const own = (i) => elements[i].inFocus && !elements[i].excluded;
  const floating = (i) => elements[i].floating && !elements[i].excluded;
  return finding.els.some(own) || (finding.kind === 'overlap' && finding.els.some(floating));
}

export function detect({ elements, texts, controls, placeholders = [] }, { minHeight = MIN_HEIGHT.desktop } = {}) {
  const dup = findDuplicateLabels(texts, elements);
  const all = [
    ...findOverlaps(buildBoxes(texts), elements),
    ...findCovered(texts),
    ...dup,
    ...findRepeatedPhrases(texts, elements, new Set(dup.flatMap((f) => f.els))),
    ...findClipped(texts),
    ...findPlaceholderClipped(placeholders),
    ...findMisaligned(controls, { minHeight }),
  ].filter((f) => inScope(elements, f));
  return all.map((f) => ({
    kind: f.kind,
    selector: f.els.map((i) => elements[i].sel).join(' | '),
    text: clip80(f.text),
    rects: f.rects.map(toXYWH),
    detail: f.detail,
  }));
}

// ---------- in-page collector: runs inside Chrome, so it is self-contained ----------
export function collectInPage(cfg) {
  // The active layer: an open modal dialog if there is one, else the whole page. Findings are kept when they
  // touch the section's own element (`focus`), or for overlaps, a floating layer (position:fixed) over anything.
  const modal = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal')).pop();
  const focus = modal || document.querySelector(cfg.root);
  if (!focus) return { skip: `nothing matches ${cfg.root}` };
  const root = modal || document.body;
  if (focus !== document.body) focus.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
  const styles = new Map();
  const css = (el) => { let s = styles.get(el); if (!s) { s = getComputedStyle(el); styles.set(el, s); } return s; };
  const up = (el) => el.parentElement || el.getRootNode()?.host || null;
  const r1 = (n) => Math.round(n * 10) / 10;
  const focusBox = focus.getBoundingClientRect();
  if (focusBox.width < 1 || focusBox.height < 1 || css(focus).visibility !== 'visible') return { skip: `${cfg.root} is not painted at this viewport` };

  const transparent = (c) => c === 'transparent' || /^rgba\(.*,\s*0(\.0+)?\)$/.test(c);
  const hiddenMemo = new Map();
  const unpainted = (el) => {
    if (!el || el.nodeType !== 1 || el === document.documentElement) return false;
    if (hiddenMemo.has(el)) return hiddenMemo.get(el);
    const s = css(el);
    // checkVisibility also catches content-visibility:hidden ancestors, e.g. the body of a closed <details>.
    let hide = s.display === 'none' || Number(s.opacity) === 0 || el.checkVisibility?.({ opacityProperty: true }) === false
      || s.clip === 'rect(0px, 0px, 0px, 0px)' || /inset\(\s*50%/.test(s.clipPath);
    if (!hide && (s.overflowX !== 'visible' || s.overflowY !== 'visible') && s.position === 'absolute') {
      const r = el.getBoundingClientRect();
      hide = r.width <= 1 || r.height <= 1; // the .sr pattern: a 1px absolutely placed box
    }
    if (!hide) hide = unpainted(up(el));
    hiddenMemo.set(el, hide);
    return hide;
  };

  // Painted region of an element's content, and its nearest hard clip (overflow hidden|clip) per axis.
  // A scroll container resets the hard clip on its axis: text beyond it scrolls, it is not cut.
  // shortcut: position:absolute is treated as clipped by every overflow ancestor; exact containing blocks if it misleads.
  const NONE = { box: [-Infinity, -Infinity, Infinity, Infinity], x: null, y: null };
  const clipMemo = new Map();
  const clipOf = (el) => {
    if (!el || el.nodeType !== 1 || el === document.documentElement || el === document.body) return NONE;
    if (clipMemo.has(el)) return clipMemo.get(el);
    const s = css(el);
    const escapes = s.position === 'fixed' || el.matches(':modal') || el.matches(':popover-open');
    const outer = escapes ? NONE : clipOf(up(el));
    let result = outer;
    const ox = s.overflowX !== 'visible';
    const oy = s.overflowY !== 'visible';
    if ((ox || oy) && s.display !== 'inline' && s.display !== 'contents') {
      const r = el.getBoundingClientRect();
      const l = r.left + el.clientLeft;
      const t = r.top + el.clientTop;
      const own = [ox ? l : -Infinity, oy ? t : -Infinity, ox ? l + el.clientWidth : Infinity, oy ? t + el.clientHeight : Infinity];
      const box = [Math.max(outer.box[0], own[0]), Math.max(outer.box[1], own[1]), Math.min(outer.box[2], own[2]), Math.min(outer.box[3], own[3])];
      const hard = (v) => v === 'hidden' || v === 'clip';
      const x = !ox ? outer.x : hard(s.overflowX) ? { el, span: [own[0], own[2]] } : null;
      const y = !oy ? outer.y : hard(s.overflowY) ? { el, span: [own[1], own[3]] } : null;
      result = { box, x, y };
    }
    clipMemo.set(el, result);
    return result;
  };

  const LIST = 'ul, ol, menu, table, tbody, [role=list], [role=listbox], [role=grid], [role=log], [role=feed], [role=tablist]';
  const isRow = (el) => {
    if (el.matches('li, tr, [role=row], [role=option]')) return true;
    if (el.matches(LIST)) return false;
    const s = css(el);
    if (s.display.endsWith('flex')) return s.flexDirection.startsWith('row');
    if (s.display.endsWith('grid')) return s.gridTemplateRows.replace(/\[[^\]]*\]/g, '').trim().split(/\s+/).length === 1;
    return false;
  };
  const selOf = (el) => {
    const parts = [];
    for (let e = el, n = 0; e && e.nodeType === 1 && n < 4; e = up(e), n++) {
      if (e.id) { parts.unshift(`#${CSS.escape(e.id)}`); break; }
      let s = e.tagName.toLowerCase();
      const cls = [...e.classList].slice(0, 2);
      if (cls.length) s += `.${cls.map((c) => CSS.escape(c)).join('.')}`;
      const p = e.parentElement;
      if (p) {
        const same = [...p.children].filter((c) => c.tagName === e.tagName);
        if (same.length > 1) s += `:nth-of-type(${same.indexOf(e) + 1})`;
      }
      parts.unshift(s);
    }
    return parts.join(' > ');
  };
  // A list item: a child of a list by markup, or by shape: one of two or more siblings with one tag and class
  // that each hold 2+ elements (thread rows built from buttons, two inbox cards).
  const shape = (c) => `${c.tagName}.${c.className}`;
  const isItem = (el) => {
    const p = el.parentElement;
    if (!p) return false;
    if (p.matches(LIST)) return true;
    if (el.childElementCount < 2) return false;
    return [...p.children].filter((c) => c !== el && c.childElementCount >= 2 && shape(c) === shape(el)).length >= 1;
  };
  const paintedHeading = (el) => [...el.children].some((c) => /^H[1-3]$/.test(c.tagName) && !unpainted(c));
  const matchAny = (el, list) => list.findIndex(([sel]) => el.matches(sel));
  const ids = new Map();
  const elements = [];
  const id = (el) => {
    if (!el) return null;
    if (ids.has(el)) return ids.get(el);
    const parent = el === root ? null : id(up(el));
    const p = parent == null ? null : elements[parent];
    const allowAt = matchAny(el, cfg.allow);
    const i = elements.length;
    ids.set(el, i);
    elements.push({
      sel: selOf(el),
      parent,
      control: el.matches('button, a, [role=button], label, summary'),
      row: isRow(el),
      header: el.matches('header, [class*="-head"], hgroup') || paintedHeading(el),
      item: el !== root && isItem(el),
      allow: allowAt >= 0 ? cfg.allow[allowAt][1] : null,
      checked: cfg.allow.some(([, , keep]) => keep && el.matches(keep)),
      inFocus: el === focus || !!p?.inFocus,
      excluded: cfg.exclude.some((sel) => el.matches(sel)) || !!p?.excluded,
      floating: (css(el).position === 'fixed' && !el.contains(focus)) || !!p?.floating,
    });
    return i;
  };

  const textNodes = [];
  const all = [];
  const visit = (node) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) textNodes.push(c);
      else if (c.nodeType === 1 && !/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|TEXTAREA|OPTION|TITLE)$/.test(c.tagName)) {
        if (c.id === '__text_qa_overlay') continue;
        all.push(c);
        if (c.shadowRoot) visit(c.shadowRoot);
        visit(c);
      }
    }
  };
  visit(root);

  const range = document.createRange();
  const texts = [];
  const lineRects = (node) => {
    range.selectNodeContents(node);
    return [...range.getClientRects()].filter((r) => r.width >= 1 && r.height >= 1).map((r) => [r.left, r.top, r.right, r.bottom].map(r1));
  };
  const paintedText = (el) => !unpainted(el) && css(el).visibility === 'visible'
    && !transparent(css(el).color) && !transparent(css(el).webkitTextFillColor);
  // Covered: an opaque box from another branch sits above el at (x, y), as Home sits under an open thread.
  // Unknown (offscreen, or el takes no pointer events) counts as painted.
  const alpha = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return c === 'transparent' ? 0 : 1; const p = m[1].split(/[\s,/]+/).filter(Boolean); return p.length > 3 ? Number(p[3]) : 1; };
  const opaque = (e) => { const s = css(e); return alpha(s.backgroundColor) >= 0.85 || s.backgroundImage !== 'none' || (s.backdropFilter && s.backdropFilter !== 'none'); };
  const within = (e, el) => { for (let x = el; x; x = up(x)) if (x === e) return true; return false; };
  const fixedLayer = (e) => { for (let x = e; x && x !== root; x = up(x)) if (css(x).position === 'fixed') return x; return null; };
  // elementsFromPoint skips pointer-events:none, so a solid box that takes no pointer events and rides a
  // fixed or sticky layer (a banner plate) is checked by its rectangle instead.
  // shortcut: paint order between layers is judged by z-index then DOM order; read stacking contexts if it misleads.
  const zOf = (e) => { const z = parseInt(css(e).zIndex, 10); return Number.isFinite(z) ? z : 0; };
  const layerOf = (e) => {
    for (let x = e; x && x !== document.documentElement; x = up(x)) if (['fixed', 'sticky'].includes(css(x).position)) return x;
    return null;
  };
  let plates = null;
  const plateList = () => plates ??= all
    .filter((e) => css(e).pointerEvents === 'none' && alpha(css(e).backgroundColor) >= 0.85 && !unpainted(e) && css(e).visibility === 'visible' && layerOf(e))
    .map((e) => ({ e, r: e.getBoundingClientRect(), layer: layerOf(e) }));
  const plateAt = (el, x, y) => {
    const mine = layerOf(el);
    for (const p of plateList()) {
      if (x < p.r.left || x > p.r.right || y < p.r.top || y > p.r.bottom) continue;
      if (within(p.e, el) || within(el, p.e) || within(p.layer, el)) continue; // its own words, or one layer
      if (mine && (zOf(mine) > zOf(p.layer) || (zOf(mine) === zOf(p.layer) && mine.compareDocumentPosition(p.layer) & Node.DOCUMENT_POSITION_PRECEDING))) continue;
      if (!mine && zOf(p.layer) < 0) continue;
      return p.e;
    }
    return null;
  };
  const coverAt = (el, x, y) => {
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
    const stack = document.elementsFromPoint(x, y);
    const at = stack.indexOf(el);
    const hit = at < 0 ? null : stack.slice(0, at).find((e) => !within(el, e) && opaque(e));
    return hit ?? plateAt(el, x, y);
  };
  const samples = (r) => {
    const w = r[2] - r[0];
    return (w < 12 ? [r[0] + w / 2] : [r[0] + w * 0.25, r[0] + w / 2, r[0] + w * 0.75]).map((x) => [x, (r[1] + r[3]) / 2]);
  };
  // A line is hidden when every sample point is covered. A floating layer (position:fixed, e.g. a picture
  // that stays until clicked, or the section's own banner) covering any sample is itself a finding: the words
  // are under it. Only the layer's own words are exempt, never the layer that is being scanned.
  // The section's own page (a held phone thread over Home) covers what is under it on purpose: words beneath
  // it are not the section's. A plate in that layer that takes no pointer events (the banner's line) is not a
  // page, so the words it sits on are a finding.
  const coverOf = (el, r) => {
    if (r[3] + scrollY <= 0 || r[2] + scrollX <= 0) return { hidden: true, by: null }; // parked off the page (a skip link)
    const covers = samples(r).map(([x, y]) => coverAt(el, x, y));
    const layers = covers.map((c) => c && { c, f: fixedLayer(c) });
    const underPage = layers.some((l) => l?.f && l.f.contains(focus) && css(l.c).pointerEvents !== 'none');
    const floater = underPage ? null : layers.find((l) => l?.f && !within(l.f, el))?.f;
    return { hidden: covers.every(Boolean), by: floater ? selOf(floater) : null, layer: floater ?? null };
  };
  const hidden = (el, r) => coverOf(el, r).hidden;
  for (const node of textNodes) {
    if (!node.data.trim()) continue;
    const el = node.parentElement || node.getRootNode()?.host;
    if (!el || !paintedText(el)) continue;
    const rects = lineRects(node);
    if (!rects.length) continue;
    const c = clipOf(el);
    const lines = rects.map((raw) => {
      const v = [Math.max(raw[0], c.box[0]), Math.max(raw[1], c.box[1]), Math.min(raw[2], c.box[2]), Math.min(raw[3], c.box[3])];
      if (v[2] - v[0] < 1 || v[3] - v[1] < 1) return { raw, vis: null };
      const cover = coverOf(el, v);
      return { raw, vis: cover.hidden ? null : v.map(r1), ...(cover.by && { coveredBy: cover.by, coverEl: id(cover.layer), at: v.map(r1) }) };
    });
    if (!lines.some((l) => l.vis || l.coveredBy)) continue; // clipped away or covered entirely: not on screen
    let clip = null;
    if (c.x || c.y) {
      const hardEl = c.x?.el ?? c.y?.el;
      const labels = [];
      let ellipsis = false;
      for (let e = el; e; e = up(e)) {
        const s = css(e);
        if (s.textOverflow === 'ellipsis' || (s.webkitLineClamp && s.webkitLineClamp !== 'none')) ellipsis = true;
        for (const a of ['title', 'aria-label']) if (e.getAttribute(a)) labels.push(e.getAttribute(a));
        if (e === c.x?.el || e === c.y?.el || e === root) break;
      }
      clip = { x: c.x?.span ?? null, y: c.y?.span ?? null, ellipsis, label: labels.join(' | ') || null, by: selOf(hardEl) };
    }
    texts.push({ el: id(el), text: node.data.replace(/\s+/g, ' '), lines, clip });
  }

  const CONTROL = 'button, [role=button], select, summary, a, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file])';
  const buttonLike = (a) => /(^|[\s_-])(btn|button|ghost|chip|pill)([\s_-]|$)/.test(a.className)
    || !transparent(css(a).backgroundColor) || (parseFloat(css(a).borderTopWidth) > 0 && css(a).borderTopStyle !== 'none');
  const controls = [];
  for (const el of all) {
    if (!el.matches(CONTROL)) continue;
    if (el.tagName === 'A' && !el.matches('[role=button]') && !buttonLike(el)) continue;
    if (unpainted(el) || css(el).visibility !== 'visible') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const c = clipOf(up(el));
    if (Math.min(r.right, c.box[2]) - Math.max(r.left, c.box[0]) < 1 || Math.min(r.bottom, c.box[3]) - Math.max(r.top, c.box[1]) < 1) continue;
    if (hidden(el, [r.left, r.top, r.right, r.bottom])) continue;
    let baseline = null;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) {
      if (!n.data.trim() || !paintedText(n.parentElement)) continue;
      const rects = lineRects(n);
      if (rects.length) { baseline = rects[0][3]; break; }
    }
    let row = null;
    for (let p = up(el); p; p = up(p)) {
      if (p.matches('li, tr') || isRow(p)) { row = p; break; }
      if (p === root) break;
    }
    controls.push({
      el: id(el), row: row && matchAny(el, cfg.alignAllow) < 0 ? id(row) : null, rect: [r.left, r.top, r.right, r.bottom].map(r1), baseline,
      text: (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    });
  }
  // Empty inputs: is the placeholder wider than the box it is drawn in? Measured in the input's own font.
  const placeholders = [];
  const pen = document.createElement('canvas').getContext('2d');
  for (const el of all) {
    if (el.tagName !== 'INPUT' || !el.placeholder || el.value || !el.matches(CONTROL)) continue;
    if (unpainted(el) || css(el).visibility !== 'visible') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || hidden(el, [r.left, r.top, r.right, r.bottom])) continue;
    const s = css(el);
    pen.font = s.font || `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const spacing = parseFloat(s.letterSpacing) || 0;
    placeholders.push({
      el: id(el), text: el.placeholder, rect: [r.left, r.top, r.right, r.bottom].map(r1),
      textPx: pen.measureText(el.placeholder).width + spacing * el.placeholder.length,
      // Box width, not clientWidth: Chrome reports a search input's clientWidth without its padding.
      roomPx: r.width - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth) - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
    });
  }
  return { elements, texts, controls, placeholders, viewport: [innerWidth, innerHeight], modal: modal ? selOf(modal) : null };
}

// Header fit, read in the page. Words in a visually hidden (.sr) box are skipped.
export function collectHeaderFit() {
  const top = document.querySelector('.room-header .top');
  if (!top) return { skip: 'no .room-header .top' };
  const range = document.createRange();
  const sel = (el) => (el.id ? `#${el.id}` : `.top > ${el.tagName.toLowerCase()}${[...el.classList].slice(0, 2).map((c) => `.${c}`).join('')}`);
  const box = (r) => [r.left, r.top, r.right, r.bottom].map((n) => Math.round(n * 10) / 10);
  const srHidden = (el, stop) => {
    for (let e = el; e && e !== stop.parentElement; e = e.parentElement) {
      const s = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      if (s.clip === 'rect(0px, 0px, 0px, 0px)' || /inset\(\s*50%/.test(s.clipPath) || (s.overflow !== 'visible' && (r.width <= 1 || r.height <= 1))) return true;
    }
    return !el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const children = [...top.children].filter((c) => {
    const r = c.getBoundingClientRect();
    return c.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && r.width > 0 && r.height > 0;
  }).map((c) => {
    const lines = [];
    const walker = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) {
      if (!n.data.trim() || srHidden(n.parentElement, c)) continue;
      range.selectNodeContents(n);
      for (const q of range.getClientRects()) if (q.width >= 1 && q.height >= 1) lines.push(box(q));
    }
    return { sel: sel(c), text: (c.innerText || c.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60), rect: box(c.getBoundingClientRect()), lines };
  });
  const q = document.getElementById('q');
  let placeholder = null;
  if (q?.placeholder && q.checkVisibility()) {
    const s = getComputedStyle(q);
    const pen = document.createElement('canvas').getContext('2d');
    pen.font = s.font || `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    placeholder = {
      sel: '#q', text: q.placeholder, rect: box(q.getBoundingClientRect()),
      textPx: pen.measureText(q.placeholder).width + (parseFloat(s.letterSpacing) || 0) * q.placeholder.length,
      roomPx: q.getBoundingClientRect().width - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth) - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
    };
  }
  return { children, placeholder, scrollWidth: document.documentElement.scrollWidth, innerWidth };
}

// The integrated header before its lanes merge: a "Work" pill after the Room control and a settings gear
// at the end of .top, so header fit is checked with every control that will sit there.
export function injectHeaderStandIns() {
  const top = document.querySelector('.room-header .top');
  const home = document.getElementById('wave-home');
  if (!top || !home) return false;
  if (document.querySelector('.wave-qa-standin')) return true;
  const work = document.createElement('button');
  work.type = 'button';
  work.className = 'wave-qa-standin';
  work.textContent = 'Work';
  work.style.cssText = 'flex:none;width:96px;height:32px;border-radius:16px';
  home.after(work);
  const gear = document.createElement('button');
  gear.type = 'button';
  gear.className = 'wave-qa-standin';
  gear.setAttribute('aria-label', 'Settings');
  gear.textContent = '⚙';
  gear.style.cssText = 'flex:none;width:32px;height:32px;padding:0';
  top.append(gear);
  return true;
}

const COLORS = { overlap: '#ff3b30', duplicate: '#ff2d95', clipped: '#ffcc00', misaligned: '#32ade6', 'small-control': '#af52de', 'header-fit': '#30d158' };

// Boxes go in a manual popover so they sit above an open modal dialog (both are top layer; the latest wins).
export function drawOverlay(items) {
  document.getElementById('__text_qa_overlay')?.remove();
  const host = document.createElement('div');
  host.id = '__text_qa_overlay';
  host.setAttribute('popover', 'manual');
  host.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none;z-index:2147483647';
  for (const { n, color, rects } of items) {
    rects.forEach((r, k) => {
      const box = document.createElement('div');
      box.style.cssText = `position:absolute;left:${r.x - 1}px;top:${r.y - 1}px;width:${r.w + 2}px;height:${r.h + 2}px;outline:2px solid ${color};background:${color}22`;
      if (k === 0) {
        const tag = document.createElement('span');
        tag.textContent = String(n);
        tag.style.cssText = `position:absolute;left:-2px;top:-14px;font:700 10px/12px ui-monospace,monospace;color:#000;background:${color};padding:0 3px`;
        box.append(tag);
      }
      host.append(box);
    });
  }
  document.body.append(host);
  host.showPopover();
  return true;
}

// ---------- fixtures: plain, believable text so every section has content ----------
export function seedFixtures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const at = (h, m) => `2026-12-04T${String(h + 8).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`; // Pacific hour
  const msg = (id, role, agent, time, text) => ({ id, role, ...(agent && { agent }), at: time, text });
  const chats = [
    {
      id: 'qa-solo', agent: 'claude', project: { kind: 'new', name: 'Release notes' }, createdAt: at(9, 0),
      messages: [
        msg('a1', 'user', null, at(9, 2), 'Draft the release notes for this week. Keep them short and list the fixes first.'),
        msg('a2', 'agent', 'claude', at(9, 4), 'Draft is below. Fixes: the inbox count now matches the header, archived chats restore with their messages, and the steer desk keeps notes after a reload. Features: the Shelf can park a page.'),
        msg('a3', 'user', null, at(9, 20), 'Move the Shelf line to the top and drop the word "now".'),
        msg('a4', 'agent', 'claude', at(9, 21), 'Done. The Shelf line leads, and each fix reads as a plain past-tense sentence.'),
        msg('a5', 'user', null, at(11, 40), 'Can you check the draft against the merged pull requests before noon?'),
      ],
    },
    {
      id: 'qa-shared', shared: true, agent: null, project: { kind: 'shared', name: 'Shared thread' }, createdAt: at(8, 30),
      messages: [
        msg('b1', 'user', null, at(8, 31), '@architect @gpt the archive test failed twice on main this morning. Who has it?'),
        msg('b2', 'agent', 'architect', at(8, 35), 'I looked at the failures. Both runs timed out waiting for the delivery queue file, which the test expects to exist before the first archive. That is an ordering problem in the test, not in the archive route.'),
        msg('b3', 'agent', 'gpt', at(8, 37), 'Agreed. I can take it: create the queue file in the test setup and add a case for archiving a chat that never queued anything.'),
        msg('b4', 'agent', 'scout', at(8, 40), 'For context, the same timeout showed up in three pull requests last week. All three passed on a rerun.'),
        msg('b5', 'user', null, at(13, 10), '@gpt go ahead, and post the run link here when it is green.'),
      ],
    },
    {
      id: 'room-build', room: 'build', agent: null, mentionOnly: true, project: { kind: 'thread', name: 'Build' }, unread: 2, createdAt: at(7, 0),
      messages: [
        msg('c1', 'user', null, at(10, 0), '@all the full test suite takes eleven minutes. Anything we can split?'),
        msg('c2', 'agent', 'steward', at(10, 3), 'The Chrome layout checks take most of it. They could run in their own job and only on UI changes.'),
        msg('c3', 'agent', 'claude', at(10, 5), 'The unit tests alone finish in under two minutes, so a split would give a fast first signal.'),
      ],
    },
    {
      id: 'qa-scout', agent: 'scout', project: { kind: 'folder', name: 'agent-room', path: '/Projects/agent-room' }, createdAt: at(8, 0),
      messages: [
        msg('d1', 'user', null, at(8, 1), 'Which pages still load the old inbox stylesheet?'),
        msg('d2', 'agent', 'scout', at(8, 3), 'Two: the coordinator page and the slate page. Both link it from their own head.'),
      ],
    },
    {
      id: 'qa-archived', agent: 'gpt', project: { kind: 'new', name: 'Onboarding checklist' }, createdAt: '2026-12-01T16:00:00.000Z', archivedAt: '2026-12-02T18:00:00.000Z',
      messages: [
        msg('e1', 'user', null, '2026-12-01T17:00:00.000Z', 'List what a new seat needs before its first claim.'),
        msg('e2', 'agent', 'gpt', '2026-12-01T17:02:00.000Z', 'A profile entry, a color, room rules acknowledged, and one test claim on a throwaway card.'),
      ],
    },
  ];
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(chats, null, 2));
  fs.writeFileSync(path.join(dir, 'shelf.json'), JSON.stringify([
    { id: 'shelf-room', name: 'Agent Room', pitch: 'The local room where Warren works with his agents.', localUrl: 'http://127.0.0.1:4310', parked: false, color: '#3dbe86', folder: '/Projects/agent-room', steer: 'Finish the text check before the next release.' },
    { id: 'shelf-board', name: 'Board', pitch: 'Open asks and stuck pull requests, read only.', localUrl: null, parked: true, color: '#5b8def' },
    { id: 'shelf-digest', name: 'Weekly digest', pitch: 'A Monday summary of merged work.', localUrl: null, parked: false, archivedAt: '2026-11-20T18:00:00.000Z' },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'steer.json'), JSON.stringify({
    seq: 3,
    notes: [
      { id: 'steer-1', agent: 'claude', text: 'Keep the inbox count in one place; the header and the rail disagree.', state: 'queued', queuedAt: at(9, 30) },
      { id: 'steer-2', agent: 'gpt', text: 'Run the full test suite before you open the pull request.', state: 'picked-up', queuedAt: at(8, 50), pickedUpAt: at(9, 5), stepId: 'pr-241' },
      { id: 'steer-3', agent: 'architect', text: 'Write the migration note before touching the store.', state: 'failed', failureReason: 'The seat was offline.', queuedAt: at(8, 10) },
    ],
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({
    claude: [{ id: 'in-1', unread: true, at: at(11, 40), threadId: 'qa-solo', from: 'warren', text: 'Can you check the draft against the merged pull requests before noon?', reason: 'assigned', key: null }],
    gpt: [{ id: 'in-2', unread: true, at: at(13, 10), threadId: 'qa-shared', from: 'warren', text: '@gpt go ahead, and post the run link here when it is green.', reason: 'mention', key: null }],
  }, null, 2));
}

const OFFLINE_BOARD = { origin: null, async getJson() { throw new Error('Board is not part of the text QA fixture'); } };
const ACP_CATALOG = [
  // Shown as installed so its Start button renders; the text QA never starts a session, so nothing is spawned.
  { id: 'claude', name: 'Claude Code', command: ['claude-agent-acp'], installed: true, install: 'npm install -g @agentclientprotocol/claude-agent-acp', note: 'Uses the local Claude Code login.', auth: null },
  { id: 'codex', name: 'Codex', command: ['codex-acp'], installed: false, install: 'npm install -g @agentclientprotocol/codex-acp', note: 'Uses the local Codex login.', auth: null },
];

// Pin the page clock to a Pacific hour (December, UTC-8) and Math.random, before any app script runs.
function preload(hour) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
  })();`;
}

// ---------- process helpers (copied from scripts/shots.mjs, which does not export them) ----------
async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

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

// ---------- the run ----------
async function scanSection(tab, base, name, vp, chosen) {
  const sec = SECTIONS[name];
  // Each section starts clean: a banner moment saved by an earlier section must not replay here.
  await tab.send('Storage.clearDataForOrigin', { origin: base, storageTypes: 'local_storage,session_storage' });
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: base + sec.url });
  if (sec.hash || sec.action) await waitFor(() => tab.eval(HOME_READY), 15000, 'Home');
  if (sec.hash) await tab.eval(`location.hash = ${JSON.stringify(sec.hash)}`);
  if (sec.action) await waitFor(() => tab.eval(sec.action), 15000, `the ${name} action`);
  await waitFor(() => tab.eval(sec.ready), 15000, `${name} to be ready`);
  await tab.eval('document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))');
  await new Promise((r) => setTimeout(r, sec.settle ?? 700));
  const exclude = name === 'home' ? OWN_SECTION_ON_HOME.filter((s) => chosen.includes(s)).map((s) => SECTIONS[s].root) : [];
  const cfg = { root: sec.root, allow: OVERLAP_ALLOW, alignAllow: ALIGN_ALLOW, exclude };
  const data = await tab.eval(`(${collectInPage})(${JSON.stringify(cfg)})`);
  if (!data || data.skip) return { skip: data?.skip ?? 'the collector returned nothing' };
  const found = detect(data, { minHeight: vp.mobile ? MIN_HEIGHT.touch : MIN_HEIGHT.desktop });
  const counts = { texts: data.texts.length, controls: data.controls.length };
  if (sec.headerFit) {
    const fit = await tab.eval(`(${collectHeaderFit})()`);
    if (fit.skip) return { skip: fit.skip };
    found.push(...findHeaderFit(fit));
    counts.headerFit = {
      children: fit.children.length,
      rows: lineCount(fit.children.map((c) => c.rect)),
      mostLinesInAChild: Math.max(0, ...fit.children.map((c) => lineCount(c.lines))),
      placeholderPx: fit.placeholder && [Math.round(fit.placeholder.textPx * 10) / 10, Math.round(fit.placeholder.roomPx * 10) / 10],
      scrollWidth: fit.scrollWidth,
      innerWidth: fit.innerWidth,
    };
  }
  return { found, modal: data.modal, counts };
}

async function capture(tab, file) {
  const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
}

// Only loopback may be reached: the room under test, its DevTools socket, and data:/about: pages.
export function isLoopback(url) {
  let u;
  try { u = new URL(url); } catch { return true; }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return true;
  return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
}

// Any request from the room's server to another host is refused and recorded. The server's Board, Deck and
// replay clients all call globalThis.fetch late, so wrapping it covers them, including the Now Strip's own
// Deck client (src/api/now-strip.js builds it itself; createServer takes no Deck client to inject).
// The Deck has no client option on createServer, but every Deck and Board client reads its address from
// ROOM_DECK_URL / ROOM_BOARD_URL (src/board/read-client.js) when it is built: point both at a closed
// loopback port for the run, so they fail fast and show their honest unreachable state.
const OFFLINE_SERVICE = 'http://127.0.0.1:9';

function guardServerFetch(external) {
  const real = globalThis.fetch;
  const env = { ROOM_DECK_URL: process.env.ROOM_DECK_URL, ROOM_BOARD_URL: process.env.ROOM_BOARD_URL };
  process.env.ROOM_DECK_URL = OFFLINE_SERVICE;
  process.env.ROOM_BOARD_URL = OFFLINE_SERVICE;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (isLoopback(url)) return real(input, init);
    external.push({ from: 'server', url });
    return Promise.reject(new TypeError(`text-qa refused a request to ${new URL(url).host}`));
  };
  return () => {
    globalThis.fetch = real;
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  };
}

const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 };

export async function run(opts, chrome = process.env.CHROME || 'google-chrome') {
  const startedAt = new Date();
  const findings = [];
  const skipped = [];
  const scanned = [];
  const external = [];
  let dir;
  let server;
  let browser;
  let tab;
  let signalled = null;
  const restoreFetch = guardServerFetch(external);
  const consoleErrors = [];
  let where = 'start';
  // One cleanup for the normal end, an error, and SIGINT/SIGTERM: Chrome by exact PID, the server, temp dirs.
  let cleaning;
  const cleanup = () => cleaning ??= (async () => {
    tab?.ws.close();
    if (server) { server.close(); server.closeAllConnections(); }
    await stopChild(browser);
    rmDir(dir);
    restoreFetch();
  })();
  // Stays registered until cleanup ends, so a second Ctrl-C cannot kill the runner mid-cleanup. First signal wins.
  const onSignal = (sig) => { if (signalled) return; signalled = sig; cleanup().finally(() => process.exit(SIGNAL_EXIT[sig])); };
  for (const sig of Object.keys(SIGNAL_EXIT)) process.on(sig, onSignal);
  const sections = opts.sections.filter((s) => SECTIONS[s]);
  for (const s of opts.sections) if (UNREACHABLE[s]) skipped.push({ section: s, viewport: '*', reason: UNREACHABLE[s], expected: true });
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-text-qa-'));
    const dataDir = path.join(dir, 'data');
    const profile = path.join(dir, 'chrome');
    seedFixtures(dataDir);
    fs.mkdirSync(opts.out, { recursive: true });
    server = createServer({ dataDir, registry: loadRegistry({ dataDir, env: {} }), boardClient: OFFLINE_BOARD, acp: { catalog: () => ACP_CATALOG } });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(opts.port ?? 0, HOST, resolve); });
    const base = `http://${HOST}:${server.address().port}`;
    browser = spawn(chrome, chromeArgs(profile), { stdio: 'ignore' });
    await whenSpawned(browser);
    opts.onStart?.({ chromePid: browser.pid, tempDir: dir });
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const target = await waitFor(() => fetch(`http://${HOST}:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    tab = new Tab(target.webSocketDebuggerUrl);
    await tab.open();
    const reply = tab.ws.onmessage;
    tab.ws.onmessage = (message) => {
      const msg = JSON.parse(message.data);
      if (msg.method === 'Network.requestWillBeSent' && !isLoopback(msg.params.request.url)) external.push({ from: 'page', url: msg.params.request.url });
      // Checklist 9: zero console errors. Uncaught exceptions and console.error calls, with where they happened.
      if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push({ at: where, text: String(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text).slice(0, 300) });
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push({ at: where, text: msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300) });
      // Browser-side errors that never reach Runtime: a failed stylesheet or script load (404), CSP, network.
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push({ at: where, text: `${msg.params.entry.source}: ${msg.params.entry.text} ${msg.params.entry.url ?? ''}`.trim().slice(0, 300) });
      reply(message);
    };
    await tab.send('Runtime.enable');
    await tab.send('Log.enable');
    await tab.send('Network.enable');
    await tab.send('Page.enable');
    // Reduced motion: rects are read once, so nothing may be mid-animation.
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(opts.hour) });
    for (const vp of opts.viewports) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
      await tab.send('Emulation.setTouchEmulationEnabled', { enabled: vp.mobile, maxTouchPoints: vp.mobile ? 5 : 1 });
      for (const section of sections) {
        const only = SECTIONS[section].viewports;
        if (!only && !opts.viewportsGiven && !DEFAULT_VIEWPORTS.includes(vp.name)) continue; // a size only some sections asked for
        if (only && !only.includes(vp.name)) {
          skipped.push({ section, viewport: vp.name, reason: `checked at ${only.join(' and ')} only`, expected: true });
          continue;
        }
        let result;
        let retried = null;
        where = `${section}@${vp.name}`;
        // One retry for a timeout: a loaded host can fail a page load (net::ERR_INSUFFICIENT_RESOURCES) on any
        // section. A section that times out twice is reported as skipped, with both reasons.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            result = await scanSection(tab, base, section, vp, sections);
          } catch (error) {
            result = { skip: error.message };
          }
          if (!result.skip || !/timed out/.test(result.skip) || retried) break;
          retried = result.skip;
        }
        if (result.skip) { skipped.push({ section, viewport: vp.name, reason: retried && retried !== result.skip ? `${retried}; then ${result.skip}` : result.skip }); continue; }
        const stem = `${section}-${vp.name}`;
        await capture(tab, path.join(opts.out, `${stem}.png`));
        const mine = result.found.map((f, i) => ({ n: i + 1, section, viewport: vp.name, ...f }));
        findings.push(...mine);
        if (mine.length) {
          await tab.eval(`(${drawOverlay})(${JSON.stringify(mine.map((f) => ({ n: f.n, color: COLORS[f.kind], rects: f.rects })))})`);
          await capture(tab, path.join(opts.out, `${stem}-qa.png`));
          await tab.eval("document.getElementById('__text_qa_overlay')?.remove(), true");
        } else {
          fs.copyFileSync(path.join(opts.out, `${stem}.png`), path.join(opts.out, `${stem}-qa.png`));
        }
        scanned.push({ section, viewport: vp.name, findings: mine.length, ...result.counts, ...(result.modal && { scannedLayer: result.modal }), ...(retried && { retried }) });
      }
    }
  } finally {
    await cleanup();
    for (const sig of Object.keys(SIGNAL_EXIT)) process.off(sig, onSignal);
    if (signalled) process.exit(SIGNAL_EXIT[signalled]);
  }
  const report = buildReport({ findings, skipped, scanned, external, consoleErrors, startedAt, finishedAt: new Date(), opts });
  fs.writeFileSync(path.join(opts.out, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(opts.out, 'report.md'), reportMarkdown(report));
  return report;
}

function gitHead() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return 'Unknown'; }
}

// Exit 1 when anything left loopback, always; with --fail-on N, also for more than N findings or any skip
// that was not expected (a section that should have been reachable but was not scanned).
export function exitCode(report, failOn) {
  if (report.external.length) return 1;
  if (failOn == null) return 0;
  return report.total > failOn || report.unexpectedSkips > 0 ? 1 : 0;
}

export function buildReport({ findings, skipped, scanned, external = [], consoleErrors = [], startedAt, finishedAt, opts }) {
  const byKind = {};
  const bySection = {};
  for (const f of findings) {
    byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
    bySection[f.section] ??= {};
    bySection[f.section][f.kind] = (bySection[f.section][f.kind] ?? 0) + 1;
  }
  return {
    head: gitHead(),
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    seconds: Math.round((finishedAt - startedAt) / 100) / 10,
    hour: opts.hour,
    viewports: opts.viewports.map((v) => v.name),
    total: findings.length,
    counts: { byKind, bySection },
    allowlist: {
      overlap: OVERLAP_ALLOW.map(([selector, reason, checked]) => ({ selector, reason, ...(checked && { checked }) })),
      align: ALIGN_ALLOW.map(([selector, reason]) => ({ selector, reason })),
    },
    scanned,
    skipped,
    unexpectedSkips: skipped.filter((s) => !s.expected).length,
    external,
    consoleErrors,
    findings,
  };
}

export function reportMarkdown(report) {
  const kinds = Object.keys(COLORS);
  const lines = [
    '# Text QA', '',
    `HEAD ${report.head} · ${report.startedAt} · ${report.seconds}s · clock ${report.hour}:00 Pacific · ${report.total} findings`, '',
    `| section | ${kinds.join(' | ')} |`, `|---|${kinds.map(() => '---').join('|')}|`,
    ...[...new Set(report.scanned.map((s) => s.section))].map((s) => `| ${s} | ${kinds.map((k) => report.counts.bySection[s]?.[k] ?? 0).join(' | ')} |`),
    `| **all** | ${kinds.map((k) => report.counts.byKind[k] ?? 0).join(' | ')} |`, '',
  ];
  lines.push(`Requests off loopback: ${report.external.length}${report.external.length ? ' — RUN FAILED' : ''}`, '');
  for (const e of report.external) lines.push(`- ${e.from}: ${e.url}`);
  lines.push('', `Console errors: ${report.consoleErrors?.length ?? 0}`);
  for (const e of report.consoleErrors ?? []) lines.push(`- ${e.at}: ${e.text}`);
  if (report.skipped.length) {
    lines.push('## Skipped', '', ...report.skipped.map((s) => `- ${s.section} @ ${s.viewport}: ${s.reason}${s.expected ? ' (expected)' : ' (UNEXPECTED)'}`), '');
  }
  // The same problem on every row and viewport is one line here: rows differ only by :nth-of-type.
  const distinct = new Map();
  for (const f of report.findings) {
    const pattern = f.selector.replace(/:nth-of-type\(\d+\)/g, '');
    const key = `${f.kind} ${pattern} ${f.kind === 'misaligned' || f.kind === 'small-control' ? '' : f.text}`;
    const row = distinct.get(key) ?? { f, pattern, count: 0, where: new Set() };
    row.count += 1;
    row.where.add(`${f.section}@${f.viewport}`);
    distinct.set(key, row);
  }
  lines.push(`## Distinct (${distinct.size})`, '');
  for (const { f, pattern, count, where } of distinct.values()) {
    lines.push(`- ${f.kind} ×${count} \`${pattern}\` "${f.text}" ${JSON.stringify(f.detail)} — ${[...where].join(', ')}`);
  }
  lines.push('', '## All findings (numbers match the boxes in the -qa.png shots)', '');
  for (const f of report.findings) {
    lines.push(`- **${f.section} @ ${f.viewport} #${f.n}** ${f.kind} \`${f.selector}\` "${f.text}" ${JSON.stringify(f.detail)}`);
  }
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(2); }
  opts.onStart = ({ chromePid, tempDir }) => console.log(`text-qa: Chrome ${chromePid} started, temp ${tempDir}`);
  run(opts).then((report) => {
    console.log(`${report.total} findings in ${report.seconds}s -> ${path.join(opts.out, 'report.md')}`);
    console.log(JSON.stringify(report.counts.byKind));
    if (report.external.length) console.error(`text-qa: ${report.external.length} request(s) left loopback; see report.md`);
    if (report.unexpectedSkips) console.error(`text-qa: ${report.unexpectedSkips} unexpected skip(s); see report.md`);
    process.exit(exitCode(report, opts.failOn));
  }, (error) => {
    console.error(error.stack || error.message);
    process.exit(1);
  });
}
