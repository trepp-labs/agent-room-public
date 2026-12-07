// The end of the day, and the room's things.
//
// Retro: in the evening (W1-ROOMS 'room:time', or the Pacific clock when that lane is absent) the
// seats that recorded work today gather at the table, and a short card says what finished, what is
// still open, what waits on Warren and who did what. It opens by itself at most once per house day,
// only in place mode, only in a visible tab, never over another dialog or a control in use. Bus
// 'retro:open' opens it on request (help, palette, or the ledge's own button). Copy summary writes
// to the clipboard and nowhere else.
//
// Props: ambient objects a seat may pick up after the room has itself watched it idle for ten
// minutes. One seat at a time plays one short action, then rests. Two shelf secrets open receipts.
//
// No animation-frame loop, no polling of the scene: motion is CSS, data arrives on 'scene:update',
// and /api/day-retro is read on demand (opening, a receipt) or at most every five minutes while the
// room is visible in place mode.

import { AMBIENT, PROPS, drawProp, propFor } from './props.js';
import {
  contributorsOf, countText, createIdleTracker, dayLabel, eveningFromRoomTime, focusInUse, houseDayKey,
  DAY_STARTS_AT, isEveningHour, mayAutoOpen, pacificClock, nameOf, normalizeMoments, otherModalOpen, sceneMomentsReadable, sections,
  summaryText, unknownSources,
} from './retro.js';

// The house day the retro last opened by itself. A lane setting through core settings.define
// (#263); until core has define, it lives in memory for this page only.
const SHOWN_SETTING = 'retroShownOn';
const isShownDay = (value) => value === null || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));
const REFRESH_MS = 5 * 60_000;
const REQUEST_MS = 3_000; // an honest Unknown within about three seconds, never a long wait
const ACTION_MS = 6_000; // the longest prop action in index.css, plus its rest
// The room boots many lanes at once. This lane reads nothing on its own and opens nothing by itself
// for its first seconds, so the server and the page are free while the room comes up. A request
// (the button, retro:open, a receipt) is answered at once.
const QUIET_MS = 10_000;
// TOP DAWG ruling: the figures kit is the ES module figures.js, imported directly (safe in any mount order).
const FIGURES_URL = '/ui/wave/figures/figures.js';

