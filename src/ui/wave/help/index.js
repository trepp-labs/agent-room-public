// Wave help corner: a Help button, a dialog with the next best move, a map of the page, and the tour.
// Contract: docs/wave-ui.md (W0 core). Next moves: the scene lane's snapshot, else a local read of the inbox
// and steer desk (moves.js). Text is set with textContent only. No audio, no network beyond loopback GETs.
import { CLEAR, actionLabel, counter, fromScene, merge, nextIndex, pick, rankLocal } from './moves.js';
import { MODE_FOCUS, chooseZones, jumpTo, measure, resolve, schematic } from './map.js';
import { cornerSpot, isEditable, isHelpKey, shortcutAllowed, zoneKey } from './corner.js';
import { createTour, defineTourSettings, IDLE_MS, shouldAutoStart } from './tour.js';
import { SHORTCUTS } from './shortcuts.js';

const ANNOUNCE_MS = 1500;
// Settle within ~3 s: a slow read becomes an honest Unknown instead of a lingering 'Reading'.
const READ_MS = 2500;
// How long to wait for the destination after asking for a navigation. Any click or key press ends the wait,
// so focus never jumps late under someone who has moved on.
const ARRIVE_MS = 3000;
// Where a region lives when it is not on screen: follow the room route first, then jump.
const REGION_ROUTE = { steer: '#/', inbox: '#/inbox', acp: '#/acp', flow: '#/', awareness: '#/' };

