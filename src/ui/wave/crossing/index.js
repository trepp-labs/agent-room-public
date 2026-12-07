// The crossing between the house (place) and work: the one navigation owner, the backtick key, the
// Work switch, palette commands, themed veils for every move, and the crossing sounds.
import { clickLandsOnHearth } from '../../hearth-settle.js';
import { isCrossingKey } from './keys.js';
import { createSound } from './sound.js';
import { CROSSING_MS, RETURN_MS, createVeil, crossingMs, isWorkHash, kindFor, tintFor } from './transitions.js';

const DEFAULT_WORK = '#/acp';
const ROOM = '#/';
// A move that should change mode counts only if the mode changes this soon after it.
const PENDING_MS = 5000;
const ARRIVAL_MS = 1500;
// The history.state key that marks an entry as the entrance: 'pushed' (an entry pushed over the room) or
// 'from-work' (the #/ entry a move home made). Nav's fallback (#252) uses the same values under its own
// key, waveEntrance, so its popstate sync never reopens an entrance crossing owns.
export const ENTRANCE_STATE = 'crossingEntrance';
// Each route's view, and where a route that reuses an already-visible view paints its new content.
// app.js shows a view only after its data is in, so "shown" (or "repainted") means the destination rendered.
const ROUTES = [
  [/^#\/threads\//, '#view-thread', '#thread-head'],
  [/^#\/agents\//, '#view-agent', '#profile'],
  [/^#\/inbox$/, '#view-room-inbox', null],
  [/^#\/acp/, '#view-acp', null],
  [/^(#\/?)?$/, '#view-home', null],
];
const routeOf = (hash) => ROUTES.find(([pattern]) => pattern.test(hash)) ?? null;
// Legacy doorway.js posts this as a TOP DAWG line 780 ms after its swing; the crossing replaces that swing.
export const DOOR_SHUT = 'The door is shut.';
// banner-layers.js MOMENT_KEY, where the doorway's flash is also saved for a later scene.
export const LEGACY_MOMENT_KEY = 'agent-room-moment';
export const COMMANDS = Object.freeze([
  { to: 'place', label: 'Go to room' },
  { to: 'work', label: 'Go to work' },
]);

// Long tasks and layout shifts while a crossing plays, kept for the screenshot checks.
function watchJank(win) {
  const log = [];
  let open = null;
  try {
    new win.PerformanceObserver((list) => {
      if (!open) return;
      for (const entry of list.getEntries()) {
        if (entry.entryType === 'longtask' && entry.duration > 50) open.longTasks.push(Math.round(entry.duration));
        if (entry.entryType === 'layout-shift' && !entry.hadRecentInput) open.shift += entry.value;
      }
    }).observe({ entryTypes: ['longtask', 'layout-shift'] });
  } catch { /* observer types unsupported: the log stays empty */ }
  return {
    log,
    mark(kind, ms) {
      const entry = { kind, ms, at: Math.round(win.performance.now()), longTasks: [], shift: 0 };
      open = entry;
      log.push(entry);
      if (log.length > 20) log.shift();
      win.setTimeout(() => { if (open === entry) open = null; }, ms + 500);
    },
  };
}

// The mode pill is one switch with a fixed label, so it never doubles the nav lane's "Room" control.
function buildPill(doc, ask) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'crossing-pill';
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-keyshortcuts', '`');
  const track = doc.createElement('span');
  track.className = 'crossing-track';
  track.setAttribute('aria-hidden', 'true');
  track.append(doc.createElement('i'));
  const kbd = doc.createElement('kbd');
  kbd.setAttribute('aria-hidden', 'true');
  kbd.textContent = '`';
  const label = doc.createElement('span');
  label.className = 'crossing-label';
  label.textContent = 'Work';
  button.append(track, label, kbd);
  let current = 'place';
  // The direction is read at pointerdown: the focus that follows can flip the mode (leaving Steer
  // ends work) before the click lands, and the click must still do what the switch showed.
  let intended = null;
  button.addEventListener('pointerdown', () => { intended = current === 'work' ? 'place' : 'work'; });
  button.addEventListener('click', () => {
    const to = intended ?? (current === 'work' ? 'place' : 'work');
    intended = null;
    ask(to, 'pill');
  });
  const paint = (mode) => {
    current = mode;
    button.setAttribute('aria-checked', String(mode === 'work'));
    button.title = mode === 'work' ? 'Back to the room (`)' : 'Into work (`)';
  };
  return { group: button, paint };
}

// "Go to room" / "Go to work" inside the command palette (lane4-palette.js has no command API, so the
// two buttons sit in its box, filtered by the query; Tab reaches them, Enter runs one when no row matches).
function bindPalette(doc, win, { ask, current }) {
  const attach = (dialog) => {
    const input = dialog.querySelector('.palette-input');
    const list = dialog.querySelector('.palette-list');
    if (!input || !list || dialog.querySelector('.crossing-commands')) return;
    const group = doc.createElement('div');
    group.className = 'crossing-commands';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Commands');
    const buttons = COMMANDS.map(({ to, label }) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.dataset.to = to;
      button.textContent = label;
      button.addEventListener('click', () => { dialog.close(); ask(to, 'palette'); });
      return button;
    });
    group.append(...buttons);
    list.before(group);
    const visible = () => buttons.filter((button) => !button.hidden);
    const filter = () => {
      const query = input.value.trim().toLowerCase();
      for (const button of buttons) {
        const label = button.textContent.toLowerCase();
        button.hidden = button.dataset.to === current() || (query !== '' && !label.includes(query) && !query.includes(button.dataset.to === 'place' ? 'room' : 'work'));
      }
      group.hidden = visible().length === 0;
    };
    input.addEventListener('input', filter);
    // An exact command ("go to work", or just "work") wins Enter before the palette's own handler sees it,
    // whatever result rows are still on screen; Shift+Enter stays the palette's.
    const exact = (button) => {
      const query = input.value.trim().toLowerCase();
      return query === button.textContent.toLowerCase() || query === (button.dataset.to === 'place' ? 'room' : 'work');
    };
    dialog.addEventListener('keydown', (event) => {
      if (event.target !== input || !['Enter', 'NumpadEnter'].includes(event.code)) return;
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const match = visible().find(exact);
      if (!match) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      match.click();
    }, true);
    new win.MutationObserver(filter).observe(dialog, { attributes: true, attributeFilter: ['open'] });
    filter();
  };
  const found = doc.querySelector('dialog.palette');
  if (found) { attach(found); return; }
  // The palette is built by a legacy module that may load after this lane.
  const watch = new win.MutationObserver(() => {
    const dialog = doc.querySelector('dialog.palette');
    if (dialog) { watch.disconnect(); attach(dialog); }
  });
  watch.observe(doc.body, { childList: true });
}

export default function mount({ bus, mode, settings }, { win = window } = {}) {
  const doc = win.document;
  const root = doc.documentElement;
  const hash = () => win.location.hash || ROOM;
  const veil = createVeil(doc);
  const sound = createSound({ settings, mode, win });
  const jank = watchJank(win);

  const now = () => win.performance.now();
  // Only a work route that actually showed a work view is remembered (a missing thread falls back home).
  let lastWork = mode.getMode() === 'work' && isWorkHash(hash()) ? hash() : DEFAULT_WORK;
  let pending = null;
  let stopArrival = () => {};

  const ms = () => crossingMs({ transitions: settings.get('transitions'), reduced: settings.reducedMotion() });
  // CSS reads this with W0's data-motion, so an explicit Full setting beats the OS preference.
  const paintSwitch = () => { root.dataset.crossing = ms() ? 'on' : 'off'; };
  paintSwitch();
  function cross(kind, tint) {
    if (!kind) return;
    const duration = kind === 'home' ? Math.min(ms(), RETURN_MS) : ms();
    if (!duration) { veil.cancel(); return; }
    veil.play(kind, duration, tint);
    jank.mark(kind, duration);
  }
  // One sound cue per move: sound.play keeps one voice per sound, so a newer move replaces it.
  // One cue per arrival home, started once the house is active: the pad with Music on, else the door.
  const arriveHome = () => { void sound.play(settings.get('music') ? 'pad' : 'door'); };

  // Waits for the hash to land, but never for a hashchange that will not come.
  const moveTo = (target) => new Promise((resolve) => {
    if (hash() === target) { resolve(); return; }
    const timer = win.setTimeout(resolve, 150);
    win.addEventListener('hashchange', () => { win.clearTimeout(timer); resolve(); }, { once: true });
    win.location.hash = target;
  });

  // The one place a move is committed. A hash assignment pushes one history entry; Back and
  // Forward return through hashchange, which core reports as room:navigate without `via`.
  function commit(target) {
    const goingHome = mode.getMode() === 'work' && !isWorkHash(target);
    if (hash() === target) {
      // Same hash (Steer focus made it work): step out of the desk instead of moving.
      if (goingHome) doc.getElementById('main')?.focus({ preventScroll: true });
      return;
    }
    // Going home, the lamps-up veil starts at the press and the hash lands in this same turn, so the
    // room paints as soon as the router shows it and the whole return ends RETURN_MS after the press.
    // No view transition: its snapshot of the work view had to render before the hash could even
    // change (100-200 ms on a loaded machine), which put the return over its 240 ms budget.
    // The veil paints nothing in work (its looks are place-only), so work never shows it.
    if (goingHome) cross('home');
    void moveTo(target);
  }

  // The entrance as a place you can return to. tableau.js's own leave() is spent after its first use,
  // so the crossing re-arms it: open over home, close on Enter or Esc, cut at once on a move away.
  // tableau.js cannot be told to stand down, so Enter and Esc on an entrance crossing owns never reach it,
  // and a tableau.js finish() already pending (its first leave: animationend or 700 ms) is undone if it
  // lands on an entrance crossing has reopened (guardEntrance below).
  let entranceMine = false;
  let closing = 0;
  // Bumped on every open and close: an exit callback from an earlier close does nothing after a reopen.
  let entranceGen = 0;
  const tableau = () => doc.getElementById('tableau');
  // The entrance is a history entry of its own, so Back leaves it and Forward brings it back: its
  // entry carries ENTRANCE_STATE in history.state (other keys there are kept).
  const history = win.history;
  const entranceEntry = () => history?.state?.[ENTRANCE_STATE] ?? null;
  function markEntrance(value) {
    if (typeof history?.replaceState !== 'function') return;
    const state = history.state && typeof history.state === 'object' ? { ...history.state } : {};
    if (value) state[ENTRANCE_STATE] = value;
    else delete state[ENTRANCE_STATE];
    try {
      if (value === 'pushed') history.pushState(state, '');
      else history.replaceState(state, '');
    } catch { /* history unavailable (sandboxed frame): the entrance still opens */ }
  }
  // record: false when restoring the entrance from history (Forward), which already sits on its entry.
  function openEntrance({ record = true } = {}) {
    const el = tableau();
    if (!el || root.classList.contains('tableau-open')) return false;
    if (record) {
      // From the room, a new entry over the same hash; from anywhere else, the move home makes the entry.
      if (hash() === ROOM) markEntrance('pushed');
      else { commit(ROOM); markEntrance('from-work'); }
    }
    win.clearTimeout(closing);
    entranceGen += 1;
    entranceMine = true;
    el.classList.remove('is-leaving');
    el.hidden = false;
    root.classList.add('tableau-open');
    doc.getElementById('tableau-enter')?.focus({ preventScroll: true });
    return true;
  }
  // record: false when history itself moved (Back, Forward, a hash move). Enter or Esc step Back off an
  // entry pushed over the room (Forward reopens it), and turn a 'from-work' entry into the room it opened onto.
  function closeEntrance({ instant = false, record = true } = {}) {
    const el = tableau();
    if (!entranceMine || !el) return;
    entranceMine = false;
    const gen = ++entranceGen;
    const entry = record ? entranceEntry() : null;
    if (entry === 'pushed') history.back();
    else if (entry) markEntrance(null);
    const finish = () => {
      if (gen !== entranceGen) return; // reopened since (Forward right after Back): stay open
      el.hidden = true;
      el.classList.remove('is-leaving');
      if (!instant) doc.getElementById('main')?.focus({ preventScroll: true });
    };
    root.classList.remove('tableau-open');
    if (instant || !ms()) { finish(); return; }
    el.classList.add('is-leaving');
    closing = win.setTimeout(finish, CROSSING_MS);
  }
  // Capture phase, and the event stops here: tableau.js's own Enter and Escape handlers would start their
  // 700 ms leave, whose finish() hides an entrance Forward reopened inside that window. A click on the
  // hearth (the Enter control covers it) goes on to hearth-settle.js, which settles it instead.
  doc.addEventListener('click', (event) => {
    if (!entranceMine || !event.target?.closest?.('#tableau-enter')) return;
    const el = tableau();
    const hearth = el?.querySelector?.('.tableau-hearth');
    if (hearth && clickLandsOnHearth(el, hearth, event)) return;
    event.stopPropagation?.();
    closeEntrance();
  }, true);
  win.addEventListener('keydown', (event) => {
    if (!entranceMine || event.code !== 'Escape' || !root.classList.contains('tableau-open')) return;
    event.stopPropagation?.();
    closeEntrance();
  }, true);
  // A legacy finish() that still lands (tableau.js's first leave, started before crossing owned the
  // entrance) hides the tableau while crossing has it open: put it back in the same turn. Created
  // before the class observer at the end, so that one sees the entrance still open and plays nothing.
  const guardEntrance = (el) => {
    if (!el) return;
    new win.MutationObserver(() => {
      if (!entranceMine || !el.hidden) return;
      el.hidden = false;
      el.classList.remove('is-leaving');
      root.classList.add('tableau-open');
      doc.getElementById('tableau-enter')?.focus({ preventScroll: true });
    }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  };
  guardEntrance(tableau());
  // Back or Forward onto or off an entrance entry. popstate comes before the hashchange, and a move
  // within the room (Room -> Entrance -> Back) has no hashchange at all.
  win.addEventListener('popstate', () => {
    const wanted = entranceEntry() && hash() === ROOM;
    if (wanted && !root.classList.contains('tableau-open')) openEntrance({ record: false });
    else if (!wanted && entranceMine) closeEntrance({ instant: true, record: false });
  });

  function toMode(to) {
    if (root.classList.contains('tableau-open') || to === mode.getMode()) return;
    // A work route that fell back home stays on its hash: the remembered route cannot open, so use ACP.
    commit(to === 'work' ? (hash() === lastWork ? DEFAULT_WORK : lastWork) : ROOM);
  }

  // Every move goes through the bus, this lane's own key, switch and palette commands included.
  const ask = (to, via) => bus.emit('room:navigate', { to, from: hash(), via });

  // A request: { to: '#/...' | 'place' | 'work' | 'entrance', via }. Crossing performs it and marks it handled.
  function request(detail) {
    const { to } = detail;
    if (to === 'place' || to === 'work') toMode(to);
    else if (to === 'entrance') { if (!openEntrance()) return; }
    else if (typeof to === 'string' && to.startsWith('#/')) commit(to);
    else return;
    detail.handled = true;
  }

  const pill = buildPill(doc, ask);
  // At the end of the header's second row (the Honest Now strip): the first row is full at 1280 px,
  // and a switch there squeezes the search box until its placeholder clips.
  const strip = doc.getElementById('now-strip');
  if (strip) strip.append(pill.group);
  else doc.querySelector('.room-header .top')?.append(pill.group);
  pill.paint(mode.getMode());
  bindPalette(doc, win, { ask, current: () => mode.getMode() });

  const shown = (selector) => {
    const view = selector && doc.querySelector(selector);
    return Boolean(view && !view.closest('[hidden]'));
  };

  bus.on('mode:change', ({ to }) => {
    pill.paint(to);
    const here = hash();
    // Moved = this mode change is a route arriving, not Steer focus (Steer opens no route view).
    const routeView = to === 'work' ? shown(routeOf(here)?.[1]) : true;
    const moved = routeView && pending !== null && pending.hash === here && now() - pending.at < PENDING_MS;
    pending = null;
    // A work route view showing is a work route that opened, including one the router opened at boot.
    if (to === 'work' && routeView && isWorkHash(here)) lastWork = here;
    if (to === 'work') {
      // Work starts still and silent: cut the door and any house sound.
      sound.quiet();
      veil.cancel();
      return;
    }
    const kind = kindFor({ type: 'mode', to, moved });
    // A return home started its lamps-up veil at the press: the room arrives inside it, not after it.
    if (!(kind === 'home' && veil.playing() && veil.el.dataset.kind === 'home')) cross(kind);
    if (moved) arriveHome();
  });

  // Runs fn once `target` has rendered, unless a newer move came first. A hidden view counts once it
  // shows. A view already showing (thread to thread, agent to agent) counts once every child it had
  // has been replaced: the router repaints with replaceChildren, while a live refresh only swaps the
  // small .circle-step control. Watched with a MutationObserver for at most 1.5 s: no frame loop.
  function whenRendered(target, fn) {
    stopArrival();
    const route = routeOf(target);
    if (!route) return;
    const [, viewSelector, paintSelector] = route;
    const paint = shown(viewSelector) && paintSelector ? doc.querySelector(paintSelector) : null;
    const before = paint ? [...paint.children].filter((node) => !node.classList?.contains('circle-step')) : [];
    const ready = () => shown(viewSelector)
      && (!paint || (paint.children.length > 0 && before.every((node) => node.parentNode !== paint)));
    if (ready()) { fn(); return; }
    const observer = new win.MutationObserver(() => { if (ready()) { stopArrival(); fn(); } });
    observer.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
    const timer = win.setTimeout(() => stopArrival(), ARRIVAL_MS);
    stopArrival = () => { observer.disconnect(); win.clearTimeout(timer); stopArrival = () => {}; };
  }

  // room:navigate with `via` is a request this lane performs; a notice from core has a hash `to`.
  bus.on('room:navigate', (detail) => {
    if (detail?.via) { request(detail); return; }
    const { from, to } = detail ?? {};
    if (typeof to !== 'string' || !to.startsWith('#')) return;
    // Back or Forward away from an entrance this lane reopened leaves it at once.
    if (entranceMine && to !== ROOM) closeEntrance({ instant: true, record: false });
    // Back to work right after a press home: work never left, so no mode change cuts that lamps-up veil.
    if (isWorkHash(to) && veil.playing() && veil.el.dataset.kind === 'home') veil.cancel();
    const here = mode.getMode();
    // Only a move across the work line should end in a mode change.
    pending = isWorkHash(to) !== (here === 'work') ? { hash: to, at: now() } : null;
    const kind = kindFor({ type: 'navigate', from, to, mode: here });
    // The door starts now, in the house, and is cut when work shows; a house move waits for its view.
    if (kind === 'door') cross(kind);
    whenRendered(to, () => {
      // Only a work route that actually opened is remembered (a missing thread falls back home).
      if (isWorkHash(to)) lastWork = to;
      if (kind === 'area' && mode.getMode() === 'place') { // Steer may have taken focus meanwhile
        cross(kind);
        void sound.play('step');
      }
    });
  });

  // Rooms lane: the house changes its hour. Only a pick in Settings gets the pad; the clock stays silent.
  bus.on('room:time', (detail) => {
    const kind = kindFor({ type: 'time', mode: mode.getMode() });
    cross(kind, tintFor(detail?.to));
    if (kind && detail?.reason === 'pick') void sound.play('pad');
  });

  // Banners lane asks for its chime; this lane is the one sound owner and applies its own gates.
  bus.on('sound:play', (detail) => { if (detail?.name === 'banner') void sound.play('chime'); });

  // Legacy doorway.js: drop its 780 ms leaves and class, the flash, picture and timeline mark it raises
  // in the same turn, and its "The door is shut." house line 780 ms later. The crossing is the one cue.
  const absorbDoorway = () => {
    if (!root.classList.contains('is-doorway')) return;
    root.classList.remove('is-doorway');
    root.removeAttribute('data-door');
    doc.getElementById('doorway')?.remove();
    const flash = [...doc.querySelectorAll('body > .banner-flash')].at(-1);
    const line = flash?.textContent;
    if (!line) return;
    flash.remove();
    // The pop lives in the Honest Now strip when the page has one (banner-layers.js paintPop, #252).
    for (const pop of doc.querySelectorAll('body > .banner-pop, #now-strip > .banner-pop')) if (pop.querySelector('img')?.alt === line) pop.remove();
    const mark = [...doc.querySelectorAll('#house-timeline > .banner-mark')].at(-1);
    if (mark?.textContent === line) mark.remove();
    // banner-layers.js also saved it as the moment its later scene replays; a door is not a moment.
    try {
      if (JSON.parse(win.localStorage.getItem(LEGACY_MOMENT_KEY))?.text === line) win.localStorage.removeItem(LEGACY_MOMENT_KEY);
    } catch { /* storage blocked: the page-only copy fades with the page */ }
  };
  const isDoorShut = (node) => Boolean(node?.classList?.contains('house-voice') && node.querySelector?.('p')?.textContent === DOOR_SHUT);
  const dropDoorShut = (records) => {
    for (const record of records) for (const node of record.addedNodes) if (isDoorShut(node)) node.remove();
  };
  for (const id of ['house-transcript', 'log']) {
    const transcript = doc.getElementById(id);
    if (!transcript) continue;
    // door-shut.js posts through house-voice.js postHouseLine, which calls transcript.append: the line is
    // suppressed there, so it is never inserted and no other observer sees it. The observer stays as a
    // backstop for any other way the same line could arrive.
    const append = transcript.append;
    transcript.append = function appendUnlessDoorShut(...nodes) {
      const kept = nodes.filter((node) => !isDoorShut(node));
      if (kept.length > 0 || nodes.length === 0) append.apply(this, kept);
    };
    new win.MutationObserver(dropDoorShut).observe(transcript, { childList: true });
  }

  const motionChanged = () => {
    paintSwitch();
    if (!ms()) veil.cancel();
  };
  settings.subscribe(({ key }) => { if (key === 'transitions' || key === 'motion') motionChanged(); });
  // The OS preference changes data-motion without a settings event.
  new win.MutationObserver(motionChanged).observe(root, { attributes: true, attributeFilter: ['data-motion'] });

  // Leaving the entrance is a place-to-place crossing into the room.
  let entrance = root.classList.contains('tableau-open');
  new win.MutationObserver(() => {
    absorbDoorway();
    const open = root.classList.contains('tableau-open');
    // A deep link straight into work cuts in crisply and silently.
    if (entrance && !open && !isWorkHash(hash())) {
      cross(kindFor({ type: 'entrance' }));
      arriveHome();
    }
    entrance = open;
  }).observe(root, { attributes: true, attributeFilter: ['class'] });

  // A single-key shortcut needs an off switch (WCAG 2.1.4); the settings lane can show it as a toggle.
  settings.define?.('crossingKey', true, (value) => typeof value === 'boolean');
  win.addEventListener('keydown', (event) => {
    if (settings.get('crossingKey') === false) return;
    if (!isCrossingKey(event, doc) || root.classList.contains('tableau-open')) return;
    event.preventDefault();
    ask(mode.getMode() === 'work' ? 'place' : 'work', 'key');
  });

  return { ask, veil, sound, log: jank.log };
}
