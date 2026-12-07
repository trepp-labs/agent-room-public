import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  contributorsOf, createIdleTracker, eveningFromRoomTime, houseDayKey, isEveningHour, mayAutoOpen,
  normalizeMoments, safeHref, sceneMomentsReadable, sections, summaryText, IDLE_MS,
} from '../src/ui/wave/retro/retro.js';
import { AMBIENT, PROPS, propFor } from '../src/ui/wave/retro/props.js';
import { houseDay } from '../src/house/day-retro.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'src/ui/wave/retro');
const MIN = 60_000;

const snap = (seq, seats) => ({ snapshot: { seq, seats: seats.map(([id, activity]) => ({ id, activity, evidence: [] })) }, seq });

test('the lane keeps to its folder, allowed names, and no frame loop or timers of its own', () => {
  const files = fs.readdirSync(DIR).sort();
  assert.deepEqual(files, ['index.css', 'index.js', 'props.js', 'retro.js']);
  for (const file of files) {
    assert.match(file, /^[a-z0-9][a-z0-9.-]*\.(js|css|svg|png|json|woff2|webp)$/);
    const source = fs.readFileSync(path.join(DIR, file), 'utf8');
    assert.doesNotMatch(source, /requestAnimationFrame|setInterval|innerHTML|insertAdjacentHTML|outerHTML/, file);
    assert.doesNotMatch(source, /localStorage\.setItem\(['"]agentRoom\.settings/, file);
    // Persisted state goes through core settings only.
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB/, file);
    // Navigation belongs to CROSSING: this lane only emits room:navigate requests.
    assert.doesNotMatch(source, /location\.hash\s*=(?!=)|location\.(assign|replace)\(|history\.(push|replace)State/, file);
  }
  const js = fs.readFileSync(path.join(DIR, 'index.js'), 'utf8');
  // The scene is never polled from here, and nothing is sent anywhere.
  assert.doesNotMatch(js, /\/api\/room-scene/);
  assert.doesNotMatch(js, /method:\s*['"](POST|PUT|PATCH|DELETE)/i);
  const css = fs.readFileSync(path.join(DIR, 'index.css'), 'utf8');
  assert.doesNotMatch(css, /infinite/, 'no endless loops: one short action per idle spell');
  assert.match(css, /:root\[data-room-mode="work"\] :is\(\.wave-props, \.wave-retro, \.wr-receipt\) \{ display: none !important; \}/);
  assert.match(css, /:root\[data-motion="reduced"\]/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /:root\[data-retro-paused\]/);
  // Animations move transform and opacity only.
  for (const [, body] of css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\}\n/g)) {
    for (const [, prop] of body.matchAll(/([a-z-]+):/g)) assert.ok(['transform', 'opacity'].includes(prop), `keyframes animate ${prop}`);
  }
});

// Hue, saturation and lightness of a #rrggbb or rgb() colour, for the no-brown check.
function hsl(r, g, b) {
  [r, g, b] = [r, g, b].map((v) => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, d / (1 - Math.abs(2 * l - 1)), l];
}

test('gunmetal charcoal, no brown literals; keys by event.code', () => {
  for (const file of ['index.css', 'props.js', 'index.js']) {
    const source = fs.readFileSync(path.join(DIR, file), 'utf8');
    const colours = [
      ...[...source.matchAll(/#([0-9a-fA-F]{6})\b/g)].map((m) => [m[0], [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16))]),
      ...[...source.matchAll(/rgba?\((\d+),\s*(\d+),\s*(\d+)/g)].map((m) => [m[0], [+m[1], +m[2], +m[3]]]),
    ];
    for (const [text, rgb] of colours) {
      const [h, sat, l] = hsl(...rgb);
      assert.ok(!(h >= 10 && h <= 50 && sat > 0.15 && l < 0.45), `${file}: ${text} reads as brown`);
    }
  }
  const js = fs.readFileSync(path.join(DIR, 'index.js'), 'utf8');
  assert.doesNotMatch(js, /event\.key\b/, 'keys match event.code');
});

test('the house day key and the evening follow the Pacific clock', () => {
  assert.equal(houseDayKey(Date.parse('2026-12-06T01:30:00Z')), '2026-12-05'); // 17:30 PST
  assert.equal(houseDayKey(Date.parse('2026-12-06T13:59:00Z')), '2026-12-05'); // 05:59 PST
  assert.equal(houseDayKey(Date.parse('2026-12-06T14:00:00Z')), '2026-12-06'); // 06:00 PST
  assert.equal(isEveningHour(Date.parse('2026-12-06T00:59:00Z')), false); // 16:59
  assert.equal(isEveningHour(Date.parse('2026-12-06T01:00:00Z')), true); // 17:00
  assert.equal(isEveningHour(Date.parse('2026-12-06T13:00:00Z')), true); // 05:00
  assert.equal(isEveningHour(Date.parse('2026-12-05T22:00:00Z')), false); // 14:00
});

test('room:time is read from to, time, phase or a plain string', () => {
  assert.equal(eveningFromRoomTime({ from: 'afternoon', to: 'evening' }), true);
  assert.equal(eveningFromRoomTime({ time: 'night' }), true);
  assert.equal(eveningFromRoomTime({ phase: 'morning' }), false);
  assert.equal(eveningFromRoomTime('afternoon'), false);
  assert.equal(eveningFromRoomTime({}), null);
});

test('the gathering opens by itself only in a visible place-mode evening, once per day, with someone to gather', () => {
  const ok = { mode: 'place', hidden: false, evening: true, shownOn: '2026-12-04', today: '2026-12-05', contributors: 2, open: false, busy: false };
  assert.equal(mayAutoOpen(ok), true);
  assert.equal(mayAutoOpen({ ...ok, mode: 'work' }), false);
  assert.equal(mayAutoOpen({ ...ok, hidden: true }), false);
  assert.equal(mayAutoOpen({ ...ok, evening: false }), false);
  assert.equal(mayAutoOpen({ ...ok, shownOn: '2026-12-05' }), false);
  assert.equal(mayAutoOpen({ ...ok, contributors: 0 }), false);
  assert.equal(mayAutoOpen({ ...ok, open: true }), false);
  assert.equal(mayAutoOpen({ ...ok, busy: true }), false);
  assert.equal(mayAutoOpen({ ...ok, today: undefined }), false);
});

test('idle counts only from readings the room watched itself, fresh and unbroken', () => {
  const t = createIdleTracker();
  let now = 0;
  // Ten minutes of fresh idle readings, 15 s apart.
  for (let seq = 1; now <= IDLE_MS; seq += 1, now += 15_000) assert.equal(t.observe(snap(seq, [['grok', 'idle'], ['gpt', 'working']]), now), true);
  assert.equal(t.pick(now)?.id, 'grok');
  assert.equal(t.isIdle('gpt'), false);
  // A replayed snapshot (same server seq) is not new evidence.
  assert.equal(t.observe(snap(999, [['grok', 'idle']]), now), true);
  assert.equal(t.observe(snap(999, [['grok', 'idle']]), now + 5 * MIN), false);
  // A failed read breaks continuity, even with the last good snapshot attached.
  t.observe({ ...snap(1000, [['grok', 'idle']]), error: 'Could not read the room scene.' }, now + 1);
  assert.equal(t.isIdle('grok'), false);
  assert.equal(t.pick(now + 20 * MIN), null);
});

test('a long gap, a hidden tab, a missing seat or one busy reading restarts the count', () => {
  const t = createIdleTracker();
  t.observe(snap(1, [['scout', 'idle']]), 0);
  t.observe(snap(2, [['scout', 'idle']]), 3 * MIN); // gap > 60 s: starts again here
  assert.equal(t.idleFor('scout', 3 * MIN), 0);
  t.observe(snap(3, [['scout', 'idle']]), 3 * MIN + 30_000);
  t.interrupt();
  assert.equal(t.isIdle('scout'), false);
  t.observe(snap(4, [['scout', 'idle']]), 4 * MIN);
  t.observe(snap(5, [['other', 'idle']]), 4 * MIN + 30_000);
  assert.equal(t.isIdle('scout'), false);
  t.observe(snap(6, [['scout', 'idle']]), 5 * MIN);
  t.observe(snap(7, [['scout', 'unknown']]), 5 * MIN + 30_000);
  assert.equal(t.isIdle('scout'), false);
});

test('a replay after an unwatched gap counts nothing, and no pick stands on a stale reading', () => {
  const t = createIdleTracker();
  let now = 0;
  for (let seq = 1; seq <= 5; seq += 1, now += 15_000) t.observe(snap(seq, [['grok', 'idle']]), now);
  // The scene republishes seq 5 twenty minutes later: the gap is not watched time.
  assert.equal(t.observe(snap(5, [['grok', 'idle']]), now + 20 * MIN), false);
  assert.equal(t.isIdle('grok'), false);
  assert.equal(t.pick(now + 20 * MIN), null);
  const u = createIdleTracker();
  for (let seq = 1, at = 0; at <= 11 * MIN; seq += 1, at += 30_000) u.observe(snap(seq, [['grok', 'idle']]), at);
  assert.equal(u.pick(11 * MIN)?.id, 'grok');
  assert.equal(u.pick(13 * MIN), null, 'two minutes with no reading: nothing to stand on');
});

test('one seat at a time: the longest idle wins, ties by id, and a played spell is skipped', () => {
  const t = createIdleTracker();
  t.observe(snap(1, [['gpt', 'idle']]), 0);
  t.observe(snap(2, [['gpt', 'idle'], ['architect', 'idle']]), 30_000);
  let now = 30_000;
  for (let seq = 3; now < 12 * MIN; seq += 1) { now += 30_000; t.observe(snap(seq, [['gpt', 'idle'], ['architect', 'idle']]), now); }
  assert.equal(t.pick(now).id, 'gpt');
  const played = new Map([['gpt', t.spell('gpt')]]);
  assert.equal(t.pick(now, (id) => played.get(id) !== t.spell(id)).id, 'architect');
});

test('props: ambient things are decor, the two shelf secrets are the only buttons, each seat finds a free one', () => {
  assert.deepEqual(PROPS.filter((p) => p.kind === 'secret').map((p) => p.id), ['piggy', 'ship']);
  assert.deepEqual(AMBIENT.map((p) => p.id), ['record', 'chess', 'mug', 'plant', 'ball']);
  for (const prop of AMBIENT) assert.ok(prop.action && prop.verb);
  assert.equal(propFor('grok').id, 'mug');
  assert.equal(propFor('grok', new Set(['mug'])).id, 'record');
  assert.equal(propFor('stranger').id, 'record');
  assert.equal(propFor('gpt', new Set(AMBIENT.map((p) => p.id))), null);
});

test('a real SCENE event list reads as plain moments with safe links', () => {
  const start = Date.parse('2026-12-05T14:00:00Z');
  const range = { start, end: start + 86_400_000, now: Date.parse('2026-12-06T01:30:00Z'), date: '2026-12-05' };
  // Shapes from lane/w1-scene docs/room-scene.md: { id, at, day?, kind, seat, status, source, link }.
  const list = normalizeMoments([
    { id: 'board-ledger:r1', at: '2026-12-05T21:10:00.000Z', kind: 'merge', seat: 'gpt', status: 'merged', source: 'board-ledger', link: 'https://github.com/trepp-labs/agent-room/pull/251' },
    { id: 'slate:c9', at: '2026-12-05T22:00:00.000Z', kind: 'correction', seat: 'steward', status: 'landed', source: 'slate', link: '/slate' },
    { id: 'toy:2026-12-05:scout', at: null, day: '2026-12-05', kind: 'slip_receipt', seat: 'scout', status: 'kept', source: 'toy', link: '#/' },
    { id: 'board-health:x', at: '2026-12-05T23:00:00.000Z', kind: 'pr_stalled', seat: null, status: 'stalled', source: 'board-health', link: 'http://127.0.0.1:4320/now' },
    { id: 'toy:2026-12-04:gpt', at: null, day: '2026-12-04', kind: 'slip_receipt', seat: 'gpt', status: 'kept', source: 'toy', link: '#/' },
  ], range);
  assert.deepEqual(list.map((m) => [m.text, m.href, m.seats]), [
    ['Toy slip receipt: kept', '#/', ['scout']],
    ['Pull request agent-room#251 merged', 'https://github.com/trepp-labs/agent-room/pull/251', ['gpt']],
    ['Correction landed on the slate', '/slate', ['steward']],
    ['Pull request stalled', null, []],
  ]);
  const many = normalizeMoments(Array.from({ length: 35 }, (_, i) => ({ id: `m${i}`, at: new Date(start + i * MIN).toISOString(), kind: 'merge', seat: null, status: 'merged', source: 'x', link: null })), range);
  const moments = sections(RETRO, many).find((s) => s.key === 'moments');
  assert.equal(moments.count, 35);
  assert.equal(moments.items.length, 20);
  assert.match(summaryText(RETRO, many), /Moments \(35\)[\s\S]*- 15 more not shown/);
});

test('moment links are room routes or canonical GitHub pages; moments outside the day are dropped', () => {
  assert.equal(safeHref('#/threads/a1'), '#/threads/a1');
  assert.equal(safeHref('https://github.com/o/r/pull/12'), 'https://github.com/o/r/pull/12');
  assert.equal(safeHref('https://github.com/o/r/pull/12?a=1'), null);
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('https://evil.test/o/r/pull/1'), null);
  const start = Date.parse('2026-12-05T14:00:00Z');
  const end = start + 86_400_000;
  const list = normalizeMoments([
    { id: 'm1', kind: 'merge', at: '2026-12-05T20:00:00Z', text: 'Shelf landed', seat: 'gpt', href: 'https://github.com/o/r/pull/3' },
    { id: 'm1', kind: 'merge', at: '2026-12-05T20:00:00Z', text: 'Shelf landed', seat: 'gpt' },
    { id: 'old', at: '2026-12-04T20:00:00Z', text: 'Yesterday' },
    { at: '2026-12-05T21:00:00Z', text: 'No id' },
    { id: 'future', at: '2026-12-06T01:00:00Z', text: 'Later' },
  ], { start, end, now: Date.parse('2026-12-05T23:00:00Z') });
  assert.deepEqual(list.map((m) => m.id), ['m1']);
  assert.deepEqual(list[0].seats, ['gpt']);
});

const RETRO = {
  date: '2026-12-05', window: { start: '2026-12-05T14:00:00.000Z', end: '2026-12-06T14:00:00.000Z' },
  finished: [{ id: 'a', title: 'Day retro card', seat: 'gpt', proof: { kind: 'pr', text: 'PR #251' }, href: 'https://github.com/o/r/pull/251' },
    { id: 'b', title: 'Quiet fix', seat: null, proof: null, href: null }],
  finishedCount: 2, open: [{ id: 'c', title: 'Banner wiring', seat: 'steward', status: 'claimed' }], openCount: 1,
  waiting: [{ id: 'decision:c1', seat: 'architect', text: 'Ship tonight?', holds: ['Evening light'], holdsCount: 1 }], waitingCount: 1,
  blocked: [], blockedCount: 0, failed: [], failedCount: 0, coins: 2, longest: null,
  seats: [
    { id: 'gpt', name: 'ChatGPT Dot', assignedFinished: 1, posts: 2, threads: 1, steerPickups: 1, word: null, contributed: true },
    { id: 'steward', name: 'Floor Steward', assignedFinished: 0, posts: 0, threads: 0, steerPickups: 0, word: { state: 'working', text: 'Wiring', at: 'x' }, contributed: true },
    { id: 'architect', name: 'Architect', assignedFinished: 0, posts: 0, threads: 0, steerPickups: 0, word: null, contributed: false },
  ],
  sources: { tasks: 'ok', cards: 'ok', threads: 'ok', steer: 'ok', words: 'ok' },
};

test('the copied summary is the card’s facts, in plain text, with Unknown where a source failed', () => {
  const text = summaryText(RETRO, null);
  assert.equal(text, [
    'Retro, Sat, Dec 5 (house day from 6:00 AM Pacific)',
    '', 'Finished (2)',
    '- Day retro card · Assigned to ChatGPT Dot · Reported proof: PR #251 · https://github.com/o/r/pull/251',
    '- Quiet fix · Assigned to Unknown · No proof attached',
    '', 'Waiting on Warren (1)', '- Ship tonight? · From Architect · Holds Evening light',
    '', 'Blocked (0)', '- None recorded',
    '', 'Still open (1)', '- Banner wiring · Floor Steward · claimed',
    '', 'Who did what (2)',
    '- ChatGPT Dot · 1 finished as assignee, 2 posts in 1 thread, 1 recorded steer pickup',
    '- Floor Steward · last recorded word: Wiring (working)',
    '', 'Moments (Unknown)', '- Unknown: could not be read',
    '', 'Unknown: moments could not be read.',
  ].join('\n'));
  assert.doesNotMatch(text, /Shipped|merged/i);
  const down = summaryText({ ...RETRO, finished: null, finishedCount: null, open: null, openCount: null, waiting: null, waitingCount: null,
    blocked: null, blockedCount: null, failed: null, failedCount: null, sources: { ...RETRO.sources, tasks: 'unknown', cards: 'unknown' } }, []);
  assert.match(down, /Finished \(Unknown\)\n- Unknown: could not be read/);
  assert.match(down, /Failed today \(Unknown\)/);
  assert.match(down, /Unknown: coordinator tasks, decision cards could not be read\./);
  assert.doesNotMatch(down, /Finished \(0\)/);
});

test('a moment keeps its status: unconfirmed and since-fixed checks never read as plain failures', () => {
  const start = Date.parse('2026-12-05T14:00:00Z');
  const range = { start, end: start + 86_400_000, now: Date.parse('2026-12-06T01:30:00Z'), date: '2026-12-05' };
  const at = '2026-12-05T21:00:00.000Z';
  const list = normalizeMoments([
    { id: 'h1', at, kind: 'check_failed', seat: null, status: 'failed', source: 'board-health', link: null },
    { id: 'h2', at, kind: 'check_failed', seat: null, status: 'unconfirmed', source: 'board-health', link: null },
    { id: 'h3', at, kind: 'check_failed', seat: null, status: 'fixed', source: 'board-health', link: null },
    { id: 'i1', at, kind: 'ask_opened', seat: 'scout', status: 'answered', source: 'inbox', link: null },
    { id: 'i2', at, kind: 'ask_opened', seat: 'scout', status: 'open', source: 'inbox', link: null },
  ], range);
  assert.deepEqual(list.map((m) => m.text), ['Check failed', 'Check failed (unconfirmed)', 'Check failed (since fixed)', 'Ask opened (since answered)', 'Ask opened']);
});

test('scene moments count only when the Board behind them was read', () => {
  const snap = (state) => ({ events: [], sources: { board: { state, ageMs: 0 } } });
  assert.equal(sceneMomentsReadable(snap('ok')), true);
  assert.equal(sceneMomentsReadable(snap('stale')), true);
  assert.equal(sceneMomentsReadable(snap('down')), false);
  assert.equal(sceneMomentsReadable(snap('unconfigured')), false);
  assert.equal(sceneMomentsReadable({ events: [] }), false);
  assert.equal(sceneMomentsReadable({ sources: { board: { state: 'ok' } } }), false);
  assert.equal(sceneMomentsReadable(null), false);
});

test('who did what is Unknown when its sources are, and says which part is missing when some are', () => {
  const crew = (retro) => sections(retro, []).find((s) => s.key === 'crew');
  assert.equal(crew(RETRO).note, null);
  const allDown = { ...RETRO, seats: RETRO.seats.map((seat) => ({ ...seat, contributed: false })),
    sources: { ...RETRO.sources, tasks: 'unknown', threads: 'unknown', steer: 'unknown', words: 'unknown' } };
  assert.equal(crew(allDown).items, null);
  assert.equal(crew(allDown).count, null);
  const emptyPartial = { ...allDown, sources: { ...RETRO.sources, tasks: 'unknown' } };
  assert.equal(crew(emptyPartial).items, null, 'no list reads as none while a source is missing');
  const partial = { ...RETRO, sources: { ...RETRO.sources, threads: 'unknown' } };
  assert.equal(crew(partial).count, 2);
  assert.match(crew(partial).note, /^Partial: .*could not be read\.$/);
  assert.match(summaryText(partial, []), /Who did what \(2\)\n- Partial: /);
});

test('contributors are seats with recorded work plus seats in today’s moments', () => {
  assert.deepEqual([...contributorsOf(RETRO)], ['gpt', 'steward']);
  assert.deepEqual([...contributorsOf(RETRO, [{ seats: ['architect'] }])], ['gpt', 'steward', 'architect']);
  assert.equal(sections(RETRO, []).find((s) => s.key === 'moments').count, 0);
});

// ---- The real mount, in headless Chrome (set CHROME to a Chrome or headless-shell binary) ---------
const chrome = process.env.CHROME;
test('in the room: open, close, work mode, late reads, focus, and one prop action', {
  skip: chrome ? false : 'set CHROME to run the retro browser check', timeout: 150_000,
}, async () => {
  const { Tab, freePort } = await import('../scripts/shots.mjs');
  const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'wr-'));
  const data = path.join(scratch, 'data');
  const profile = path.join(scratch, 'p');
  fs.mkdirSync(data);
  const now = Date.now();
  const iso = (min) => new Date(now - min * MIN).toISOString();
  // Inside the server's current house day, whatever the wall clock: halfway between 06:00 and now.
  const { start: dayStart } = houseDay(now);
  const finishedAt = new Date(dayStart + Math.floor((now - dayStart) / 2)).toISOString();
  fs.writeFileSync(path.join(data, 'coordinator.json'), JSON.stringify({ tasks: {
    a: { id: 'a', title: 'A task with a rather long title that has to wrap on a phone without sideways scroll', agent: 'steward', status: 'done',
      result: 'PR #9 https://github.com/o/r/pull/9', needs: [], createdAt: new Date(dayStart - 60 * MIN).toISOString(), updatedAt: finishedAt },
  }, cards: {} }));
  const port = await freePort();
  const room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--use-mock-keychain', '--password-store=basic',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const until = async (check, what, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const value = await check().catch(() => null);
      if (value) return value;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out: ${what}`);
  };
  try {
    const base = `http://127.0.0.1:${port}`;
    await until(() => fetch(base + '/').then((r) => r.ok), 'room');
    const devtools = await until(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 'chrome');
    const target = await until(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 'tab');
    const tab = new Tab(target.webSocketDebuggerUrl);
    await tab.open();
    // Zero console errors from this lane: exceptions and console.error whose stack names the retro folder.
    const errors = [];
    const handle = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      const details = msg.method === 'Runtime.exceptionThrown' ? msg.params.exceptionDetails
        : msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error' ? msg.params : null;
      if (details && /\/wave\/retro\//.test(JSON.stringify(details))) errors.push(JSON.stringify(details).slice(0, 300));
      // Failed loads too: this lane's own files and its one route. The figures kit is W1-FIGURES's
      // file (#254) and may be absent until that lane merges; its absence is handled, not an error here.
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' &&
        /\/(ui\/wave\/retro\/|api\/day-retro)/.test(msg.params.entry.url ?? '')) errors.push(JSON.stringify(msg.params.entry).slice(0, 300));
      handle(event);
    };
    await tab.send('Runtime.enable');
    await tab.send('Log.enable');
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await tab.send('Page.enable');
    // The help corner's first-visit tour (#267) would open over the room and take focus; this test
    // is about the gathering, so the tour counts as already done. Other stored settings are kept.
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `try {
      const key = 'agentRoom.settings.v1';
      const saved = JSON.parse(localStorage.getItem(key) || '{}') || {};
      if (saved.tourDone !== true) localStorage.setItem(key, JSON.stringify({ ...saved, tourDone: true }));
    } catch {}` });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
    await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
    await until(() => tab.eval("!!document.querySelector('.wave-props') && !!window.__agentRoomWave"), 'retro mount');
    await tab.eval("document.getElementById('tableau-enter')?.click()");
    // The rooms lane's painted hour says afternoon, whatever the real clock says, so nothing opens by itself yet.
    await tab.eval("document.documentElement.setAttribute('data-room-time', 'afternoon')");
    const state = () => tab.eval(`({ open: !!document.querySelector('dialog.wave-retro[open]'), mode: document.documentElement.dataset.roomMode,
      active: document.activeElement?.className ?? '', scroll: document.documentElement.scrollWidth <= innerWidth,
      names: [...document.querySelectorAll('.wave-retro .wr-name')].map((n) => n.scrollWidth <= n.clientWidth + 1),
      text: document.querySelector('.wave-retro')?.textContent ?? '' })`);

    // Requested open shows today's facts, every name whole, no sideways scroll.
    await tab.eval("document.querySelector('.wr-gather').focus(); window.__agentRoomWave.bus.emit('retro:open')");
    await until(async () => (await state()).open, 'open');
    let s = await state();
    assert.equal(s.mode, 'place');
    assert.match(s.text, /Finished1/);
    assert.match(s.text, /Assigned to Floor Steward/);
    assert.match(s.text, /Reported proof: PR #9/);
    assert.ok(s.scroll, 'no sideways scroll at 360 px');
    assert.ok(s.names.length >= 1 && s.names.every(Boolean), 'names shown in full');
    assert.match(s.active, /wave-retro/);
    // Copy summary puts the card's facts on the clipboard and says nothing was posted.
    await tab.send('Browser.grantPermissions', { origin: base, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    await tab.eval("document.querySelector('.wave-retro .wr-actions .wr-btn:not(.wr-btn-quiet)').click()");
    await until(() => tab.eval("document.querySelector('.wave-retro .wr-status').textContent"), 'copy status');
    assert.equal(await tab.eval("document.querySelector('.wave-retro .wr-status').textContent"), 'Copied. Nothing was posted.');
    const copied = await tab.eval('navigator.clipboard.readText()');
    assert.match(copied, /^Retro, .*\n\nFinished \(1\)\n- A task with a rather long title/);
    await tab.eval("document.querySelector('.wave-retro').focus()");
    // Esc closes it and focus goes back to where it was.
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until(async () => !(await state()).open, 'closed by Esc');
    assert.match((await state()).active, /wr-gather/);

    // A switch to work closes it at once, and a read that lands after the switch shows nothing.
    await tab.eval("window.__agentRoomWave.bus.emit('retro:open')");
    await until(async () => (await state()).open, 'open again');
    await tab.eval("window.__agentRoomWave.mode.setMode('work', { reason: 'test' })");
    s = await state();
    assert.equal(s.open, false);
    assert.equal(await tab.eval("getComputedStyle(document.querySelector('.wave-props')).display"), 'none');
    await tab.eval(`(() => { window.__agentRoomWave.mode.setMode('place', { reason: 'test' });
      window.__agentRoomWave.bus.emit('retro:open'); window.__agentRoomWave.mode.setMode('work', { reason: 'test' }); })()`);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal((await state()).open, false, 'a late read never opens over work');
    await tab.eval("window.__agentRoomWave.mode.setMode('place', { reason: 'test' })");

    // One prop action after ten watched minutes of fresh idle readings; it stops when the seat works.
    // The real scene store keeps polling; its readings are held back while the test plays its own.
    await tab.eval(`(() => { const bus = window.__agentRoomWave.bus; window.__wrEmit = bus.emit;
      bus.emit = (type, detail) => (type === 'scene:update' && !detail?.fromTest ? undefined : window.__wrEmit.call(bus, type, detail)); })()`);
    const feed = (activity, from, to) => tab.eval(`(async () => { const bus = window.__agentRoomWave.bus; const real = Date.now; const t0 = ${now};
      for (let i = ${from}; i <= ${to}; i += 1) { Date.now = () => t0 + i * 30000;
        bus.emit('scene:update', { fromTest: true, seq: i, snapshot: { seq: i, seats: [{ id: 'grok', name: 'TOP DAWG', activity: '${activity}', evidence: [] }] } });
        await new Promise((r) => setTimeout(r, 5)); }
      Date.now = real; await new Promise((r) => setTimeout(r, 300));
      return document.querySelector('.wave-props [data-interacting]')?.dataset.prop ?? null; })()`);
    assert.equal(await feed('idle', 1, 19), null, 'not before ten minutes');
    assert.equal(await feed('idle', 20, 22), 'mug');
    assert.equal(await tab.eval("document.querySelectorAll('.wave-props [data-interacting]').length"), 1);
    assert.equal(await feed('working', 23, 23), null, 'stops when the seat works');
    // After its short action the seat puts the thing down: the slot is free again.
    assert.equal(await feed('idle', 24, 46), 'mug', 'a new idle spell plays once more');
    await new Promise((r) => setTimeout(r, 6400));
    assert.equal(await tab.eval("document.querySelectorAll('.wave-props [data-interacting], .wave-props [data-action], .wave-props .wr-user').length"), 0);
    await tab.eval("window.__agentRoomWave.bus.emit = window.__wrEmit");

    // The piggy bank opens a receipt with the real coin count; Esc returns focus to it.
    await tab.eval("document.querySelector('[data-prop=piggy]').focus(); document.querySelector('[data-prop=piggy]').click()");
    await until(() => tab.eval("!!document.querySelector('dialog.wr-receipt[open]')"), 'receipt');
    assert.match(await tab.eval("document.querySelector('.wr-receipt').textContent"), /1 coin, one for each item finished today/);
    assert.match(await tab.eval("document.activeElement?.className ?? ''"), /wr-receipt/, 'focus moves into the receipt');
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until(() => tab.eval("!document.querySelector('dialog.wr-receipt[open]')"), 'receipt closed');
    assert.equal(await tab.eval("document.activeElement?.dataset.prop"), 'piggy');
    // The ship in a bottle names the day's longest-running finished item.
    await tab.eval("document.querySelector('[data-prop=ship]').focus(); document.querySelector('[data-prop=ship]').click()");
    await until(() => tab.eval("document.querySelector('dialog.wr-receipt[open] .wr-receipt-title')?.textContent === 'Ship in a bottle'"), 'ship receipt');
    assert.match(await tab.eval("document.querySelector('.wr-receipt').textContent"), /Longest time from creation to completion.*A task with a rather long title/);
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until(() => tab.eval("!document.querySelector('dialog.wr-receipt[open]')"), 'ship receipt closed');
    assert.equal(await tab.eval("document.activeElement?.dataset.prop"), 'ship');

    // Evening: with focus not on a control, the crew gathers by itself once, and not again today.
    await tab.eval(`(() => { document.activeElement.blur();
      document.documentElement.setAttribute('data-room-time', 'evening');
      window.__agentRoomWave.bus.emit('room:time', { from: 'afternoon', to: 'evening' }); })()`);
    await until(async () => (await state()).open, 'auto-open in the evening');
    assert.match(await tab.eval("document.querySelector('.wave-retro .wr-crew').textContent"), /Floor Steward/);
    await tab.eval("document.querySelector('.wave-retro .wr-btn-quiet').click()");
    await until(async () => !(await state()).open, 'closed');
    await tab.eval(`(() => { document.activeElement.blur(); document.documentElement.setAttribute('data-room-time', 'night');
      window.__agentRoomWave.bus.emit('room:time', { to: 'night' }); })()`);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal((await state()).open, false, 'at most once per evening');
    // The marker is the lane setting in core settings (#263), so a reload this evening stays quiet too.
    assert.match(await tab.eval("window.__agentRoomWave.settings?.get?.('retroShownOn') ?? JSON.parse(localStorage.getItem('agentRoom.settings.v1') || '{}').retroShownOn ?? ''"),
      /^\d{4}-\d{2}-\d{2}$/);
    await tab.send('Page.reload');
    await until(() => tab.eval("!!document.querySelector('.wave-props') && !!window.__agentRoomWave"), 'remount');
    await tab.eval(`(() => { document.getElementById('tableau-enter')?.click(); document.activeElement?.blur();
      document.documentElement.setAttribute('data-room-time', 'evening'); })()`);
    // The lane keeps quiet for its first 10 s after mounting; ask again once that has passed.
    await new Promise((r) => setTimeout(r, 11_000));
    assert.equal(await tab.eval("performance.getEntriesByType('resource').some((e) => e.name.endsWith('/api/day-retro') && e.startTime < 9_000)"), false,
      'no read of its own while the room boots');
    await tab.eval("window.__agentRoomWave.bus.emit('room:time', { to: 'evening' })");
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal((await state()).open, false, 'not again after a reload the same evening');
    assert.deepEqual(errors, [], 'no console errors from the retro lane');

    // The module alone, in a plain same-origin page: one shared read for two surfaces, a named error
    // dialog within about three seconds when the read hangs, and the shown day kept in core settings.
    await tab.send('Page.navigate', { url: `${base}/api/day-retro` });
    await until(() => tab.eval("document.readyState === 'complete' && !window.__agentRoomWave"), 'plain page');
    const alone = await tab.eval(`(async () => { try {
      const { createRetro } = await import('/ui/wave/retro/index.js');
      const anchor = document.createElement('div');
      anchor.dataset.waveAnchor = 'props';
      document.body.append(anchor);
      const handlers = new Map();
      const bus = { on: (type, fn) => { handlers.set(type, [...(handlers.get(type) ?? []), fn]); return () => {}; },
        emit: (type, detail) => { for (const fn of handlers.get(type) ?? []) fn(detail); } };
      const saved = new Map();
      const defined = [];
      const settings = { reducedMotion: () => true, get: (k) => saved.get(k), set: (k, v) => saved.set(k, v),
        define: (k, fallback, check) => { defined.push([k, fallback, check(fallback), check('2026-12-05'), check('soon')]); return fallback; } };
      const ctx = { bus, settings, mode: { getMode: () => 'place' } };
      const body = await (await fetch('/api/day-retro')).json();
      let calls = 0;
      const slow = () => { calls += 1; return new Promise((r) => setTimeout(() => r(new Response(JSON.stringify(body))), 300)); };
      const one = createRetro(ctx, { fetcher: slow, loadFigures: async () => null });
      document.querySelector('[data-prop=piggy]').click();
      const opened = await one.open();
      await new Promise((r) => setTimeout(r, 100));
      const both = opened && !!document.querySelector('dialog.wave-retro[open]') && !!document.querySelector('dialog.wr-receipt[open]');
      one.dispose();
      const hang = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      const two = createRetro(ctx, { fetcher: hang, loadFigures: async () => null });
      const t0 = performance.now();
      await two.open();
      const ms = performance.now() - t0;
      const dialog = document.querySelector('dialog.wave-retro[open]');
      const named = document.getElementById(dialog?.getAttribute('aria-labelledby'))?.textContent ?? '';
      const described = document.getElementById(dialog?.getAttribute('aria-describedby'))?.textContent ?? '';
      two.dispose();
      handlers.clear();
      // A receipt read still running when the room switches to work is stopped there and then.
      let place = true;
      let aborted = false;
      const watch = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }));
      const three = createRetro({ bus, settings, mode: { getMode: () => (place ? 'place' : 'work') } }, { fetcher: watch, loadFigures: async () => null });
      document.querySelector('[data-prop=piggy]').click();
      await new Promise((r) => setTimeout(r, 50));
      place = false;
      bus.emit('mode:change', { from: 'place', to: 'work' });
      await new Promise((r) => setTimeout(r, 50));
      const stopped = { aborted, receipt: !!document.querySelector('dialog.wr-receipt[open]') };
      three.dispose();
      handlers.clear();
      // A room link in the card asks CROSSING to move (room:navigate with via) and never writes the
      // hash. Nobody handles it here, so nothing closes; core's notice of a real move closes the card.
      const noon = Date.parse('2026-12-05T22:00:00Z'); // 14:00 Pacific, inside the house day
      const sent = [];
      const realEmit = bus.emit;
      bus.emit = (type, detail) => { if (type === 'room:navigate') sent.push(detail); realEmit(type, detail); };
      const dayBody = { ...body, date: '2026-12-05', window: { start: '2026-12-05T14:00:00.000Z', end: '2026-12-06T14:00:00.000Z' } };
      const four = createRetro(ctx, { fetcher: async () => new Response(JSON.stringify(dayBody)), loadFigures: async () => null, clock: () => noon });
      bus.emit('scene:update', { seq: 1, snapshot: { seq: 1, seats: [], sources: { board: { state: 'ok', ageMs: 0 } },
        events: [{ id: 'inbox:a1', at: '2026-12-05T21:00:00.000Z', kind: 'ask_opened', seat: 'scout', status: 'open', source: 'inbox', link: '#/inbox' }] } });
      await four.open();
      const hashBefore = location.hash;
      const link = document.querySelector('dialog.wave-retro[open] a[href="#/inbox"]');
      link?.click();
      await new Promise((r) => setTimeout(r, 50));
      const nav = { found: !!link, sent: sent.map((d) => ({ to: d.to, via: d.via })), hashKept: location.hash === hashBefore,
        stillOpen: !!document.querySelector('dialog.wave-retro[open]') };
      bus.emit('room:navigate', { from: '#/', to: '#/inbox' });
      nav.closedOnMove = !document.querySelector('dialog.wave-retro[open]');
      four.dispose();
      return { calls, both, defined, named, described, ms, stopped, nav };
    } catch (error) { return { error: String(error?.stack ?? error) }; } })()`);
    assert.equal(alone.error, undefined);
    assert.equal(alone.calls, 1, 'a receipt and the gathering share one read');
    assert.ok(alone.both, 'both surfaces open from it');
    // Each instance registers the one lane key: null by default, a house date, nothing else.
    assert.equal(alone.defined.length, 4);
    for (const entry of alone.defined) assert.deepEqual(entry, ['retroShownOn', null, true, true, false]);
    assert.equal(alone.named, 'Today’s retro');
    assert.match(alone.described, /could not be read\. Unknown\./);
    assert.ok(alone.ms < 3600, `settles into Unknown within about three seconds (${Math.round(alone.ms)} ms)`);
    assert.deepEqual(alone.stopped, { aborted: true, receipt: false }, 'work stops the read at once');
    assert.deepEqual(alone.nav, { found: true, sent: [{ to: '#/inbox', via: 'retro' }], hashKept: true, stillOpen: true, closedOnMove: true });
    assert.deepEqual(errors, [], 'no console errors from the retro lane');
  } finally {
    try { process.kill(browser.pid); } catch { /* gone */ }
    try { process.kill(room.pid); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