function el(doc, tag, cls, text) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export default function mount(ctx, { doc = document, win = window } = {}) {
  if (doc.querySelector('.wave-help-btn')) return;
  const { bus, mode, settings, regions } = ctx;
  const reduced = () => (typeof settings.reducedMotion === 'function' ? settings.reducedMotion() : doc.documentElement.dataset.motion === 'reduced');
  const regionById = (id) => regions.list.find((r) => r.id === id) ?? null;
  defineTourSettings(settings);

  // ---- Corner button ----
  const button = el(doc, 'button', 'wave-help-btn');
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-keyshortcuts', '?');
  const glyph = el(doc, 'span', 'wave-help-glyph', '?');
  glyph.setAttribute('aria-hidden', 'true');
  button.append(glyph, el(doc, 'span', 'wave-help-label', 'Help'));
  doc.body.append(button);

  // Placement runs on events only (no animation frames, no polling), so work mode stays idle.
  // It is measured at rest (load, resize, mode and view changes) and keeps its place while the page scrolls.
  let frame = 0;
  let styleWaits = 0;
  function place() {
    frame = 0;
    // The stylesheet loads in parallel with this module. Until it applies, keep the button out of sight
    // rather than flash an unstyled button at the end of the page.
    if (win.getComputedStyle(button).position !== 'fixed') {
      button.style.visibility = 'hidden';
      if (styleWaits++ < 100) win.setTimeout(schedule, 100);
      return;
    }
    button.style.visibility = '';
    const r = button.getBoundingClientRect();
    const spot = cornerSpot(doc, win, { mode: mode.getMode(), w: Math.max(44, r.width), h: Math.max(44, r.height), ignore: button });
    button.dataset.anchor = spot.anchor;
    button.dataset.placement = spot.placement;
    // No free corner at all (a tiny or crowded window): hide rather than cover a control.
    button.style.visibility = spot.hidden ? 'hidden' : '';
    button.style.left = `${Math.round(spot.x)}px`;
    button.style.top = `${Math.round(spot.y)}px`;
  }
  const schedule = () => { if (!frame) frame = win.setTimeout(place, 0); };
  place();
  bus.on('mode:change', schedule);
  bus.on('room:navigate', () => win.setTimeout(schedule, 60));
  win.addEventListener('resize', schedule);
  new win.ResizeObserver(schedule).observe(doc.body);
  // Views toggle `hidden` without resizing the body.
  new win.MutationObserver(schedule).observe(doc.body, { attributes: true, attributeFilter: ['hidden'], subtree: true });

  // ---- Dialog ----
  const panel = el(doc, 'dialog', 'wave-help-panel');
  panel.setAttribute('aria-labelledby', 'wave-help-title');
  const head = el(doc, 'header', 'wave-help-head');
  const title = el(doc, 'h2', null, 'Help');
  title.id = 'wave-help-title';
  const close = el(doc, 'button', 'wave-help-close');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close help');
  const cross = el(doc, 'span', null, '×');
  cross.setAttribute('aria-hidden', 'true');
  close.append(cross);
  head.append(title, close);

  const moveSection = el(doc, 'section', 'wave-help-section wave-help-next');
  moveSection.setAttribute('aria-labelledby', 'wave-help-next-title');
  const moveHead = el(doc, 'div', 'wave-help-row');
  const moveTitle = el(doc, 'h3', null, 'Next best move');
  moveTitle.id = 'wave-help-next-title';
  moveTitle.tabIndex = -1;
  const count = el(doc, 'span', 'wave-help-count');
  moveHead.append(moveTitle, count);
  const moveBody = el(doc, 'div', 'wave-help-move');
  const notes = el(doc, 'p', 'wave-help-notes');
  moveSection.append(moveHead, moveBody, notes);

  const mapSection = el(doc, 'section', 'wave-help-section wave-help-map');
  mapSection.setAttribute('aria-labelledby', 'wave-help-map-title');
  const mapTitle = el(doc, 'h3', null, 'Map of this page');
  mapTitle.id = 'wave-help-map-title';
  const diagram = el(doc, 'div', 'wave-help-map-diagram');
  diagram.setAttribute('aria-hidden', 'true');
  const zoneList = el(doc, 'ol', 'wave-help-map-list');
  mapSection.append(mapTitle, diagram, zoneList);

  // The shortcut sheet: every key, and where it does not act.
  const keysSection = el(doc, 'details', 'wave-help-section wave-help-keys');
  const keysList = el(doc, 'dl', 'wave-help-keys-list');
  for (const { keys, what, where } of SHORTCUTS) {
    const term = el(doc, 'dt');
    keys.forEach((key, i) => term.append(...(i ? [doc.createTextNode(' ')] : []), el(doc, 'kbd', null, key)));
    const def = el(doc, 'dd', null, what);
    def.append(el(doc, 'span', 'wave-help-keys-where', where));
    keysList.append(term, def);
  }
  keysSection.append(el(doc, 'summary', null, 'Keyboard shortcuts'), keysList);

  const foot = el(doc, 'footer', 'wave-help-foot');
  const replay = el(doc, 'button', 'wave-help-quiet-btn', 'Replay the tour');
  replay.type = 'button';
  const hints = el(doc, 'p', 'wave-help-hints');
  for (const [key, text] of [['?', 'help'], ['1–6', 'jump'], ['Esc', 'close']]) {
    const hint = el(doc, 'span');
    hint.append(el(doc, 'kbd', null, key), doc.createTextNode(` ${text}`));
    hints.append(hint);
  }
  foot.append(replay, hints);

  const live = el(doc, 'p', 'wave-help-sr');
  live.setAttribute('aria-live', 'polite');
  panel.append(head, moveSection, mapSection, keysSection, foot, live);
  doc.body.append(panel);

  // ---- Announcements: one polite region, at most one message per 1.5 s, latest wins ----
  let lastSaid = 0;
  let pendingSay = 0;
  let lastText = '';
  function announce(text) {
    // Cancel first: a return to what was last said must also drop anything queued after it.
    win.clearTimeout(pendingSay);
    if (!text || text === lastText) return;
    const wait = Math.max(0, lastSaid + ANNOUNCE_MS - Date.now());
    pendingSay = win.setTimeout(() => {
      if (!panel.open) return;
      live.textContent = text;
      lastText = text;
      lastSaid = Date.now();
    }, wait);
  }

  // ---- Next moves ----
  let scene = { seq: 0, snapshot: null, error: null };
  let local = { seq: 0, result: null };
  let view = null; // { state, moves, notes }
  let selectedId = null;

  function current() {
    const fromRoom = scene.snapshot ? fromScene(scene.snapshot, { error: scene.error }) : null;
    return merge(fromRoom, local.result);
  }

  bus.on('scene:update', (detail) => {
    if (!detail || typeof detail.seq !== 'number' || detail.seq <= scene.seq) return;
    const snapshot = detail.snapshot && typeof detail.snapshot === 'object' ? detail.snapshot : null;
    scene = { seq: detail.seq, snapshot: snapshot ?? scene.snapshot, error: detail.error ? String(detail.error) : null };
    if (panel.open) renderMoves({ announceChange: true });
  });

  async function readJson(url) {
    const res = await win.fetch(url, { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(READ_MS) });
    if (!res.ok) throw new Error(`${url} ${res.status}`);
    return res.json();
  }

  async function readLocal() {
    const seq = ++local.seq;
    const [inbox, steer] = await Promise.allSettled([readJson('/api/inbox'), readJson('/api/steer')]);
    if (seq !== local.seq || !panel.open) return; // superseded or closed
    local.result = rankLocal({
      inbox: inbox.status === 'fulfilled' ? inbox.value : null, inboxError: inbox.status !== 'fulfilled',
      steer: steer.status === 'fulfilled' ? steer.value : null, steerError: steer.status !== 'fulfilled',
    });
    renderMoves({ announceChange: true });
  }

  // Help never moves the page itself: it asks the one navigation owner (W1-CROSSING) through the bus,
  // then lands on the destination once the room shows it (or gives up quietly after 3 s). The crossing's
  // transition is that move's cue, so after a navigation Help moves focus without drawing its own ring.
  function follow(move) {
    const t = move.target;
    const region = t.region ? regionById(t.region) : null;
    closePanel({ restore: false });
    let navigated = false;
    const land = () => {
      if (region) jumpTo(region, { doc, win, reduced: reduced(), ring: !navigated });
      if (t.seatId) {
        bus.emit('agent:focus', { seat: t.seatId });
        focusSteer(t.seatId, t.noteId);
      }
    };
    // Arrived: the area is on screen and, for a steer move, that seat's note controls have rendered too.
    const ready = () => (!region || resolve(region, doc, win)) && (!t.seatId || steerControl(t.seatId, t.noteId));
    const here = win.location.hash || '#/';
    const route = t.href ?? (region && !resolve(region, doc, win) ? REGION_ROUTE[region.id] : null);
    if (!route || here === route) { land(); return; }
    navigated = true;
    // Arrival is checked when the hash or the views change, never on a timer loop.
    const views = new win.MutationObserver(() => check());
    const stop = () => {
      views.disconnect();
      win.removeEventListener('hashchange', check);
      for (const type of ['pointerdown', 'keydown']) doc.removeEventListener(type, stop, true);
      win.clearTimeout(giveUp);
    };
    function check() {
      const arrived = (win.location.hash || '#/') === route;
      if (arrived && ready()) { stop(); land(); }
    }
    const giveUp = win.setTimeout(stop, ARRIVE_MS);
    views.observe(doc.body, { attributes: true, attributeFilter: ['hidden', 'class'], subtree: true, childList: true });
    win.addEventListener('hashchange', check);
    for (const type of ['pointerdown', 'keydown']) doc.addEventListener(type, stop, true);
    bus.emit('room:navigate', { from: here, to: route, via: 'help' });
  }

  // The steer desk renders one row per seat and one item per note (src/ui/steer.js). Land on the note's own
  // Retry button when it is there, else on that seat's note field; the desk itself is the fallback.
  function steerControl(seatId, noteId) {
    const desk = doc.querySelector('#steer');
    if (!desk) return null;
    const row = [...desk.querySelectorAll('.steer-row')].find((r) => r.dataset.seat === seatId);
    const note = noteId && row ? [...row.querySelectorAll('.steer-note')].find((n) => n.dataset.id === noteId) : null;
    const control = note?.querySelector('button') ?? row?.querySelector('input');
    return control && !control.closest('[hidden]') ? control : null;
  }

  function focusSteer(seatId, noteId) {
    const control = steerControl(seatId, noteId);
    if (!control) return;
    control.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' });
    control.focus({ preventScroll: true });
  }

  function moveControl(move) {
    const t = move.target;
    const region = t.region ? regionById(t.region) : null;
    // A jump is offered only when its destination can be reached: on screen now, or behind a known route.
    if (!t.href && region && !resolve(region, doc, win) && !REGION_ROUTE[region.id]) return null;
    const label = actionLabel(t, region?.name);
    if (!label) return null;
    // A web link (the Deck) opens in a new tab; room routes are buttons that ask for navigation.
    if (t.href && !t.href.startsWith('#/')) {
      const a = el(doc, 'a', 'wave-help-primary', label);
      a.href = t.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      return a;
    }
    const b = el(doc, 'button', 'wave-help-primary', label);
    b.type = 'button';
    b.addEventListener('click', () => follow(move));
    return b;
  }

  function renderMoves({ announceChange = false } = {}) {
    const hadFocus = moveBody.contains(doc.activeElement) ? doc.activeElement.dataset.role : null;
    const prevTitle = view?.state === 'moves' ? view.moves[pick(view.moves, selectedId)]?.title : view?.state;
    view = current();
    moveBody.replaceChildren();
    notes.textContent = '';
    count.textContent = '';
    if (!view) {
      moveBody.append(el(doc, 'p', 'wave-help-loading', 'Reading the room…'));
      return;
    }
    notes.textContent = view.notes.join(' ');
    if (view.state !== 'moves') {
      selectedId = null;
      const text = view.state === 'clear' ? CLEAR : 'Next move: Unknown. The room could not be read in full.';
      moveBody.append(el(doc, 'p', `wave-help-quiet${view.state === 'unknown' ? ' is-unknown' : ''}`, text));
      if (hadFocus) moveTitle.focus();
      if (announceChange && prevTitle !== view.state) announce(text);
      return;
    }
    const index = pick(view.moves, selectedId);
    const move = view.moves[index];
    selectedId = move.id;
    count.textContent = counter(index, view.moves.length);
    const titleEl = el(doc, 'p', 'wave-help-move-title', move.title);
    const why = move.why ? el(doc, 'p', 'wave-help-move-why', move.why) : null;
    const actions = el(doc, 'div', 'wave-help-actions');
    const control = moveControl(move);
    if (control) { control.dataset.role = 'action'; actions.append(control); }
    if (view.moves.length > 1) {
      const another = el(doc, 'button', 'wave-help-quiet-btn', 'Show another');
      another.type = 'button';
      another.dataset.role = 'another';
      another.addEventListener('click', () => {
        selectedId = view.moves[nextIndex(pick(view.moves, selectedId), view.moves.length)].id;
        renderMoves();
        const shown = view.moves[pick(view.moves, selectedId)];
        announce(`${counter(pick(view.moves, selectedId), view.moves.length)}: ${shown.title}`);
      });
      actions.append(another);
    }
    moveBody.append(titleEl, ...(why ? [why] : []), actions);
    if (hadFocus) {
      const again = moveBody.querySelector(`[data-role="${hadFocus}"]`) ?? moveBody.querySelector('[data-role]');
      (again ?? moveTitle).focus();
    }
    if (announceChange && prevTitle !== move.title) announce(`Next best move: ${move.title}`);
  }

  // ---- Map ----
  let keyed = [];
  function renderMap() {
    const zones = chooseZones(measure(regions.list, doc, win), { focus: MODE_FOCUS[mode.getMode()] ?? [] });
    keyed = zones;
    diagram.replaceChildren();
    zoneList.replaceChildren();
    if (!zones.length) {
      zoneList.append(el(doc, 'li', 'wave-help-notes', 'No mapped areas are on screen.'));
      diagram.hidden = true;
      return;
    }
    diagram.hidden = false;
    for (const box of schematic(zones)) {
      const node = el(doc, 'div', 'wave-help-map-box');
      Object.assign(node.style, { left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%` });
      node.dataset.zone = box.id;
      node.title = box.name;
      node.append(el(doc, 'span', 'wave-help-map-key', String(box.key)), el(doc, 'span', 'wave-help-map-name', box.name));
      node.addEventListener('click', () => jumpZone(box.key));
      diagram.append(node);
    }
    for (const zone of zones) {
      const li = el(doc, 'li');
      const b = el(doc, 'button', 'wave-help-zone');
      b.type = 'button';
      b.setAttribute('aria-keyshortcuts', String(zone.key));
      b.append(el(doc, 'kbd', null, String(zone.key)), el(doc, 'span', 'wave-help-zone-name', zone.name), el(doc, 'span', 'wave-help-zone-why', zone.description));
      b.addEventListener('click', () => jumpZone(zone.key));
      li.append(b);
      zoneList.append(li);
    }
  }

  // A name that does not fit its box is left out, never cut: the number stays, and the list below names it.
  function fitLabels() {
    if (!panel.open) return;
    for (const name of diagram.querySelectorAll('.wave-help-map-name')) {
      name.hidden = false;
      name.hidden = name.scrollWidth > name.clientWidth || name.offsetTop + name.offsetHeight > name.parentElement.clientHeight;
    }
  }
  win.addEventListener('resize', fitLabels);

  function jumpZone(key) {
    const zone = keyed.find((z) => z.key === key);
    const region = zone && regionById(zone.id);
    if (!region || !resolve(region, doc, win)) { announce('That area is no longer on screen.'); return; }
    closePanel({ restore: false });
    jumpTo(region, { doc, win, reduced: reduced() });
  }

  // ---- Open and close ----
  let opener = null;
  let helpUsed = false; // someone who opened Help has found it: the tour no longer starts on its own here
  function openPanel() {
    if (panel.open || tour.isOpen() || doc.documentElement.classList.contains('tableau-open')) return;
    helpUsed = true;
    win.clearTimeout(idle);
    const active = doc.activeElement;
    opener = active && active !== doc.body ? active : button;
    lastText = '';
    live.textContent = '';
    renderMap(); // measure the layout before the dialog covers it
    view = null;
    local.result = null; // never show a reading from an earlier open as current
    renderMoves();
    panel.dataset.placement = button.dataset.placement ?? 'top-right';
    panel.showModal();
    fitLabels();
    button.setAttribute('aria-expanded', 'true');
    close.focus();
    // Always read the inbox and steer desk too: the scene does not rank failed steer notes.
    void readLocal().catch(() => {});
  }

  function closePanel({ restore = true } = {}) {
    if (!panel.open) return;
    panel.close();
    win.clearTimeout(pendingSay);
    local.seq += 1; // drop any read still in flight
    button.setAttribute('aria-expanded', 'false');
    const back = opener;
    opener = null;
    if (!restore) return;
    const target = back?.isConnected && !back.closest('[hidden], [inert]') ? back : button;
    target.focus({ preventScroll: true });
  }

  button.setAttribute('aria-expanded', 'false');
  button.addEventListener('click', () => bus.emit('help:open'));
  bus.on('help:open', openPanel);
  close.addEventListener('click', () => closePanel());
  panel.addEventListener('cancel', (event) => { event.preventDefault(); closePanel(); });
  // A click on the backdrop (outside the panel box) closes it too.
  panel.addEventListener('click', (event) => {
    if (event.target !== panel) return;
    const r = panel.getBoundingClientRect();
    const inside = event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
    if (!inside) closePanel();
  });
  replay.addEventListener('click', () => { closePanel({ restore: false }); bus.emit('tour:start'); });

  // ---- Keys ----
  // Any other open dialog, sheet, palette or confirm owns the keyboard: native dialogs, and visible ARIA ones.
  const ARIA_DIALOG = '[aria-modal="true"], [role="dialog"], [role="alertdialog"]';
  const otherDialog = () => [...doc.querySelectorAll('dialog[open]')].some((d) => d !== panel && d !== tour.element)
    || [...doc.querySelectorAll(ARIA_DIALOG)].some((d) => d.tagName !== 'DIALOG' && !d.closest('.wave-help-panel, .wave-tour')
      && !d.closest('[hidden], [inert]') && d.getBoundingClientRect().width > 0 && win.getComputedStyle(d).visibility !== 'hidden');
  // In Work on the ACP page, ? is Work's own shortcut list (work/keys.js), which takes it when focus is on the page
  // body, #main or inside #view-acp. Help yields it there, so the two do not race (Help opening first made Work bail
  // on the open overlay). Everywhere else, threads included, ? stays Help's.
  const workTakesHelpKey = (event) => {
    if (mode.getMode() !== 'work') return false;
    const work = doc.getElementById('view-acp');
    if (!work || work.hidden || !doc.querySelector('dialog.work-shortcuts')) return false;
    const target = event.target;
    return target === doc.body || target === doc.getElementById('main') || work.contains(target);
  };
  doc.addEventListener('keydown', (event) => {
    if (panel.open) {
      const key = zoneKey(event);
      if (key && shortcutAllowed(event) && keyed.some((z) => z.key === key)) {
        event.preventDefault();
        jumpZone(key);
      }
      return;
    }
    if (!isHelpKey(event) || tour.isOpen()) return;
    if (workTakesHelpKey(event)) return;
    if (!shortcutAllowed(event, { blockedByDialog: otherDialog() || doc.documentElement.classList.contains('tableau-open') })) return;
    event.preventDefault();
    bus.emit('help:open');
  });

  // ---- Tour ----
  const tour = createTour({ doc, win, settings, reducedMotion: reduced, isEditable, onOpen: () => closePanel({ restore: false }) });
  bus.on('tour:start', () => tour.start());

  let idle = 0;
  function considerTour() {
    win.clearTimeout(idle);
    if (helpUsed || tour.startedThisPage() || settings.get('tourDone') || settings.get('tourDismissedAt') !== null || settings.get('tourOfferedAt') !== null) return;
    idle = win.setTimeout(() => {
      const ok = shouldAutoStart({
        tourDone: settings.get('tourDone'), tourDismissedAt: settings.get('tourDismissedAt'),
        tourOfferedAt: settings.get('tourOfferedAt') ?? null, startedThisPage: tour.startedThisPage(),
        mode: mode.getMode(), tableauOpen: doc.documentElement.classList.contains('tableau-open'),
        editableFocus: isEditable(doc.activeElement), dialogOpen: panel.open || otherDialog(),
        hidden: doc.visibilityState === 'hidden', interacted: settings.userHasInteracted(),
      });
      if (ok) tour.start({ auto: true });
    }, IDLE_MS);
  }
  // The tour waits for a first real interaction, then for a quiet moment, and starts at most once.
  for (const type of ['pointerdown', 'keydown', 'focusout']) doc.addEventListener(type, considerTour, true);
  bus.on('mode:change', considerTour);
}
