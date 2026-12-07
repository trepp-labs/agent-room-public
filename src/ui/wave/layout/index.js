// Center column layout: one header per section, collapse that sticks, long lists clamped to five,
// a Sections pill bar, and keys to move between sections. It finds the other lanes' sections at
// runtime and never rewrites their content; a section that is not on the page is skipped.

export const STORAGE_KEY = 'agent-room.layout.v1';
export const CLAMP = 5; // index.css hard-codes the same number in its :nth-child rule.
export const CHORD_MS = 1500;
export const HOLD_MS = 1500; // after a jump, late renders above the target do not push it away

// Known sections in their usual order; DOM order decides the pill order. The away paper is `inline`:
// it sits outside the Home scroller and is a fixed sheet on phones, so its disclosure lives inside its
// own header and collapses only its body (`body`), keeping Read it to me / Stop and Dismiss in reach.
// Its server already caps each list at five plus "And N more.", so it gets no second clamp.
// The morning brief lives inside the House (table or night desk), so the House header covers it.
// `pill` is the short pill label; `name` overrides the header text when the section has no heading.
// Another lane's section joins by carrying data-layout-section="<key>" (optional data-layout-pill).
export const KNOWN = Object.freeze([
  { key: 'away', sel: '#main > .away-paper', pill: 'Away', inline: true, body: '.away-paper-sections', items: '.away-paper-sections li' },
  // Shelf's own Expand Shelf strip stays the owner's; the clamp applies to its full-row view only.
  { key: 'shelf', sel: '#shelf', pill: 'Shelf', lists: '#shelf-rows', noun: ['page', 'pages'] },
  { key: 'steer', sel: '#steer', pill: 'Steer', lists: '#steer-rows', noun: ['seat', 'seats'] },
  { key: 'glance', sel: '#house-glance', pill: 'Glance', name: 'Glance', items: '.glance-seats > *, .glance-marks > li' },
  { key: 'house', sel: '#house', pill: 'House', name: 'House', items: '.offices > li', noun: ['room', 'rooms'] },
  { key: 'condition', sel: '#condition-sheet', pill: 'Condition', items: 'ul > li', noun: ['line', 'lines'] },
  { key: 'room', sel: '#panel-room', pill: 'Room' },
].map(Object.freeze));

// ---- Pure state -------------------------------------------------------------------------------

export function emptyState() {
  return { collapsed: {}, more: {}, keysOff: false };
}

export function parseStored(text) {
  const state = emptyState();
  let saved;
  try { saved = JSON.parse(text); } catch { return state; }
  if (!saved || typeof saved !== 'object' || saved.v !== 1) return state;
  state.keysOff = saved.keysOff === true;
  for (const field of ['collapsed', 'more']) {
    const map = saved[field];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [key, value] of Object.entries(map)) {
      if (value === true && /^[a-z0-9:-]{1,80}$/.test(key)) state[field][key] = true;
    }
  }
  return state;
}

export function serialize(state) {
  return JSON.stringify({ v: 1, collapsed: state.collapsed, more: state.more, keysOff: state.keysOff });
}

function setFlag(map, key, on) {
  const next = { ...map };
  if (on) next[key] = true;
  else delete next[key];
  return next;
}

// Actions: { type: 'toggle', key } | { type: 'set', key, collapsed } | { type: 'all', keys }
// | { type: 'more', key, open } | { type: 'keys', off }. 'all' collapses every key when any is open, otherwise opens all.
export function reduceState(state, action) {
  switch (action.type) {
    case 'toggle':
      return { ...state, collapsed: setFlag(state.collapsed, action.key, !state.collapsed[action.key]) };
    case 'set':
      return { ...state, collapsed: setFlag(state.collapsed, action.key, Boolean(action.collapsed)) };
    case 'all': {
      const collapse = action.keys.some((key) => !state.collapsed[key]);
      let collapsed = { ...state.collapsed };
      for (const key of action.keys) collapsed = setFlag(collapsed, key, collapse);
      return { ...state, collapsed };
    }
    case 'more':
      return { ...state, more: setFlag(state.more, action.key, Boolean(action.open)) };
    case 'keys':
      return { ...state, keysOff: Boolean(action.off) };
    default:
      return state;
  }
}

