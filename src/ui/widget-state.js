// Shared loading / empty / stale / error states for the cockpit widgets.
// Each widget calls setWidgetState(el, { state, updatedAt, intervalMs, message }) after every read.
// el gets data-state and aria-busy; its [data-widget-status] line (made if missing) gets the text.
// The line is role=status for the message only: the age sits in an aria-live=off <time>, so a
// ticking "updated 3 min ago" never re-announces.

const DEFAULTS = {
  loading: 'Loading…',
  empty: '',
  ok: '',
  stale: 'Out of date',
  error: 'Unreachable: not an all clear',
};

export function formatAge(ms) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return s < 5 ? 'just now' : `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} days ago`;
}

// Pure: what a widget should say at time `now`. Stale = ok/empty data older than 2x the poll interval.
export function describeState({ state, updatedAt, intervalMs, message } = {}, now = Date.now()) {
  const at = updatedAt ? Date.parse(updatedAt) : NaN;
  const age = Number.isFinite(at) ? now - at : null;
  let shown = state in DEFAULTS ? state : 'error';
  let text = typeof message === 'string' && message ? message : DEFAULTS[shown];
  if ((shown === 'ok' || shown === 'empty') && intervalMs > 0 && age !== null && age > 2 * intervalMs) {
    shown = 'stale';
    text = DEFAULTS.stale; // an old "All clear" must not keep saying all clear
  }
  if (shown === 'error' && !text) text = DEFAULTS.error;
  let ageText = '';
  if (shown === 'stale') ageText = age === null ? 'age unknown' : `updated ${formatAge(age)}`;
  else if (shown === 'error') ageText = age === null ? 'no data yet' : `last data ${formatAge(age)}`;
  return { state: shown, busy: shown === 'loading', message: text, age: ageText };
}

export function statusLine(el) {
  let line = el.querySelector('[data-widget-status]');
  if (!line) {
    line = document.createElement('span');
    line.setAttribute('data-widget-status', '');
    el.append(line);
  }
  if (!line.querySelector('.widget-status-msg')) {
    line.classList.add('widget-status');
    if (!line.hasAttribute('role')) line.setAttribute('role', 'status');
    const msg = document.createElement('span');
    msg.className = 'widget-status-msg';
    const time = document.createElement('time');
    time.setAttribute('aria-live', 'off');
    line.replaceChildren(msg, ' ', time);
  }
  return line;
}

const watched = new Map();
let ticker = 0;

function paint(el, opts) {
  const view = describeState(opts);
  el.dataset.state = view.state;
  el.setAttribute('aria-busy', String(view.busy));
  const line = statusLine(el);
  const msg = line.querySelector('.widget-status-msg');
  const time = line.querySelector('time');
  if (msg.textContent !== view.message) msg.textContent = view.message;
  if (time.textContent !== view.age) time.textContent = view.age;
  if (opts.updatedAt) time.dateTime = opts.updatedAt; else time.removeAttribute('datetime');
  line.hidden = !view.message && !view.age;
  return view;
}

export function setWidgetState(el, opts) {
  if (!el) return null;
  watched.set(el, opts);
  // Re-check ages between polls too, so a stalled poll still turns stale.
  if (!ticker) {
    ticker = setInterval(() => {
      for (const [node, o] of watched) if (node.isConnected) paint(node, o); else watched.delete(node);
      if (!watched.size) { clearInterval(ticker); ticker = 0; }
    }, 15_000);
    ticker.unref?.(); // Node (tests) only: never keep the process alive
  }
  return paint(el, opts);
}
