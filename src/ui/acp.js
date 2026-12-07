// ACP agents view: picker, session stream, sub-agent child stream.
// Agent output is untrusted: every string goes in through textContent / text nodes, never innerHTML.

import { canDispatchShortcut } from './keys.js';
import { createTerminalTools } from './wave/work/terminal.js';
import { workOverlayOpen } from './wave/work/keys.js';

const root = globalThis.document?.getElementById('view-acp'); // tests import the pure helpers without a DOM

// ---------- pure helpers ----------

// Line diff via LCS. shortcut: over ~2000 changed lines it shows all old as '-' then all new as '+'; good enough for review.
export function lineDiff(oldText, newText, cap = 2000) {
  const a = oldText == null ? [] : String(oldText).split('\n');
  const b = newText == null ? [] : String(newText).split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const x = a.slice(pre, a.length - suf);
  const y = b.slice(pre, b.length - suf);
  const out = a.slice(0, pre).map((s) => ({ t: ' ', s }));
  if (x.length + y.length > cap) {
    for (const s of x) out.push({ t: '-', s });
    for (const s of y) out.push({ t: '+', s });
  } else {
    const n = x.length; const m = y.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0; let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) { out.push({ t: ' ', s: x[i] }); i++; j++; }
      else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) out.push({ t: '-', s: x[i++] });
      else out.push({ t: '+', s: y[j++] });
    }
  }
  for (const s of a.slice(a.length - suf)) out.push({ t: ' ', s });
  return out;
}

// Finds `parentToolUseId` anywhere in an update's _meta (claude-agent-acp nests it under _meta.claudeCode).
export function parentOf(update) {
  const seek = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 3) return null;
    if (typeof obj.parentToolUseId === 'string') return obj.parentToolUseId;
    for (const value of Object.values(obj)) {
      const found = seek(value, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return seek(update?._meta, 0);
}

// One line of plain text from anything an agent sent: control characters and newlines become spaces, long text ends in '…'.
// keepTail: a long value keeps its head AND its tail ("/a/b/c … final.txt"), so a path never loses its file name.
export function oneLine(value, max = 120, keepTail = false) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const flat = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim(); // incl. line separators and bidi overrides
  const chars = Array.from(flat); // by code point, so an emoji is never cut in half
  if (chars.length <= max) return flat;
  if (!keepTail) return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
  const head = Math.ceil((max - 3) / 2); const tail = max - 3 - head;
  return `${chars.slice(0, head).join('')} … ${chars.slice(chars.length - tail).join('')}`;
}

// Run state from the session's stream events. A reducer, so the view feeds it one event at a time.
const ENDED = new Set(['idle', 'cancelled', 'closed', 'error']);
export function runStep(run, ev) {
  if (!ev || typeof ev !== 'object') return run;
  // A stale or repeated event (reconnect replay, late delivery) never moves the run backwards.
  if (Number.isFinite(ev.seq)) {
    if (ev.seq <= run.seq) return run;
    run.seq = ev.seq;
  }
  if (ev?.kind === 'permission' && ev.card?.id != null) {
    if (ev.card.status === 'open') run.open.add(String(ev.card.id)); else run.open.delete(String(ev.card.id));
  }
  if (ev?.kind !== 'state' || typeof ev.state !== 'string') return run;
  const at = Date.parse(ev.at);
  const when = Number.isFinite(at) ? at : null;
  // seq is the order when there is one (clocks can step back); a timestamp orders only events without one.
  if (!Number.isFinite(ev.seq) && when != null && run.stateAt != null && when < run.stateAt) return run;
  if (when != null) run.stateAt = when;
  const was = run.state;
  run.state = ev.state;
  if (ev.state === 'starting' || ev.state === 'working') {
    // A truncated replay may keep this event while the snapshot already says working: it still starts the clock.
    if (was !== ev.state || run.since == null) { run.since = when; run.until = null; }
    run.error = null;
  } else if (ENDED.has(ev.state) || ev.state === 'ready') {
    if (run.until == null) run.until = when;
  }
  if (ev.state !== 'working') run.stopping = false;
  if (ev.state === 'error') run.error = oneLine(ev.error, 300) || 'the agent stopped';
  if (ev.state === 'cancelled' || ev.stopReason === 'cancelled') run.cancelled = true;
  else if (ev.state === 'working') run.cancelled = false;
  return run;
}

export const newRun = (state = null) => ({
  state, open: new Set(), since: null, until: null, error: null, stopping: false, cancelled: false, seq: 0, stateAt: null,
});

const RUN_WORDS = {
  starting: ['◌', 'starting'], ready: ['○', 'ready'], running: ['▶', 'running'], permission: ['!', 'waiting for your permission'],
  stopping: ['◼', 'stopping…'], done: ['✓', 'done'], failed: ['✕', 'failed'], stopped: ['■', 'stopped'],
};
// What the run header says: { key, icon, word, reason, since, until }. `since`/`until` are ms; `until` null means still going.
export function runView(run) {
  const s = run.state;
  const key = s === 'starting' ? 'starting'
    : s === 'working' ? (run.open.size ? 'permission' : run.stopping ? 'stopping' : 'running')
      : s === 'ready' ? 'ready' : s === 'idle' ? 'done' : s === 'error' ? 'failed'
        : s === 'cancelled' || s === 'closed' ? 'stopped' : 'starting';
  const reason = key === 'failed' ? run.error || 'the agent stopped'
    : s === 'closed' ? 'Session closed.' : key === 'stopped' ? 'You stopped this run.' : null;
  const [icon, word] = RUN_WORDS[key];
  return { key, icon, word, reason, since: key === 'ready' ? null : run.since, until: run.until };
}

export const runState = (events, state = null) => runView((Array.isArray(events) ? events : []).reduce(runStep, newRun(state)));

// When an open permission card takes focus: as it arrives live, or when the session page opens on it (not in lanes).
export const shouldFocusAsk = ({ open, live, lanes, arrived = false }) => Boolean(open && (live || (arrived && !lanes)));

// The child stream's pointer to requests waiting in the main stream.
export function childAskNote(count) {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  if (!n) return null;
  return n === 1 ? 'A permission request is waiting in the main stream. Answer it →'
    : `${n} permission requests are waiting in the main stream. Answer them →`;
}

// How long Stop waits for the run to end before it checks the server and hands the button back.
export const STOP_WAIT_MS = 10_000;
// After that wait: { settled } when the server says the run already ended, else a message saying what to do.
export function stopVerdict(state, agent = 'The agent') {
  if (typeof state === 'string' && state !== 'working') return { settled: true, message: null };
  const who = oneLine(agent, 60) || 'The agent';
  return { settled: false, message: typeof state === 'string'
    ? `${who} has not stopped yet; it may be finishing a step. Press Stop to ask again, or Close session to end the agent.`
    : `Could not check whether ${who} stopped. Press Stop to ask again, or Close session to end the agent.` };
}

export const FETCH_MS = 10_000; // any one request from this view
// What a failed request says, in words: a timeout, an unreachable room, or an answer cut off mid-way.
export function fetchFailure(e) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'the room did not answer in time';
  if (e instanceof SyntaxError) return 'the room sent an answer that could not be read';
  return `could not reach the room (${oneLine(e?.message, 120) || 'network error'})`;
}

export const STOP_LOOKUP_MS = 3000; // the check on the server gets this long, inside STOP_WAIT_MS

