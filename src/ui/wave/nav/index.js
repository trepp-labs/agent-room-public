// A clear way home: one "Room" control, Esc and Option+H. Home is the #/ route plus the entrance tableau.
//
// Crossing (src/ui/wave/crossing) is the one navigation owner. nav only asks:
//   every Room / Esc / Option+H emits bus 'room:navigate' with
//   detail = { to: 'entrance', from: <current hash>, via: 'button' | 'escape' | 'option-h' }.
//   bus.emit is synchronous; the handler that performs the move sets detail.handled = true.
//   Unhandled (no crossing loaded): nothing moves and nothing closes, and the control stays usable.
// nav never writes location.hash or history, and never opens, closes or animates the entrance.
// 'room:navigate' carries two shapes; `via` tells them apart:
//   a request, before any move:       { to, from, via, handled? }
//   core's notice, after a hashchange: { from, to }  with room hashes such as '#/' and '#/acp', no via.
//
// What nav keeps: Back/Forward to a page puts focus back on the control you left there, once that page has
// rendered. The wait ends when the control is ready, when you press a key or the pointer, or on the next move.

const ID = 'wave-home';
const WORKAREA = '#main, #steer, #mcp-flow';
// Steer and Flow live on #/ but are working areas: Esc there goes back to the entrance.
const WORK = '#steer, #mcp-flow';
const LISTS = '#lane9-list, #shelf-rows, [role="listbox"], [role="grid"]';
const OVERLAY = [
  'dialog[open]', '[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]', '[role="menu"]',
  '[aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]', '.acp-chip-list', '.acp-stop-confirm',
].join(', ');
const TEXT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number',
  'date', 'datetime-local', 'month', 'time', 'week']);
const ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" '
  + 'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M2.5 7.5 8 3l5.5 4.5"/><path d="M4 6.5V13h8V6.5"/><path d="M6.75 13V9.75h2.5V13"/></svg>';
// The palette's hint as lane4-palette.js writes it, and a phone-width version that fits its 323 px field.
const PALETTE_HINT = 'Search everything, or jump to a bot, thread, ask or PR';
export const PALETTE_HINT_SHORT = 'Search, or jump to a bot or thread';
const PHONE = '(max-width: 480px)';

export const isHome = (hash) => hash == null || hash === '' || hash === '#' || hash === '#/';

// Fields that take typing: Esc there only blurs, and Option+H is left to type its character.
// Checkbox, radio and buttons are not editables.
export function isEditable(el) {
  if (!el) return false;
  if (el.isContentEditable || el.getAttribute?.('role') === 'textbox') return true;
  if (el.nodeName === 'TEXTAREA' || el.nodeName === 'SELECT') return true;
  return el.nodeName === 'INPUT' && TEXT_TYPES.has(String(el.type || el.getAttribute?.('type') || 'text').toLowerCase());
}

// 'home' | 'blur' | null.
// state: { hash, tableauOpen, overlayOpen, editable, inList, inWork }. Keys by event.code only.
// The open entrance's own Enter and Esc belong to whoever opened it (tableau.js, crossing), never to nav.
export function homeKeyAction(event, state = {}) {
  if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return null;
  if (event.code === 'KeyH' && event.altKey && !event.ctrlKey && !event.metaKey) {
    // On a Mac Option+H types "˙": a focused field keeps it.
    return state.tableauOpen || state.overlayOpen || state.editable ? null : 'home';
  }
  if (event.code !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey) return null;
  if (state.overlayOpen || state.tableauOpen) return null; // the topmost surface owns Esc
  if (state.editable) return 'blur';
  if (state.inList) return null;
  return isHome(state.hash) && !state.inWork ? null : 'home';
}

export function visible(el) {
  if (!el) return false;
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true });
  for (let node = el; node; node = node.parentNode) if (node.hidden) return false;
  return true;
}

// The default home focus may move only when nothing the user chose holds focus.
export function canTakeFocus(doc) {
  const active = doc?.activeElement;
  return !active || active === doc.body || active.id === 'main' || active.id === ID
    || active.isConnected === false || !visible(active);
}

// A selector that finds the same control after app.js rebuilds its view: its id, else a path from the nearest id.
export function focusKey(el) {
  const steps = [];
  for (let node = el; node?.nodeType === 1; node = node.parentNode) {
    if (node.id) return [`#${node.id}`, ...steps].join(' > ');
    const key = node.dataset?.key;
    const index = node.parentNode ? [...node.parentNode.children].indexOf(node) : 0;
    steps.unshift(key ? `[data-key="${globalThis.CSS?.escape ? CSS.escape(key) : key}"]`
      : `${node.nodeName.toLowerCase()}:nth-child(${index + 1})`);
  }
  return null;
}