export function createRetro({ bus, mode, settings }, {
  doc = document, win = window, fetcher = globalThis.fetch?.bind(globalThis), clock = () => Date.now(),
  loadFigures = () => import(FIGURES_URL),
} = {}) {
  const html = doc.documentElement;
  let memoryShownOn = null;
  let persisted = false;
  try {
    if (typeof settings?.define === 'function') { settings.define(SHOWN_SETTING, null, isShownDay); persisted = true; }
  } catch { /* a clash or an old core: memory only */ }
  let latestSnapshot = null;
  let roomEvening = null;
  let liveMoments = [];
  let retro = null;
  let readAt = -Infinity;
  let reading = null;
  let readSeq = 0;
  let figuresPromise = null;
  let showing = 0; // bumps on every open and close, so a late render can tell it is stale
  let disposed = false;
  const tracker = createIdleTracker();
  const played = new Map(); // seat -> idle spell already played
  let acting = null; // { seat, prop, node }

  const isPlace = () => mode.getMode() === 'place';
  const reduced = () => settings?.reducedMotion?.() === true;

  // ---- data -------------------------------------------------------------------------------------
  // One read at a time. Every caller that arrives while it runs shares it, so a receipt and the
  // gathering opened together get the same answer and nobody is handed a stale one.
  function readRetro() {
    if (reading) return reading.promise;
    const mine = ++readSeq;
    const controller = new AbortController();
    const timer = win.setTimeout(() => controller.abort(), REQUEST_MS);
    const promise = (async () => {
      try {
        const response = await fetcher('/api/day-retro', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error('read failed');
        const data = await response.json();
        if (typeof data?.date !== 'string' || !Array.isArray(data.seats)) throw new Error('bad retro');
        if (mine === readSeq && !disposed) { retro = data; readAt = clock(); if (isPlace() && !doc.hidden) paintCoins(); }
        return mine === readSeq ? data : retro;
      } catch {
        return mine === readSeq ? null : retro;
      } finally {
        win.clearTimeout(timer);
        if (reading?.controller === controller) reading = null;
      }
    })();
    reading = { controller, promise };
    return promise;
  }

  function moments() {
    if (!retro) return null;
    // No durable record of today's moments, or no Board behind it: Unknown, never a short list.
    if (!sceneMomentsReadable(latestSnapshot)) return null;
    const scene = latestSnapshot.events;
    // SCENE lists events from Pacific midnight. Between midnight and 06:00 the house day began on
    // the previous date, so its evening is missing: say Unknown rather than show a short list.
    if (pacificClock(clock()).hour < DAY_STARTS_AT) return null;
    const range = { start: Date.parse(retro.window?.start), end: Date.parse(retro.window?.end), now: clock(), date: retro.date };
    return normalizeMoments([...scene, ...liveMoments], range);
  }

  // ---- figures (the W1-FIGURES kit, loaded when first needed) -------------------------------------
  function figures() {
    figuresPromise ??= loadFigures().then((kit) => (typeof kit?.figure === 'function' ? kit : null)).catch(() => null);
    return figuresPromise;
  }

  function figureNode(kit, seat, pose, size) {
    if (kit) {
      try {
        return kit.figure(seat.id, { pose, size, still: true, document: doc, seat: { name: seat.name, color: seat.color ?? undefined } });
      } catch { /* fall through to the plain token */ }
    }
    const token = doc.createElement('span');
    token.className = 'wr-token';
    token.setAttribute('aria-hidden', 'true');
    if (seat.color) token.style.setProperty('--wr-seat', seat.color);
    token.textContent = (seat.name || seat.id).split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
    return token;
  }

  // ---- the gathering ----------------------------------------------------------------------------
  const dialog = doc.createElement('dialog');
  dialog.className = 'wave-retro';
  dialog.setAttribute('aria-labelledby', 'wave-retro-title');
  dialog.setAttribute('aria-describedby', 'wave-retro-when');
  dialog.tabIndex = -1;
  const frame = doc.createElement('div');
  frame.className = 'wr-frame';
  dialog.append(frame);
  doc.body.append(dialog);

  // Closing invalidates any open still in flight, synchronously: the dialog's close event is
  // queued, and a quick reopen must not be undone by it.
  let opener = null; // what had focus when the retro was asked for
  function closeRetro({ restore = true } = {}) {
    showing += 1;
    if (!dialog.open) return;
    const inside = dialog.contains(doc.activeElement) || doc.activeElement === dialog;
    dialog.close();
    // Focus goes back to the opener only if it was still inside the dialog; work mode keeps its own.
    if (restore && inside && opener?.isConnected && typeof opener.focus === 'function') opener.focus();
  }
  dialog.addEventListener('cancel', () => { showing += 1; });
  dialog.addEventListener('close', () => {
    if (dialog.open) return; // reopened before this queued event ran
    frame.replaceChildren();
    html.removeAttribute('data-retro-open');
    bus.emit('retro:gathering', { open: false, seats: [] });
  });
  // Esc belongs to the open dialog: close it here so no page-level Esc handler sees it first.
  dialog.addEventListener('keydown', (event) => {
    if (event.code !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeRetro();
  });
  // A click on the backdrop (outside the frame) closes it, like Esc.
  dialog.addEventListener('click', (event) => { if (event.target === dialog) closeRetro(); });

  function shownOn() {
    if (persisted) {
      try { return settings.get(SHOWN_SETTING) ?? memoryShownOn; } catch { /* memory below */ }
    }
    return memoryShownOn;
  }
  function markShown(date) {
    memoryShownOn = date;
    if (persisted) {
      try { settings.set(SHOWN_SETTING, date); } catch { /* memory holds it for this page */ }
    }
  }

  function text(tag, className, value) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    node.textContent = value;
    return node;
  }

  function linkOrText(item) {
    if (!item.href) return text('span', 'wr-item-title', item.text);
    const a = doc.createElement('a');
    a.className = 'wr-item-title';
    a.href = item.href;
    a.textContent = item.text;
    if (!item.href.startsWith('#')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
    // A room link asks the navigation owner (CROSSING) to move. This lane never writes the hash,
    // and a request nobody handles closes nothing: the card stays as it was.
    a.addEventListener('click', (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      bus.emit('room:navigate', { from: win.location.hash || '#/', to: item.href, via: 'retro' });
    });
    return a;
  }

  function renderCard(data, kit, list) {
    const crew = data.seats.filter((seat) => contributorsOf(data, list ?? []).has(seat.id));
    const header = doc.createElement('header');
    header.className = 'wr-head';
    header.append(text('p', 'wr-kicker', 'End of day'));
    const title = text('h2', 'wr-title', 'Today’s retro');
    title.id = 'wave-retro-title';
    header.append(title, text('p', 'wr-when', `${dayLabel(data)} · since 6:00 AM Pacific`));
    header.lastChild.id = 'wave-retro-when';

    // The table: the seats with recorded work today, side by side. Not a circle: a circle means a
    // live discussion, and this is a look back.
    const scene = doc.createElement('div');
    scene.className = 'wr-scene';
    scene.setAttribute('role', 'group');
    scene.setAttribute('aria-label', crew.length ? `At the table: ${crew.map((s) => s.name).join(', ')}` : 'Nobody at the table');
    const row = doc.createElement('ul');
    row.className = 'wr-crew';
    crew.forEach((seat, i) => {
      const li = doc.createElement('li');
      li.className = 'wr-seat';
      li.style.setProperty('--i', String(i));
      li.style.setProperty('--from', i < crew.length / 2 ? '-1' : '1');
      if (seat.color) li.style.setProperty('--wr-seat', seat.color);
      const art = doc.createElement('span');
      art.className = 'wr-figure';
      art.setAttribute('aria-hidden', 'true');
      art.append(figureNode(kit, seat, 'standing', 150));
      li.append(text('span', 'wr-name', seat.name), art);
      row.append(li);
    });
    const table = doc.createElement('div');
    table.className = 'wr-table';
    table.setAttribute('aria-hidden', 'true');
    scene.append(row, table);
    if (!crew.length) scene.append(text('p', 'wr-empty', 'No seat recorded work today.'));

    const body = doc.createElement('div');
    body.className = 'wr-body';
    for (const section of sections(data, list)) {
      const box = doc.createElement('section');
      box.className = `wr-section wr-sec-${section.key}`;
      const h = text('h3', 'wr-section-title', section.title);
      h.append(text('span', 'wr-count', countText(section.count)));
      box.append(h);
      if (section.items === null) {
        box.append(text('p', 'wr-unknown', 'Unknown: could not be read.'));
      } else if (!section.items.length) {
        box.append(text('p', 'wr-none', 'None recorded.'));
      } else {
        const ul = doc.createElement('ul');
        ul.className = 'wr-items';
        for (const item of section.items) {
          const li = doc.createElement('li');
          li.append(linkOrText(item));
          if (item.meta.length) li.append(text('span', 'wr-meta', item.meta.join(' · ')));
          ul.append(li);
        }
        box.append(ul);
        if (section.note) box.append(text('p', 'wr-unknown', section.note));
        const more = (section.count ?? 0) - section.items.length;
        if (more > 0) box.append(text('p', 'wr-none', `${more} more not shown.`));
      }
      body.append(box);
    }

    const foot = doc.createElement('footer');
    foot.className = 'wr-foot';
    const unknown = unknownSources(data, { moments: list === null ? 'unknown' : 'ok' });
    foot.append(text('p', 'wr-sources', unknown.length
      ? `From the coordinator, threads, steer desk and seat words. Unknown: ${unknown.join(', ')}.`
      : 'From the coordinator, threads, steer desk and seat words.'));
    const status = text('p', 'wr-status', '');
    status.setAttribute('role', 'status');
    const actions = doc.createElement('div');
    actions.className = 'wr-actions';
    const copy = text('button', 'wr-btn', 'Copy summary');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await win.navigator.clipboard.writeText(summaryText(data, list));
        status.textContent = 'Copied. Nothing was posted.';
      } catch {
        status.textContent = 'Could not copy. Select the card text instead.';
      }
    });
    const close = text('button', 'wr-btn wr-btn-quiet', 'Close');
    close.type = 'button';
    close.addEventListener('click', () => closeRetro());
    actions.append(copy, close);
    foot.append(actions, status);
    return { nodes: [header, scene, body, foot], crew };
  }

  let opening = 0; // opens in flight; an automatic open never supersedes one

  async function openRetro({ auto = false } = {}) {
    if (disposed || !isPlace() || (auto && opening > 0)) return false;
    const active = doc.activeElement;
    opener = active && active !== doc.body && active !== doc.documentElement && !dialog.contains(active) ? active : null;
    opening += 1;
    try {
      return await presentRetro(auto);
    } finally {
      opening -= 1;
    }
  }

  async function presentRetro(auto) {
    const ticket = ++showing;
    const [data, kit] = await Promise.all([readRetro(), figures()]);
    // Anything may have changed while reading: a close, a switch to work, a hidden tab, a new day.
    if (disposed || ticket !== showing || !isPlace() || doc.hidden) return false;
    if (!data) {
      if (auto) return false;
      const title = text('h2', 'wr-title', 'Today’s retro');
      title.id = 'wave-retro-title';
      const why = text('p', 'wr-unknown', 'The day’s retro could not be read. Unknown.');
      why.id = 'wave-retro-when';
      frame.replaceChildren(title, why);
      const close = text('button', 'wr-btn wr-btn-quiet', 'Close');
      close.type = 'button';
      close.addEventListener('click', () => closeRetro());
      frame.append(close);
      if (!dialog.open) dialog.showModal();
      return true;
    }
    const list = moments();
    if (auto) {
      const ok = mayAutoOpen({ mode: mode.getMode(), hidden: doc.hidden, evening: evening(), shownOn: shownOn(),
        today: data.date, contributors: contributorsOf(data, list ?? []).size, open: dialog.open,
        busy: focusInUse(doc) || otherModalOpen(doc, [dialog]) });
      if (!ok) return false;
    }
    const { nodes, crew } = renderCard(data, kit, list);
    frame.replaceChildren(...nodes);
    html.setAttribute('data-retro-open', '');
    dialog.toggleAttribute('data-arrive', !reduced());
    if (!dialog.open) dialog.showModal();
    // Focus lands on the dialog itself, so a screen reader hears its name and Tab starts at the top.
    dialog.focus();
    if (auto) markShown(data.date);
    bus.emit('retro:gathering', { open: true, seats: crew.map((seat) => seat.id) });
    return true;
  }

  // The rooms lane's current hour wins (it paints data-room-time on first load and may be pinned in
  // Settings); its last room:time next; the Pacific clock only when that lane is absent.
  function evening() {
    return eveningFromRoomTime(html.getAttribute('data-room-time')) ?? roomEvening ?? isEveningHour(clock());
  }

  async function considerAutoOpen() {
    if (quietTimer !== null || !isPlace() || doc.hidden || dialog.open || opening > 0 || !evening() || otherModalOpen(doc, [dialog])) return;
    if (shownOn() === houseDayKey(clock())) return;
    await openRetro({ auto: true });
  }

  // ---- props ------------------------------------------------------------------------------------
  const ledge = doc.createElement('div');
  ledge.className = 'wave-props';
  ledge.setAttribute('role', 'group');
  ledge.setAttribute('aria-label', 'The room’s things');
  const items = new Map();
  for (const prop of PROPS) {
    const node = doc.createElement(prop.kind === 'secret' ? 'button' : 'div');
    node.className = `wr-prop wr-prop-${prop.kind}`;
    node.dataset.prop = prop.id;
    if (prop.kind === 'secret') {
      node.type = 'button';
      node.setAttribute('aria-haspopup', 'dialog');
      node.addEventListener('click', () => openReceipt(prop.id, node));
    } else {
      node.setAttribute('aria-hidden', 'true');
    }
    node.append(drawProp(doc, prop.id));
    items.set(prop.id, node);
  }
  for (const prop of AMBIENT) ledge.append(items.get(prop.id));
  const shelf = doc.createElement('div');
  shelf.className = 'wr-shelf';
  shelf.append(items.get('ship'), items.get('piggy'));
  const gather = text('button', 'wr-gather', 'Gather for the retro');
  gather.type = 'button';
  gather.addEventListener('click', () => { void openRetro(); });
  ledge.append(shelf, gather);
  labelSecrets();

  function placeLedge() {
    const anchor = doc.querySelector('[data-wave-anchor="props"]');
    if (anchor) { if (ledge.parentElement !== anchor) anchor.append(ledge); return; }
    if (ledge.isConnected) return;
    const house = doc.getElementById('house');
    if (house?.parentElement) house.parentElement.insertBefore(ledge, house);
    else doc.getElementById('view-home')?.append(ledge);
  }

  function labelSecrets() {
    const coins = retro?.coins;
    items.get('piggy').setAttribute('aria-label', Number.isInteger(coins)
      ? `Piggy bank: ${coins} ${coins === 1 ? 'coin' : 'coins'}, one for each item finished today`
      : 'Piggy bank: coins for items finished today');
    items.get('ship').setAttribute('aria-label', 'Ship in a bottle: the day’s longest-running finished item');
  }

  function paintCoins() {
    const piggy = items.get('piggy');
    const art = drawProp(doc, 'piggy', { coins: retro?.coins ?? 0 });
    piggy.querySelector('.wr-art')?.replaceWith(art);
    labelSecrets();
  }

  // Receipts: small and non-blocking. Esc or Close shuts one; focus goes back to the button only
  // if it was still inside the receipt.
  const receipt = doc.createElement('dialog');
  receipt.className = 'wr-receipt';
  receipt.setAttribute('aria-labelledby', 'wave-retro-receipt-title');
  receipt.tabIndex = -1;
  doc.body.append(receipt);
  let receiptFor = null;
  let receiptTicket = 0;
  receipt.addEventListener('keydown', (event) => {
    if (event.code === 'Escape') { event.preventDefault(); event.stopPropagation(); closeReceipt(); }
  });
  function closeReceipt() {
    receiptTicket += 1;
    if (!receipt.open) return;
    const inside = receipt.contains(doc.activeElement);
    receipt.close();
    if (inside) receiptFor?.focus();
    receiptFor = null;
  }

  async function openReceipt(id, button) {
    const ticket = ++receiptTicket;
    receiptFor = button;
    const data = await readRetro();
    if (ticket !== receiptTicket || disposed || !isPlace()) return;
    const title = text('h2', 'wr-receipt-title', id === 'piggy' ? 'Piggy bank' : 'Ship in a bottle');
    title.id = 'wave-retro-receipt-title';
    const nodes = [title];
    if (!data || data.finished === null) {
      nodes.push(text('p', 'wr-unknown', 'Unknown: the coordinator could not be read.'));
    } else if (id === 'piggy') {
      nodes.push(text('p', 'wr-receipt-lead', data.coins === 0
        ? 'No coins yet. Nothing finished today.'
        : `${data.coins} ${data.coins === 1 ? 'coin' : 'coins'}, one for each item finished today.`));
      if (data.finished.length) {
        const ul = doc.createElement('ul');
        ul.className = 'wr-items';
        for (const item of data.finished) {
          const li = doc.createElement('li');
          li.append(linkOrText({ text: item.title, href: item.href }),
            text('span', 'wr-meta', [`Assigned to ${nameOf(data, item.seat)}`, item.proof ? `Reported proof: ${item.proof.text}` : 'No proof attached'].join(' · ')));
          ul.append(li);
        }
        nodes.push(ul);
      }
    } else if (!data.longest) {
      nodes.push(text('p', 'wr-receipt-lead', data.finishedCount ? 'Unknown: today’s finished items have no start time.' : 'The bottle is empty. Nothing finished today.'));
    } else {
      const item = data.longest;
      const hours = Math.floor(item.spanMs / 3_600_000);
      const minutes = Math.round((item.spanMs % 3_600_000) / 60_000);
      nodes.push(text('p', 'wr-receipt-lead', 'Longest time from creation to completion among today’s finished items.'),
        linkOrText({ text: item.title, href: item.href }),
        text('p', 'wr-meta', [`${hours ? `${hours} h ` : ''}${minutes} min`, `Assigned to ${nameOf(data, item.seat)}`,
          item.proof ? `Reported proof: ${item.proof.text}` : 'No proof attached'].join(' · ')));
    }
    const close = text('button', 'wr-btn wr-btn-quiet', 'Close');
    close.type = 'button';
    close.addEventListener('click', closeReceipt);
    nodes.push(close);
    receipt.replaceChildren(...nodes);
    if (!receipt.open) receipt.show();
    receipt.focus();
  }

  // One seat, one short action, after ten watched idle minutes.
  function stopActing() {
    if (!acting) return;
    win.clearTimeout(acting.timer);
    acting.prop.removeAttribute('data-interacting');
    acting.prop.removeAttribute('data-action');
    acting.node.remove();
    acting = null;
  }

  async function considerProps() {
    if (!isPlace() || doc.hidden) { stopActing(); return; }
    if (acting && !tracker.isIdle(acting.seat)) stopActing();
    if (acting) return;
    const now = clock();
    const pick = tracker.pick(now, (id) => played.get(id) !== tracker.spell(id));
    if (!pick || !ledge.isConnected) return;
    const prop = propFor(pick.id);
    const seat = latestSnapshot?.seats?.find((s) => s.id === pick.id);
    if (!prop || !seat) return;
    const kit = await figures();
    // The reading may have moved on while the kit loaded.
    if (acting || !tracker.isIdle(pick.id) || tracker.spell(pick.id) !== pick.since || !isPlace() || doc.hidden) return;
    played.set(pick.id, pick.since);
    const holder = items.get(prop.id);
    const node = doc.createElement('span');
    node.className = 'wr-user';
    node.setAttribute('aria-hidden', 'true');
    node.append(figureNode(kit, { id: seat.id, name: seat.name, color: seat.color }, 'leaning-in', 72));
    holder.prepend(node);
    holder.dataset.interacting = pick.id;
    holder.dataset.action = prop.action;
    // The action is short; then the seat puts the thing down and the slot is free for the next.
    const timer = win.setTimeout(() => { stopActing(); }, ACTION_MS);
    acting = { seat: pick.id, prop: holder, node, timer };
  }

  // ---- wiring -----------------------------------------------------------------------------------
  function onScene(detail) {
    if (detail?.snapshot) latestSnapshot = detail.snapshot;
    const fresh = isPlace() && !doc.hidden && tracker.observe(detail, clock());
    // A replay or a failed read starts nothing; it can only stop a seat that is no longer idle.
    if (fresh) void considerProps();
    else if (acting && !tracker.isIdle(acting.seat)) stopActing();
    if (quietTimer !== null) return;
    if (isPlace() && !doc.hidden && clock() - readAt >= REFRESH_MS) {
      void readRetro().then(() => considerAutoOpen());
    } else {
      void considerAutoOpen();
    }
  }

  let quietTimer = win.setTimeout(() => {
    quietTimer = null;
    if (disposed || !isPlace() || doc.hidden) return;
    void readRetro().then(() => considerAutoOpen());
  }, QUIET_MS);

  // Leaving place (or the tab) stops this lane's request too; the next visit reads again.
  function abortRead() {
    if (!reading) return;
    readSeq += 1;
    reading.controller.abort();
    reading = null;
  }

  function onVisibility() {
    html.toggleAttribute('data-retro-paused', doc.hidden);
    if (doc.hidden) { tracker.interrupt(); stopActing(); closeReceipt(); abortRead(); }
    else if (isPlace()) paintCoins();
  }

  const off = [
    bus.on('scene:update', onScene),
    bus.on('retro:open', () => { void openRetro(); }),
    bus.on('room:time', (detail) => {
      const value = eveningFromRoomTime(detail);
      if (value !== null) roomEvening = value;
      if (roomEvening) void considerAutoOpen();
    }),
    bus.on('banner:moment', (detail) => {
      liveMoments = [...liveMoments, detail].slice(-50);
    }),
    bus.on('mode:change', ({ to } = {}) => {
      if ((to ?? mode.getMode()) === 'place') {
        placeLedge();
        paintCoins();
        // Work made no requests; coming back to place reads again if the last read is stale.
        if (!doc.hidden && clock() - readAt >= REFRESH_MS) void readRetro();
        return;
      }
      // Work is never interrupted: everything this lane shows goes away at once.
      closeRetro({ restore: false });
      closeReceipt();
      abortRead();
      tracker.interrupt();
      stopActing();
    }),
    bus.on('room:navigate', (detail) => {
      // A request (with via) is not a move. Core's notice of a real hash change is: the room the
      // card was about has gone, so the card and any receipt close where they are.
      if (detail?.via) return;
      closeRetro({ restore: false });
      closeReceipt();
      placeLedge();
    }),
  ];
  doc.addEventListener('visibilitychange', onVisibility);
  placeLedge();
  const latest = win.__agentRoomWave?.scene?.latest?.();
  if (latest) latestSnapshot = latest;

  return {
    open: openRetro,
    readRetro,
    tracker,
    get acting() { return acting ? { seat: acting.seat, prop: acting.prop.dataset.prop } : null; },
    dispose() {
      disposed = true;
      win.clearTimeout(quietTimer);
      for (const remove of off) remove();
      doc.removeEventListener('visibilitychange', onVisibility);
      reading?.controller.abort();
      closeRetro({ restore: false });
      dialog.remove();
      receipt.remove();
      ledge.remove();
      stopActing();
    },
  };
}

export default function mount(ctx) {
  const retro = createRetro(ctx);
  return retro.dispose;
}