// Once Stop is confirmed: resolves within waitMs whatever the network does (a hung cancel or a hung lookup included).
// { kind: 'error', message } the cancel was refused; { kind: 'settled', snap } the server says the run ended;
// { kind: 'stuck', message } anything else. The caller ignores it if the stream already showed the end.
export function awaitStop({ cancel, lookup, agent, waitMs = STOP_WAIT_MS, lookupMs = STOP_LOOKUP_MS }) {
  return new Promise((resolve) => {
    let check = null; let cap = null; let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(check); clearTimeout(cap);
      resolve(result);
    };
    const stuck = (snap) => {
      const v = stopVerdict(snap?.state, agent);
      finish(v.settled ? { kind: 'settled', snap } : { kind: 'stuck', message: v.message });
    };
    Promise.resolve().then(cancel).catch((e) => finish({ kind: 'error', message: `Could not stop the run: ${oneLine(e?.message, 200) || 'no answer'}` }));
    check = setTimeout(() => {
      Promise.resolve().then(lookup).then((snap) => stuck(snap), () => stuck(undefined));
    }, Math.max(0, waitMs - lookupMs));
    cap = setTimeout(() => stuck(undefined), waitMs); // the hard bound: no answer from anyone still hands Stop back
  });
}

// "0:42", "12:05", "1:02:03".
export function elapsed(ms) {
  const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(t / 3600); const m = Math.floor((t % 3600) / 60); const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const TOOL_VERBS = {
  read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', search: 'Search', execute: 'Run',
  think: 'Think', fetch: 'Fetch', switch_mode: 'Mode', other: 'Tool',
};
const TOOL_STATUS = { pending: ['○', 'waiting'], in_progress: ['◐', 'running'], completed: ['✓', 'done'], failed: ['✕', 'failed'] };
// A tool call as one readable line: { kind, verb, text, status, icon, word }. Every field is plain text from untrusted input.
// A value someone approves (a path, a command, the agent's own words for a choice), shown exactly: every character and
// every space as sent, never collapsed or trimmed. Characters that would be invisible or reorder the text on screen
// (controls, zero-width, bidi) are shown as visible ⟨U+XXXX⟩ tokens instead of being hidden or applied.
// It never shortens: a cap could hide the scope being approved. Long values scroll inside their own block instead.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
export function exactText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(HIDDEN, (ch) => `⟨U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
}
export function toolLine(m) {
  const tc = m && typeof m === 'object' ? m : {};
  const kind = Object.hasOwn(TOOL_VERBS, tc.kind) ? tc.kind : 'other';
  const status = Object.hasOwn(TOOL_STATUS, tc.status) ? tc.status : 'pending';
  const raw = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
  const where = Array.isArray(tc.locations) ? tc.locations.find((l) => typeof l?.path === 'string')?.path : null;
  const source = [tc.title, raw.command, raw.path ?? raw.file_path, where, tc.toolCallId].find((v) => oneLine(v));
  const text = oneLine(source, 120, true) || 'tool call';
  const full = exactText(source) || text; // the value exactly as sent, for the detail and the permission card
  const [icon, word] = TOOL_STATUS[status];
  return { kind, verb: TOOL_VERBS[kind], text, full, status, icon, word };
}

const ASKS = {
  read: 'read a file', edit: 'change a file', delete: 'delete a file', move: 'move a file', search: 'search',
  execute: 'run a command', think: 'start a sub-task', fetch: 'fetch something from the web', switch_mode: 'change its mode',
};
const ANSWERS = { allow_once: 'Allow once', allow_always: 'Always allow', reject_once: 'Deny', reject_always: 'Always deny' };
// Own keys only: an agent may send any kind, "constructor" included.
const answerOf = (kind) => (typeof kind === 'string' && Object.hasOwn(ANSWERS, kind) ? ANSWERS[kind] : null);
// A permission card in plain words: { question, target, buttons: [{ optionId, label, detail, tone }], outcome }.
export function permissionView(card, agent = 'The agent') {
  const c = card && typeof card === 'object' ? card : {};
  const line = toolLine(c.toolCall);
  const options = (Array.isArray(c.options) ? c.options : []).filter((o) => o && o.optionId != null);
  // A button carries only a standard label, never the agent's text. The agent's own wording, complete and as written,
  // goes in the choice's bounded box whenever it differs from that label: it may carry the scope (or contradict the
  // label, like an allow_always the agent calls "Allow once"), and the user must be able to read it before choosing.
  const buttons = options.map((o) => {
    const said = exactText(o.name);
    const label = answerOf(o.kind) || 'Choose this';
    return {
      optionId: String(o.optionId), label, tone: String(o.kind).startsWith('reject') ? 'deny' : 'allow',
      detail: said && said !== label ? said : null,
    };
  });
  // Two choices must never look the same: if label and wording match, show which option each one is.
  const seen = new Map();
  for (const b of buttons) { const k = `${b.label}\u0000${b.detail ?? ''}`; seen.set(k, (seen.get(k) || 0) + 1); }
  for (const b of buttons) {
    if (seen.get(`${b.label}\u0000${b.detail ?? ''}`) > 1) b.detail = `${b.detail ? `${b.detail}\n` : ''}option ${exactText(b.optionId)}`;
  }
  const chosen = options.find((o) => String(o.optionId) === String(c.choice));
  const outcome = c.status === 'open' ? null
    : c.status === 'answered' ? (String(chosen?.kind).startsWith('reject') ? 'You denied this.' : chosen ? `You chose: ${answerOf(chosen.kind) || 'this option'}.` : 'You answered.')
      : c.status === 'timed-out' ? 'No answer in time, so it was denied.'
        : c.status === 'cancelled' ? 'The run ended before you answered.' : oneLine(c.status) || 'Closed.';
  const tc = c.toolCall && typeof c.toolCall === 'object' ? c.toolCall : {};
  // Every path the request touches, in full, unless the target already shows it.
  const paths = (Array.isArray(tc.locations) ? tc.locations : []).map((l) => exactText(l?.path))
    .filter((p, i, all) => p && all.indexOf(p) === i && !line.full.includes(p));
  // What was chosen, in the agent's own words, stays readable on the answered card.
  const chosenDetail = c.status === 'answered' && chosen ? buttons[options.indexOf(chosen)]?.detail ?? null : null;
  return { question: `${oneLine(agent, 60) || 'The agent'} wants to ${ASKS[line.kind] || 'use a tool'}`, target: line.full, paths, buttons, outcome, chosenDetail };
}

const agentName = (agent) => agent?.name || agent?.id || (typeof agent === 'string' ? agent : 'Agent');

// ---------- DOM helper ----------

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  return fill(el, kids, true);
}

// replaceChildren that skips null/false and flattens nested arrays.
function fill(el, kids, keep = false) {
  if (!keep) el.replaceChildren();
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
  return el;
}

// main's request function, verbatim. Only the two paths this PR leaves exactly as on main use it: sending a
// prompt and starting an agent (scope decision, review round 6). Their deadlines and outcomes are follow-ups.
export async function mainApi(url, body) {
  const res = await fetch(url, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, install: data.install });
  return data;
}

// Every other request the view makes has a deadline, so no run, Stop, permission or load screen can wait forever.
export async function api(url, body, signal = AbortSignal.timeout(FETCH_MS)) {
  let res;
  try {
    res = await fetch(url, body === undefined ? { signal } : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    });
  } catch (e) { throw Object.assign(new Error(fetchFailure(e)), { timeout: e?.name === 'TimeoutError' }); }
  const data = await res.json().catch((e) => {
    if (res.ok) throw Object.assign(new Error(fetchFailure(e)), { timeout: e?.name === 'TimeoutError' }); // a cut-off answer is not an empty one
    return {};
  });
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, install: data.install });
  return data;
}

// ---------- state ----------

const store = new Map(); // sessionId -> { snap, events, lastSeq, pending: events[] | null }
let sessionList = [];
export const knownWorkRuns = () => sessionList.map(({ id, title, agent }) => ({ id, title: oneLine(title, 160) || agentName(agent) }));
const drafts = new Map(); // sessionId -> unsent composer text, kept across view rebuilds
const MAX_EVENTS = 5000; // shortcut: oldest events drop off a very long session's view; a reload shows the server's copy
let view = null; // current rendered view: { id, child, apply(ev), reload() }
let source = null;

function connect() {
  if (source) return;
  source = new EventSource('/api/acp/events');
  let opened = false;
  source.addEventListener('open', () => {
    if (opened) { // reconnect: any cached session may have missed events
      store.clear();
      refreshList();
      if (view?.id || view?.lanes) render();
    }
    opened = true;
  });
  source.addEventListener('acp', (msg) => {
    let ev;
    try { ev = JSON.parse(msg.data); } catch { return; }
    if (ev.kind === 'permission' || ev.kind === 'state') refreshList();
    const entry = store.get(ev.session);
    if (!entry) return;
    if (entry.pending) { entry.pending.push(ev); return; }
    ingest(entry, ev);
  });
}

function ingest(entry, ev) {
  if (!(ev.seq > entry.lastSeq)) return;
  if (ev.kind === 'terminal') { // each terminal event carries the full output so far; keep only the latest, as the server does
    const prev = entry.events.findIndex((e) => e.kind === 'terminal' && e.terminalId === ev.terminalId);
    if (prev >= 0) entry.events.splice(prev, 1);
  }
  entry.events.push(ev);
  if (entry.events.length > MAX_EVENTS) entry.events.splice(0, entry.events.length - MAX_EVENTS);
  entry.lastSeq = ev.seq;
  const pane = view?.id === ev.session ? view : view?.lanes?.get(ev.session);
  pane?.apply?.(ev, true); // unset while the pane loads; it replays entry.events
}

// Returns the entry's load promise, so a second caller awaits the same fetch; a failed load leaves no entry behind.
function fromSnap(entry, snap) {
  entry.snap = snap;
  entry.events = [...(Array.isArray(snap.events) ? snap.events : [])].sort((p, q) => p.seq - q.seq).slice(-MAX_EVENTS);
  entry.lastSeq = entry.events.reduce((m, e) => Math.max(m, e.seq || 0), 0);
  const late = entry.pending || [];
  entry.pending = null;
  for (const ev of late) ingest(entry, ev);
  return entry;
}

// A snapshot already in hand (the one Stop's check returned) becomes the cached copy: no second request.
export function seedSession(id, snap) {
  const entry = fromSnap({ snap: null, events: [], lastSeq: 0, pending: [] }, snap);
  entry.ready = Promise.resolve(entry);
  store.set(id, entry);
}

export function loadSession(id) {
  const cached = store.get(id);
  if (cached) return cached.ready;
  const entry = { snap: null, events: [], lastSeq: 0, pending: [] };
  store.set(id, entry);
  entry.ready = api(`/api/acp/sessions/${encodeURIComponent(id)}`).then((snap) => fromSnap(entry, snap), (err) => {
    if (store.get(id) === entry) store.delete(id);
    throw err;
  });
  return entry.ready;
}

let listTimer = null;
let listProblem = null; // a failed refresh: the waiting count may be out of date, so say so instead of showing it
let listRequest = 0;
async function loadList() {
  const request = ++listRequest;
  const rows = await api('/api/acp/sessions');
  if (request === listRequest) sessionList = rows;
}

function refreshList() {
  clearTimeout(listTimer);
  listTimer = setTimeout(async () => {
    try { await loadList(); listProblem = null; } catch (e) { listProblem = e.message; }
    renderChips();
    if (view?.picker) view.renderSessions();
  }, 250);
}

// ---------- shared chrome ----------

function waitingChip() {
  const wrap = h('div', { class: 'acp-chip-wrap' });
  const btn = h('button', { type: 'button', class: 'acp-chip', 'aria-expanded': 'false', 'data-acp-chip': '' });
  const list = h('div', { class: 'acp-chip-list', hidden: true });
  btn.addEventListener('click', () => {
    const open = list.hidden;
    list.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  });
  wrap.append(btn, list);
  return wrap;
}

function renderChips() {
  const waiting = sessionList.filter((s) => s.openPermissions > 0);
  const total = waiting.reduce((n, s) => n + s.openPermissions, 0);
  for (const btn of root.querySelectorAll('[data-acp-chip]')) {
    btn.textContent = listProblem ? 'Waiting on you · ?' : `Waiting on you · ${total}`; // a stale count is worse than none
    btn.classList.toggle('hot', total > 0 || Boolean(listProblem));
    const list = btn.nextElementSibling;
    const problem = listProblem ? h('div', { class: 'acp-retry-row' },
      h('p', { class: 'acp-err', text: `Could not refresh this list: ${listProblem}` }),
      h('button', { type: 'button', class: 'ghost', text: 'Retry', onclick: () => refreshList() })) : null;
    list.replaceChildren(...[problem, waiting.length
      ? h('ul', null, waiting.map((s) => h('li', null,
        h('a', { href: `#/acp/${encodeURIComponent(s.id)}` }, `${s.title || agentName(s.agent)} — ${s.openPermissions} open`))))
      : listProblem ? null : h('p', { class: 'acp-dim', text: 'Nothing is waiting on you.' })].filter(Boolean)); // stale data proves nothing
  }
}

