// Side by side page (/side-by-side). One task goes to several seats at once; each answer streams
// into its own column with its time and status; Warren picks the best one. A pick is a local
// record only: it sends, approves and spends nothing (SPEC.md §8). The render functions are
// exported and DOM-only (no listeners), so tests can run them on a fake document.
import {
  applyEvent, compareAnswers, emptyRun, formatMs, MAX_SEATS, MIN_SEATS, parseSse, seatForKey, terms,
} from './side-by-side-core.js';

const STATUS_TEXT = {
  waiting: 'Waiting',
  running: 'Answering…',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// Splits an answer into text and <mark> nodes: words every answer uses get class "agree", words
// only this answer uses get class "own". Plain nodes only, never innerHTML.
export function highlight(text, shared = [], own = []) {
  const agree = new Set(shared);
  const mine = new Set(own);
  const nodes = [];
  let plain = '';
  for (const part of String(text ?? '').split(/([A-Za-z][A-Za-z0-9_'-]{2,})/)) {
    const term = /^[A-Za-z]/.test(part) ? terms(part)[0] : undefined;
    const kind = term && agree.has(term) ? 'agree' : term && mine.has(term) ? 'own' : null;
    if (!kind) {
      plain += part;
      continue;
    }
    if (plain) nodes.push(plain);
    plain = '';
    const mark = el('mark', `sbs-${kind}`, part);
    mark.setAttribute('title', kind === 'agree' ? 'Every answer says this' : 'Only this answer says this');
    nodes.push(mark);
  }
  if (plain) nodes.push(plain);
  return nodes;
}

function elapsed(column, now) {
  if (column.ms !== null && column.ms !== undefined) return column.ms;
  const start = Date.parse(column.startedAt ?? '');
  return Number.isFinite(start) ? Math.max(0, now - start) : null;
}

// One column, created once per seat and updated in place so scrolling inside it survives tokens.
export function renderColumn(column, index, state, { now = Date.now(), marks = true } = {}) {
  const node = el('article', 'sbs-col');
  node.setAttribute('role', 'listitem');
  node.dataset.seat = column.seat;
  node.dataset.status = column.status;
  if (column.color) node.style.setProperty('--sbs-color', column.color);
  const picked = state.pick?.seat === column.seat;
  if (picked) node.classList.add('is-picked');

  const head = el('header', 'sbs-col-head');
  const key = el('kbd', 'sbs-key', index + 1);
  key.setAttribute('aria-hidden', 'true');
  head.append(key, el('strong', 'sbs-name', column.name));
  const status = el('span', 'sbs-status', picked ? 'Picked' : STATUS_TEXT[column.status] ?? column.status);
  status.setAttribute('role', 'status');
  head.append(status);
  const ms = elapsed(column, now);
  head.append(el('span', 'sbs-time', ms === null ? '' : formatMs(ms)));
  node.append(head);

  const body = el('div', 'sbs-text');
  body.setAttribute('tabindex', '0');
  body.setAttribute('aria-label', `${column.name}'s answer`);
  const summary = state.summary;
  if (column.text && marks && column.status === 'done' && summary?.count > 1) {
    body.append(...highlight(column.text, summary.shared, summary.unique?.[column.seat]));
  } else if (column.text) {
    body.textContent = column.text;
  } else {
    body.append(el('span', 'sbs-empty', column.status === 'running' || column.status === 'waiting' ? 'Waiting for the first words…' : 'No answer.'));
  }
  node.append(body);
  if (column.error) node.append(el('p', 'sbs-error', column.error));
  if (column.late) node.append(el('p', 'sbs-note', 'This answer came in after the run ended.'));

  const foot = el('footer', 'sbs-col-foot');
  if (summary?.words?.[column.seat] !== undefined) foot.append(el('span', 'sbs-meta', `${summary.words[column.seat]} words`));
  if (column.status === 'done') {
    const pick = el('button', picked ? 'ghost sbs-pick' : 'go sbs-pick', picked ? 'Unpick' : 'Pick this one');
    pick.type = 'button';
    pick.dataset.pick = picked ? '' : column.seat;
    pick.setAttribute('aria-pressed', picked ? 'true' : 'false');
    pick.setAttribute('aria-label', picked ? `Unpick ${column.name}` : `Pick ${column.name}'s answer (key ${index + 1})`);
    foot.append(pick);
  }
  if (picked && column.chatId) {
    const open = el('a', 'sbs-open', 'Carry on in this chat');
    open.href = `/#/threads/${encodeURIComponent(column.chatId)}`;
    foot.append(open);
  }
  node.append(foot);
  return node;
}

// Bars as plain divs: width comes from --sbs-w, so no number lands in a style attribute string.
function bar(label, value, max, text, color) {
  const row = el('li', 'sbs-bar');
  row.append(el('span', 'sbs-bar-label', label));
  const track = el('span', 'sbs-bar-track');
  track.setAttribute('aria-hidden', 'true');
  const fill = el('span', 'sbs-bar-fill');
  fill.style.setProperty('--sbs-w', `${max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0}%`);
  if (color) fill.style.setProperty('--sbs-color', color);
  track.append(fill);
  row.append(track, el('span', 'sbs-bar-value', text));
  return row;
}

// Where the answers agree and differ, worked out on this page from the text alone: the summary
// lines, a speed chart and an overlap chart.
export function renderSummary(state) {
  const box = el('section', 'sbs-summary');
  box.setAttribute('aria-label', 'Where the answers agree and differ');
  const summary = state.summary;
  const columns = state.seats.map((seat) => state.columns[seat]).filter(Boolean);
  const finished = columns.filter((column) => column.status === 'done');
  if (!summary || summary.count < 2) {
    box.append(el('p', 'hint', state.done
      ? 'Fewer than two answers came back, so there is nothing to compare.'
      : 'The comparison shows here once two answers are in.'));
    return box;
  }
  box.append(el('h3', null, 'Where they agree and differ'));
  const lines = el('ul', 'sbs-lines');
  for (const line of summary.lines) lines.append(el('li', null, line));
  box.append(lines);

  const charts = el('div', 'sbs-charts');
  const timed = finished.filter((column) => Number.isFinite(column.ms));
  if (timed.length) {
    const slowest = Math.max(...timed.map((column) => column.ms));
    const fastest = Math.min(...timed.map((column) => column.ms));
    const speed = el('figure', 'sbs-chart');
    speed.append(el('figcaption', null, 'Time to answer'));
    const list = el('ul', 'sbs-bars');
    for (const column of timed.slice().sort((a, b) => a.ms - b.ms)) {
      const label = column.ms === fastest && timed.length > 1 ? `${column.name} (first)` : column.name;
      list.append(bar(label, column.ms, slowest, formatMs(column.ms), column.color));
    }
    speed.append(list);
    charts.append(speed);
  }
  if (summary.similarity.length) {
    const names = Object.fromEntries(finished.map((column) => [column.seat, column.name]));
    const overlap = el('figure', 'sbs-chart');
    overlap.append(el('figcaption', null, 'How much each pair overlaps'));
    const list = el('ul', 'sbs-bars');
    for (const pair of summary.similarity.slice().sort((a, b) => b.score - a.score)) {
      list.append(bar(`${names[pair.a] ?? pair.a} and ${names[pair.b] ?? pair.b}`, pair.score, 1, `${Math.round(pair.score * 100)}%`));
    }
    overlap.append(list);
    charts.append(overlap);
  }
  box.append(charts);
  if (summary.shared.length) {
    const legend = el('p', 'sbs-legend');
    legend.append(el('mark', 'sbs-agree', 'every answer'), ' ', el('mark', 'sbs-own', 'only this one'));
    box.append(legend);
  }
  return box;
}

export function renderColumns(container, state, options = {}) {
  const nodes = state.seats.map((seat, index) => renderColumn(state.columns[seat], index, state, options));
  container.replaceChildren(...nodes);
  container.dataset.count = String(nodes.length);
}

// The summary the page shows: the server's when it sent one, else worked out here from the
// finished columns (a run still going, or a reopened one).
export function currentSummary(state) {
  if (state.summary && state.done) return state.summary;
  const done = state.seats.map((seat) => state.columns[seat]).filter((column) => column?.status === 'done');
  return compareAnswers(done.map((column) => ({ seat: column.seat, name: column.name, text: column.text })));
}

export function runLabel(run) {
  const seats = run.seats.map((seat) => seat.name).join(', ');
  const pick = run.pick ? run.seats.find((seat) => seat.seat === run.pick.seat)?.name : null;
  return `${run.title} (${seats}${pick ? `; picked ${pick}` : ''})`;
}

// ---- the live page --------------------------------------------------------------------------

function mount() {
  const form = document.getElementById('sbs-form');
  const text = document.getElementById('sbs-text');
  const seatsBox = document.getElementById('sbs-seat-list');
  const send = document.getElementById('sbs-send');
  const stop = document.getElementById('sbs-stop');
  const error = document.getElementById('sbs-err');
  const runBox = document.getElementById('sbs-run');
  const task = document.getElementById('sbs-task');
  const summaryBox = document.getElementById('sbs-summary');
  const columnsBox = document.getElementById('sbs-columns');
  const marksToggle = document.getElementById('sbs-marks');
  const historyList = document.getElementById('sbs-runs');
  const announce = document.getElementById('sbs-announce');
  const SAVED = 'agent-room.side-by-side.seats';

  let state = emptyRun();
  let streaming = false;
  let ticker = null;
  let poller = null;

  const saved = () => { try { return JSON.parse(localStorage.getItem(SAVED) ?? '[]'); } catch { return []; } };
  const remember = (ids) => { try { localStorage.setItem(SAVED, JSON.stringify(ids)); } catch { /* private mode */ } };
  const chosen = () => [...seatsBox.querySelectorAll('input[type=checkbox]:checked')].map((box) => box.value);

  function syncSend() {
    const count = chosen().length;
    send.textContent = streaming ? 'Sending…' : `Send to ${count} seat${count === 1 ? '' : 's'}`;
    send.disabled = streaming || count < MIN_SEATS || count > MAX_SEATS || !text.value.trim();
    stop.hidden = !streaming;
  }

  function paint() {
    runBox.hidden = !state.id;
    if (!state.id) return;
    if (location.hash !== `#run=${state.id}`) window.history.replaceState(null, '', `#run=${state.id}`);
    task.textContent = state.text;
    const focused = document.activeElement?.closest?.('.sbs-col');
    const focusSeat = focused?.dataset.seat;
    const focusClass = document.activeElement?.classList?.contains('sbs-pick') ? '.sbs-pick' : '.sbs-text';
    const view = { ...state, summary: currentSummary(state) };
    const scrolls = new Map([...columnsBox.querySelectorAll('.sbs-text')].map((node) => [node.closest('.sbs-col').dataset.seat, node.scrollTop]));
    renderColumns(columnsBox, view, { marks: marksToggle.checked });
    for (const node of columnsBox.querySelectorAll('.sbs-text')) {
      const top = scrolls.get(node.closest('.sbs-col').dataset.seat);
      if (top) node.scrollTop = top;
    }
    if (focusSeat) columnsBox.querySelector(`.sbs-col[data-seat="${CSS.escape(focusSeat)}"] ${focusClass}`)?.focus();
    summaryBox.replaceChildren(renderSummary(view));
    const running = state.seats.some((seat) => ['waiting', 'running'].includes(state.columns[seat]?.status));
    if (running && !ticker) ticker = setInterval(() => paintTimes(), 250);
    if (!running && ticker) { clearInterval(ticker); ticker = null; }
  }

  function paintTimes() {
    const now = Date.now();
    for (const node of columnsBox.querySelectorAll('.sbs-col')) {
      const column = state.columns[node.dataset.seat];
      const ms = column && elapsed(column, now);
      if (ms !== null && ms !== undefined) node.querySelector('.sbs-time').textContent = formatMs(ms);
    }
  }

  function say(message) {
    announce.textContent = '';
    announce.textContent = message;
  }

  async function api(path, body) {
    const response = await fetch(path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }

  async function loadSeats() {
    const agents = await api('/api/agents');
    const keep = new Set(saved());
    const seats = agents.filter((agent) => agent.kind !== 'guest');
    seatsBox.replaceChildren(...seats.map((agent) => {
      const label = el('label', 'sbs-seat');
      if (agent.color) label.style.setProperty('--sbs-color', agent.color);
      const box = el('input');
      box.type = 'checkbox';
      box.value = agent.id;
      box.checked = keep.has(agent.id);
      label.append(box, el('span', null, agent.name));
      if (agent.presence?.status && agent.presence.status !== 'online') label.append(el('small', 'sbs-presence', agent.presence.status));
      return label;
    }));
    syncSend();
  }

  async function loadHistory() {
    const { runs } = await api('/api/side-by-side');
    historyList.replaceChildren(...runs.map((run) => {
      const item = el('li');
      const open = el('button', 'ghost sbs-history', runLabel(run));
      open.type = 'button';
      open.dataset.run = run.id;
      if (run.id === state.id) open.setAttribute('aria-current', 'true');
      item.append(open);
      return item;
    }));
    historyList.closest('section').hidden = !runs.length;
  }

  function showRun(run) {
    state = applyEvent(emptyRun(), { type: 'open', run });
    if (run.finishedAt) state = applyEvent(state, { type: 'done', summary: run.summary });
    paint();
  }

  async function openRun(id) {
    clearTimeout(poller);
    const { run, running } = await api(`/api/side-by-side?id=${encodeURIComponent(id)}`);
    showRun(run);
    // A run another tab started keeps going on the server; check back until it ends.
    if (running) poller = setTimeout(() => { void openRun(id).catch(() => {}); }, 2000);
    else void loadHistory().catch(() => {});
  }

  async function start() {
    const seats = chosen();
    const body = { text: text.value.trim(), seats };
    error.textContent = '';
    streaming = true;
    clearTimeout(poller);
    syncSend();
    remember(seats);
    try {
      const response = await fetch('/api/side-by-side', {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify(body),
      });
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let rest = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const parsed = parseSse(rest + decoder.decode(value, { stream: true }));
        rest = parsed.rest;
        for (const event of parsed.events) {
          if (event.type === 'error') throw new Error(event.error);
          state = applyEvent(state, event);
          if (event.type === 'seat.done') say(`${state.columns[event.seat]?.name ?? event.seat} answered in ${formatMs(event.ms)}.`);
          if (event.type === 'seat.error') say(`${state.columns[event.seat]?.name ?? event.seat}: ${event.error}`);
          if (event.type === 'done') say('All answers are in. Press a column number to pick one.');
        }
        paint();
      }
    } catch (err) {
      error.textContent = err.message;
    } finally {
      streaming = false;
      syncSend();
      paint();
      void loadHistory().catch(() => {});
    }
  }

  async function pick(seat) {
    if (!state.id) return;
    error.textContent = '';
    try {
      const { run } = await api('/api/side-by-side/pick', { run: state.id, seat: seat || null });
      showRun(run);
      const name = run.lanes.find((lane) => lane.seat === seat)?.name;
      say(seat ? `Picked ${name}. Its chat is back in your chat list.` : 'Pick cleared.');
      void loadHistory().catch(() => {});
    } catch (err) {
      error.textContent = err.message;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!send.disabled) void start();
  });
  form.addEventListener('change', syncSend);
  text.addEventListener('input', syncSend);
  text.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!send.disabled) void start();
    }
  });
  stop.addEventListener('click', () => {
    if (state.id) void api('/api/side-by-side/stop', { run: state.id }).catch((err) => { error.textContent = err.message; });
  });
  columnsBox.addEventListener('click', (event) => {
    const button = event.target.closest('[data-pick]');
    if (button) void pick(button.dataset.pick);
  });
  historyList.addEventListener('click', (event) => {
    const button = event.target.closest('[data-run]');
    if (button) void openRun(button.dataset.run).catch((err) => { error.textContent = err.message; });
  });
  marksToggle.addEventListener('change', paint);
  document.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    const seat = seatForKey(state, event.key);
    if (seat) {
      event.preventDefault();
      void pick(state.pick?.seat === seat ? null : seat);
    }
  });

  syncSend();
  void loadSeats().catch((err) => { error.textContent = `Could not load the seats: ${err.message}`; });
  void loadHistory().catch(() => {});
  const fromHash = /^#run=([\w-]+)$/.exec(location.hash);
  if (fromHash) void openRun(fromHash[1]).catch((err) => { error.textContent = err.message; });
}

if (typeof document !== 'undefined' && document.getElementById?.('sbs-form')) mount();