// The element to focus after a move: an element, null (nothing to do) or undefined (not ready yet).
// key is the saved control for that page; home without one falls back to the entrance, a heading or the stage.
export function focusTarget(hash, doc, key) {
  if (isHome(hash)) {
    const enter = doc.getElementById('tableau-enter');
    // Only an open entrance; a leaving one is still painted for its fade.
    if (doc.documentElement?.classList?.contains('tableau-open') && visible(enter)) return enter;
    const home = doc.getElementById('view-home');
    const held = ['view-thread', 'view-agent'].some((id) => visible(doc.getElementById(id)));
    if (!visible(home) || held) return undefined;
  }
  if (key) {
    let el = null;
    try { el = doc.querySelector(key); } catch { return null; }
    return el && visible(el) && !el.disabled ? el : undefined; // disabled (Send while a thread loads): wait
  }
  if (!isHome(hash)) return null;
  const home = doc.getElementById('view-home');
  return home.querySelector('h1') ?? home.querySelector('h2') ?? doc.getElementById('main');
}

function overlayOpen(doc) {
  try {
    if (doc.querySelector(':popover-open')) return true;
  } catch { /* engines without :popover-open */ }
  return [...doc.querySelectorAll(OVERLAY)].some((el) => el.id !== 'tableau' && visible(el));
}

// The shortcut as the keyboard prints it: Option on Apple keyboards, Alt elsewhere.
export const roomKeyLabel = (platform = globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? '') =>
  (/mac|iphone|ipad|ipod/i.test(platform) ? '⌥H' : 'Alt+H');

function dress(doc, link) {
  link.innerHTML = ICON;
  const label = doc.createElement('span');
  label.textContent = 'Room';
  link.append(label);
  // Drawn in work mode only (index.css ::after), where the way back matters; aria-keyshortcuts carries it for readers.
  link.dataset.shortcut = roomKeyLabel();
  link.setAttribute('title', 'Back to the room (Esc, Option+H)');
  link.setAttribute('aria-keyshortcuts', 'Alt+H');
  link.setAttribute('aria-controls', 'tableau');
}

// shortcut: lane4-palette.js owns this hint; drop this once it ships a phone-width hint of its own.
export function fitPaletteHint(input, phone) {
  if (!input) return;
  const hint = input.getAttribute('placeholder');
  if (phone && hint === PALETTE_HINT) input.setAttribute('placeholder', PALETTE_HINT_SHORT);
  else if (!phone && hint === PALETTE_HINT_SHORT) input.setAttribute('placeholder', PALETTE_HINT);
}