function crumbs(parts, hot) {
  return h('nav', { class: 'acp-crumbs', 'aria-label': 'Flow' },
    parts.map((p, i) => [i ? h('span', { class: 'arrow', 'aria-hidden': 'true', text: '→' }) : null,
      h('span', { class: `node${hot === i ? ' hot' : ''}`, text: p })]));
}

// ---------- picker ----------

function disposeView() {
  view?.dispose?.();
  for (const pane of view?.lanes?.values() || []) pane.dispose?.();
}

function runFilter(label, change) {
  const input = h('input', { type: 'search', 'data-work-run-filter': '', 'aria-label': label, placeholder: label });
  input.addEventListener('input', () => change(input.value.trim().toLowerCase()));
  return input;
}

const runDate = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});

async function renderPicker() {
  disposeView();
  const agentsBox = h('div', { class: 'acp-agents' }, h('p', { class: 'acp-dim', text: 'Loading agents…' }));
  const lanesBox = h('div', { class: 'acp-lanes' });
  const emptyLanes = h('p', { class: 'acp-dim', text: 'No active sessions.' });
  const lanesSection = h('section', { class: 'acp-lanes-section', hidden: true, 'aria-labelledby': 'acp-lanes-title' },
    h('h2', { id: 'acp-lanes-title', text: 'Live lanes' }), lanesBox, emptyLanes);
  const sessionsBox = h('div', { class: 'acp-sessions' });
  let rows = [];
  let paintedSessions;
  const emptyFilter = h('p', { class: 'acp-dim', text: 'No matching sessions.', hidden: true });
  function filterRows(query) {
    let visible = 0;
    for (const { el, search } of rows) {
      const hide = !search.includes(query);
      if (el.hidden !== hide) el.hidden = hide;
      if (!hide) visible++;
    }
    const hideEmpty = !rows.length || visible > 0;
    if (emptyFilter.hidden !== hideEmpty) emptyFilter.hidden = hideEmpty;
  }
  const filter = runFilter('Filter runs', filterRows);
  const err = h('p', { class: 'acp-err', role: 'alert' });
  root.replaceChildren(h('div', { class: 'acp' },
    h('header', { class: 'acp-flow' },
      crumbs(['Warren', 'Room', 'ACP agents'], 1),
      h('div', { class: 'acp-flow-row' },
        h('h1', { text: 'Start an ACP session' }),
        waitingChip()),
      h('p', { class: 'acp-dim', text: 'Sessions run on this Mac in separate scratch folders. Tool permissions apply to the local session. Hub approvals are separate.' })),
    h('div', { class: 'acp-scroll' },
      h('h2', { text: 'Agents' }), agentsBox, err,
      lanesSection,
      h('section', { class: 'work-run-list', 'aria-labelledby': 'acp-sessions-title' },
        h('h2', { id: 'acp-sessions-title', text: 'Sessions' }), filter, sessionsBox, emptyFilter))));

  const v = { picker: true, renderSessions() {
    if (view !== v) return;
    if (v.lanes) {
      const active = new Set(sessionList.filter((s) => s.state !== 'closed' && s.state !== 'error').map((s) => s.id));
      for (const [id, pane] of v.lanes) {
        if (active.has(id)) continue;
        pane.dispose?.();
        pane.container.remove();
        v.lanes.delete(id);
      }
      for (const id of active) {
        if (v.lanes.has(id)) continue;
        const container = h('article', { class: 'acp-lane' });
        lanesBox.append(container);
        renderSession(id, null, container);
      }
      emptyLanes.hidden = active.size > 0;
    }
    const signature = JSON.stringify([sessionList, v.listError]);
    if (signature === paintedSessions) return;
    paintedSessions = signature;
    const focused = document.activeElement?.dataset.workRunRow;
    rows = [...sessionList].reverse().map((s) => {
      const createdAt = Date.parse(s.createdAt);
      const link = h('a', { class: 'acp-work-card', 'data-work-run-row': s.id, href: `#/acp/${encodeURIComponent(s.id)}` },
          h('b', { text: s.title || agentName(s.agent) }),
          h('span', { class: `acp-pill st-${s.state}`, text: s.state }),
          s.openPermissions ? h('span', { class: 'acp-pill hot', text: `${s.openPermissions} waiting on you` }) : null,
          h('small', { class: 'acp-dim', text: Number.isFinite(createdAt) ? runDate.format(createdAt) : '' }));
      return { link, el: h('li', null, link), search: [s.id, s.title, agentName(s.agent), s.state].join(' ').toLowerCase() };
    });
    sessionsBox.replaceChildren(rows.length
      ? h('ul', { class: 'acp-session-list' }, rows.map(({ el }) => el))
      : v.listError ? h('div', { class: 'acp-retry-row' }, // an error is not "no sessions"
        h('p', { class: 'acp-err', role: 'alert', text: `Could not load sessions: ${v.listError}` }),
        h('button', { type: 'button', class: 'ghost', text: 'Retry', onclick: () => renderPicker() }))
        : h('p', { class: 'acp-dim', text: 'No sessions yet.' }));
    filterRows(filter.value.trim().toLowerCase());
    if (focused != null) (rows.find(({ el, link }) => !el.hidden && link.dataset.workRunRow === focused)?.link || filter).focus({ preventScroll: true });
  } };
  view = v;
  renderChips();
  if (sessionList.length) v.renderSessions();

  const sessions = loadList().then(() => {
    if (view === v) listProblem = null;
  }, (e) => {
    if (view === v) v.listError = listProblem = e.message;
  }).then(() => {
    if (view !== v) return;
    v.renderSessions();
    renderChips();
  });
  try {
    const [agents, features] = await Promise.all([
      api('/api/acp/agents'), api('/api/acp/features').catch((e) => ({ error: e.message })),
    ]);
    if (view !== v) return;
    if (features.error) { // not knowing is not "off": say so where the lanes would be
      lanesSection.hidden = false;
      emptyLanes.hidden = true;
      lanesBox.replaceChildren(h('div', { class: 'acp-retry-row' },
        h('p', { class: 'acp-err', role: 'alert', text: `Could not check whether Live lanes are on: ${features.error}` }),
        h('button', { type: 'button', class: 'ghost', text: 'Retry', onclick: () => renderPicker() })));
    }
    if (features.lanes === true) {
      v.lanes = new Map();
      lanesSection.hidden = false;
      v.renderSessions();
    }
    if (!agents.length) agentsBox.replaceChildren(h('p', { class: 'acp-dim', text: 'No ACP agents are set up. The list lives in config/acp-agents.yaml.' }));
    else agentsBox.replaceChildren(...agents.map((agent) => {
      const card = h('article', { class: `acp-agent${agent.installed ? '' : ' missing'}` },
        h('header', null, h('b', { text: agent.name }),
          h('span', { class: 'acp-pill', text: agent.installed ? 'Installed' : 'Not installed' })),
        agent.note ? h('p', { class: 'acp-dim', text: agent.note }) : null,
        h('code', { class: 'acp-cmd', text: (agent.command || []).join(' ') }));
      if (agent.installed) {
        const go = h('button', { type: 'button', class: 'go', text: `Start ${agent.name}` });
        go.addEventListener('click', async () => {
          go.disabled = true; err.textContent = '';
          try {
            const snap = await mainApi('/api/acp/sessions', { agent: agent.id });
            if (v.lanes) {
              go.disabled = false;
              refreshList();
            } else {
              location.hash = `#/acp/${encodeURIComponent(snap.id)}`;
            }
          } catch (e) {
            err.textContent = e.install ? `${e.message} — install: ${e.install}` : e.message;
            go.disabled = false;
          }
        });
        card.append(go);
      } else {
        card.append(h('p', { class: 'acp-install' }, 'Install: ', h('code', { text: agent.install || '(no install line)' })));
      }
      return card;
    }));
  } catch (e) {
    agentsBox.replaceChildren(h('div', { class: 'acp-retry-row' },
      h('p', { class: 'acp-err', role: 'alert', text: `Could not load agents: ${e.message}` }),
      h('button', { type: 'button', class: 'ghost', text: 'Retry', onclick: () => renderPicker() })));
  }
  await sessions;
}