export function clampInfo(total, expanded, limit = CLAMP) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  const hidden = Math.max(0, count - limit);
  if (!hidden) return { clamped: false, hidden: 0, shown: count, label: '' };
  if (expanded) return { clamped: false, hidden, shown: count, label: 'Show fewer' };
  return { clamped: true, hidden, shown: limit, label: `Show ${hidden} more` };
}

export function countLabel(total, [one, many] = ['item', 'items']) {
  return `${total} ${total === 1 ? one : many}`;
}

const isHiddenItem = (node) => Boolean(node?.hidden || node?.hasAttribute?.('data-layout-title'));

export function countSectionItems(section, def = {}) {
  if (!section) return 0;
  if (def.lists) {
    let total = 0;
    for (const list of section.querySelectorAll?.(def.lists) ?? []) {
      total += [...(list.children ?? [])].filter((child) => !child.hidden).length;
    }
    return total;
  }
  if (def.items) {
    return [...(section.querySelectorAll?.(def.items) ?? [])].filter((item) => !isHiddenItem(item)).length;
  }
  const root = def.body ? section.querySelector?.(def.body) ?? section : section;
  const listItems = [...(root.querySelectorAll?.('li') ?? [])].filter((item) => !isHiddenItem(item));
  if (listItems.length) return listItems.length;
  return [...(root.children ?? [])].filter((child) => !isHiddenItem(child) && child.tagName !== 'SCRIPT' && child.tagName !== 'STYLE').length;
}

// The pill for the section in view: the last header at or above the line under the sticky bar,
// or the last one when the scroller is at its end. `tops` are header tops in DOM order.
export function currentIndex(tops, line, atEnd) {
  if (!tops.length) return -1;
  if (atEnd) return tops.length - 1;
  let index = 0;
  tops.forEach((top, i) => { if (top <= line) index = i; });
  return index;
}

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]';

export function isEditable(target) {
  if (!target) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest?.(EDITABLE));
}

// Pure key routing. `chord` is the timestamp of a pending `g`, or null.
// Returns { command, chord } where command is null or one of
// { type: 'jump', index } | { type: 'step', delta } | { type: 'all' } | { type: 'arm' }.
export function routeKey(event, { chord = null, now = 0, active = true, blocked = false } = {}) {
  const none = { command: null, chord: null };
  if (!active || blocked) return none;
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return none;
  if (event.metaKey || event.ctrlKey || event.altKey) return none;
  const target = event.composedPath?.()[0] ?? event.target;
  if (isEditable(target)) return none;
  const armed = chord !== null && now - chord <= CHORD_MS;
  // Physical keys (event.code), so layouts and macOS Option remaps cannot change the binding.
  const { code, shiftKey } = event;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(code ?? '');
  if (armed && digit && !shiftKey) return { command: { type: 'jump', index: Number(digit[1]) - 1 }, chord: null };
  if (event.repeat) return none;
  if (code === 'KeyG' && !shiftKey) return { command: { type: 'arm' }, chord: now };
  if (code === 'BracketLeft' && !shiftKey) return { command: { type: 'step', delta: -1 }, chord: null };
  if (code === 'BracketRight' && !shiftKey) return { command: { type: 'step', delta: 1 }, chord: null };
  if (code === 'KeyC' && shiftKey) return { command: { type: 'all' }, chord: null };
  return none;
}

