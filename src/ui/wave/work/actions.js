import { knownWorkRuns } from '../../acp.js';

const SEAT_ID = /^[a-z][a-z0-9-]*$/;
const THREAD_ID = /^[\w-]+$/;
const THREAD_ROWS = '#room-threads button[data-key], #threads button[data-key^="thread:"]';

function score(word, text) {
  if (text.startsWith(word)) return 4;
  if (text.includes(` ${word}`)) return 3;
  if (text.includes(word)) return 2;
  let from = 0;
  for (const char of word) {
    const at = text.indexOf(char, from);
    if (at < 0) return 0;
    from = at + 1;
  }
  return 1;
}

export function matchActions(actions, query) {
  const needle = query.replace(/^\s*>/, '').trim().toLowerCase();
  if (!needle) return actions.slice();
  const words = needle.split(/\s+/);
  return actions.flatMap((action) => {
    const title = action.title.toLowerCase();
    const keywords = action.keywords?.toLowerCase() ?? '';
    let rank = title === needle ? 8 : title.startsWith(needle) ? 4 : 0;
    if (words.length === 1 && title.split(/\s+/).map((part) => part[0]).join('') === needle) rank += 3;
    for (const word of words) {
      const points = score(word, title) || score(word, keywords);
      if (!points) return [];
      rank += points;
    }
    return [{ action, rank }];
  }).sort((a, b) => b.rank - a.rank).map(({ action }) => action);
}

function action(title, detail, run, keywords) {
  return { type: 'action', title, detail, run, keywords };
}

// A move. The palette asks room:navigate for `to(opener)` while it is still open, closes only when
// the move was handled, then calls `after(true)`. A null target skips the request: `after(false)`.
function move(title, detail, to, after, keywords) {
  return { type: 'action', title, detail, to, after, keywords };
}

function focusMain(doc) {
  doc.getElementById('main')?.focus({ preventScroll: true });
}

const atHome = (win) => !win.location.hash || win.location.hash === '#/';

// Focus a Steer control once the move home has rendered; any input before then cancels it.
function focusSteerAfterMove(doc, focus) {
  const win = doc.defaultView;
  const pending = new AbortController();
  const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(1000)]);
  const cancel = () => pending.abort();
  for (const type of ['pointerdown', 'keydown']) win.addEventListener(type, cancel, { capture: true, once: true, signal });
  win.addEventListener('hashchange', () => win.queueMicrotask(() => {
    if (signal.aborted || win.__agentRoomWave?.mode.getMode() !== 'place') { cancel(); return; }
    // Nav restores its remembered control on the first frame after the route commits.
    win.requestAnimationFrame(() => {
      if (!signal.aborted && atHome(win) && !doc.querySelector('dialog[open]')
          && !doc.getElementById('steer')?.closest('[hidden], [inert]')) focus();
      cancel();
    });
  }), { once: true, signal });
}

// Steer lives at home: go there first unless already home.
function steer(doc, title, detail, focus, keywords) {
  return move(title, detail, () => (atHome(doc.defaultView) ? null : '#/'),
    (moved) => (moved ? focusSteerAfterMove(doc, focus) : focus()), keywords);
}

function activateControl(control) {
  if (!control.isConnected) return;
  control.focus();
  control.click();
}

export function readActions(doc) {
  const win = doc.defaultView;
  const bus = win.__agentRoomWave?.bus;
  const primary = [
    move('Go to room', 'Room home', () => '#/', () => focusMain(doc)),
    move('Go to work', '', (opener) => (opener?.closest?.('#steer') ? '#/acp' : 'work'), () => focusMain(doc)),
  ];
  const inbox = doc.getElementById('lane9-open');
  if (inbox) primary.push(action('Open inbox', '', () => activateControl(inbox)));

  const desk = doc.getElementById('steer');
  if (desk) primary.push(steer(doc, 'Open steer desk', '', () => {
    const heading = doc.getElementById('steer-title');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus();
  }));

  const settings = doc.getElementById('wave-settings-open') ?? doc.querySelector('button[data-wave-settings-open], button[aria-label="Settings"]');
  if (settings) primary.push(action('Open settings', '', () => activateControl(settings)));

  const help = doc.getElementById('lane9-help');
  if (bus || help) primary.push(action('Open help', 'Keyboard shortcuts', () => {
    const previous = doc.activeElement;
    bus?.emit('help:open');
    if (doc.activeElement === previous && !doc.querySelector('dialog[open]')) {
      const workShortcuts = doc.querySelector('#view-acp:not([hidden]) .work-key-button');
      if (workShortcuts) activateControl(workShortcuts);
      else help?.showModal();
    }
  }, 'shortcuts'));

  const targets = [];
  const seats = new Map();
  for (const row of doc.querySelectorAll('#agent-list .agent-row[data-agent]')) {
    seats.set(row.dataset.agent, row.querySelector('b')?.textContent);
  }
  for (const row of doc.querySelectorAll('#pills [data-key^="pill:"]')) {
    const id = row.dataset.key.slice('pill:'.length);
    if (!seats.has(id)) seats.set(id, row.querySelector('span:last-child')?.textContent);
  }
  for (const [id, name] of seats) {
    if (!name || !SEAT_ID.test(id)) continue;
    targets.push(move(`Jump to seat ${name}`, '', () => `#/agents/${id}`, () => focusMain(doc), id));
  }

  for (const row of doc.querySelectorAll(THREAD_ROWS)) {
    const name = row.querySelector('strong')?.textContent;
    const id = row.dataset.threadId ?? row.dataset.key.replace(/^thread:/, '').replace(/^room:/, 'room-');
    if (name && THREAD_ID.test(id)) targets.push(move(`Jump to thread ${name}`, '', () => `#/threads/${id}`, () => focusMain(doc), id));
  }

  for (const { id, title } of knownWorkRuns()) {
    const hash = `#/acp/${encodeURIComponent(id)}`;
    targets.push(move(`Jump to run ${title}`, '', () => hash, () => focusMain(doc), id));
  }
  const currentRun = win.location.hash.startsWith('#/acp/') && doc.querySelector('#view-acp:not([hidden]) .acp-run');
  targets.push(currentRun ? action('Jump to run', 'Current ACP run', () => currentRun.focus())
    : move('Jump to run', 'Browse ACP runs', () => '#/acp', () => focusMain(doc)));

  for (const row of desk?.querySelectorAll('.steer-row[data-seat]') ?? []) {
    const id = row.dataset.seat;
    const name = row.querySelector('label')?.textContent;
    if (!name || !SEAT_ID.test(id)) continue;
    targets.push(steer(doc, `Steer seat ${name}`, 'Open the note composer', () => {
      const previous = doc.activeElement;
      bus?.emit('agent:focus', { seat: id });
      if (doc.activeElement === previous && !doc.querySelector('dialog[open]')) {
        doc.getElementById(`steer-${id}`)?.focus();
      }
    }, id));
  }
  return { primary, targets };
}