// ---------- content renderers ----------

function diffBlock(item, work) {
  const lines = lineDiff(item.oldText, item.newText);
  const added = lines.filter((l) => l.t === '+').length;
  const removed = lines.filter((l) => l.t === '-').length;
  const isNew = item.oldText == null;
  const body = h('div', { class: 'acp-diff-body', role: 'region', 'aria-label': `Diff of ${item.path}` });
  // Keep 3 lines of context around changes; fold the rest.
  const keep = lines.map(() => false);
  lines.forEach((l, i) => { if (l.t !== ' ') for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) keep[k] = true; });
  for (let i = 0, rows = 0; i < lines.length; rows++) {
    if (rows >= 400) { // a 20k-line write would freeze the tab
      body.append(h('div', { class: 'ln fold', text: `⋯ ${lines.length - i} more lines` }));
      break;
    }
    if (keep[i] || isNew) {
      const l = lines[i++];
      body.append(h('div', { class: `ln ${l.t === '+' ? 'd-ins' : l.t === '-' ? 'd-del' : 'ctx'}` },
        h('span', { class: 'mk', 'aria-hidden': 'true', text: l.t }), h('span', { text: l.s || ' ' })));
    } else {
      let j = i; while (j < lines.length && !keep[j]) j++;
      body.append(h('div', { class: 'ln fold', text: `⋯ ${j - i} unchanged line${j - i === 1 ? '' : 's'}` }));
      i = j;
    }
  }
  return h('div', { class: 'acp-diff' },
    h('header', null, h('code', { class: 'acp-exact', text: exactText(item.path) || '(unknown path)' }),
      isNew ? h('span', { class: 'acp-pill', text: 'new file' }) : null,
      h('span', { class: 'acp-counts' }, h('span', { class: 'plus', text: `+${added}` }), ' ', h('span', { class: 'minus', text: `−${removed}` })),
      work.copyButton('Copy block', 'block', () => lines.map(({ t, s }) => t + s).join('\n'))),
    body);
}

