// C3-D6: run state, tool one-liners and permission copy for the ACP agents view (pure helpers in src/ui/acp.js).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { holdOpen } from './helpers.js';
import {
  api, awaitStop, exactText, mainApi, FETCH_MS, loadSession, seedSession, STOP_LOOKUP_MS, childAskNote, elapsed, newRun, oneLine, permissionView, runState, runStep, runView, shouldFocusAsk, STOP_WAIT_MS, stopVerdict, toolLine,
} from '../src/ui/acp.js';

const at = (s) => new Date(Date.UTC(2026, 11, 5, 10, 0, s)).toISOString();
const st = (state, s, extra = {}) => ({ kind: 'state', state, at: at(s), ...extra });
const perm = (id, status) => ({ kind: 'permission', card: { id, status } });

test('run state: starting, ready, running, done, with elapsed bounds from the stream', () => {
  assert.equal(runState([st('starting', 0)]).key, 'starting');
  assert.equal(runState([st('starting', 0)]).word, 'starting');
  const ready = runState([st('starting', 0), st('ready', 2)]);
  assert.deepEqual([ready.key, ready.word, ready.since], ['ready', 'ready', null]);
  const running = runState([st('starting', 0), st('ready', 2), { kind: 'user', text: 'hi' }, st('working', 5)]);
  assert.deepEqual([running.key, running.icon, running.word], ['running', '▶', 'running']);
  assert.equal(running.since, Date.parse(at(5)));
  assert.equal(running.until, null);
  const done = runState([st('starting', 0), st('ready', 2), st('working', 5), st('idle', 47, { stopReason: 'end_turn' })]);
  assert.deepEqual([done.key, done.word, done.reason], ['done', 'done', null]);
  assert.equal(elapsed(done.until - done.since), '0:42');
});

test('run state: an open permission request wins over running, and clears when answered', () => {
  const base = [st('ready', 0), st('working', 1)];
  const waiting = runState([...base, perm('1', 'open')]);
  assert.deepEqual([waiting.key, waiting.word], ['permission', 'waiting for your permission']);
  assert.equal(runState([...base, perm('1', 'open'), perm('2', 'open'), perm('1', 'answered')]).key, 'permission');
  assert.equal(runState([...base, perm('1', 'open'), perm('1', 'answered')]).key, 'running');
  assert.equal(runState([...base, perm('1', 'open'), perm('1', 'timed-out')]).key, 'running');
});

test('run state: stopping… then stopped; the flag never outlives the turn', () => {
  const run = [st('ready', 0), st('working', 1)].reduce(runStep, newRun());
  run.stopping = true;
  assert.deepEqual([runView(run).key, runView(run).word], ['stopping', 'stopping…']);
  runStep(run, st('cancelled', 9, { stopReason: 'cancelled' }));
  const v = runView(run);
  assert.deepEqual([v.key, v.word, v.reason], ['stopped', 'stopped', 'You stopped this run.']);
  assert.equal(run.stopping, false);
  assert.equal(elapsed(v.until - v.since), '0:08');
  const closed = runState([st('ready', 0), st('closed', 3)]);
  assert.deepEqual([closed.key, closed.reason], ['stopped', 'Session closed.']);
});

test('run state: failed carries a plain one-line reason; a new turn starts a new clock', () => {
  const failed = runState([st('ready', 0), st('working', 1), st('error', 4, { error: 'agent exited (3)\n<b>boom</b>' })]);
  assert.deepEqual([failed.key, failed.icon, failed.word], ['failed', '✕', 'failed']);
  assert.equal(failed.reason, 'agent exited (3) <b>boom</b>');
  assert.equal(runState([st('ready', 0), st('error', 1)]).reason, 'the agent stopped');
  const second = runState([st('ready', 0), st('working', 1), st('idle', 3), st('working', 10)]);
  assert.deepEqual([second.key, second.since, second.until], ['running', Date.parse(at(10)), null]);
});

test('run state: hostile or partial streams never throw', () => {
  assert.equal(runState(null).key, 'starting');
  assert.equal(runState([], 'idle').key, 'done');
  const odd = [null, 7, {}, { kind: 'state' }, { kind: 'state', state: 'working', at: 'not a date' }, { kind: 'permission' }, { kind: 'permission', card: {} }];
  const v = runState(odd);
  assert.equal(v.key, 'running');
  assert.equal(v.since, null);
  assert.equal(runState([{ kind: 'state', state: 'something-new' }]).key, 'starting');
});

test('elapsed formats minutes and hours and clamps junk', () => {
  assert.equal(elapsed(0), '0:00');
  assert.equal(elapsed(61_000), '1:01');
  assert.equal(elapsed(725_000), '12:05');
  assert.equal(elapsed(3_723_000), '1:02:03');
  assert.equal(elapsed(-5), '0:00');
  assert.equal(elapsed('x'), '0:00');
});

