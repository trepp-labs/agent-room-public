// The seat sheet: click or Enter on a figure, and a crisp sheet opens beside it (a bottom sheet on a
// phone) with what that seat is doing, its evidence and freshness, and the actions the snapshot
// offers. It reads only the latest scene snapshot; its own reads are the steer queue (for the
// composer) and the proof list (on request). Text goes in through textContent only.
//
// Async rule: every read belongs to one opening of the sheet (`view`) and one operation; an answer
// for an older opening, or for a target that has since changed, is dropped. A steer send is never
// cancelled (the note may already be saved): its outcome is kept for that seat and shown only on
// that seat's sheet.

import {
  ACTIONS, NOTE_ROWS, activityWords, ageOf, formatAge, discColors, evidenceRows, freshnessLine, initials,
  noteHint, noteLine, noteWords, proofWords, readJson, seatActions, seatNotes, steerRules, steerWrite,
} from './actions.js';

export const ANNOUNCE_MS = 1_500;
export const NOTE_POLL_MS = 15_000;
export const PHONE_MAX = 720;
// With no scene answer by then, the sheet stops saying "Reading the room…" and says Unknown.
export const LOADING_MS = 3_000;
const GAP = 12;
const EDGE = 16;
const WIDTH = 380;
const ABOVE_MIN = 280; // the least height worth scrolling in above the figure row
export const NAV_LINE = 'Can’t open that from here yet.'; // said when nothing takes a route request

const EDITABLE = (el) => Boolean(el && (el.isContentEditable
  || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.nodeName)
  || el.getAttribute?.('role') === 'textbox'));

// A DOMRect, or the stage's plain { x, y, width, height }: both become { left, top, width, height }.
const rectOf = (rect) => {
  if (!rect || typeof rect !== 'object') return null;
  const box = { left: rect.left ?? rect.x, top: rect.top ?? rect.y, width: rect.width, height: rect.height };
  return ['left', 'top', 'width', 'height'].every((k) => Number.isFinite(box[k])) ? box : null;
};
const usableRect = (rect) => rectOf(rect) !== null;