export function stepIndex(current, delta, length) {
  if (length <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : length - 1;
  return Math.min(length - 1, Math.max(0, current + delta));
}

export function slug(text) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// ---- Store ------------------------------------------------------------------------------------

// Persistence goes through W0's settings store: the lane registers its one key with
// settings.define() and reads and writes the whole layout record there. The lane's own
// localStorage key is read once, to carry a layout saved before W0 knew the key; it is never
// written while W0 is present. Without a settings store (tests, an older core) it is the store.
export const SETTINGS_KEY = 'layoutSections';

// The registered check: null (nothing saved yet) or a plain layout record. parseStored cleans the
// fields on every read, so the check only keeps out values that are not records at all.
export function validSaved(value) {
  return value === null || (typeof value === 'object' && !Array.isArray(value) && value.v === 1);
}

export function settingsStorage(settings, legacy = null) {
  if (typeof settings?.get !== 'function' || typeof settings.set !== 'function') return null;
  try {
    if (typeof settings.define === 'function') settings.define(SETTINGS_KEY, null, validSaved);
  } catch {
    return null;
  }
  if (settings.get(SETTINGS_KEY) === undefined) return null;
  if (settings.get(SETTINGS_KEY) === null) {
    try {
      const old = legacy?.getItem(STORAGE_KEY);
      if (old) settings.set(SETTINGS_KEY, JSON.parse(serialize(parseStored(old))));
    } catch { /* nothing to carry */ }
  }
  return {
    getItem: () => {
      const value = settings.get(SETTINGS_KEY);
      return value == null ? null : JSON.stringify(value);
    },
    setItem: (_key, text) => settings.set(SETTINGS_KEY, JSON.parse(text)),
  };
}

export function createStore(storage, onChange = () => {}) {
  let state = emptyState();
  try { state = parseStored(storage?.getItem(STORAGE_KEY)); } catch { /* storage blocked */ }
  return {
    get: () => state,
    dispatch(action) {
      const next = reduceState(state, action);
      if (next === state) return state;
      state = next;
      try { storage?.setItem(STORAGE_KEY, serialize(state)); } catch { /* keep in memory */ }
      onChange(state);
      return state;
    },
    reload() {
      try { state = parseStored(storage?.getItem(STORAGE_KEY)); } catch { return; }
      onChange(state);
    },
  };
}

// ---- DOM --------------------------------------------------------------------------------------

const SVG = 'http://www.w3.org/2000/svg';
const KEYS_HELP = 'Keys: g then 1-9 jumps to a section, [ and ] step, Shift+C collapses or expands all';

function chevron(doc) {
  const svg = doc.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'layout-chevron');
  const path = doc.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M4 6l4 4 4-4');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.75');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function focusInside(section, doc) {
  const active = doc.activeElement;
  if (!active || active === doc.body) return false;
  return section === active || section.contains(active);
}

function paintBadge(entry, collapsed) {
  const { badge } = entry;
  if (!badge) return;
  const count = entry.itemCount ?? countSectionItems(entry.section, entry.def);
  const show = collapsed && count > 0;
  const label = show ? countLabel(count, entry.def?.noun) : '';
  const aria = show ? `${label} hidden` : null;
  if (badge.hidden !== !show) badge.hidden = !show;
  if (badge.textContent !== label) badge.textContent = label;
  if (aria) {
    if (badge.getAttribute('aria-label') !== aria) badge.setAttribute('aria-label', aria);
  } else if (badge.hasAttribute('aria-label')) {
    badge.removeAttribute('aria-label');
  }
}

// Paint one section from state. Before a section hides, focus inside it moves to its header button,
// so a collapse (here or from another tab) never strands the keyboard. Exported for the shim test.
export function paintSection(entry, state, doc) {
  const collapsed = Boolean(state.collapsed[entry.key]);
  const body = entry.body ?? entry.section;
  entry.toggle.setAttribute('aria-expanded', String(!collapsed));
  if (collapsed) {
    if (doc && focusInside(body, doc)) entry.toggle.focus({ preventScroll: true });
    body.setAttribute('data-layout-collapsed', '');
  } else {
    body.removeAttribute('data-layout-collapsed');
  }
  entry.head.setAttribute('data-layout-state', collapsed ? 'collapsed' : 'open');
  paintBadge(entry, collapsed);
}