test('tool one-liner: title first, then command, path, id', () => {
  assert.deepEqual(toolLine({ toolCallId: 't1', title: 'Read src/a.js', kind: 'read', status: 'completed' }),
    { kind: 'read', verb: 'Read', text: 'Read src/a.js', full: 'Read src/a.js', status: 'completed', icon: '✓', word: 'done' });
  assert.equal(toolLine({ toolCallId: 't2', kind: 'execute', rawInput: { command: 'npm test' } }).text, 'npm test');
  assert.equal(toolLine({ toolCallId: 't3', kind: 'edit', locations: [{ line: 3 }, { path: '/x/b.js' }] }).text, '/x/b.js');
  assert.equal(toolLine({ toolCallId: 't4' }).text, 't4');
  assert.equal(toolLine(null).text, 'tool call');
  const r = toolLine({ title: 'x', kind: 'constructor', status: '__proto__' });
  assert.deepEqual([r.kind, r.verb, r.status, r.word], ['other', 'Tool', 'pending', 'waiting']);
  assert.equal(toolLine({ title: 'x', status: 'in_progress' }).word, 'running');
  assert.equal(toolLine({ title: 'x', status: 'failed' }).word, 'failed');
});

test('tool one-liner: long and odd input becomes one short line of plain text', () => {
  const long = toolLine({ title: 'a'.repeat(500) }).text;
  assert.equal(Array.from(long).length, 120);
  assert.match(long, /^a+ … a+$/); // head and tail, never just the head
  assert.equal(toolLine({ title: 'npm test\n\t--watch\r\n  now' }).text, 'npm test --watch now');
  assert.equal(toolLine({ title: 'safe\u202egnp.exe\u2028next\u0000' }).text, 'safe gnp.exe next');
  assert.equal(toolLine({ title: { toString: () => 'sneaky' }, rawInput: { command: 'ls' } }).text, 'ls');
  assert.equal(toolLine({ title: '   ', toolCallId: 'id-9' }).text, 'id-9');
  const emoji = oneLine('😀'.repeat(200), 10);
  assert.equal(Array.from(emoji).length, 10); // never half a surrogate pair
  assert.ok(!/[\uD800-\uDBFF]…$/.test(emoji));
});

test('tool one-liner: untrusted HTML stays literal text', () => {
  const evil = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  assert.equal(toolLine({ title: evil }).text, evil);
  assert.equal(permissionView({ toolCall: { title: evil } }).target, evil);
});