function contentItems(items, { terms, work }, prior = new Map()) {
  return (Array.isArray(items) ? items : []).map((item) => { // a hostile agent may send any shape
    if (item?.type === 'diff') return diffBlock(item, work);
    if (item?.type === 'terminal' && typeof item.terminalId === 'string') {
      return prior.get(item.terminalId)?.shift() || work.add(item.terminalId, terms.get(item.terminalId));
    }
    if (item?.type === 'content') {
      const c = item.content || {};
      if (c.type === 'text') return h('div', { class: 'acp-text', text: c.text || '' });
      return h('div', { class: 'acp-dim', text: `[${c.type || 'content'}${c.uri ? ` ${c.uri}` : ''}]` });
    }
    return h('div', { class: 'acp-dim', text: `[${item?.type || 'unknown'} content]` });
  });
}

// ---------- session stream ----------

// One stream renderer; the session view uses it for the main stream, the child view for one sub-agent.
function makeStream(box, ctx) {
  let reply = null; let thought = null;
  const tools = new Map(); // toolCallId -> { model, el }
  const cards = new Map(); // cardId -> el
  let query = '';

  const breakRun = () => { reply = null; thought = null; };

  // One line in the summary; detail (diffs, output, paths) folds open. The body is repainted only when `content` changes.
  function paintTool(entry, withBody) {
    const m = entry.model;
    const line = toolLine(m);
    const kids = ctx.children.get(m.toolCallId)?.length || 0;
    const command = line.kind === 'execute' && typeof m.rawInput?.command === 'string' ? exactText(m.rawInput.command) : '';
    const wasHidden = entry.el.hidden;
    entry.search = [line.verb, line.text, line.word, oneLine(m.rawInput?.command, 160), oneLine(m.rawInput?.path ?? m.rawInput?.file_path, 160)]
      .join(' ').toLowerCase();
    entry.el.hidden = !entry.search.includes(query);
    entry.el.dataset.status = line.status;
    fill(entry.head, [
      h('span', { class: 'acp-tool-icon', 'aria-hidden': 'true', text: line.icon }),
      h('span', { class: 'acp-tool-verb', text: line.verb }),
      h('span', { class: 'acp-tool-text', text: line.text }),
      h('span', { class: `acp-tool-word tool-${line.status}`, text: line.word })]);
    if (withBody) {
      const paths = (Array.isArray(m.locations) ? m.locations : []).map((l) => exactText(l?.path)).filter(Boolean);
      const prior = new Map();
      for (const child of entry.body.children) {
        const id = child.dataset.terminalId;
        if (id == null) continue;
        if (!prior.has(id)) prior.set(id, []);
        prior.get(id).push(child);
      }
      const children = [line.full !== line.text ? h('p', { class: 'acp-tool-full' }, h('code', { text: line.full })) : null,
        command && h('div', { 'data-work-command': '' }, command !== line.full ? h('code', { class: 'acp-exact', text: command }) : null,
          ctx.work.copyButton('Copy command', 'command', () => command)),
        ...contentItems(m.content, ctx, prior),
        paths.length ? h('ul', { class: 'acp-tool-paths' }, paths.map((p) => h('li', null, h('code', { text: p })))) : null].filter(Boolean);
      const keep = new Set(children);
      for (const old of [...entry.body.children]) if (!keep.has(old)) { ctx.work.drop(old); old.remove(); }
      let cursor = entry.body.firstElementChild;
      for (const child of children) {
        if (child === cursor) cursor = cursor.nextElementSibling;
        else entry.body.insertBefore(child, cursor);
      }
      const bare = !entry.body.childElementCount;
      entry.details.classList.toggle('bare', bare);
      if (bare) entry.head.setAttribute('tabindex', '-1'); else entry.head.removeAttribute('tabindex');
    }
    fill(entry.link, [kids ? h('div', { class: 'acp-sub' },
      h('span', { class: 'acp-sub-label', text: `Sub-agent · ${kids} update${kids === 1 ? '' : 's'}` }),
      h('a', { class: 'acp-child-link', href: `#/acp/${encodeURIComponent(ctx.id)}/child/${encodeURIComponent(m.toolCallId)}`,
        text: 'Open its stream →' })) : null]);
    if (withBody || wasHidden !== entry.el.hidden) ctx.work.find.refresh();
  }

  function card(c, live) {
    let el = cards.get(c.id);
    const fresh = !el;
    if (!el) {
      const heading = `acp-perm-${ctx.id}-${c.id}`.replace(/[^\w-]/g, '_');
      el = h('article', { class: 'decision acp-perm', tabindex: '-1', 'aria-labelledby': heading });
      el.dataset.heading = heading;
      // Escape leaves the card without answering it: focus goes back where it was.
      el.addEventListener('keydown', (e) => {
        if (e.code !== 'Escape' || e.defaultPrevented || e.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        const back = el.returnFocus?.isConnected && el.returnFocus !== document.body ? el.returnFocus : el.closest('.acp')?.querySelector('.acp-composer textarea');
        back?.focus();
      });
      cards.set(c.id, el);
      box.append(el);
      breakRun();
    }
    const err = h('p', { class: 'acp-err', role: 'alert' });
    const tc = c.toolCall || {};
    const pv = permissionView(c, ctx.agent);
    let footer;
    if (c.status === 'open') {
      footer = h('div', { class: 'choices' }, pv.buttons.map((o, i) => {
        // The agent's complete wording sits in its own wrapped block that scrolls when long, never cut: it is the scope.
        const scopeId = `${el.dataset.heading}-choice-${i}`;
        const b = h('button', { type: 'button', class: o.tone === 'deny' ? 'ghost deny' : 'go', 'aria-describedby': o.detail ? scopeId : null },
          h('span', { text: o.label }));
        b.addEventListener('click', async () => {
          for (const x of el.querySelectorAll('button')) x.disabled = true;
          try {
            await api(`/api/acp/sessions/${encodeURIComponent(ctx.id)}/permissions/${encodeURIComponent(c.id)}`, { optionId: o.optionId });
          } catch (e) {
            // 409: the card is no longer open (answered, timed out, or our cache is stale), so refetch the truth.
            if (e.status === 409) { ctx.reload(); return; }
            err.textContent = e.status ? e.message // the room answered: it did not take the choice
              : `${e.message}; this choice may or may not have gone through. If this card is still open, choose again.`;
            for (const x of el.querySelectorAll('button')) x.disabled = false;
          }
        });
        return o.detail ? h('div', { class: 'acp-choice' }, b,
          h('div', { class: 'acp-choice-scope acp-exact', id: scopeId, tabindex: '0', role: 'region', 'aria-label': `Full wording for ${o.label}`, text: o.detail })) : b;
      }));
    } else {
      footer = [h('p', { class: `acp-outcome ${c.status}`, text: pv.outcome }),
        pv.chosenDetail ? h('div', { class: 'acp-choice-scope acp-exact', tabindex: '0', role: 'region', 'aria-label': 'What you chose, in the agent\'s words', text: pv.chosenDetail }) : null];
    }
    el.classList.toggle('closed', c.status !== 'open');
    const wasFocused = el.contains(document.activeElement);
    ctx.work.drop(el);
    fill(el, [
      h('p', { class: 'kicker', text: c.status === 'open' ? 'Waiting for your permission' : 'Permission request' }),
      h('h3', { id: el.dataset.heading, text: `${pv.question}:` }),
      h('p', { class: 'acp-perm-target' }, h('code', { tabindex: '0', text: pv.target })),
      pv.paths.length ? h('ul', { class: 'acp-tool-paths acp-perm-paths', 'aria-label': 'Files' }, pv.paths.map((p) => h('li', null, h('code', { tabindex: '0', text: p })))) : null,
      ...contentItems(tc.content, ctx),
      footer,
      c.status === 'open' && c.deadline ? h('p', { class: 'acp-deadline', 'data-deadline': c.deadline, 'aria-live': 'off' }) : null,
      c.banner ? h('p', { class: 'acp-banner', role: 'note', text: c.banner }) : null,
      err]);
    // Focus goes to the card itself, never to a button: a stray Enter while typing must never answer a permission.
    if (fresh && shouldFocusAsk({ open: c.status === 'open', live, lanes: Boolean(ctx.lanes) })) {
      el.returnFocus = document.activeElement;
      el.focus({ preventScroll: false });
    } else if (wasFocused && c.status !== 'open') el.focus({ preventScroll: true });
    tick();
  }

  function update(u) {
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        if (u.content?.type !== 'text') return;
        thought = null;
        if (!reply) {
          reply = document.createTextNode('');
          box.append(h('div', { class: 'acp-msg agent' }, h('span', { class: 'who', text: ctx.agent }), h('p', null, reply)));
        }
        reply.data += u.content.text;
        return;
      }
      case 'agent_thought_chunk': {
        if (u.content?.type !== 'text') return;
        if (!thought) {
          thought = document.createTextNode('');
          box.append(h('details', { class: 'acp-thought' }, h('summary', { text: 'Thinking' }), h('p', null, thought)));
        }
        thought.data += u.content.text;
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        let entry = tools.get(u.toolCallId);
        const isNew = !entry;
        if (isNew) {
          const head = h('summary', { class: 'acp-tool-line' }); const body = h('div', { class: 'acp-tool-body' }); const link = h('div', { class: 'acp-tool-link' });
          const details = h('details', null, head, body);
          entry = { model: { toolCallId: u.toolCallId }, head, body, link, details,
            el: h('article', { class: 'acp-tool acp-work-card', 'data-work-tool': '', tabindex: '-1' }, details, link) };
          tools.set(u.toolCallId, entry);
          box.append(entry.el);
          breakRun();
        }
        for (const [k, v] of Object.entries(u)) if (k !== 'sessionUpdate' && k !== '_meta' && v !== undefined) entry.model[k] = v;
        paintTool(entry, isNew || u.content !== undefined || u.locations !== undefined || u.title !== undefined || u.rawInput !== undefined || u.kind !== undefined);
        return;
      }
      case 'plan':
        ctx.plan(Array.isArray(u.entries) ? u.entries : []);
        return;
      case 'subagent_update': {
        if (!u.sessionId) return;
        breakRun();
        box.append(h('div', { class: 'acp-sub' }, h('span', { class: 'acp-sub-label', text: 'Sub-agent' }),
          h('a', { class: 'acp-child-link', href: `#/acp/${encodeURIComponent(ctx.id)}/child/${encodeURIComponent(u.sessionId)}`,
            text: `${oneLine(u.title) || oneLine(u.sessionId)}${u.status ? ` · ${oneLine(u.status, 40)}` : ''} →` })));
        return;
      }
      default:
        // available_commands_update, current_mode_update, user_message_chunk (the `user` event already shows Warren's text)
    }
  }

  return {
    update,
    card,
    filter(value) {
      query = value;
      for (const entry of tools.values()) {
        const hide = !entry.search.includes(query);
        if (entry.el.hidden !== hide) entry.el.hidden = hide;
      }
      ctx.work.find.refresh();
    },
    user(text) {
      breakRun();
      box.append(h('div', { class: 'acp-msg you' }, h('span', { class: 'who', text: 'Warren' }), h('p', { text })));
    },
    line(text, cls = '') {
      breakRun();
      const last = box.lastElementChild; // a cancelled state and a cancelled stopReason can both arrive
      if (last?.classList.contains('acp-line') && last.textContent === text) return;
      box.append(h('p', { class: `acp-line ${cls}`, text }));
    },
    endTurn: breakRun,
    childAdded(toolCallId) { const entry = tools.get(toolCallId); if (entry) paintTool(entry, false); },
  };
}