export function createSeatSheet({
  doc = globalThis.document,
  win = globalThis.window,
  fetcher = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  timers = { setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (id) => globalThis.clearTimeout(id), setInterval: (...a) => globalThis.setInterval(...a), clearInterval: (id) => globalThis.clearInterval(id) },
  portrait = () => null,
  displayName = (id) => globalThis.__agentRoomNames?.displayName?.(id) ?? null,
  refresh = () => {},
  navigate = () => {},
} = {}) {
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const setAttr = (node, name, value) => {
    if (value === null || value === undefined) { if (node.hasAttribute(name)) node.removeAttribute(name); } else if (node.getAttribute(name) !== String(value)) node.setAttribute(name, value);
  };
  const show = (node, on) => { if (node.hidden === on) node.hidden = !on; };
  const focusInside = (node) => Boolean(doc.activeElement && doc.activeElement !== doc.body && node.contains(doc.activeElement));

  // ---- the sheet, built once -------------------------------------------------------------------
  const root = el('section', 'seat-sheet');
  root.id = 'seat-sheet';
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'false');
  root.setAttribute('aria-labelledby', 'seat-sheet-title');
  root.setAttribute('aria-describedby', 'seat-sheet-activity');
  root.dataset.region = 'seats';

  const head = el('header', 'seat-sheet-head');
  const face = el('span', 'seat-sheet-face');
  face.setAttribute('aria-hidden', 'true');
  const titles = el('div', 'seat-sheet-titles');
  const title = el('h2', 'seat-sheet-title');
  title.id = 'seat-sheet-title';
  title.tabIndex = -1;
  const activity = el('p', 'seat-sheet-activity');
  activity.id = 'seat-sheet-activity';
  const word = el('span', 'seat-sheet-word');
  const about = el('span', 'seat-sheet-about');
  activity.append(word, about);
  titles.append(title, activity);
  head.append(face, titles);

  const facts = el('dl', 'seat-sheet-facts');
  const factRow = (label) => {
    const row = el('div', 'seat-sheet-fact');
    const dt = el('dt', null, label);
    const dd = el('dd');
    row.append(dt, dd);
    facts.append(row);
    return { row, dd };
  };
  const freshness = factRow('Freshness');
  const lastRun = factRow('Last run');

  const actionList = el('ul', 'seat-sheet-actions');
  actionList.setAttribute('aria-label', 'Actions');
  const actionItems = new Map(); // action id -> { li, button, where }
  // Said when a route was asked for and nothing took it (no crossing yet): the sheet stays.
  const navStatus = el('p', 'seat-sheet-nav-status');
  navStatus.hidden = true;

  // Steer composer (same words as the agent-card composer).
  const steer = el('div', 'seat-sheet-steer');
  steer.hidden = true;
  const form = el('form', 'seat-sheet-composer');
  form.id = 'seat-sheet-note';
  form.setAttribute('autocomplete', 'off');
  form.hidden = true;
  const noteLabel = el('label', 'seat-sheet-note-label');
  noteLabel.setAttribute('for', 'seat-sheet-note-text');
  const text = el('textarea', 'seat-sheet-note-text');
  text.id = 'seat-sheet-note-text';
  text.setAttribute('name', 'text');
  text.setAttribute('rows', '2');
  text.setAttribute('aria-describedby', 'seat-sheet-note-hint seat-sheet-note-count seat-sheet-note-banner');
  const count = el('p', 'seat-sheet-note-count');
  count.id = 'seat-sheet-note-count';
  const hint = el('p', 'seat-sheet-note-hint');
  hint.id = 'seat-sheet-note-hint';
  const banner = el('p', 'seat-sheet-note-banner');
  banner.id = 'seat-sheet-note-banner';
  const formActions = el('div', 'seat-sheet-note-actions');
  const send = el('button', 'seat-sheet-note-send', 'Send');
  send.setAttribute('type', 'submit');
  const keys = el('span', 'seat-sheet-note-keys', /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '') ? '⌘ Enter' : 'Ctrl+Enter');
  keys.setAttribute('aria-hidden', 'true');
  const cancel = el('button', 'seat-sheet-note-cancel', 'Cancel');
  cancel.setAttribute('type', 'button');
  formActions.append(send, keys, cancel);
  form.append(noteLabel, text, count, hint, banner, formActions);
  const result = el('p', 'seat-sheet-note-result');
  result.hidden = true;
  const notesBox = el('div', 'seat-sheet-notes-box');
  const notesEmpty = el('p', 'seat-sheet-notes-empty');
  const notesList = el('ul', 'seat-sheet-notes');
  notesBox.append(notesEmpty, notesList);
  steer.append(form, result, notesBox);

  const proof = el('p', 'seat-sheet-proof');
  proof.id = 'seat-sheet-proof';
  proof.hidden = true;
  const proofLabel = el('span', 'seat-sheet-proof-label', 'Proof');
  const proofValue = el('span', 'seat-sheet-proof-value');
  proof.append(proofLabel, proofValue);

  const evidence = el('section', 'seat-sheet-evidence');
  evidence.setAttribute('aria-labelledby', 'seat-sheet-evidence-title');
  const evidenceTitle = el('h3', 'seat-sheet-evidence-title', 'Evidence');
  evidenceTitle.id = 'seat-sheet-evidence-title';
  const evidenceList = el('ul', 'seat-sheet-evidence-list');
  evidence.append(evidenceTitle, evidenceList);

  const foot = el('footer', 'seat-sheet-foot');
  const footHint = el('p', 'seat-sheet-foot-hint', '1–5 act · Esc closes');
  footHint.setAttribute('aria-hidden', 'true');
  const close = el('button', 'seat-sheet-close', 'Close');
  close.setAttribute('type', 'button');
  close.setAttribute('aria-keyshortcuts', 'Escape');
  foot.append(footHint, close);

  const live = el('p', 'seat-sheet-live');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');

  root.append(head, facts, actionList, navStatus, steer, proof, evidence, foot, live);
  (doc.body ?? doc.documentElement).append(root);

  // ---- state -------------------------------------------------------------------------------------
  let snapshot = null;
  let sceneError = '';
  let sceneTimedOut = false; // sceneError came from LOADING_MS, not from the scene lane
  let sceneSeq = -Infinity;
  let seatId = null; // the seat on show, null when closed
  let view = 0; // one per opening; bumps on close and on switching seats
  let reads = null; // AbortController for this opening's reads
  let origin = null; // the element focus returns to on Esc
  let anchor = null; // the rect given with the focus event
  let hintName = ''; // a name from the focus event or the figure's label, until the snapshot names the seat
  let rendered = { actions: '', evidence: '', state: '' };

  let rules = null; // the steer queue's { banner, max } from its last good read
  let rulesFailed = false;
  const notesBySeat = new Map(); // seat -> notes oldest first, from the last applied read or send
  const composer = new Map(); // seat -> { open, draft, sending, result, sentAt }
  const composerOf = (id) => composer.get(id) ?? composer.set(id, { open: false, draft: '', sending: false, result: null }).get(id);
  // A queue read is applied only if no send overlapped it and it is the newest read.
  // Per seat: a write version that moves when a send starts and when it lands, and the sends in
  // flight. A queue read applies a seat's notes only if neither moved for that seat while it ran.
  const writes = new Map(); // seat -> { version, pending }
  const writeOf = (id) => writes.get(id) ?? writes.set(id, { version: 0, pending: 0 }).get(id);
  let readTick = 0;
  let quiet = null; // AbortController for background reads; aborted on the way into work
  let modeTick = 0; // bumped on every mode change; a background read from before it is dropped
  let readApplied = 0;
  let rulesTick = 0;
  const heard = new Map(); // note id -> last state seen, for the pickup announcement
  let notePoll = null;
  let steerReadView = -1;

  let proofState = null; // { taskId, words } for this opening
  let proofTick = 0;

  // ---- announcements: one region update per ANNOUNCE_MS, for this opening only -------------------
  let sayQueue = [];
  let saidAt = -Infinity;
  let sayTimer = null;
  let sayView = 0;
  function say(line) {
    if (sayView !== view) { sayQueue = []; sayView = view; }
    if (sayQueue.at(-1) === line) return;
    sayQueue.push(line);
    if (sayTimer !== null) return;
    sayTimer = timers.setTimeout(() => {
      sayTimer = null;
      if (sayView === view && seatId && sayQueue.length) {
        live.textContent = sayQueue.join(' ');
        saidAt = now(); // only something said holds back the next line
      }
      sayQueue = [];
    }, Math.max(0, saidAt + ANNOUNCE_MS - now()));
  }
  function hush() {
    if (sayTimer !== null) timers.clearTimeout(sayTimer);
    sayTimer = null;
    sayQueue = [];
    live.textContent = '';
  }

  // ---- reading the snapshot ------------------------------------------------------------------------
  const seatOf = () => (Array.isArray(snapshot?.seats) ? snapshot.seats.find((seat) => seat?.id === seatId) ?? null : null);
  const nameOf = (seat) => {
    const given = displayName(seatId);
    return (typeof given === 'string' && given.trim()) || seat?.name || hintName || seatId;
  };

  function scene(detail) {
    if (!detail || typeof detail !== 'object') return;
    if (Number.isFinite(detail.seq)) {
      if (detail.seq < sceneSeq) return;
      sceneSeq = detail.seq;
    }
    if (detail.snapshot && typeof detail.snapshot === 'object') snapshot = detail.snapshot;
    sceneError = detail.error ? String(detail.error) : '';
    sceneTimedOut = false;
    if (seatId) {
      render();
      if (composerOf(seatId).open) readSteer({ background: true });
    }
  }

  // Portrait: the figures kit's if it has one, else initials on the seat colour. Keyed, so a
  // re-render leaves the face alone unless the seat, its colour or its name changed.
  function paintFace(seat, name) {
    const faceKey = `${seatId}|${seat?.color ?? ''}|${name}`;
    if (face.dataset.key !== faceKey) {
      face.dataset.key = faceKey;
      let figure = null;
      try { figure = portrait(seatId); } catch { figure = null; }
      if (figure && figure.nodeType === 1) {
        face.replaceChildren(figure);
        face.dataset.kind = 'figure';
        face.style.removeProperty?.('background');
      } else {
        const { background, ink } = discColors(seat?.color);
        face.textContent = initials(name);
        face.dataset.kind = 'initials';
        face.style.setProperty('--seat-disc', background);
        face.style.setProperty('--seat-ink', ink);
      }
    }
  }

  // ---- render --------------------------------------------------------------------------------------
  function render() {
    if (!seatId) return;
    const held = focusInside(root);
    const seat = seatOf();
    const state = seat ? 'ready' : snapshot || sceneError ? 'unknown' : 'loading';
    root.dataset.state = state;
    const name = nameOf(seat);
    setText(title, name);

    if (state === 'loading') {
      setText(word, 'Reading the room…');
      setText(about, '');
    } else if (!seat) {
      setText(word, 'Unknown');
      setText(about, sceneError && !snapshot ? 'The room read did not answer.' : 'This seat is not in the room’s latest reading.');
    } else {
      const words = activityWords(seat, snapshot);
      setText(word, words.word);
      setText(about, words.about);
      word.dataset.activity = words.state;
    }
    if (state !== 'ready') delete word.dataset.activity;
    show(about, Boolean(about.textContent));

    paintFace(seat, name);

    setText(freshness.dd, state === 'loading' ? '…' : seat ? freshnessLine(seat, snapshot, now()) : 'Unknown');
    const run = seat?.lastRun && typeof seat.lastRun === 'object' && typeof seat.lastRun.id === 'string' ? seat.lastRun : null;
    setText(lastRun.dd, state === 'loading' ? '…' : run ? runWords(run) : 'Unknown');

    paintActions(seat ? seatActions(seat) : [], name);
    paintEvidence(state, seat);
    paintSteer(seat, name);
    paintProof();
    // The first time this opening offers a steer note, read the queue once for its rules and notes.
    if (steerAction() && steerReadView !== view) {
      steerReadView = view;
      readSteer();
    }

    // A re-render never pulls focus in; it only repairs focus it removed from under the user.
    if (held && !focusInside(root)) title.focus();
    if (root.dataset.layout === 'anchored') place();
  }

  function runWords(run) {
    const age = ageOf(run.createdAt, now());
    return [run.state, age === null ? '' : `started ${formatAge(age)}`].filter(Boolean).join(' · ') || 'Known';
  }
  const links = () => [...(evidenceList.querySelectorAll?.('a') ?? [])];

  function paintActions(actions, name) {
    const key = JSON.stringify(actions.map((a) => [a.id, a.target]));
    setAttr(actionList, 'aria-label', `Actions for ${name}`);
    show(actionList, actions.length > 0);
    if (key === rendered.actions) {
      for (const action of actions) syncAction(action, name);
      return;
    }
    rendered.actions = key;
    const present = new Set(actions.map((a) => a.id));
    for (const [id, item] of actionItems) {
      if (!present.has(id)) { item.li.remove(); actionItems.delete(id); }
    }
    let cursor = actionList.firstElementChild;
    for (const action of actions) {
      let item = actionItems.get(action.id);
      if (!item) item = buildAction(action);
      // A retargeted action (another thread, task or run) is a new control: old answers do not apply.
      if (item.target !== action.target) {
        item.target = action.target;
        if (action.id === 'proof') proofState = null;
      }
      if (item.li !== cursor) actionList.insertBefore(item.li, cursor);
      cursor = item.li.nextElementSibling;
      syncAction(action, name);
    }
  }

  function buildAction(action) {
    const li = el('li', 'seat-sheet-action');
    li.dataset.action = action.id;
    const button = el('button', 'seat-sheet-act');
    button.setAttribute('type', 'button');
    button.dataset.action = action.id;
    button.setAttribute('aria-keyshortcuts', action.key);
    const kbd = el('kbd', 'seat-sheet-key', action.key);
    kbd.setAttribute('aria-hidden', 'true');
    const label = el('span', 'seat-sheet-act-label', action.label);
    button.append(kbd, label);
    const where = el('span', 'seat-sheet-act-where', action.where ?? '');
    where.setAttribute('aria-hidden', 'true');
    button.append(where);
    if (action.id === 'steer') button.setAttribute('aria-controls', 'seat-sheet-note');
    if (action.id === 'proof') button.setAttribute('aria-controls', 'seat-sheet-proof');
    button.addEventListener('click', () => trigger(action.id));
    li.append(button);
    const item = { li, button, where, target: action.target, action };
    actionItems.set(action.id, item);
    return item;
  }

  function syncAction(action, name) {
    const item = actionItems.get(action.id);
    item.action = action;
    setText(item.where, action.where ?? '');
    show(item.where, Boolean(action.where));
    if (action.id === 'steer') {
      setAttr(item.button, 'aria-expanded', String(Boolean(composerOf(seatId).open)));
      setAttr(item.button, 'aria-label', `Leave a note for ${name}`);
    } else if (action.id === 'proof') {
      setAttr(item.button, 'aria-expanded', String(Boolean(proofState)));
    } else {
      setAttr(item.button, 'aria-label', `${action.label}, opens ${action.external ? 'the Deck in a new tab' : action.where}`);
    }
  }

  function paintEvidence(state, seat) {
    const rows = state === 'ready' ? evidenceRows(seat, now()) : [];
    const key = state === 'loading' ? 'loading' : JSON.stringify(rows.map((row) => [row.key, row.age]));
    if (key === rendered.evidence) return;
    rendered.evidence = key;
    const focusedKey = focusInside(evidenceList) ? doc.activeElement.dataset?.key : null;
    const items = rows.map((row) => {
      const li = el('li', 'seat-sheet-ev');
      const top = el('p', 'seat-sheet-ev-meta');
      const source = el('span', 'seat-sheet-ev-source', row.source);
      const age = el('time', 'seat-sheet-ev-age', row.age);
      if (row.at) age.setAttribute('datetime', row.at);
      top.append(source, age);
      const words = el('p', 'seat-sheet-ev-text', row.text);
      li.append(top, words);
      if (row.href) {
        const link = el('a', 'seat-sheet-ev-link', 'Open');
        link.setAttribute('href', row.href);
        link.dataset.key = row.key;
        link.setAttribute('aria-label', `Open ${row.source} evidence: ${row.text}`);
        if (!row.href.startsWith('#')) {
          link.setAttribute('target', '_blank');
          link.setAttribute('rel', 'noopener noreferrer');
        } else {
          // A room route is a move: ask the navigation owner, as the actions do.
          link.addEventListener('click', (event) => {
            if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            go(row.href);
          });
        }
        top.append(link);
      }
      return li;
    });
    // While loading, the heading already says "Reading the room…"; the list holds a mark, not the words twice.
    if (state === 'loading') items.push(el('li', 'seat-sheet-ev seat-sheet-ev-empty', '…'));
    else if (!items.length) items.push(el('li', 'seat-sheet-ev seat-sheet-ev-empty', 'Unknown'));
    evidenceList.replaceChildren(...items);
    if (focusedKey) {
      const again = links().find((a) => a.dataset.key === focusedKey);
      if (again) again.focus();
    }
  }

  // ---- steer ---------------------------------------------------------------------------------------
  const steerAction = () => actionItems.get('steer')?.action ?? null;
  const away = (seat) => !seat || seat.activity === 'unknown';

  function paintSteer(seat, name) {
    const offered = Boolean(steerAction());
    const own = composerOf(seatId);
    const known = notesBySeat.get(seatId) ?? [];
    // The note area shows while writing, or when this seat has notes to report.
    show(steer, offered && (own.open || own.sending || Boolean(own.result) || known.length > 0));
    if (!offered) {
      show(form, false);
      stopNotePoll();
      return;
    }
    const ready = Boolean(rules);
    show(form, own.open);
    setText(noteLabel, `Note for ${name}`);
    if (ready && text.maxLength !== rules.max) text.maxLength = rules.max;
    if (text.disabled === ready) text.disabled = !ready;
    if (text.readOnly !== own.sending) text.readOnly = own.sending;
    setText(count, ready ? `${(text.value ?? '').length} / ${rules.max}` : '');
    setText(hint, noteHint(name, away(seat)));
    setText(banner, ready ? rules.banner : '');
    setText(send, own.sending ? 'Sending…' : ['failed', 'unsure'].includes(own.result?.kind) ? 'Retry' : 'Send');
    setAttr(send, 'aria-disabled', own.sending || !ready ? 'true' : null);
    setText(result, own.result?.text ?? '');
    setAttr(result, 'data-kind', own.result?.kind ?? null);
    show(result, Boolean(own.result));

    const notes = (notesBySeat.get(seatId) ?? []).slice(-NOTE_ROWS).reverse();
    let quiet = '';
    if (!ready) quiet = rulesFailed ? 'The steer queue did not answer. Notes can be left once it does.' : 'Reading notes…';
    else if (!notes.length) quiet = `No notes for ${name} yet.`;
    setText(notesEmpty, quiet);
    show(notesEmpty, Boolean(quiet));
    setAttr(notesList, 'aria-label', `Latest notes for ${name}`);
    const items = new Map([...notesList.children].map((item) => [item.dataset.id, item]));
    let cursor = notesList.firstElementChild;
    for (const note of notes) {
      const { icon, words } = noteWords(note, name, away(seat));
      const key = JSON.stringify([words, note.text]);
      let item = items.get(note.id);
      items.delete(note.id);
      if (!item) {
        item = el('li', 'seat-sheet-note');
        item.dataset.id = note.id;
      }
      if (item.dataset.key !== key) {
        item.dataset.key = key;
        item.dataset.state = note.state ?? 'queued';
        const status = el('p', 'seat-sheet-note-status');
        const mark = el('span', null, icon);
        mark.setAttribute('aria-hidden', 'true');
        status.append(mark, ` ${words}`);
        item.replaceChildren(status, el('p', 'seat-sheet-note-said', note.text));
      }
      if (item !== cursor) notesList.insertBefore(item, cursor);
      cursor = item.nextElementSibling;
    }
    for (const item of items.values()) item.remove();
    // A queued note is re-read while the sheet is open, so "Picked up" can show; nothing else polls.
    if (notes.some((note) => note.state === 'queued')) startNotePoll(); else stopNotePoll();
  }

  // Work mode never polls: the poll stops there and the queue is re-read on the way back to place.
  const working = () => doc.documentElement?.dataset?.roomMode === 'work';
  function startNotePoll() {
    if (notePoll !== null || working()) return;
    notePoll = timers.setInterval(() => { if (!doc.hidden && seatId && steerAction()) readSteer({ background: true }); }, NOTE_POLL_MS);
  }
  function stopNotePoll() {
    if (notePoll !== null) timers.clearInterval(notePoll);
    notePoll = null;
  }

  // A background read ends with the opening or on the way into work, whichever comes first.
  // Where AbortSignal.any is missing, only quiet.signal is passed: the fallback is safe because
  // open() and hide() abort `quiet` along with `reads`, so the opening still ends it.
  function quietSignal() {
    if (!quiet) quiet = new AbortController();
    const both = [reads?.signal, quiet.signal].filter(Boolean);
    return both.length > 1 && typeof AbortSignal?.any === 'function' ? AbortSignal.any(both) : both[both.length - 1];
  }

  // Reads the whole queue for the rules and this seat's notes. Dropped if the sheet moved on, a send
  // overlapped it, or a newer read already landed.
  // background: a read nobody just asked for (the poll, a scene update, the return to place). In
  // work it is not made, and one already in flight is dropped if the mode changed meanwhile.
  async function readSteer({ background = false } = {}) {
    if (background && working()) return null;
    const tick = ++readTick;
    const mine = view;
    const modeAt = modeTick;
    const before = new Map([...writes].map(([id, w]) => [id, `${w.version}:${w.pending}`]));
    const data = await readJson('/api/steer', fetcher, background ? quietSignal() : reads?.signal);
    if (mine !== view || !seatId) return null;
    if (background && (modeAt !== modeTick || working())) return null;
    const got = steerRules(data);
    if (!got) {
      if (!rules) { rulesFailed = true; render(); }
      return null;
    }
    if (tick > rulesTick) {
      rulesTick = tick;
      rules = got;
      rulesFailed = false;
    }
    if (tick > readApplied) {
      readApplied = tick;
      const name = nameOf(seatOf());
      for (const seat of data.seats) {
        if (typeof seat?.id !== 'string') continue;
        const w = writes.get(seat.id);
        const moved = w && (w.pending > 0 || before.get(seat.id) !== `${w.version}:${w.pending}`);
        if (moved) continue; // a send for this seat overlapped the read; its own answer stands
        const notes = seatNotes(data, seat.id);
        for (const note of notes) {
          if (seat.id === seatId && heard.get(note.id) === 'queued' && note.state === 'picked-up') say(`${name} picked up your note.`);
          heard.set(note.id, note.state);
        }
        notesBySeat.set(seat.id, notes);
      }
    }
    render();
    return data;
  }

  function openComposer(focus) {
    const own = composerOf(seatId);
    own.open = true;
    render();
    if (!rules) {
      readSteer().then(() => {
        // Rules arrived later: move focus only if it is still on the button that asked.
        if (rules && seatId && composerOf(seatId).open && doc.activeElement === actionItems.get('steer')?.button) text.focus();
      });
    }
    if (focus && rules) text.focus();
  }

  function closeComposer() {
    if (!seatId) return;
    const inside = focusInside(form);
    composerOf(seatId).open = false;
    render();
    if (inside) actionItems.get('steer')?.button.focus();
  }

  async function submit() {
    const id = seatId;
    if (!id || !steerAction()) return;
    const own = composerOf(id);
    if (own.sending || !rules) return;
    const draft = text.value ?? '';
    const line = noteLine(draft);
    const seat = seatOf();
    const name = nameOf(seat);
    if (!line || line.length > rules.max) {
      own.result = { kind: 'empty', text: line ? `A steer note is limited to ${rules.max} characters.` : 'Write the note first.' };
      render();
      text.focus();
      return;
    }
    own.sending = true;
    own.result = { kind: 'sending', text: `Sending to ${name}…` };
    const w = writeOf(id);
    w.pending += 1;
    w.version += 1;
    render();
    const reply = await steerWrite(id, line, fetcher);
    w.pending -= 1;
    w.version += 1;
    own.sending = false;
    const current = seatId === id;
    if (reply.outcome === 'sent') {
      own.result = null;
      if (own.draft === draft) own.draft = '';
      const notes = (notesBySeat.get(id) ?? []).filter((note) => note.id !== reply.note.id);
      notesBySeat.set(id, [...notes, reply.note]);
      heard.set(reply.note.id, heard.get(reply.note.id) ?? reply.note.state);
      if (current) {
        if (text.value === draft) text.value = '';
        say(`Note for ${name}: ${noteWords(reply.note, name, away(seatOf())).words}.`);
        const inside = focusInside(form);
        own.open = false;
        render();
        if (inside) actionItems.get('steer')?.button.focus();
      }
      return;
    }
    own.result = reply.outcome === 'failed'
      ? { kind: 'failed', text: `Not sent · ${reply.reason}` }
      : { kind: 'unsure', text: 'Not sure it arrived. Check the notes below: retrying may queue it twice.' };
    if (current) {
      say(`Note for ${name}: ${own.result.text}`);
      render();
      // The outcome sits under the buttons; in a sheet scrolled for room it could land below the
      // fold, so it is brought into view (inside the sheet only; focus stays where it is).
      result.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      // Delivery could not be established: show the queue as it stands so Warren can check. The
      // note's words alone cannot prove which note is this one, so the draft stays either way.
      if (reply.outcome === 'unsure') readSteer();
    }
  }

  // ---- proof ---------------------------------------------------------------------------------------
  function paintProof() {
    const offered = actionItems.has('proof');
    if (!offered) proofState = null;
    show(proof, Boolean(proofState));
    setText(proofValue, proofState?.words ?? '');
    setAttr(proof, 'aria-busy', proofState?.loading ? 'true' : null);
  }

  async function toggleProof() {
    const item = actionItems.get('proof');
    if (!item) return;
    if (proofState) { proofState = null; render(); return; }
    const taskId = item.target;
    const mine = view;
    const tick = ++proofTick;
    proofState = { taskId, words: 'Reading…', loading: true };
    render();
    const data = taskId ? await readJson('/api/proof', fetcher, reads?.signal) : null;
    const tasks = Array.isArray(data?.tasks) ? data.tasks : null;
    // Dropped if the sheet moved on, the row was closed, or the task changed under it.
    if (mine !== view || tick !== proofTick || !proofState || actionItems.get('proof')?.target !== taskId) return;
    const words = proofWords(tasks, taskId);
    proofState = { taskId, words, loading: false };
    render();
    say(`Proof: ${words}.`);
  }

  // ---- actions -------------------------------------------------------------------------------------
  // Clears the line on screen and in the live region, including an announcement still waiting.
  // A live region that said it is emptied, not rewritten: rewriting would say its neighbours again.
  function clearNavStatus() {
    navStatus.hidden = true;
    navStatus.textContent = '';
    sayQueue = sayQueue.filter((line) => line !== NAV_LINE);
    if (live.textContent.includes(NAV_LINE)) live.textContent = '';
  }

  function trigger(id) {
    const item = actionItems.get(id);
    if (!item || !seatId) return;
    clearNavStatus(); // the last "can't open" belongs to the last action only
    if (id === 'steer') {
      if (composerOf(seatId).open) closeComposer(); else openComposer(true);
    } else if (id === 'proof') {
      toggleProof();
    } else if (item.action.external) {
      hide(false);
      win.open?.(item.action.to, '_blank', 'noopener,noreferrer');
    } else if (id === 'inbox-ask' && openInbox()) {
      // The room's one inbox, where asks are answered (it has no way yet to open on one item).
    } else {
      go(item.action.to);
    }
  }

  // One navigation owner (W1-CROSSING #255): the sheet only asks, with 'room:navigate', and never
  // writes the route itself. The crossing marks the request `handled` while the event is dispatched;
  // only then does the sheet close and step out of the entrance (the move is happening). An
  // unhandled request dismisses nothing: the sheet and the entrance stay, and say so in one line.
  function go(hash) {
    const from = win.location?.hash || '#/';
    if (from === hash) { hide(true); return; } // already there
    const request = { from, to: hash, via: 'seat-sheet' };
    navigate(request);
    if (request.handled === true) {
      hide(false);
      leaveEntrance();
      return;
    }
    navStatus.textContent = NAV_LINE;
    navStatus.hidden = false;
    // Into view, then the control that asked back into view: when both fit, both show; when not,
    // focus wins (the live region still says it). Focus itself does not move.
    navStatus.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const asked = doc.activeElement;
    if (asked && asked !== root && root.contains?.(asked)) asked.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    say(NAV_LINE);
  }

  function leaveEntrance() {
    if (!doc.documentElement?.classList?.contains('tableau-open')) return;
    const exit = doc.getElementById?.('tableau-enter');
    if (exit && typeof exit.click === 'function') exit.click();
  }

  function openInbox() {
    const opener = doc.getElementById?.('lane9-open');
    if (!opener || opener.hidden || opener.disabled || typeof opener.click !== 'function') return false;
    hide(false);
    // The inbox is a modal on a body child; over the entrance it would block the room while the
    // tableau keeps it invisible. Step out first, as for a route.
    leaveEntrance();
    opener.click();
    return true;
  }

  // ---- open, place, close --------------------------------------------------------------------------
  function figureFor(id) {
    if (origin?.isConnected && !origin.hidden) return origin;
    // The figure was replaced: the seat's live figure, or a focusable control inside it.
    const found = doc.querySelector?.(`[data-seat="${id}"], [data-agent="${id}"]`);
    if (!found || found.hidden) return null;
    const focusable = (node) => node && typeof node.focus === 'function' && (node.nodeName === 'BUTTON' || node.nodeName === 'A' || node.tabIndex >= 0);
    return focusable(found) ? found : [...(found.querySelectorAll?.('button, a[href], [tabindex]') ?? [])].find((node) => focusable(node) && node.tabIndex >= 0) ?? null;
  }

  function open(id, detail = {}) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return;
    const given = [detail.el, detail.origin, detail.trigger].find((node) => node && node.nodeType === 1 && typeof node.focus === 'function');
    // The focused element counts as the figure only if it belongs to this seat.
    const active = doc.activeElement;
    const ofSeat = (node) => node?.closest?.(`[data-seat="${id}"], [data-agent="${id}"]`);
    const fallback = active && active !== doc.body && !root.contains(active) && !EDITABLE(active) && ofSeat(active) ? active : null;
    origin = given ?? fallback ?? (seatId === id ? origin : null);
    const label = [detail.name, origin?.getAttribute?.('aria-label'), origin?.textContent]
      .find((value) => typeof value === 'string' && value.trim() && value.trim().length <= 60);
    hintName = label ? label.trim() : '';
    anchor = rectOf(detail.rect);
    if (seatId === id && !root.hidden) {
      render();
      place();
      title.focus();
      return;
    }
    if (seatId) composerOf(seatId).draft = text.value ?? '';
    clearNavStatus();
    view += 1;
    reads?.abort();
    reads = new AbortController();
    quiet?.abort(); // background reads end with their opening too (AbortSignal.any may be missing)
    quiet = null;
    hush();
    stopNotePoll();
    seatId = id;
    proofState = null;
    rendered = { actions: '', evidence: '', state: '' };
    for (const item of actionItems.values()) item.li.remove();
    actionItems.clear();
    text.value = composerOf(id).draft;
    // Only our own timeout is retried on a new opening; an error the scene lane reported stands.
    if (!snapshot && sceneTimedOut) { sceneError = ''; sceneTimedOut = false; }
    root.hidden = false;
    root.dataset.enter = '';
    timers.setTimeout(() => { delete root.dataset.enter; }, 240);
    render();
    place();
    title.focus();
    if (!snapshot) {
      refresh();
      const mine = view;
      timers.setTimeout(() => {
        if (view !== mine || snapshot || sceneError) return;
        sceneError = 'The room read did not answer.';
        sceneTimedOut = true;
        render();
      }, LOADING_MS);
    }
  }

  function hide(restore) {
    if (!seatId) return;
    const held = focusInside(root) || doc.activeElement === doc.body || !doc.activeElement;
    composerOf(seatId).draft = text.value ?? '';
    const target = restore && held ? figureFor(seatId) : null;
    view += 1;
    reads?.abort();
    reads = null;
    quiet?.abort();
    quiet = null;
    hush();
    stopNotePoll();
    seatId = null;
    proofState = null;
    clearNavStatus();
    root.hidden = true;
    if (target) target.focus();
  }

  function place() {
    if (!seatId) return;
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    const live = origin?.isConnected && typeof origin.getBoundingClientRect === 'function' ? origin.getBoundingClientRect() : null;
    const rect = usableRect(live) && (live.width || live.height) ? rectOf(live) : anchor;
    if (!rect || vw <= PHONE_MAX) {
      root.dataset.layout = 'bottom';
      root.style.removeProperty?.('left');
      root.style.removeProperty?.('top');
      root.style.removeProperty?.('--seat-sheet-above');
      // Above the on-screen keyboard, and never taller than what is visible.
      const vv = win.visualViewport;
      const lift = vv ? Math.max(0, vh - (vv.height + vv.offsetTop)) : 0;
      const visible = vv ? vv.height : vh;
      root.style.setProperty('--seat-sheet-lift', `${Math.round(lift)}px`);
      root.style.setProperty('--seat-sheet-room', `${Math.max(160, Math.round(visible - 24))}px`);
      return;
    }
    root.dataset.layout = 'anchored';
    const width = Math.min(WIDTH, vw - EDGE * 2);
    // Clear of the figure row: the sheet's foot sits above the figure's head, so it never covers a
    // neighbouring figure or its name plate. A sheet taller than the room above (the composer open)
    // scrolls inside it, when that room is a usable height; otherwise it sits level with the figure.
    const above = Math.floor(rect.top - GAP - EDGE);
    if (above >= ABOVE_MIN) root.style.setProperty('--seat-sheet-above', `${above}px`);
    else root.style.removeProperty?.('--seat-sheet-above');
    const box = root.getBoundingClientRect?.();
    const height = Math.min(box?.height || 0, vh - EDGE * 2);
    let left = rect.left + rect.width + GAP;
    if (left + width > vw - EDGE) left = rect.left - GAP - width;
    left = Math.min(Math.max(EDGE, left), vw - EDGE - width);
    let top = height > 0 && rect.top - GAP - height >= EDGE ? rect.top - GAP - height : rect.top;
    top = Math.min(Math.max(EDGE, top), Math.max(EDGE, vh - EDGE - height));
    root.style.setProperty('left', `${Math.round(left)}px`);
    root.style.setProperty('top', `${Math.round(top)}px`);
  }

  // ---- keyboard and pointer --------------------------------------------------------------------------
  function focusables() {
    const list = [title];
    for (const { button } of actionItems.values()) list.push(button);
    if (!steer.hidden && !form.hidden) list.push(text, send, cancel);
    list.push(...links());
    list.push(close);
    return list.filter((node) => !node.hidden && !node.disabled);
  }

  root.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || !seatId) return;
    const target = event.target;
    // Keys by event.code, so layouts and macOS Option combinations behave.
    if (event.code === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      hide(true); // the draft is kept for this seat; Cancel closes only the composer
      return;
    }
    if ((event.code === 'Enter' || event.code === 'NumpadEnter') && (event.ctrlKey || event.metaKey) && target === text) {
      event.preventDefault();
      submit();
      return;
    }
    if (event.code === 'Tab') {
      const list = focusables();
      const at = list.indexOf(doc.activeElement);
      if (event.shiftKey && at <= 0) { event.preventDefault(); list.at(-1).focus(); }
      else if (!event.shiftKey && at === list.length - 1) { event.preventDefault(); list[0].focus(); }
      return;
    }
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || EDITABLE(target)) return;
    const digit = /^(?:Digit|Numpad)([1-5])$/.exec(event.code ?? '')?.[1];
    const action = digit && ACTIONS.find((item) => item.key === digit);
    if (action && actionItems.has(action.id)) {
      event.preventDefault();
      trigger(action.id);
    }
  });

  form.addEventListener('submit', (event) => { event.preventDefault(); submit(); });
  text.addEventListener('input', () => {
    if (!seatId) return;
    composerOf(seatId).draft = text.value ?? '';
    if (rules) setText(count, `${(text.value ?? '').length} / ${rules.max}`);
  });
  cancel.addEventListener('click', () => closeComposer());
  close.addEventListener('click', () => hide(true));

  const outside = (event) => {
    if (!seatId) return;
    const target = event.target;
    if (root.contains(target) || origin?.contains?.(target)) return;
    hide(false);
  };
  doc.addEventListener('pointerdown', outside, true);
  const replace = () => place();
  win.addEventListener?.('resize', replace);
  win.addEventListener?.('scroll', replace, true);
  win.visualViewport?.addEventListener?.('resize', replace);
  win.visualViewport?.addEventListener?.('scroll', replace);

  return {
    root,
    open,
    close: (restore = true) => hide(restore),
    scene,
    // The room changed mode ('mode:change'): leaving work re-reads the queue, entering it stops the poll.
    mode(to) {
      modeTick += 1;
      if (to === 'work') { stopNotePoll(); quiet?.abort(); quiet = null; return; }
      if (to === 'place' && seatId && steerAction()) readSteer({ background: true });
    },
    // A portrait source arrived late (the figures module loads after mount): redraw the face only.
    repaint() {
      if (!seatId) return;
      const seat = seatOf();
      face.dataset.key = '';
      paintFace(seat, nameOf(seat));
    },
    navigate: () => hide(false),
    get seat() { return seatId; },
    destroy() {
      hide(false);
      doc.removeEventListener('pointerdown', outside, true);
      win.removeEventListener?.('resize', replace);
      win.removeEventListener?.('scroll', replace, true);
      win.visualViewport?.removeEventListener?.('resize', replace);
      win.visualViewport?.removeEventListener?.('scroll', replace);
      root.remove();
    },
  };
}