const OPTIONS = [
  { optionId: 'a1', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'a2', name: "Yes, and don't ask again for git", kind: 'allow_always' },
  { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
];

test('permission prompt: says what the agent wants, with plain Allow / Deny buttons', () => {
  const v = permissionView({ id: '1', status: 'open', toolCall: { title: 'Edit src/a.js', kind: 'edit' }, options: OPTIONS }, 'Claude Code');
  assert.equal(v.question, 'Claude Code wants to change a file');
  assert.equal(v.target, 'Edit src/a.js');
  assert.equal(v.outcome, null);
  assert.deepEqual(v.buttons, [
    { optionId: 'a1', label: 'Allow once', tone: 'allow', detail: null },
    { optionId: 'a2', label: 'Always allow', tone: 'allow', detail: "Yes, and don't ask again for git" },
    { optionId: 'r1', label: 'Deny', tone: 'deny', detail: 'Reject' }, // round 7: the agent's word stays beside the label
  ]);
  assert.equal(permissionView({ toolCall: { kind: 'execute', rawInput: { command: 'rm -rf build' } } }, 'Codex').question, 'Codex wants to run a command');
  assert.equal(permissionView({ toolCall: { kind: 'weird' } }).question, 'The agent wants to use a tool');
  assert.equal(permissionView({}, '').question, 'The agent wants to use a tool');
});

test('permission prompt: outcomes read plainly', () => {
  const card = (status, choice) => permissionView({ status, choice, options: OPTIONS, toolCall: {} });
  assert.equal(card('answered', 'a1').outcome, 'You chose: Allow once.');
  assert.equal(card('answered', 'a2').outcome, 'You chose: Always allow.');
  assert.equal(card('answered', 'r1').outcome, 'You denied this.');
  assert.equal(card('timed-out', 'r1').outcome, 'No answer in time, so it was denied.');
  assert.equal(card('cancelled').outcome, 'The run ended before you answered.');
});

test('permission prompt: hostile options stay text and odd ones still get a label', () => {
  const v = permissionView({ status: 'open', toolCall: {}, options: [
    null, { name: 'no id' },
    { optionId: 7, name: '<b onclick=x>Sure</b>\nreally', kind: 'custom' },
    { optionId: 'x', kind: 'reject_always' },
    { optionId: 'y', name: 'x'.repeat(300), kind: 'allow_once' },
  ] });
  assert.equal(v.buttons.length, 3);
  assert.deepEqual(v.buttons[0], { optionId: '7', label: 'Choose this', tone: 'allow', detail: '<b onclick=x>Sure</b>\nreally' }); // round 7: exact, beside the button, not on it
  assert.deepEqual(v.buttons[1], { optionId: 'x', label: 'Always deny', tone: 'deny', detail: null });
  assert.equal(v.buttons[2].label, 'Allow once');
  assert.equal(Array.from(v.buttons[2].detail).length, 300);
});

test('the view writes agent text only through textContent / text nodes', () => {
  const src = fs.readFileSync(new URL('../src/ui/acp.js', import.meta.url), 'utf8');
  assert.match(src.split('\n').slice(0, 3).join('\n'), /untrusted.*textContent/);
  for (const sink of [/\.innerHTML\s*[+]?=/, /\.outerHTML\s*[+]?=/, /insertAdjacentHTML\(/, /document\.write/, /createContextualFragment\(/, /srcdoc/]) {
    assert.doesNotMatch(src, sink);
  }
});

// ---- Review round 2 regressions ----

test('review: Stop waits a bounded time, then reconciles with the server and says what to do', () => {
  assert.ok(STOP_WAIT_MS > 0 && STOP_WAIT_MS <= 10_000);
  for (const ended of ['cancelled', 'idle', 'error', 'closed', 'ready']) assert.deepEqual(stopVerdict(ended), { settled: true, message: null });
  const still = stopVerdict('working', 'Claude Code');
  assert.equal(still.settled, false);
  assert.match(still.message, /^Claude Code has not stopped yet/);
  assert.match(still.message, /Press Stop to ask again, or Close session/);
  for (const unknown of [undefined, null, 42, {}]) {
    const v = stopVerdict(unknown, '<b>x</b>');
    assert.equal(v.settled, false);
    assert.match(v.message, /^Could not check whether <b>x<\/b> stopped\. Press Stop/);
  }
});

test('review: option kinds named after Object.prototype members still render plain labels', () => {
  const kinds = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 7, { a: 1 }, null];
  const v = permissionView({ status: 'open', toolCall: {}, options: kinds.map((kind, i) => ({ optionId: `o${i}`, name: `Name ${i}`, kind })) });
  assert.equal(v.buttons.length, kinds.length);
  v.buttons.forEach((b, i) => {
    assert.equal(typeof b.label, 'string');
    assert.equal(b.label, 'Choose this'); // round 7: an unknown kind never puts agent text on the button
    assert.equal(b.detail, `Name ${i}`);
  });
  assert.equal(permissionView({ status: 'open', toolCall: {}, options: [{ optionId: {}, kind: 'constructor' }] }).buttons[0].label, 'Choose this');
  assert.equal(permissionView({ status: 'open', toolCall: {}, options: [{ optionId: '\n', kind: 'constructor' }] }).buttons[0].label, 'Choose this');
  const answered = permissionView({ status: 'answered', choice: 'c', toolCall: {}, options: [{ optionId: 'c', kind: 'constructor' }] });
  assert.equal(answered.outcome, 'You chose: this option.');
  const yes = permissionView({ status: 'answered', choice: 'c', toolCall: {}, options: [{ optionId: 'c', name: 'Yes', kind: 'toString' }] });
  assert.deepEqual([yes.outcome, yes.chosenDetail], ['You chose: this option.', 'Yes']);
});

test('review: an open request takes focus when the session page opens on it, and the child stream points to it', () => {
  assert.equal(shouldFocusAsk({ open: true, live: true, lanes: false }), true);
  assert.equal(shouldFocusAsk({ open: true, live: true, lanes: true }), true);
  assert.equal(shouldFocusAsk({ open: true, live: false, lanes: false, arrived: true }), true); // reload or back from the child view
  assert.equal(shouldFocusAsk({ open: true, live: false, lanes: true, arrived: true }), false); // lanes share one page
  assert.equal(shouldFocusAsk({ open: true, live: false, lanes: false }), false); // replay of an old card
  assert.equal(shouldFocusAsk({ open: false, live: true, lanes: false, arrived: true }), false);
  assert.equal(childAskNote(0), null);
  assert.equal(childAskNote(undefined), null);
  assert.equal(childAskNote(1), 'A permission request is waiting in the main stream. Answer it →');
  assert.equal(childAskNote(3), '3 permission requests are waiting in the main stream. Answer them →');
});

test('review: a stale state event never moves the run backwards', () => {
  const bySeq = runState([
    { kind: 'state', state: 'working', seq: 2, at: at(1) },
    { kind: 'state', state: 'idle', seq: 5, at: at(9) },
    { kind: 'state', state: 'working', seq: 2, at: at(1) },
  ]);
  assert.equal(bySeq.key, 'done');
  assert.equal(elapsed(bySeq.until - bySeq.since), '0:08');
  assert.equal(runState([st('idle', 9), st('working', 1)]).key, 'done'); // no seq: the older timestamp loses
  assert.equal(runState([{ ...perm('1', 'open'), seq: 4 }, { ...perm('1', 'open'), seq: 3 }, { ...perm('1', 'answered'), seq: 5 }, st('working', 1)]).key, 'running');
  assert.equal(runState([st('working', 1), st('idle', 1)]).key, 'done'); // same millisecond keeps stream order
});

test('review: a truncated replay that keeps the working event still starts the clock', () => {
  const v = runState([{ kind: 'state', state: 'working', seq: 40, at: at(3) }], 'working');
  assert.equal(v.key, 'running');
  assert.equal(v.since, Date.parse(at(3)));
  assert.equal(runState([{ kind: 'state', state: 'starting', at: at(2) }], 'starting').since, Date.parse(at(2)));
  assert.equal(runState([], 'working').since, null); // nothing to time from: show no clock rather than a wrong one
});

test('review: ACP primary buttons keep white text at 4.5:1 or better across their gradient', () => {
  const css = fs.readFileSync(new URL('../src/ui/acp.css', import.meta.url), 'utf8');
  const lum = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const rules = [...css.matchAll(/#view-acp \.go(?::hover:not\(:disabled\))? \{ background: linear-gradient\(([^)]*)\);/g)];
  assert.equal(rules.length, 2, 'base and hover rules');
  for (const [, stops] of rules) {
    for (const stop of stops.match(/#[0-9a-f]{6}/gi)) assert.ok(ratio('#ffffff', stop) >= 4.5, `${stop} with white is ${ratio('#ffffff', stop).toFixed(2)}`);
  }
  assert.match(css, /\.acp-thought summary \{[^}]*min-block-size: 24px/);
});

// ---- Review round 3 regressions ----

const never = () => new Promise(() => {});
const timed = async (p) => { const t0 = Date.now(); const v = await p; return [v, Date.now() - t0]; };

test('review 3: Stop hands the button back within the bound even when the cancel or the lookup hangs', async () => {
  assert.ok(STOP_LOOKUP_MS < 10_000 && STOP_LOOKUP_MS > 0);
  const fast = { waitMs: 120, lookupMs: 40, agent: 'Claude Code' };
  // The reviewer's case: cancel answered 200, the follow-up lookup never answers.
  let [v, ms] = await timed(awaitStop({ ...fast, cancel: async () => ({}), lookup: never }));
  assert.equal(v.kind, 'stuck');
  assert.match(v.message, /^Could not check whether Claude Code stopped\. Press Stop to ask again, or Close session/);
  assert.ok(ms >= 110 && ms < 400, `took ${ms} ms`);
  // The cancel POST itself hangs, and so does the lookup.
  [v, ms] = await timed(awaitStop({ ...fast, cancel: never, lookup: never }));
  assert.equal(v.kind, 'stuck');
  assert.ok(ms < 400, `took ${ms} ms`);
  // The cancel hangs but the server says the run is still going: say so, before the cap.
  [v, ms] = await timed(awaitStop({ ...fast, cancel: never, lookup: async () => ({ state: 'working' }) }));
  assert.equal(v.kind, 'stuck');
  assert.match(v.message, /^Claude Code has not stopped yet/);
  assert.ok(ms < 120, `took ${ms} ms`);
  // The run already ended though the stream missed it: repaint from the server copy.
  assert.deepEqual(await awaitStop({ ...fast, cancel: never, lookup: async () => ({ state: 'cancelled' }) }), { kind: 'settled', snap: { state: 'cancelled' } });
  // A refused cancel says so at once.
  [v, ms] = await timed(awaitStop({ ...fast, cancel: async () => { throw new Error('503 busy'); }, lookup: never }));
  assert.deepEqual(v, { kind: 'error', message: 'Could not stop the run: 503 busy' });
  assert.ok(ms < 60, `took ${ms} ms`);
  // A lookup that throws (aborted, offline) is the same as no answer.
  assert.equal((await awaitStop({ ...fast, cancel: async () => ({}), lookup: async () => { throw new Error('aborted'); } })).kind, 'stuck');
});

const LONG_PATH = `/scratch/${'deeply-nested-folder/'.repeat(8)}destination-final.txt`; // the reviewer's 198-character fixture

test('review 3: the permission card shows the complete path it asks about', () => {
  assert.equal(LONG_PATH.length, 198);
  const v = permissionView({ status: 'open', toolCall: { title: `Write ${LONG_PATH}`, kind: 'edit', locations: [{ path: LONG_PATH }] }, options: OPTIONS }, 'Claude Code');
  assert.equal(v.target, `Write ${LONG_PATH}`);
  assert.deepEqual(v.paths, []); // already in the target, not repeated
  const elsewhere = permissionView({ toolCall: { title: 'Write a file', kind: 'edit', locations: [{ path: LONG_PATH }, { path: LONG_PATH }, { line: 2 }] } });
  assert.equal(elsewhere.target, 'Write a file');
  assert.deepEqual(elsewhere.paths, [LONG_PATH]);
  // A summary line may be short, but it keeps the head and the file name.
  const row = toolLine({ title: `Write ${LONG_PATH}` });
  assert.ok(Array.from(row.text).length <= 120);
  assert.ok(row.text.startsWith('Write /scratch/deeply-nested-folder/'));
  assert.ok(row.text.endsWith('destination-final.txt'));
  assert.equal(row.full, `Write ${LONG_PATH}`);
  // Even an absurd value is shown whole (round 6: no cap may hide scope; it scrolls in its block instead).
  const huge = `/x/${'y/'.repeat(25_000)}destination-final.txt`;
  assert.equal(permissionView({ toolCall: { title: huge } }).target, huge);
});

test('review 3: sequence numbers order the run even when the clock stepped back', () => {
  // Snapshot idle; the end (seq 9) is stamped 3 s before the start (seq 8).
  const v = runState([{ kind: 'state', state: 'working', seq: 8, at: at(10) }, { kind: 'state', state: 'idle', seq: 9, at: at(7) }], 'idle');
  assert.equal(v.key, 'done');
  assert.equal(elapsed(v.until - v.since), '0:00'); // a negative span shows as zero, never as a running clock
  // A stale event is still dropped by seq, whatever its timestamp says.
  assert.equal(runState([{ kind: 'state', state: 'idle', seq: 9, at: at(7) }, { kind: 'state', state: 'working', seq: 8, at: at(10) }]).key, 'done');
  // Without seq, the timestamp is the fallback.
  assert.equal(runState([st('idle', 9), st('working', 1)]).key, 'done');
});

// ---- Review round 4 regressions ----

// fetch stand-in for the view's api(): records calls; `reply` decides what each call does.
function stubFetch(reply) {
  const calls = [];
  const before = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => { calls.push({ url, method: init.method || 'GET' }); return reply(url, init); };
  return { calls, restore: () => { globalThis.fetch = before; } };
}
const json = (status, body) => ({ ok: status < 400, status, statusText: String(status), json: async () => body });
const hang = (init) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason)));

test('review 4: a confirmed Stop paints the snapshot it already holds, with no second request', async () => {
  const snap = { id: 's-stop', state: 'cancelled', events: [{ kind: 'state', state: 'working', seq: 1 }, { kind: 'state', state: 'cancelled', seq: 2 }] };
  const result = await awaitStop({ waitMs: 60, lookupMs: 20, cancel: async () => ({}), lookup: async () => snap });
  assert.equal(result.kind, 'settled');
  assert.equal(result.snap, snap); // the very object the bounded lookup returned
  const net = stubFetch(() => { throw new Error('no request may be made here'); });
  try {
    seedSession('s-stop', result.snap);
    const entry = await loadSession('s-stop'); // what the re-render calls first
    assert.equal(net.calls.length, 0);
    assert.equal(entry.snap.state, 'cancelled');
    assert.equal(entry.lastSeq, 2);
    assert.equal(runState(entry.events).key, 'stopped');
  } finally { net.restore(); }
});

test('review 4: every request from the view has a deadline and a plain error, so no screen waits forever', async () => {
  assert.ok(FETCH_MS > 0 && FETCH_MS <= 15_000);
  const src = fs.readFileSync(new URL('../src/ui/acp.js', import.meta.url), 'utf8');
  assert.match(src, /export async function api\(url, body, signal = AbortSignal\.timeout\(FETCH_MS\)\)/);
  // api() and, for the two paths kept exactly as on main (prompt send, agent start), main's own mainApi().
  assert.equal((src.match(/\bfetch\(/g) || []).length, 2, 'api() and mainApi() are the only places the view calls fetch');
  assert.equal((src.match(/\bmainApi\(/g) || []).length, 3, 'mainApi: its definition plus the send and start calls, nothing else');
  let net = stubFetch((url, init) => hang(init));
  try {
    const t0 = Date.now();
    // AbortSignal.timeout's timer is unref'd: hold the loop open or node:test cancels the file here
    const err = await holdOpen(api('/api/acp/sessions/x', undefined, AbortSignal.timeout(40)).then(() => null, (e) => e));
    assert.ok(Date.now() - t0 < 500);
    assert.equal(err.message, 'the room did not answer in time');
    assert.equal(err.timeout, true);
  } finally { net.restore(); }
  net = stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
  try { await assert.rejects(api('/x'), /^Error: could not reach the room \(Failed to fetch\)$/); } finally { net.restore(); }
  // A 200 whose body is cut off is an error, never an empty session.
  net = stubFetch(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } }));
  try { await assert.rejects(api('/x'), /the room sent an answer that could not be read/); } finally { net.restore(); }
  // A failed load is not cached: Retry asks again.
  let n = 0;
  net = stubFetch(async () => (++n === 1 ? json(503, { error: 'busy' }) : json(200, { id: 'r', state: 'idle', events: [] })));
  try {
    await assert.rejects(loadSession('s-retry'), /busy/);
    assert.equal((await loadSession('s-retry')).snap.state, 'idle');
    assert.equal(net.calls.length, 2);
  } finally { net.restore(); }
});

test('review 4: the permission card shows paths, commands and the agent\'s words exactly as sent', () => {
  const p = '/review-fixture/annual  report.txt'; // the reviewer's fixture: two spaces
  const v = permissionView({
    status: 'open',
    toolCall: { title: `Write ${p}`, kind: 'edit', locations: [{ path: p }, { path: ' /lead/and/trail.txt ' }] },
    options: [{ optionId: 'a', name: 'Yes, and allow  git  push', kind: 'allow_always' }, ...OPTIONS],
  }, 'Claude Code');
  assert.equal(v.target, `Write ${p}`);
  assert.deepEqual(v.paths, [' /lead/and/trail.txt ']); // the first is already in the target; spaces at the ends kept
  assert.equal(v.buttons[0].detail, 'Yes, and allow  git  push');
  const ran = permissionView({ status: 'answered', choice: 'a', toolCall: {}, options: [{ optionId: 'a', name: 'run  it', kind: 'odd' }] });
  assert.deepEqual([ran.outcome, ran.chosenDetail], ['You chose: this option.', 'run  it']);
  // Tabs and new lines stay; invisible and reordering characters become visible tokens instead of being hidden.
  assert.equal(exactText('a\tb\nc'), 'a\tb\nc');
  assert.equal(exactText('safe\u202egnp.exe'), 'safe⟨U+202E⟩gnp.exe');
  assert.equal(exactText('zero\u200bwidth\u0000end\r\n'), 'zero⟨U+200B⟩width⟨U+0000⟩end⟨U+000D⟩\n');
  assert.equal(permissionView({ toolCall: { title: 'rm -rf "a\u202e/b"' } }).target, 'rm -rf "a⟨U+202E⟩/b"');
  // The compact tool row may still flatten; only the card and the detail promise exactness.
  const row = toolLine({ title: `Write ${p}` });
  assert.equal(row.text, 'Write /review-fixture/annual report.txt');
  assert.equal(row.full, `Write ${p}`);
});

// ---- Review round 5 regressions (table-driven) ----

const pad = 'x'.repeat(180);
const scope = (file) => `Allow once for ${pad} /review-fixture/${file} ${pad}`; // the reviewer's 401-character wording
const huge = (file) => `${'y'.repeat(15_000)} ${file} ${'y'.repeat(15_000)}`; // 30 k characters, file name in the middle

test('review 5: every choice shows its complete wording, and no two choices look the same', () => {
  const rows = [
    { name: 'long scopes that differ only in the middle (reviewer)',
      options: [{ optionId: 'd', name: scope('annual-draft.txt'), kind: 'allow_once' }, { optionId: 'f', name: scope('annual-final.txt'), kind: 'allow_once' }],
      shows: ['annual-draft.txt', 'annual-final.txt'] },
    { name: 'same kind and same wording, different options',
      options: [{ optionId: 'one', name: 'Yes', kind: 'allow_once' }, { optionId: 'two', name: 'Yes', kind: 'allow_once' }],
      shows: ['option one', 'option two'] },
    { name: 'same kind, no wording',
      options: [{ optionId: 'a1', kind: 'allow_always' }, { optionId: 'a2', kind: 'allow_always' }],
      shows: ['option a1', 'option a2'] },
    { name: 'very long wording, file name in the middle',
      options: [{ optionId: 'm1', name: huge('annual-draft.txt'), kind: 'allow_once' }, { optionId: 'm2', name: huge('annual-final.txt'), kind: 'allow_once' }],
      shows: ['annual-draft.txt', 'annual-final.txt'] },
    { name: 'unknown kinds use the wording as the label',
      options: [{ optionId: 'u1', name: scope('a.txt'), kind: 'custom' }, { optionId: 'u2', name: scope('b.txt'), kind: 'custom' }],
      shows: ['/review-fixture/a.txt', '/review-fixture/b.txt'] },
  ];
  for (const row of rows) {
    const v = permissionView({ status: 'open', toolCall: {}, options: [...row.options, { optionId: 'r', name: 'Reject', kind: 'reject_once' }] });
    const faces = v.buttons.map((b) => `${b.label}\n${b.detail ?? ''}`);
    assert.equal(new Set(faces).size, faces.length, `${row.name}: two buttons look the same`);
    for (const text of row.shows) assert.ok(faces.some((face) => face.includes(text)), `${row.name}: "${text}" is not shown`);
  }
  // The reviewer's case shows the whole wording, not a cut of it.
  const v = permissionView({ status: 'open', toolCall: {}, options: [{ optionId: 'd', name: scope('annual-draft.txt'), kind: 'allow_once' }] });
  assert.equal(v.buttons[0].detail, scope('annual-draft.txt'));
});


// ---- Review round 6 regressions ----

// main's code at 577cf9b (src/ui/acp.js), verbatim: the request function and the two paths this PR leaves as on main.
const MAIN_API = "async function api(url, body) {\n  const res = await fetch(url, body === undefined ? undefined : {\n    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),\n  });\n  const data = await res.json().catch(() => ({}));\n  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, install: data.install });\n  return data;\n}";
const MAIN_SUBMIT = "  composer.addEventListener('submit', async (e) => {\n    e.preventDefault();\n    const body = text.value.trim();\n    if (!body || send.disabled) return;\n    send.disabled = true; err.textContent = '';\n    try { await api(`/api/acp/sessions/${encodeURIComponent(id)}/prompt`, { text: body }); text.value = ''; drafts.delete(id); }\n    catch (x) { err.textContent = x.message; }\n    chrome();\n  });";
const MAIN_START = "        go.addEventListener('click', async () => {\n          go.disabled = true; err.textContent = '';\n          try {\n            const snap = await api('/api/acp/sessions', { agent: agent.id });\n            if (v.lanes) {\n              go.disabled = false;\n              refreshList();\n            } else {\n              location.hash = `#/acp/${encodeURIComponent(snap.id)}`;\n            }\n          } catch (e) {\n            err.textContent = e.install ? `${e.message} — install: ${e.install}` : e.message;\n            go.disabled = false;\n          }\n        });";

test('review 6: prompt send and agent start are main\'s code, unchanged in text and in behaviour', async () => {
  const src = fs.readFileSync(new URL('../src/ui/acp.js', import.meta.url), 'utf8');
  const renamed = (code) => code.replace(/\bapi\(/g, 'mainApi(');
  assert.ok(src.includes(MAIN_API.replace('async function api(', 'export async function mainApi(')), 'mainApi is main\'s api(), verbatim');
  assert.ok(src.includes(renamed(MAIN_SUBMIT)), 'the composer submit handler is main\'s, verbatim');
  assert.ok(src.includes(renamed(MAIN_START)), 'the agent Start handler is main\'s, verbatim');
  // Same answers for the same network, run through main's original function and this file's mainApi side by side.
  const original = new Function('fetch', `${MAIN_API}; return api;`);
  const rows = [
    ['accepted', async () => json(202, { ok: true })],
    ['refused', async () => json(409, { error: 'session is working' })],
    ['refused, no body', async () => ({ ok: false, status: 502, statusText: 'Bad Gateway', json: async () => { throw new SyntaxError('x'); } })],
    ['cut-off 200', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } })],
    ['offline', async () => { throw new TypeError('Failed to fetch'); }],
  ];
  const settle = (p) => p.then((v) => ({ v }), (e) => ({ e: `${e.name}:${e.message}:${e.status}:${e.install}` }));
  for (const [name, reply] of rows) {
    const net = stubFetch(reply);
    try {
      const mine = await settle(mainApi('/api/acp/sessions/s/prompt', { text: 'hi' }));
      const theirs = await settle(original(globalThis.fetch)('/api/acp/sessions/s/prompt', { text: 'hi' }));
      assert.deepEqual(mine, theirs, name);
    } finally { net.restore(); }
  }
});