async function renderSession(id, childKey, container = root) {
  const hadWorkFocus = root.contains(document.activeElement);
  const lanes = container === root ? null : view.lanes;
  const current = () => lanes ? view?.lanes === lanes && lanes.get(id) === v : view === v;
  const sessionUrl = `#/acp/${encodeURIComponent(id)}`;
  const v = { id, container };
  if (lanes) { lanes.get(id)?.dispose?.(); lanes.set(id, v); }
  else { disposeView(); view = v; }
  container.replaceChildren(h('div', { class: 'acp', 'aria-busy': 'true' }, h('p', { class: 'acp-dim acp-pad', role: 'status', text: 'Loading session…' })));
  let entry;
  try {
    entry = await loadSession(id);
  } catch (e) {
    if (current()) container.replaceChildren(h('div', { class: 'acp acp-pad acp-failed-load' },
      h('p', { class: 'acp-err', role: 'alert', text: `Could not load session: ${e.message}` }),
      h('div', { class: 'acp-retry-row' },
        h('button', { type: 'button', class: 'ghost', text: 'Retry', onclick: () => renderSession(id, childKey, container) }),
        h('a', { href: lanes ? sessionUrl : '#/acp', text: lanes ? 'Open full session' : '← ACP agents' }))));
    return;
  }
  if (!current()) return;
  const snap = entry.snap;
  const name = agentName(snap.agent);
  const ctx = { id, agent: name, lanes: Boolean(lanes), terms: new Map(), children: new Map(), plan: paintPlan, reload(snapshot) {
    if (!current()) return;
    if (snapshot && typeof snapshot === 'object') seedSession(id, snapshot); else store.delete(id);
    renderSession(id, childKey, container);
  } };
  const run = newRun(snap.state); // replaying the events below rebuilds it from the stream
  let mode = snap.mode || null;
  const state = () => run.state || snap.state;

  const crumbBox = h('div');
  const planBox = h('section', { class: 'acp-plan', 'aria-label': 'Plan', hidden: true });
  const stream = h('div', { class: `acp-stream${childKey ? ' acp-nested' : ''}` });
  const parentLine = childKey ? toolLine(entry.events.find((e) => e.kind === 'update' && e.update?.toolCallId === childKey && e.update.title)?.update
    || { title: childKey }).text : null;
  const scroller = h('div', { class: 'acp-scroll' }, planBox,
    childKey ? h('p', { class: 'acp-nest-label' }, h('span', { class: 'acp-sub-label', text: 'Sub-agent' }), ` inside ${name}'s run · `,
      h('span', { class: 'acp-nest-task', text: parentLine })) : null,
    stream,
    childKey ? null : h('p', { class: 'acp-empty', text: `Nothing here yet. Send ${name} a message below to start a run.` }));
  const text = h('textarea', { 'aria-label': `Message ${name}`, placeholder: `Message ${name}…` });
  const send = h('button', { type: 'submit', class: 'go', text: 'Send' });
  const close = h('button', { type: 'button', class: 'ghost', text: 'Close session' });
  const err = h('p', { class: 'acp-err', role: 'alert' });
  const composer = h('form', { class: 'acp-composer' }, text, h('div', { class: 'acp-actions' }, send, close));

  // Run header: icon + word, elapsed time, who, and the Stop control with its own confirm step.
  const uid = `acp-${id}-${childKey || 'main'}`.replace(/[^\w-]/g, '_');
  const runIcon = h('span', { class: 'acp-run-icon', 'aria-hidden': 'true' });
  const runWord = h('b', { class: 'acp-run-word' });
  const runTime = h('span', { class: 'acp-run-time' });
  const runWho = h('span', { class: 'acp-run-who' });
  const runReason = h('p', { class: 'acp-run-reason', hidden: true });
  const stopBtn = h('button', { type: 'button', class: 'acp-stop', 'aria-expanded': 'false', 'aria-controls': `${uid}-stop`, text: 'Stop' });
  const stopYes = h('button', { type: 'button', class: 'acp-stop-yes', text: 'Stop the run' });
  const stopNo = h('button', { type: 'button', class: 'ghost', text: 'Keep running' });
  const stopBox = h('div', { class: 'acp-stop-confirm', id: `${uid}-stop`, role: 'group', 'aria-labelledby': `${uid}-stopq`, hidden: true },
    h('p', { id: `${uid}-stopq`, text: `Stop this run? ${name} ends its current turn now, and any open permission request is denied. The session stays open, so you can send another message after.` }),
    h('div', { class: 'acp-stop-choices' }, stopYes, stopNo));
  const runBar = h('div', { class: 'acp-run', role: 'group', 'aria-label': 'Run', tabindex: '-1' },
    h('span', { class: 'acp-run-state' }, runIcon, runWord), runTime, runWho, stopBtn);
  const stopErr = h('p', { class: 'acp-err', role: 'alert' });
  const liveEl = h('p', { class: 'acp-sr', role: 'status' });
  const announce = announcer(liveEl);
  const workLive = h('p', { class: 'acp-sr', role: 'status' });
  const sayWork = announcer(workLive);
  let pinnedAsk = null;
  const work = createTerminalTools(h, { scroller, stream, onJump: () => { pinnedAsk = null; }, say: sayWork });
  ctx.work = v.work = work;
  const filter = runFilter('Filter tools', (value) => main.filter(value));
  const hideStop = (refocus) => {
    stopBox.hidden = true;
    stopBtn.setAttribute('aria-expanded', 'false');
    if (refocus && !stopBtn.hidden) stopBtn.focus();
  };
  stopBtn.addEventListener('click', () => {
    if (run.stopping) return; // aria-disabled, not disabled, so focus stays on it while it says Stopping…
    stopBox.hidden = false;
    stopBtn.setAttribute('aria-expanded', 'true');
    stopYes.focus();
  });
  stopNo.addEventListener('click', () => hideStop(true));
  stopBox.addEventListener('keydown', (e) => {
    if (e.code !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    hideStop(true);
  });
  // The child view cannot answer requests (they render in the main stream), so it points there.
  const askLink = childKey ? h('a', { class: 'acp-ask-link', href: sessionUrl, hidden: true }) : null;
  stopYes.addEventListener('click', async () => {
    hideStop(false);
    run.stopping = true; stopErr.textContent = '';
    chrome();
    stopBtn.focus();
    // The cancel's 200 only says it went out; the run's end comes on the stream. awaitStop bounds the wait.
    const base = `/api/acp/sessions/${encodeURIComponent(id)}`;
    const result = await awaitStop({
      agent: name,
      cancel: () => api(`${base}/cancel`, {}),
      lookup: () => api(base, undefined, AbortSignal.timeout(STOP_LOOKUP_MS)),
    });
    if (!run.stopping || !current()) return;
    if (result.kind === 'settled') { ctx.reload(result.snap); return; } // the stream missed the end: paint the copy we hold
    run.stopping = false;
    stopErr.textContent = result.message;
    chrome();
  });

  composer.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = text.value.trim();
    if (!body || send.disabled) return;
    send.disabled = true; err.textContent = '';
    try { await mainApi(`/api/acp/sessions/${encodeURIComponent(id)}/prompt`, { text: body }); text.value = ''; drafts.delete(id); }
    catch (x) { err.textContent = x.message; }
    chrome();
  });
  text.value = drafts.get(id) || '';
  text.addEventListener('input', () => drafts.set(id, text.value));
  text.addEventListener('keydown', (e) => {
    if ((e.code !== 'Enter' && e.code !== 'NumpadEnter') || e.shiftKey
        || !canDispatchShortcut(e, { allowTyping: true, allowModifiers: true })) return;
    e.preventDefault();
    composer.requestSubmit();
  });
  close.addEventListener('click', () => api(`/api/acp/sessions/${encodeURIComponent(id)}/close`, {}).catch((e) => { err.textContent = e.message; }));

  const childTitle = childKey ? `sub-agent ${childKey}` : null;
  container.replaceChildren(h('div', { class: 'acp', 'data-work-run': id },
    h('header', { class: 'acp-flow' },
      lanes ? null : crumbBox,
      h('div', { class: 'acp-flow-row' },
        lanes ? h('h3', { text: name }) : h('h1', { text: childKey ? `Sub-agent stream · ${name}` : oneLine(snap.title, 160) || `${name} session` }),
        lanes ? null : waitingChip()),
      runBar,
      stopBox, runReason, stopErr, askLink, liveEl, workLive,
      lanes ? null : h('p', { class: 'acp-dim acp-cwd' }, 'Scratch folder: ', h('code', { text: snap.cwd || '(not set yet)', title: snap.cwd || '' })),
      lanes ? h('a', { class: 'acp-back', href: sessionUrl, text: 'Open full session' })
        : childKey ? h('a', { class: 'acp-back', href: sessionUrl, text: '← Back to the session' })
          : h('a', { class: 'acp-back', href: '#/acp', text: '← ACP agents' })),
    h('div', { 'data-work-controls': '' }, work.toolbar, filter, work.find.panel),
    scroller,
    childKey ? null : h('div', { class: 'acp-foot' }, err, composer)));

  function paintPlan(all) {
    const entries = all.filter((p) => p && typeof p === 'object');
    planBox.hidden = !entries.length;
    planBox.replaceChildren(h('h2', { text: 'Plan' }), h('ol', null, entries.map((p) => h('li', { class: `plan-${p.status}` },
      h('span', { class: `acp-pill tool-${p.status}`, text: String(p.status || 'pending').replace('_', ' ') }),
      h('span', { class: 'plan-text', text: p.content || '' }),
      p.priority ? h('span', { class: `acp-prio prio-${p.priority}`, text: p.priority }) : null))));
  }

  let painted = '';
  function chrome() {
    const s = state();
    const rv = runView(run);
    const working = s === 'working' || s === 'starting';
    const waitingYou = run.open.size > 0;
    const ended = s === 'closed' || s === 'error';
    const hot = waitingYou ? 0 : working ? 2 : ended ? null : 0;
    // Repaint the header only when something changed; the live region hears each state once, throttled.
    const key = `${hot}|${rv.key}|${rv.reason}|${run.open.size}|${mode}`;
    if (key !== painted) {
      painted = key;
      const parts = ['Warren', 'Room', `${name} (ACP, new session)`];
      if (childTitle) parts.push(childTitle);
      if (!lanes) crumbBox.replaceChildren(crumbs(parts, hot));
      runIcon.textContent = rv.icon;
      runWord.textContent = rv.key === 'permission' && run.open.size > 1 ? `${rv.word} (${run.open.size} requests)` : rv.word;
      runWho.textContent = [name, snap.model ? `model ${oneLine(snap.model, 60)}` : 'model not reported', mode ? `mode ${oneLine(mode, 40)}` : null].filter(Boolean).join(' · ');
      runReason.textContent = rv.reason || '';
      runReason.hidden = !rv.reason;
      runBar.dataset.run = rv.key;
      runTime.dataset.since = rv.since ?? '';
      runTime.dataset.until = rv.until ?? '';
      paintElapsed(runTime);
      announce(`${name}: ${runWord.textContent}${rv.reason ? `. ${rv.reason}` : ''}`);
    }
    // This session's own count is known here; the debounced list fetch only matters for other sessions.
    let row = sessionList.find((r) => r.id === id);
    if (!row) sessionList.push(row = { id, agent: snap.agent, title: snap.title, createdAt: snap.createdAt });
    row.state = s;
    if (row.openPermissions !== run.open.size) { row.openPermissions = run.open.size; renderChips(); }
    send.disabled = working || ended;
    text.disabled = ended;
    text.placeholder = ended ? 'This session has ended; it takes no more messages.' : `Message ${name}…`;
    const hadFocus = document.activeElement === stopBtn || stopBox.contains(document.activeElement);
    stopBtn.hidden = s !== 'working';
    if (stopBtn.hidden) {
      hideStop(false);
      stopErr.textContent = '';
      if (hadFocus) (text.isConnected && !text.disabled ? text : runBar).focus();
    }
    stopBtn.setAttribute('aria-disabled', String(run.stopping));
    stopBtn.textContent = run.stopping ? 'Stopping…' : 'Stop';
    close.hidden = s === 'closed';
    if (askLink) {
      const note = childAskNote(run.open.size);
      askLink.hidden = !note;
      if (note && askLink.textContent !== note) askLink.textContent = note;
    }
  }

  const main = makeStream(stream, ctx);
  v.apply = (ev, live) => {
    runStep(run, ev);
    if (ev.kind === 'state') {
      if (ev.mode !== undefined) mode = ev.mode;
      const s = ev.state;
      if (s === 'cancelled' || ev.stopReason === 'cancelled') main.line('Stopped', 'cancelled');
      else if (s === 'error') main.line(`Failed: ${oneLine(ev.error, 300) || 'the agent stopped'}`, 'error');
      else if (s === 'closed') main.line('Session closed', 'cancelled');
      if (ev.warning) main.line(`Warning: ${ev.warning}`, 'error');
      if (s !== 'working') main.endTurn();
    } else if (ev.kind === 'user') {
      if (!childKey) main.user(ev.text || '');
    } else if (ev.kind === 'terminal') {
      ctx.terms.set(ev.terminalId, ev);
      work.update(ev, live);
    } else if (ev.kind === 'permission' && ev.card) {
      if (!childKey) main.card(ev.card, live);
    } else if (ev.kind === 'update' && ev.update) {
      const u = ev.update;
      const parent = parentOf(u) || (u.sessionUpdate === 'subagent_update' && childKey === u.sessionId ? u.sessionId : null);
      if (parent) {
        if (!ctx.children.has(parent)) ctx.children.set(parent, []);
        ctx.children.get(parent).push(u);
        if (childKey === parent) {
          if (u.sessionUpdate === 'subagent_update') main.line(u.content?.text || u.title || u.status || 'sub-agent update');
          else main.update(u);
        } else if (!childKey) main.childAdded(parent);
      } else if (!childKey) {
        main.update(u);
      }
    }
    if (live) {
      if (ev.kind !== 'terminal') {
        chrome();
        if (ev.kind === 'permission') work.find.refresh();
      }
      if (pinnedAsk?.classList.contains('closed')) pinnedAsk = null;
      if (work.following() && !pinnedAsk) work.tail(scroller);
    }
  };
  for (const ev of entry.events) v.apply(ev, false);
  if (childKey && !ctx.children.get(childKey)?.length) main.line('No sub-agent updates yet.');
  chrome();
  announce.prime();
  // Layout settles after this (header, phone rail), so keep the stream anchored, on the open request if there is
  // one, else the end, until someone scrolls it by hand.
  const openAsk = stream.querySelector('.acp-perm:not(.closed)');
  pinnedAsk = openAsk;
  const anchor = () => {
    if (!work.following()) return;
    if (pinnedAsk) work.setTop(scroller, scroller.scrollTop + pinnedAsk.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8);
    else work.tail(scroller);
  };
  const resize = new ResizeObserver(() => { if (container.isConnected) anchor(); });
  resize.observe(scroller);
  v.dispose = () => { resize.disconnect(); work.dispose(); sayWork.prime(); };
  work.tailBlocks();
  anchor();
  // Arriving at a session that is waiting on you puts you on the request (lanes share a page, so not there).
  if (openAsk && shouldFocusAsk({ open: true, live: false, lanes: Boolean(lanes), arrived: true })) {
    // The room's own boot can hide and re-show this view after we render, which silently drops focus to <body>.
    // Try again briefly, and only while nothing else holds focus.
    const settle = () => {
      const free = !document.activeElement || document.activeElement === document.body;
      if (free && openAsk.isConnected && !openAsk.classList.contains('closed')) openAsk.focus({ preventScroll: true });
    };
    settle();
    setTimeout(settle, 250);
    setTimeout(settle, 1000);
  } else if (!lanes && hadWorkFocus && document.activeElement === document.body) {
    runBar.focus({ preventScroll: true });
  }
  renderChips();
  if (!lanes) refreshList();
}

