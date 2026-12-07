import { accompanyBanner } from './banner-layers.js';
import { SHELF_LANDED, placeFadeBanner } from './fade-banner.js';

// A product's optional page must use http on 127.0.0.1 or localhost.
// Saving a row writes that record. It does not spend, approve, or post.

export const SHELF_NAME_LIMIT = 80;
export const SHELF_PITCH_LIMIT = 160;
export const LOCAL_PAGE = 'A local page is http on 127.0.0.1 or localhost.';

export function isShelfColor(value) {
  return typeof value === 'string' && value.length === 7 && /^#[\da-f]{6}$/i.test(value);
}

function refused() {
  return Object.assign(new Error(LOCAL_PAGE), { statusCode: 400 });
}

// The host as he typed it, before the URL parser rewrites a decimal or hex loopback.
function writtenHost(text) {
  if (!text.toLowerCase().startsWith('http://')) return '';
  const rest = text.slice('http://'.length);
  const cut = rest.search(/[/?#]/);
  const authority = (cut === -1 ? rest : rest.slice(0, cut)).toLowerCase();
  if (!authority || authority.includes('@')) return '';
  return authority.replace(/:\d+$/, '');
}

// The saved link is the parsed URL, and only when the typed host was already 127.0.0.1 or localhost.
export function localPageUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const host = writtenHost(text);
  let url = null;
  if (text && !/[\s\u0000]/.test(text) && (host === '127.0.0.1' || host === 'localhost')) {
    try {
      url = new URL(text);
    } catch {
      url = null;
    }
  }
  if (!url || url.username || url.password || url.protocol !== 'http:' || url.hostname !== host) {
    throw refused();
  }
  return url.href;
}

export function isLocalPage(value) {
  try {
    localPageUrl(value);
    return true;
  } catch {
    return false;
  }
}

function line(value) {
  return typeof value === 'string' ? value : '';
}

// Quiet states, shared by the Shelf, the chat archive and the artifact room: one role=status line
// that says loading, what failed (with a Retry), or how much of a long list is shown.
export const QUIET_ROWS = 200;
export const LATE_WORDS = 'the room server did not answer in time';
const PLAIN_REASONS = new Set(['the room server is not answering', 'the room server sent an unreadable answer', LATE_WORDS]);

// Never the server's own text on a failed read: it can hold a path or a stack.
export function quietReason(error) {
  const said = String(error?.message ?? '');
  return PLAIN_REASONS.has(said) ? said : 'the room server could not answer';
}

export function shownOf(shown, total, noun) {
  return `Showing ${shown.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} ${noun}.`;
}

// state: 'loading' | 'failed' | 'note' | '' (hidden). bones: skeleton blocks that hold the loaded height.
export function paintQuiet(node, { state = '', text = '', retry, bones = 0 } = {}) {
  node.className = 'quiet-state';
  node.setAttribute('role', 'status');
  node.setAttribute('data-quiet', state);
  node.setAttribute('aria-busy', String(state === 'loading'));
  node.setAttribute('tabindex', '-1');
  const words = document.createElement('span');
  words.className = 'quiet-words';
  words.textContent = text;
  const parts = [words];
  for (let i = 0; i < bones; i += 1) {
    const bone = document.createElement('span');
    bone.className = 'quiet-bone';
    bone.setAttribute('aria-hidden', 'true');
    parts.push(bone);
  }
  if (retry) {
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'quiet-retry';
    again.textContent = 'Retry';
    again.onclick = retry;
    parts.push(again);
  }
  node.replaceChildren(...parts);
  node.hidden = !state;
  return node;
}

function quietLine(root, id, before) {
  let node = root.querySelector(`#${id}`);
  if (!node && before?.parentNode) {
    node = document.createElement('div');
    node.id = id;
    node.hidden = true;
    before.parentNode.insertBefore(node, before);
  }
  return node;
}

export function paintShelf(root, products, archived = [], change) {
  const list = root.querySelector('#shelf-rows');
  const empty = root.querySelector('#shelf-empty');
  if (!list) return;
  function rowFor(product, archived = false) {
    const row = document.createElement('li');
    row.className = 'shelf-row';
    if (product?.parked === true) row.classList.add('is-parked');
    const name = document.createElement('strong');
    if (isShelfColor(product?.color)) {
      const mark = document.createElement('span');
      mark.className = 'shelf-mark';
      mark.setAttribute('aria-hidden', 'true');
      mark.style.setProperty('background-color', product.color);
      name.append(mark);
    }
    name.append(line(product?.name));
    const pitch = document.createElement('p');
    pitch.textContent = line(product?.pitch);
    const actions = document.createElement('div');
    actions.className = 'shelf-actions';
    row.append(name, pitch);
    if (line(product?.steer)) {
      const steer = document.createElement('p');
      steer.className = 'shelf-steer';
      steer.textContent = product.steer;
      row.append(steer);
    }
    if (line(product?.folder)) {
      const folder = document.createElement('p');
      folder.className = 'shelf-folder';
      folder.textContent = `Folder: ${product.folder}`;
      row.append(folder);
    }
    if (!archived && isLocalPage(product?.localUrl)) {
      const link = document.createElement('a');
      link.href = localPageUrl(product.localUrl);
      link.textContent = 'Open it';
      link.setAttribute('data-door', 'artifact');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      actions.append(link);
    }
    if (change) {
      const action = archived ? 'Restore' : 'Archive';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.textContent = action;
      button.setAttribute('aria-label', `${action} ${name.textContent}`);
      button.onclick = () => change(product.id, action.toLowerCase());
      actions.append(button);
    }
    row.append(actions);
    return row;
  }
  const ordered = Array.isArray(products) ? [...products] : [];
  ordered.sort((a, b) => Number(a?.parked === true) - Number(b?.parked === true));
  const old = Array.isArray(archived) ? archived : [];
  const repaint = () => paintShelf(root, products, archived, change);
  const rows = boundedRows(list, ordered, (product) => rowFor(product), repaint, 'li');
  list.replaceChildren(...rows);
  const toggle = root.querySelector('#shelf-toggle');
  if (toggle) toggle.hidden = rows.length === 0;
  const archive = root.querySelector('#shelf-archive');
  if (archive) archive.hidden = old.length === 0;
  const oldList = root.querySelector('#shelf-archived-rows');
  oldList?.replaceChildren(...boundedRows(oldList, old, (product) => rowFor(product, true), repaint, 'li'));
  if (empty) {
    empty.hidden = rows.length > 0;
    empty.setAttribute('role', 'status');
  }
  // Painted rows mean the read landed: the status line only stays to say a long shelf was cut.
  const state = root.querySelector('#shelf-state');
  if (state) {
    const shown = Math.min(rowLimit(list), ordered.length);
    paintQuiet(state, shown < ordered.length ? { state: 'note', text: shownOf(shown, ordered.length, 'pages') } : {});
  }
}

// How many rows a list paints. "Show more" raises it, so every saved row stays reachable.
const limits = new WeakMap();
export function rowLimit(list) {
  return limits.get(list) ?? QUIET_ROWS;
}

// The first rowLimit(list) items, then a "Show N more" control. Pressing it paints the next
// QUIET_ROWS and puts focus on the first of them.
export function boundedRows(list, items, render, repaint, tag = 'div') {
  const limit = rowLimit(list);
  const rows = items.slice(0, limit).map(render);
  const left = items.length - limit;
  if (left > 0) {
    const holder = document.createElement(tag);
    holder.className = 'quiet-more-row';
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'quiet-more';
    more.textContent = `Show ${Math.min(left, QUIET_ROWS).toLocaleString('en-US')} more`;
    more.onclick = () => {
      limits.set(list, limit + QUIET_ROWS);
      repaint();
      const first = list.children[limit];
      first?.setAttribute('tabindex', '-1');
      first?.focus?.();
    };
    holder.append(more);
    rows.push(holder);
  }
  return rows;
}

function field(root, id) {
  return root.querySelector(`#${id}`);
}

function shelfDetails(root) {
  const color = field(root, 'shelf-color')?.value ?? '';
  const folder = field(root, 'shelf-folder')?.value ?? '';
  const steer = field(root, 'shelf-steer')?.value ?? '';
  const parked = field(root, 'shelf-parked')?.checked === true;
  const lineBreak = /[\r\n\u0000\u2028\u2029]/;
  if (color && !isShelfColor(color)) throw new Error('Color must be a #rrggbb hex value.');
  if (folder && (!folder.startsWith('/') || lineBreak.test(folder))) {
    throw new Error('Folder must be a one-line absolute path.');
  }
  if (steer && (!steer.trim() || lineBreak.test(steer))) throw new Error('Steer line must be one line.');
  if (steer.trim().length > SHELF_PITCH_LIMIT) {
    throw new Error(`Steer line is limited to ${SHELF_PITCH_LIMIT} characters.`);
  }
  return { ...(color && { color }), ...(folder && { folder }), ...(steer && { steer }), ...(parked && { parked }) };
}

// Nothing is written until he saves. The page box starts at this tab when that tab is already loopback.
export function startShelf({ api, root = globalThis.document, origin = globalThis.location?.origin } = {}) {
  const form = root.querySelector('#shelf-form');
  const page = field(root, 'shelf-page');
  const err = field(root, 'shelf-err');
  if (!form || !api) return Promise.resolve();
  if (page) page.required = false;
  if (page && !page.value && isLocalPage(origin)) page.value = localPageUrl(origin);

  const list = field(root, 'shelf-rows');
  const toggle = field(root, 'shelf-toggle');
  if (list && toggle) {
    toggle.onclick = () => {
      const expanded = list.hasAttribute('data-collapsed');
      if (expanded) {
        list.removeAttribute('data-collapsed');
        list.removeAttribute('tabindex');
      } else {
        list.setAttribute('data-collapsed', '');
        list.setAttribute('tabindex', '0');
      }
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.textContent = expanded ? 'Collapse Shelf' : 'Expand Shelf';
    };
  }

  let busy = false;
  const paint = (shelf) => paintShelf(root, shelf.products, shelf.archived, change);
  async function change(id, action) {
    if (busy) return;
    busy = true;
    try {
      paint(await api(`/api/shelf/${encodeURIComponent(id)}/${action}`, { method: 'POST' }));
      if (err) err.textContent = '';
    } catch (error) {
      if (err) err.textContent = error.message;
    } finally {
      busy = false;
    }
  }

  form.onsubmit = async (event) => {
    event?.preventDefault?.();
    if (busy) return;
    busy = true;
    try {
      const localUrl = page?.value ?? '';
      const shelf = await api('/api/shelf', {
        method: 'POST',
        body: {
          name: field(root, 'shelf-name')?.value ?? '',
          pitch: field(root, 'shelf-pitch')?.value ?? '',
          ...(localUrl.trim() && { localUrl }),
          ...shelfDetails(root),
        },
      });
      paint(shelf);
      const banner = placeFadeBanner(list, SHELF_LANDED, { kind: 'shelf' });
      accompanyBanner(SHELF_LANDED, { kind: 'shelf', banner, color: '#e2b34d' });
      if (typeof form.reset === 'function') form.reset();
      if (page && isLocalPage(origin)) page.value = localPageUrl(origin);
      const pitch = field(root, 'shelf-pitch');
      if (pitch) pitch.value = '';
      if (err) err.textContent = '';
    } catch (error) {
      if (err) err.textContent = error.message;
    } finally {
      busy = false;
    }
  };

  // Loading holds the height of one row of pages; a failed read says why and offers Retry.
  const state = quietLine(root, 'shelf-state', list);
  const empty = field(root, 'shelf-empty');
  function load(retried) {
    busy = true;
    if (state) {
      paintQuiet(state, { state: 'loading', text: 'Loading the shelf…', bones: 2 });
      if (retried) state.focus?.();
    }
    return api('/api/shelf').then((shelf) => {
      if (!Array.isArray(shelf?.products)) throw new Error('the room server sent an unreadable answer');
      paint(shelf);
      // The empty shelf says what it is for; "Add a page" stays closed so the page does not jump.
      if (!retried) return;
      // Focus follows the answer: the row of pages, or the empty shelf's one line.
      const target = shelf.products.length && list?.hasAttribute('tabindex') ? list
        : shelf.products.length ? list?.querySelector('a') ?? list?.querySelector('button') : empty;
      if (target === empty) empty?.setAttribute('tabindex', '-1');
      target?.focus?.();
    }).catch((error) => {
      if (!state) {
        if (err) err.textContent = `The shelf did not load: ${quietReason(error)}.`;
        return;
      }
      paintQuiet(state, { state: 'failed', text: `The shelf did not load: ${quietReason(error)}.`, retry: () => { if (!busy) load(true); } });
      if (retried) state.querySelector('.quiet-retry')?.focus?.();
    }).finally(() => { busy = false; });
  }
  return load(false);
}