export default function mount(ctx = globalThis.window?.__agentRoomWave, { win = globalThis.window, doc = globalThis.document } = {}) {
  if (!win || !doc || doc.getElementById(ID)) return;
  const page = doc.documentElement;
  const hash = () => win.location.hash || '#/';
  const tableauOpen = () => Boolean(page?.classList?.contains('tableau-open'));
  const remembered = new Map();
  let session = null;
  let blurredInWork = false;

  const header = doc.querySelector('.room-header');
  const brand = header?.querySelector('.brand');
  const link = doc.createElement('a');
  link.id = ID;
  link.className = 'wave-home';
  link.href = '#/';
  link.setAttribute('data-region', 'header');
  dress(doc, link);
  if (brand) brand.parentNode.insertBefore(link, brand.nextElementSibling);
  else (header?.querySelector('.top') ?? header)?.prepend?.(link);

  function record(el) {
    if (!el?.closest?.(WORKAREA) || el.id === 'main' || el.classList?.contains('wave-home-local')) return;
    remembered.set(hash(), focusKey(el));
  }

  // Ask the navigation owner; never move by itself. Returns whether the request was performed.
  function go(via) {
    record(doc.activeElement);
    const detail = { to: 'entrance', from: hash(), via };
    ctx?.bus?.emit?.('room:navigate', detail);
    return Boolean(detail.handled);
  }

  // The link's own #/ would be a hash write, so a plain click always stays here and only asks.
  const onHomeClick = (event) => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    go('button');
  };
  link.addEventListener('click', onHomeClick);

  // On a phone a held thread covers the header, so the thread head's own link (app.js) becomes the Room control there.
  function adopt(head) {
    const back = head?.querySelector('a[href="#/"]');
    if (!back || back.classList.contains('wave-home-local')) return;
    back.classList.add('wave-home-local');
    back.replaceChildren();
    dress(doc, back);
    back.addEventListener('click', onLocalClick);
  }
  // app.js's own link: when the ask is handled the owner moves; when nobody handles it, the link keeps its own #/
  // (app.js's move, not nav's), so the thread's way home works with or without Crossing.
  function onLocalClick(event) {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (go('button')) event.preventDefault();
  }
  const head = doc.getElementById('thread-head');
  if (head && win.MutationObserver) {
    adopt(head);
    new win.MutationObserver(() => adopt(head)).observe(head, { childList: true, subtree: true });
  }

  // Restore the saved control once the destination is ready, even over app.js's own composer focus.
  // Ready = the route's view rebuilt for this move and the control enabled; no clock, no frame loop.
  function restoreStep(s) {
    if (s !== session) return;
    if (hash() !== s.to) { s.stop(); return; }
    // A thread or seat page reuses one header for every id: until app.js rebuilds it after this move, a saved
    // selector would land on the page being left.
    const target = s.ready ? focusTarget(s.to, doc, s.key) : undefined;
    if (target === undefined) return; // not ready yet: the next DOM change runs this again
    if (!target || (!s.key && !canTakeFocus(doc))) { s.stop(); return; }
    if (!s.key && isHome(s.to) && !['tableau-enter', 'main'].includes(target.id) && !target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }
    s.stop();
    target.focus();
  }
  function endRestore() { session?.stop(); }
  // popstate runs before app.js's hashchange route, so a traversal starts watching before the page rebuilds.
  function beginRestore() {
    const to = hash();
    if (session?.to === to) return; // popstate, then hashchange, for one traversal
    endRestore();
    if (isHome(to) && tableauOpen()) return; // the entrance's opener focuses its Enter
    const s = { to, key: remembered.get(to), ready: true };
    const stops = [];
    s.stop = () => {
      for (const stop of stops.splice(0)) stop();
      if (session === s) session = null;
    };
    const box = !s.key ? null : doc.getElementById(/^#\/threads\//.test(to) ? 'thread-head' : /^#\/agents\//.test(to) ? 'profile' : '');
    if (box && win.MutationObserver) {
      s.ready = false;
      // A seat page counts as rendered only when its .identity card is replaced: a live refresh can re-add the
      // circle step under #profile for the seat being left.
      const rendered = box.id === 'profile'
        ? (records) => records.some((r) => [...r.addedNodes].some((node) => node.classList?.contains('identity')))
        : () => true;
      const watch = new win.MutationObserver((records) => {
        if (!rendered(records)) return;
        s.ready = true;
        watch.disconnect();
      });
      watch.observe(box, { childList: true });
      stops.push(() => watch.disconnect());
    }
    // Retry on DOM changes only: the view un-hiding, the header rebuilt, Send enabling.
    if (win.MutationObserver) {
      const retry = new win.MutationObserver(() => restoreStep(s));
      retry.observe(doc.body ?? page, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'disabled'] });
      stops.push(() => retry.disconnect());
    }
    session = s;
    restoreStep(s);
  }
  win.addEventListener('popstate', beginRestore);
  win.addEventListener('hashchange', beginRestore);

  // You acted, or another move began: the pending restore is no longer yours to make.
  win.addEventListener('pointerdown', endRestore, true);
  win.addEventListener('keydown', endRestore, true);
  ctx?.bus?.on?.('room:navigate', (detail) => { if (detail?.via) endRestore(); });

  win.addEventListener('focusin', (event) => {
    if (session?.key) return; // do not let app.js's focus replace the saved target before restore
    blurredInWork = false;
    record(event.target);
  });

  // The Inbox dialog is work, like the Inbox page: while it is open it carries core's data-room-view="work"
  // (core/mode.js WORK_SELECTOR), so the room is WORK behind it and the Place sweep and lamp stop (review v4 #1).
  if (win.MutationObserver) {
    const markWork = (dialog) => {
      const apply = () => {
        if (dialog.open) dialog.setAttribute('data-room-view', 'work');
        else dialog.removeAttribute('data-room-view');
      };
      apply();
      new win.MutationObserver(apply).observe(dialog, { attributes: true, attributeFilter: ['open'] });
    };
    const inbox = doc.getElementById('lane9-inbox');
    if (inbox) markWork(inbox);
    else if (doc.body) {
      const wait = new win.MutationObserver(() => {
        const found = doc.getElementById('lane9-inbox');
        if (found) { wait.disconnect(); markWork(found); }
      });
      wait.observe(doc.body, { childList: true, subtree: true });
    }
  }

  // The palette's hint, shortened to fit a phone-width field.
  if (win.matchMedia && win.MutationObserver) {
    const phone = win.matchMedia(PHONE);
    const fit = () => fitPaletteHint(doc.querySelector('dialog.palette .palette-input'), phone.matches);
    phone.addEventListener?.('change', fit);
    const watch = new win.MutationObserver(() => { if (doc.querySelector('dialog.palette .palette-input')) { watch.disconnect(); fit(); } });
    if (doc.querySelector('dialog.palette .palette-input')) fit();
    else if (doc.body) watch.observe(doc.body, { childList: true });
  }

  // Bubble phase: dialogs, the palette, lists and the entrance handle their own keys first.
  win.addEventListener('keydown', (event) => {
    const active = doc.activeElement;
    const atBody = !active || active === doc.body;
    const action = homeKeyAction(event, {
      hash: win.location.hash,
      tableauOpen: tableauOpen(),
      overlayOpen: overlayOpen(doc),
      editable: isEditable(active),
      inList: Boolean(active?.closest?.(LISTS)),
      inWork: Boolean(active?.closest?.(WORK)) || (atBody && blurredInWork),
    });
    if (action === 'blur') {
      const inWork = Boolean(active.closest?.(WORK));
      active.blur();
      blurredInWork = inWork;
    }
    if (action === 'home' && go(event.code === 'KeyH' ? 'option-h' : 'escape')) event.preventDefault();
  });
}