// A polite live region that speaks at most once per `gap` ms, always with the latest text.
function announcer(el, gap = 1500) {
  let said = ''; let want = ''; let timer = null; let last = 0;
  const flush = () => {
    timer = null;
    if (want === said || !el.isConnected) return;
    el.textContent = said = want;
    last = Date.now();
  };
  const say = (text) => {
    want = text;
    if (!timer) timer = setTimeout(flush, Math.max(0, last + gap - Date.now()));
  };
  say.prime = () => { clearTimeout(timer); timer = null; said = want; }; // the opening state is on screen, not news
  return say;
}

function paintElapsed(el) {
  const since = Number(el.dataset.since);
  const until = Number(el.dataset.until);
  if (!el.dataset.since || !Number.isFinite(since)) { el.textContent = ''; return; }
  el.textContent = el.dataset.until && Number.isFinite(until) ? `took ${elapsed(until - since)}` : elapsed(Date.now() - since);
}

// ---------- countdown + routing ----------

function tick() {
  for (const el of root.querySelectorAll('[data-deadline]')) {
    const left = Math.max(0, Math.round((Date.parse(el.dataset.deadline) - Date.now()) / 1000));
    el.textContent = left ? `No answer in ${elapsed(left * 1000)} means deny.` : 'Deadline passed — denying…';
  }
  for (const el of root.querySelectorAll('.acp-run-time[data-since]')) if (!el.dataset.until) paintElapsed(el);
}
function render() {
  const hash = location.hash;
  if (!hash.startsWith('#/acp')) { disposeView(); view = null; return; }
  connect();
  const m = hash.match(/^#\/acp\/([^/]+)(?:\/child\/([^/]+))?\/?$/);
  if (!m) return void renderPicker();
  renderSession(decodeURIComponent(m[1]), m[2] ? decodeURIComponent(m[2]) : null);
}

if (root) {
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.code !== 'KeyF'
      || !canDispatchShortcut(event, { allowModifiers: true, blockedByDialog: workOverlayOpen(document) })
      || root.hidden) return;
    const target = event.composedPath()[0];
    if (target !== document.body && target !== document.getElementById('main') && !root.contains(target)) return;
    const key = target.closest?.('[data-work-run]')?.dataset.workRun;
    const work = view?.work || view?.lanes?.get(key)?.work;
    if (!work) return;
    event.preventDefault();
    work.find.open();
  });
  document.addEventListener('selectionchange', () => {
    view?.work?.selectionChanged();
    for (const pane of view?.lanes?.values() || []) pane.work?.selectionChanged();
  });
  window.addEventListener('hashchange', render);
  setInterval(tick, 1000);
  render();
}