test('review 6: approval text is never cut, however long, and choices differ by their full text', () => {
  // The reviewer's case: two 22,034-character "Allow once" wordings, the file name in the middle.
  const wording = (file) => { const side = (22_034 - file.length - 2) / 2; return `${'a'.repeat(Math.floor(side))} ${file} ${'a'.repeat(Math.ceil(side))}`; };
  const draft = wording('/review-fixture/annual-draft.txt'); const final = wording('/review-fixture/annual-final.txt');
  assert.equal(draft.length, 22_034);
  const v = permissionView({ status: 'open', toolCall: { title: `Write ${'b'.repeat(40_000)} /review-fixture/annual-final.txt` },
    options: [{ optionId: 'd', name: draft, kind: 'allow_once' }, { optionId: 'f', name: final, kind: 'allow_once' }] });
  assert.equal(v.buttons[0].detail, draft); // complete, so the file name is there to read before choosing
  assert.equal(v.buttons[1].detail, final);
  assert.notEqual(v.buttons[0].detail, v.buttons[1].detail); // told apart by their full text, no option-id needed
  assert.ok(v.target.endsWith('/review-fixture/annual-final.txt') && Array.from(v.target).length === 40_000 + 39);
  assert.equal(exactText('x'.repeat(100_000)).length, 100_000);
  const src = fs.readFileSync(new URL('../src/ui/acp.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /characters not shown|EXACT_MAX/, 'no cap left anywhere');
  // It shows complete in its own wrapped block that scrolls when long, tied to its button.
  assert.match(src, /class: 'acp-choice-scope acp-exact', id: scopeId, tabindex: '0'/);
  assert.match(src, /'aria-describedby': o\.detail \? scopeId : null/);
  const css = fs.readFileSync(new URL('../src/ui/acp.css', import.meta.url), 'utf8');
  assert.match(css, /\.acp-exact,[^{]*\.acp-choice-scope \{\s*white-space: pre-wrap;/);
  assert.match(css, /\.acp-choice-scope, \.acp-perm-target code, \.acp-perm-paths code \{\s*display: block; max-block-size: 10em; overflow: auto;/);
});

// ---- Review round 7: no wording inside a button; every wording bounded; Chrome check (needs CHROME) ----

const UNKNOWN_FILE = '/review-fixture/unknown-kind-scope.txt';
const unknownWording = (() => { const side = (22_034 - UNKNOWN_FILE.length - 2) / 2; return `${'a'.repeat(Math.floor(side))} ${UNKNOWN_FILE} ${'a'.repeat(Math.ceil(side))}`; })();
// The agent's own option list: an unknown kind with 22,034 characters of wording, an allow_always the agent calls
// "Allow once", and an ordinary reject.
const ROUND7_OPTIONS = [
  { optionId: 'u', name: unknownWording, kind: 'grant_forever' },
  { optionId: 'a', name: 'Allow once', kind: 'allow_always' },
  { optionId: 'r', name: 'Reject', kind: 'reject_once' },
];

test('review 7: buttons carry only a standard label; every agent wording that differs is kept beside it', () => {
  const v = permissionView({ status: 'open', toolCall: { title: 'Write a report' }, options: ROUND7_OPTIONS }, 'Claude Code');
  const STANDARD = new Set(['Allow once', 'Always allow', 'Deny', 'Always deny', 'Choose this']);
  for (const b of v.buttons) assert.ok(STANDARD.has(b.label), `"${b.label.slice(0, 40)}" is not a standard label`);
  assert.deepEqual(v.buttons.map((b) => [b.label, b.detail]), [
    ['Choose this', unknownWording], // unknown kind: the wording goes in its box, never on the button
    ['Always allow', 'Allow once'], // main showed the agent's "Allow once"; it stays visible
    ['Deny', 'Reject'],
  ]);
  // Every kind, recognised or not, with or without wording.
  for (const kind of ['allow_once', 'allow_always', 'reject_once', 'reject_always', 'odd', '', null, 7, 'constructor']) {
    for (const name of ['Allow once', 'x'.repeat(5000), '', undefined]) {
      const [b] = permissionView({ status: 'open', toolCall: {}, options: [{ optionId: 'o', name, kind }] }).buttons;
      assert.ok(STANDARD.has(b.label), `${kind}/${String(name).slice(0, 10)} gave "${b.label.slice(0, 30)}"`);
      if (name && name !== b.label) assert.equal(b.detail, name);
    }
  }
  // The answered card keeps the wording too.
  const done = permissionView({ status: 'answered', choice: 'u', toolCall: {}, options: ROUND7_OPTIONS });
  assert.equal(done.outcome, 'You chose: this option.');
  assert.equal(done.chosenDetail, unknownWording);
  // Static: the button element is built from the label alone; the wording is a separate bounded box.
  const src = fs.readFileSync(new URL('../src/ui/acp.js', import.meta.url), 'utf8');
  const button = src.match(/const b = h\('button', \{[^\n]*\n\s*h\('span', \{ text: ([^}]+) \}\)\);/);
  assert.ok(button, 'permission button construction not found');
  assert.equal(button[1].trim(), 'o.label');
  assert.doesNotMatch(src, /h\('button'[^;]*text: o\.detail/); // the wording is never button text (aria-describedby only points at its box)
  const css = fs.readFileSync(new URL('../src/ui/acp.css', import.meta.url), 'utf8');
  assert.match(css, /#view-acp \{[^}]*overflow-wrap: anywhere;/);
});

const chromeBin = process.env.CHROME;
test('review 7: Chrome keeps a 22k-character unknown-kind wording bounded at 390 and 1280 wide', {
  skip: chromeBin ? false : 'set CHROME to run the ACP permission layout check',
  timeout: 60_000,
}, async (t) => {
  const { spawn } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Tab } = await import('../scripts/shots.mjs');
  const { createServer, HOST } = await import('../src/server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-round7-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A one-off agent: answers the handshake, then asks permission with ROUND7_OPTIONS and waits.
  const agentFile = path.join(dir, 'agent.mjs');
  fs.writeFileSync(agentFile, `import readline from 'node:readline';
const OPTIONS = ${JSON.stringify(ROUND7_OPTIONS)};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let next = 1000;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'r7' } });
  else if (m.method === 'session/prompt') {
    const toolCall = { toolCallId: 't1', title: 'Write a report', kind: 'edit', status: 'pending' };
    send({ method: 'session/update', params: { sessionId: 'r7', update: { sessionUpdate: 'tool_call', ...toolCall } } });
    send({ id: next++, method: 'session/request_permission', params: { sessionId: 'r7', toolCall, options: OPTIONS } });
  }
}).on('close', () => process.exit(0));
`);
  const entry = { id: 'r7', name: 'Round7', command: [process.execPath, agentFile], installed: true, install: '', note: '', auth: null };
  const server = createServer({ dataDir: path.join(dir, 'data'), acp: { catalog: () => [entry] } });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const profile = path.join(dir, 'chrome');
  const browser = spawn(chromeBin, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const until = async (read, what) => {
    for (let i = 0; i < 200; i += 1) { const v = await read().catch(() => null); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(`timed out waiting for ${what}`);
  };
  let session;
  try {
    session = await post('/api/acp/sessions', { agent: 'r7' });
    await post(`/api/acp/sessions/${session.id}/prompt`, { text: 'go' });
    await until(async () => (await fetch(`${base}/api/acp/sessions/${session.id}`).then((r) => r.json())).events.some((e) => e.kind === 'permission'), 'the permission request');
    const portFile = path.join(profile, 'DevToolsActivePort');
    await until(async () => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const pages = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    const tab = new Tab(pages.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      const size = `${width}×${height}`;
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/acp/${encodeURIComponent(session.id)}` });
      await until(() => tab.eval("document.querySelector('.acp-perm .choices button')?.offsetHeight > 0"), `the card at ${size}`);
      const got = await tab.eval(`(() => {
        const scroller = document.querySelector('#view-acp .acp-scroll');
        const choices = [...document.querySelectorAll('.acp-perm .choices > *')];
        return {
          page: document.documentElement.scrollWidth - innerWidth,
          scroller: scroller.scrollWidth - scroller.clientWidth,
          buttons: [...document.querySelectorAll('.acp-perm .choices button')].map((b) => b.textContent),
          boxes: [...document.querySelectorAll('.acp-perm .acp-choice-scope')].map((e) => ({
            text: e.textContent, height: e.getBoundingClientRect().height, width: e.getBoundingClientRect().width,
            scrolls: e.scrollHeight > e.clientHeight, describes: !!document.querySelector('[aria-describedby="' + e.id + '"]') })),
          scrollerWidth: scroller.clientWidth,
          choiceWidths: choices.map((c) => c.getBoundingClientRect().width),
        };
      })()`);
      assert.ok(got.page <= 0, `${size}: the page scrolls sideways by ${got.page}px`);
      assert.ok(got.scroller <= 1, `${size}: the session scroller widened by ${got.scroller}px`);
      assert.deepEqual(got.buttons, ['Choose this', 'Always allow', 'Deny'], size);
      const unknown = got.boxes.find((b) => b.text === unknownWording);
      assert.ok(unknown, `${size}: the unknown kind's full wording is not shown`);
      assert.ok(unknown.scrolls && unknown.height <= 200, `${size}: the long wording is not bounded (${unknown.height}px)`);
      assert.ok(got.boxes.some((b) => b.text === 'Allow once'), `${size}: the agent's "Allow once" wording is gone`);
      for (const b of got.boxes) assert.ok(b.describes && b.width <= got.scrollerWidth, `${size}: a wording box is untied or too wide`);
      for (const w of got.choiceWidths) assert.ok(w <= got.scrollerWidth, `${size}: a choice is wider than the stream`);
    }
  } finally {
    if (session) await post(`/api/acp/sessions/${session.id}/close`, {}).catch(() => {});
    browser.kill();
    await stopped;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