export default function mount(ctx = {}, env = {}) {
  const doc = env.document ?? globalThis.document;
  const win = env.window ?? globalThis.window;
  const main = doc?.getElementById?.('main');
  const home = doc?.getElementById?.('view-home');
  if (!main || !home) return null;

  const entries = new Map(); // key -> entry
  const bySection = new WeakMap();
  const lists = new WeakMap(); // list element -> { key, button }
  let chord = null;
  let chordTimer = 0;
  let hold = null; // { entry, until } while a jump target is held under the bar
  let pinned = null; // the entry last jumped to: it is the current pill until the person scrolls
  let current = -1;

  const viaSettings = settingsStorage(ctx.settings, safeStorage(win));
  const store = createStore(viaSettings ?? safeStorage(win), () => paintAll());
  ctx.bus?.on?.('room:navigate', () => { chord = null; hold = null; });
  ctx.bus?.on?.('mode:change', () => { chord = null; hold = null; });
  // Another lane about to scroll to or focus something in Home: open its section and its rows first.
  ctx.bus?.on?.('layout:reveal', (detail) => reveal(detail?.target ?? detail?.key));
  if (viaSettings) ctx.settings.subscribe?.(({ key }) => { if (key === SETTINGS_KEY) store.reload(); });

  const nav = doc.createElement('nav');
  nav.className = 'layout-nav';
  nav.setAttribute('aria-label', 'Sections');
  const pills = doc.createElement('ol');
  pills.className = 'layout-pills';
  const keys = doc.createElement('button');
  keys.type = 'button';
  keys.className = 'layout-keys';
  keys.textContent = 'Keys';
  keys.title = KEYS_HELP;
  keys.setAttribute('aria-describedby', 'layout-keys-help');
  const help = doc.createElement('span');
  help.id = 'layout-keys-help';
  help.className = 'layout-sr';
  help.textContent = KEYS_HELP;
  keys.addEventListener('click', () => store.dispatch({ type: 'keys', off: !store.get().keysOff }));
  nav.append(pills, keys, help);
  home.prepend(nav);

  function order() {
    return [...entries.values()]
      .filter((entry) => entry.section.isConnected && !entry.section.hidden)
      .sort((a, b) => (a.head.compareDocumentPosition(b.head) & 4 ? -1 : 1));
  }

  function register(section, def) {
    if (bySection.has(section) || entries.has(def.key)) return;
    const heading = section.querySelector(':scope > h2, :scope > header h2, :scope > .panel-head h2');
    const name = def.name ?? (heading?.textContent.trim() || section.getAttribute('aria-label') || def.pill);
    if (!section.id) section.id = `layout-sec-${def.key}`;
    if (def.inline) return registerInline(section, def, heading);

    // One header per section: a real h2 holding the disclosure button, so the outline survives a collapse.
    const head = doc.createElement('div');
    head.className = 'layout-head';
    head.dataset.layoutFor = def.key;
    const title = doc.createElement('h2');
    title.className = 'layout-title';
    const toggle = doc.createElement('button');
    toggle.type = 'button';
    toggle.className = 'layout-toggle';
    toggle.id = `layout-toggle-${def.key}`;
    toggle.setAttribute('aria-controls', section.id);
    const label = doc.createElement('span');
    label.textContent = name;
    toggle.append(chevron(doc), label);
    title.append(toggle);
    const badge = doc.createElement('span');
    badge.className = 'layout-badge';
    badge.setAttribute('data-layout-badge', '');
    badge.hidden = true;
    const meta = doc.createElement('span');
    meta.className = 'layout-meta';
    head.append(title, badge, meta);
    section.before(head);

    // The owner's visible title now lives in the shared header; its region label still points at it.
    if (heading) {
      heading.setAttribute('data-layout-title', '');
      heading.setAttribute('aria-hidden', 'true');
      const box = heading.parentElement;
      if (box && box !== section) {
        for (const kicker of box.querySelectorAll(':scope > .kicker')) kicker.setAttribute('data-layout-title', '');
        if (!box.querySelector('button, a, input, select, textarea')) box.setAttribute('data-layout-title', '');
      }
    }

    const entry = { key: def.key, def, section, head, toggle, badge, meta, ...pillFor(def) };
    finish(entry);
  }

  function pillFor(def) {
    const li = doc.createElement('li');
    const pill = doc.createElement('button');
    pill.type = 'button';
    pill.className = 'layout-pill';
    const digit = doc.createElement('span');
    digit.className = 'layout-digit';
    digit.setAttribute('aria-hidden', 'true');
    const text = doc.createElement('span');
    text.textContent = def.pill;
    pill.append(digit, text);
    li.append(pill);
    return { pill, digit, pillItem: li };
  }

  // The away paper: a chevron button inside its own header, named by its own title, controlling only
  // its body. Its header, actions and status stay as the owner drew them.
  function registerInline(section, def, heading) {
    const head = section.querySelector(':scope > header');
    const body = section.querySelector(def.body);
    if (!head || !body) return;
    if (!body.id) body.id = `layout-body-${def.key}`;
    const toggle = doc.createElement('button');
    toggle.type = 'button';
    toggle.className = 'layout-toggle layout-toggle-inline';
    toggle.id = `layout-toggle-${def.key}`;
    toggle.setAttribute('aria-controls', body.id);
    if (heading?.id) toggle.setAttribute('aria-labelledby', heading.id);
    else toggle.setAttribute('aria-label', def.pill);
    toggle.append(chevron(doc));
    head.prepend(toggle);
    const badge = doc.createElement('span');
    badge.className = 'layout-badge';
    badge.setAttribute('data-layout-badge', '');
    badge.hidden = true;
    if (heading?.after) heading.after(badge); else head.append(badge);
    const meta = doc.createElement('span');
    const entry = { key: def.key, def, section, head, body, toggle, badge, meta, ...pillFor(def) };
    finish(entry);
  }

  function finish(entry) {
    const { def, section, toggle, pill } = entry;
    toggle.addEventListener('click', () => store.dispatch({ type: 'toggle', key: def.key }));
    pill.addEventListener('click', () => jump(entry));
    // A section asked to scroll into view (another lane's "go to Steer") opens first, so the focus
    // that follows lands on a visible control.
    const native = section.scrollIntoView;
    if (typeof native === 'function') {
      section.scrollIntoView = function scrollIntoView(...args) {
        reveal(section);
        return native.apply(this, args);
      };
    }

    if (typeof win?.MutationObserver === 'function') {
      let queued = false;
      new win.MutationObserver((records) => {
        if (queued || records.every((r) => r.target === entry.badge)) return;
        queued = true;
        queueMicrotask(() => { queued = false; refreshSection(entry); refreshNav(); });
      }).observe(section, def.lists || def.items || def.body
        ? { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-collapsed'] }
        : { attributes: true, attributeFilter: ['hidden'] });
    }
    entries.set(def.key, entry);
    bySection.set(section, entry);
    resize?.observe(section);
    refreshSection(entry);
    paintSection(entry, store.get(), doc);
  }

  function refreshSection(entry) {
    const { def, section, meta } = entry;
    let total = 0;
    let lists = 0;
    if (def.lists) {
      for (const list of section.querySelectorAll(def.lists)) total += clampList(entry, list, lists++);
    } else {
      total = countSectionItems(section, def);
    }
    entry.itemCount = total;
    const line = lists && total ? countLabel(total, def.noun) : '';
    if (meta.textContent !== line) meta.textContent = line;
    paintBadge(entry, Boolean(store.get().collapsed[entry.key]));
    if (!def.inline && entry.head.hidden !== section.hidden) entry.head.hidden = section.hidden;
  }

  function clampList(entry, list, index) {
    let info = lists.get(list);
    if (!info) {
      const key = `${entry.key}:${index}`;
      if (!list.id) list.id = `layout-list-${entry.key}-${index}`;
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'layout-more';
      button.setAttribute('aria-controls', list.id);
      button.addEventListener('click', () => {
        const open = !store.get().more[key];
        store.dispatch({ type: 'more', key, open });
      });
      list.setAttribute('data-layout-clamp', '');
      info = { key, button };
      lists.set(list, info);
    }
    if (list.nextElementSibling !== info.button) list.after(info.button);
    const total = [...list.children].filter((child) => !child.hidden).length;
    paintList(list, info, total);
    return total;
  }

  function paintList(list, info, total) {
    const open = Boolean(store.get().more[info.key]);
    // The owner's compact strip (Shelf's Expand Shelf) already fits in one line: no clamp there.
    const view = list.hasAttribute('data-collapsed') ? clampInfo(0, false) : clampInfo(total, open);
    // A focused row about to hide (Show fewer here or in another tab) hands focus to the button.
    if (view.clamped && !list.hasAttribute('data-layout-clamped')) {
      const shown = [...list.children].filter((child) => !child.hidden);
      if (shown.slice(CLAMP).some((row) => focusInside(row, doc))) {
        info.button.hidden = false;
        info.button.focus({ preventScroll: true });
      }
    }
    list.toggleAttribute('data-layout-clamped', view.clamped);
    if (info.button.hidden !== !view.label) info.button.hidden = !view.label;
    if (info.button.textContent !== view.label) info.button.textContent = view.label;
    info.button.setAttribute('aria-expanded', String(open));
  }

  function refreshNav() {
    const live = order();
    live.forEach((entry, i) => {
      const digit = i < 9 ? String(i + 1) : '';
      if (entry.digit.textContent !== digit) entry.digit.textContent = digit;
    });
    const items = live.map((entry) => entry.pillItem);
    const same = items.length === pills.children.length && items.every((li, i) => pills.children[i] === li);
    if (!same) pills.replaceChildren(...items);
    nav.hidden = live.length < 2;
    paintCurrent(live);
  }

  function paintKeys() {
    const on = !store.get().keysOff;
    keys.setAttribute('aria-pressed', String(on));
    keys.textContent = on ? 'Keys on' : 'Keys off';
    nav.toggleAttribute('data-keys', on);
  }

  // Home scrolls itself on wide screens and the page scrolls on phones; read whichever moved.
  function paintCurrent(live = order()) {
    const scroller = home.scrollHeight > home.clientHeight + 1 && win.getComputedStyle(home).overflowY !== 'visible'
      ? home : doc.scrollingElement;
    // The line sits below the bar by more than a header's scroll margin minus the bar (56-47, 64-57),
    // so a header a jump just placed counts as passed.
    const line = nav.getBoundingClientRect().bottom + 16;
    const atEnd = scroller ? scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2 : false;
    const index = pinned && live.includes(pinned)
      ? live.indexOf(pinned)
      : currentIndex(live.map((entry) => entry.head.getBoundingClientRect().top), line, atEnd);
    current = index;
    live.forEach((entry, i) => {
      if (i === index) entry.pill.setAttribute('aria-current', 'location');
      else entry.pill.removeAttribute('aria-current');
    });
    const pill = live[index]?.pill;
    if (pill && pills.scrollWidth > pills.clientWidth) {
      const left = pill.offsetLeft - pills.offsetLeft;
      if (left < pills.scrollLeft || left + pill.offsetWidth > pills.scrollLeft + pills.clientWidth) {
        pills.scrollLeft = Math.max(0, left - 16);
      }
    }
  }

  function paintAll() {
    const state = store.get();
    for (const entry of entries.values()) {
      paintSection(entry, state, doc);
      refreshSection(entry);
    }
    paintKeys();
    paintCurrent();
  }

  // Jumps are instant: a work surface answers at 0 ms. A section above the target that finishes
  // loading afterwards (Glance often does) would push the target down, so for HOLD_MS the target is
  // re-aligned on resize, until the person scrolls, taps or types.
  const resize = typeof win?.ResizeObserver === 'function'
    ? new win.ResizeObserver(() => {
      if (!hold) return;
      if (win.performance.now() > hold.until) { hold = null; return; }
      hold.entry.head.scrollIntoView({ block: 'start', behavior: 'instant' });
    })
    : null;
  const release = () => { hold = null; pinned = null; };
  for (const type of ['wheel', 'touchstart', 'pointerdown']) win.addEventListener(type, release, { passive: true, capture: true });

  function jump(entry) {
    entry.head.scrollIntoView({ block: 'start', behavior: 'instant' });
    entry.toggle.focus({ preventScroll: true });
    hold = { entry, until: (win.performance?.now() ?? 0) + HOLD_MS };
    pinned = entry;
    paintCurrent();
  }

  // Open the section holding `target` (an element or a section key) and any clamped list in it, so
  // whatever the caller scrolls to or focuses next is visible.
  function reveal(target) {
    const entry = typeof target === 'string'
      ? entries.get(target)
      : [...entries.values()].find((item) => item.section === target || item.section.contains?.(target));
    if (!entry) return false;
    if (store.get().collapsed[entry.key]) store.dispatch({ type: 'set', key: entry.key, collapsed: false });
    if (entry.def.lists) {
      for (const list of entry.section.querySelectorAll(entry.def.lists)) {
        const info = lists.get(list);
        if (info && list.hasAttribute('data-layout-clamped')) store.dispatch({ type: 'more', key: info.key, open: true });
      }
    }
    return true;
  }

  function scan() {
    for (const def of KNOWN) {
      const section = doc.querySelector(def.sel);
      if (section) register(section, def);
    }
    for (const child of home.querySelectorAll(':scope > [data-layout-section]')) {
      if (bySection.has(child)) continue;
      const key = `x-${slug(child.dataset.layoutSection)}`;
      const heading = child.querySelector('h2');
      const name = heading?.textContent.trim() || child.getAttribute('aria-label') || '';
      const pill = child.dataset.layoutPill || name;
      if (key === 'x-' || !pill) continue;
      register(child, { key, sel: null, pill: pill.length > 16 ? `${pill.slice(0, 15)}…` : pill });
    }
    refreshNav();
  }

  // Keys act only on a Home that is really in front: not behind the entrance, a held thread
  // (html.is-held, a Circle over Home on phones) or another open view, and only with the bar shown.
  function homeVisible() {
    const root = doc.documentElement.classList;
    if (home.hidden || nav.hidden || root.contains('tableau-open') || root.contains('is-held')) return false;
    if (main.querySelector(':scope > .view:not(#view-home):not([hidden])')) return false;
    // On phones the open away paper is a fixed sheet over Home: its own buttons own the keyboard then.
    const away = entries.get('away');
    if (away && !away.section.hidden && !store.get().collapsed.away
      && win.getComputedStyle?.(away.section).position === 'fixed') return false;
    return home.getClientRects().length > 0;
  }

  function focusedIndex(live) {
    return live.findIndex((entry) => focusInside(entry.head, doc) || focusInside(entry.section, doc));
  }

  function onKey(event) {
    hold = null;
    pinned = null;
    const route = routeKey(event, {
      chord,
      now: event.timeStamp,
      active: !store.get().keysOff && homeVisible(),
      blocked: Boolean(doc.querySelector('dialog[open]')),
    });
    chord = route.chord;
    win.clearTimeout(chordTimer);
    if (chord !== null) chordTimer = win.setTimeout(() => { chord = null; }, CHORD_MS);
    const { command } = route;
    if (!command || command.type === 'arm') return;
    const live = order();
    if (command.type === 'jump') {
      if (!live[command.index]) return;
      event.preventDefault();
      jump(live[command.index]);
    } else if (command.type === 'step') {
      const from = focusedIndex(live);
      const next = stepIndex(from >= 0 ? from : current, command.delta, live.length);
      if (next < 0) return;
      event.preventDefault();
      jump(live[next]);
    } else if (command.type === 'all') {
      if (!live.length) return;
      event.preventDefault();
      store.dispatch({ type: 'all', keys: live.map((entry) => entry.key) });
    }
  }

  doc.addEventListener('keydown', onKey);
  if (!viaSettings) {
    win.addEventListener('storage', (event) => {
      if (event.key === STORAGE_KEY || event.key === null) store.reload();
    });
  }
  let painting = false;
  const onScroll = () => {
    if (painting) return;
    painting = true;
    queueMicrotask(() => { painting = false; paintCurrent(); });
  };
  home.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('scroll', onScroll, { passive: true });

  // Steer and later sections arrive after load: rescan when Home's direct children change.
  if (typeof win?.MutationObserver === 'function') {
    let queued = false;
    const watch = new win.MutationObserver(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => { queued = false; scan(); });
    });
    watch.observe(home, { childList: true });
    watch.observe(main, { childList: true });
  }
  scan();
  paintKeys();
  return { store, scan, entries, nav };
}

function safeStorage(win) {
  try { return win?.localStorage ?? null; } catch { return null; }
}
