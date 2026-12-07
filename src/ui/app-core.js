// Page logic app.js needs. The phone sidebar is only wired in the browser.

import { parseTable, renderVisual, safeHref, tableTree, mountVisual, visualKind } from './chat-visuals.js';

const MESSAGE_LIMIT = 16_384;
const BLOCK_LIMIT = 200;
const LIST_ITEM_LIMIT = 200;
const INLINE_CODE_LIMIT = 32;

// Group adjacent lines of the same kind. Quotes and lists are deliberately flat.
export function messageBlocks(text) {
  const blocks = [];
  let current;
  let listItems = 0;
  let fenceSize = 0;
  const lines = text.slice(0, MESSAGE_LIMIT).split(/(\r\n?|\n)/);
  let offset = 0;
  let remainderAt = text.length;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const ending = lines[i + 1];
    const start = offset;
    offset += line.length + (ending?.length ?? 0);
    // Keep a line that crosses the character limit whole, including a split CRLF.
    if (offset === MESSAGE_LIMIT && offset < text.length && (!ending || (ending === '\r' && text[offset] === '\n'))) {
      remainderAt = start;
      break;
    }
    const fence = /^(`{3,})([^`]*)$/.exec(line);
    if (fenceSize) {
      if (fence && fence[1].length >= fenceSize && !fence[2].trim()) {
        fenceSize = 0;
        current = undefined;
      } else {
        current.lines.push(line);
      }
      continue;
    }
    if (!line.trim()) {
      current = undefined;
      continue;
    }

    const list = /^([-*]|[0-9]{1,9}\.) /.exec(line);
    const ordered = !!list && list[1].endsWith('.');
    const heading = !fence && /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    const rule = !fence && /^(?:-{3,}|\*{3,}|_{3,})[ \t]*$/.test(line);
    const type = fence ? 'code' : heading ? 'heading' : rule ? 'rule' : list ? 'list' : line.startsWith('> ') ? 'quote' : 'p';
    // A heading or a rule is always a block of its own.
    const startsBlock = !current || type !== current.type || (list && current.ordered !== ordered) || !!heading || rule;
    if ((list && listItems === LIST_ITEM_LIMIT) || (startsBlock && blocks.length === BLOCK_LIMIT)) {
      remainderAt = start;
      break;
    }
    if (startsBlock) {
      current = { type, lines: [] };
      if (list) {
        current.ordered = ordered;
        if (ordered) current.start = Number.parseInt(list[1], 10);
      }
      blocks.push(current);
    }

    if (fence) {
      fenceSize = fence[1].length;
      current.language = fence[2].trim();
    } else if (heading) {
      current.level = heading[1].length;
      current.lines.push(heading[2]);
    } else if (rule) {
      current = undefined;
    } else if (list) {
      listItems += 1;
      current.lines.push(line.slice(list[0].length));
    } else {
      current.lines.push(type === 'quote' ? line.slice(2) : line);
    }
  }

  const result = blocks.map(({ type, lines, ...details }) => type === 'list'
    ? { type, ...details, items: lines }
    : type === 'rule' ? { type } : { type, ...details, text: lines.join('\n') });
  if (remainderAt < text.length) result.push({ type: 'p', plain: true, text: text.slice(remainderAt) });
  return result;
}

// Single backticks delimit a span on one line. Preserve unmatched ticks and longer runs.
export function inlineParts(text) {
  const parts = [];
  let opening = -1;
  let cursor = 0;
  let spans = 0;
  for (const { 0: token, index } of text.matchAll(/`+|\n/g)) {
    if (token !== '`') {
      opening = -1;
    } else if (opening === -1) {
      opening = index;
    } else {
      if (opening > cursor) parts.push({ type: 'text', text: text.slice(cursor, opening) });
      parts.push({ type: 'code', text: text.slice(opening + 1, index) });
      cursor = index + 1;
      opening = -1;
      if (++spans === INLINE_CODE_LIMIT) break;
    }
  }
  if (cursor < text.length) parts.push({ type: 'text', text: text.slice(cursor) });
  return parts;
}

// Bold, italic, strikethrough and links inside text that is not inline code. Each match must
// open and close on non-space characters; a link must use a safe scheme or stays literal text.
const RICH = /\*\*(?=\S)([^\n]*?\S)\*\*|~~(?=\S)([^\n]*?\S)~~|(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|\[([^\]\n]{1,300})\]\(([^()\s]{1,2000})\)|\bhttps?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]]/g;
const RICH_LIMIT = 64;

export function richParts(text, depth = 0) {
  const parts = [];
  let cursor = 0;
  let count = 0;
  for (const match of text.matchAll(RICH)) {
    const [whole, bold, strike, italic, label, target] = match;
    let part;
    if (bold !== undefined) part = { type: 'strong', children: depth < 2 ? richParts(bold, depth + 1) : [{ type: 'text', text: bold }] };
    else if (strike !== undefined) part = { type: 'del', children: depth < 2 ? richParts(strike, depth + 1) : [{ type: 'text', text: strike }] };
    else if (italic !== undefined) part = { type: 'em', children: depth < 2 ? richParts(italic, depth + 1) : [{ type: 'text', text: italic }] };
    else {
      const href = safeHref(label === undefined ? whole : target);
      if (!href) continue;
      part = { type: 'link', href, text: label ?? whole };
    }
    if (match.index > cursor) parts.push({ type: 'text', text: text.slice(cursor, match.index) });
    parts.push(part);
    cursor = match.index + whole.length;
    if (++count === RICH_LIMIT) break;
  }
  if (cursor < text.length) parts.push({ type: 'text', text: text.slice(cursor) });
  return parts;
}

const isPlain = (parts) => parts.every((part) => part.type === 'text');

function appendRich(element, parts) {
  const document = element.ownerDocument;
  for (const part of parts) {
    let node;
    if (part.type === 'text') {
      node = document.createElement('span');
      node.textContent = part.text;
    } else if (part.type === 'link') {
      node = document.createElement('a');
      node.className = 'message-link';
      node.setAttribute('href', part.href);
      if (!part.href.startsWith('#')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
      node.textContent = part.text;
    } else {
      node = document.createElement(part.type);
      appendRich(node, part.children);
    }
    element.append(node);
  }
}

function setInlineContent(element, text) {
  const parts = inlineParts(text);
  const rich = parts.map((part) => (part.type === 'code' ? null : richParts(part.text)));
  if (!parts.some((part) => part.type === 'code') && rich.every((item) => !item || isPlain(item))) {
    element.textContent = text;
    return;
  }
  const document = element.ownerDocument;
  parts.forEach((part, i) => {
    const node = document.createElement(part.type === 'code' ? 'code' : 'span');
    if (part.type === 'code') node.className = 'message-literal';
    if (part.type === 'code' || isPlain(rich[i])) node.textContent = part.text;
    else appendRich(node, rich[i]);
    element.append(node);
  });
}

// A paragraph whose lines are all pipe rows, with a --- row second, is a table.
function tableLines(text) {
  const lines = text.split('\n');
  if (lines.length < 3 || !lines.every((line) => line.trim().startsWith('|'))) return null;
  if (!/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(lines[1].trim())) return null;
  return lines;
}

export function appendMessageBlocks(body, text, paragraph) {
  const document = body.ownerDocument;
  const blocks = messageBlocks(text);
  if (!blocks.length) body.append(paragraph);
  for (const block of blocks) {
    if (block.type === 'code' && visualKind(block.language) && document.createElementNS) {
      const visual = renderVisual(document, block.language, block.text);
      if (visual) {
        body.append(visual);
        continue;
      }
    }
    if (block.type === 'heading') {
      const heading = document.createElement(`h${Math.min(6, block.level + 2)}`);
      heading.className = 'message-heading';
      setInlineContent(heading, block.text);
      body.append(heading);
      continue;
    }
    if (block.type === 'rule') {
      const rule = document.createElement('hr');
      rule.className = 'message-rule';
      body.append(rule);
      continue;
    }
    const rows = block.type === 'p' && !block.plain ? tableLines(block.text) : null;
    const table = rows && parseTable(rows);
    if (table) {
      body.append(mountVisual(document, tableTree(table, 'Table')));
      continue;
    }
    if (block.type === 'code') {
      if (block.language) {
        const label = document.createElement('span');
        label.className = 'snippet-language';
        label.textContent = block.language;
        body.append(label);
      }
      const pre = document.createElement('pre');
      pre.className = 'message-snippet';
      pre.tabIndex = 0;
      // Let the browser scroll a focused snippet before the room handles thread navigation.
      pre.addEventListener('keydown', (event) => {
        if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && pre.scrollWidth > pre.clientWidth) {
          event.stopPropagation();
        }
      });
      const code = document.createElement('code');
      code.textContent = block.text;
      pre.append(code);
      body.append(pre);
    } else if (block.type === 'list') {
      const list = document.createElement(block.ordered ? 'ol' : 'ul');
      list.className = 'message-enumeration';
      if (block.ordered) list.start = block.start;
      for (const text of block.items) {
        const item = document.createElement('li');
        setInlineContent(item, text);
        list.append(item);
      }
      body.append(list);
    } else {
      const element = block.type === 'quote' ? document.createElement('blockquote')
        : paragraph.parentNode ? document.createElement('p') : paragraph;
      if (block.type === 'quote') element.className = 'message-quotation';
      if (block.plain) element.textContent = block.text;
      else setInlineContent(element, block.text);
      body.append(element);
    }
  }
}

export async function api(url, { method = 'GET', body, signal } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error('the room server is not answering');
  }
  // A proxy or a crashed handler can answer with HTML; say what failed instead of a JSON parse error.
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `the room server answered ${response.status} ${response.statusText}`.trim());
  if (data === null) throw new Error('the room server sent an unreadable answer');
  return data;
}

// Page changes. A read that lands after a newer page change must not paint over it, and the composer
// holds sends while a change loads, so a message never leaves from the chat that is being replaced.
export function createNavigation(readHash) {
  let latest = 0;
  let loading = false;
  function guard(version = latest) {
    const hash = readHash();
    return () => version === latest && hash === readHash();
  }
  return {
    get loading() { return loading; },
    // Starts a page change. Call end() when it settles; only the newest one releases the composer.
    begin() {
      const version = ++latest;
      loading = true;
      const current = guard(version);
      current.end = () => { if (version === latest) loading = false; };
      return current;
    },
    // For a redraw outside a page change: current until the next one starts.
    guard: () => guard(),
  };
}

// One composer serves every chat, so each chat keeps its own draft and a draft never follows Warren to another bot.
export function createDrafts() {
  const drafts = new Map();
  let open = null;
  return {
    // Returns the text the composer should hold for chat id, given the text it holds now.
    open(id, text) {
      if (id === open) return text;
      if (open !== null && text) drafts.set(open, text);
      else drafts.delete(open);
      open = id;
      const next = drafts.get(id) ?? '';
      drafts.delete(id);
      return next;
    },
  };
}

// Live events ask for a fresh read many times a second. Reads run one at a time, so an older read can never
// land after a newer one, and every ask made while a read runs folds into one more read after it.
export function createSerialRefresh(run) {
  let running = null;
  let again = false;
  return function queue() {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      await null; // asks made in this same turn fold into this read
      do {
        again = false;
        try { await run(); } catch { /* the next action reports the error */ }
      } while (again);
      running = null;
    })();
    return running;
  };
}

// A redraw replaces the nodes under box. If keyboard focus was on one of them, it moves to the replacement
// with the same data-key, so a live update never throws a keyboard user back to the top of the page.
export function replaceKeepingFocus(box, nodes, active = globalThis.document?.activeElement) {
  const key = active && box.contains(active) ? active.dataset?.key : undefined;
  box.replaceChildren(...nodes);
  if (!key) return;
  for (const node of box.querySelectorAll('[data-key]')) {
    if (node.dataset.key === key) return node.focus();
  }
}

function bindPhoneSidebar(side, top) {
  const phone = window.matchMedia('(max-width: 720px)');
  side.id = 'phone-sidebar';

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'ghost phone-sidebar-toggle';
  open.textContent = 'Chats & agents';
  open.popoverTargetElement = side;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'ghost phone-sidebar-close';
  close.textContent = 'Close';
  close.autofocus = true;
  close.popoverTargetElement = side;
  close.popoverTargetAction = 'hide';

  function sync() {
    if (phone.matches) {
      side.popover = 'auto';
      top.insertBefore(open, top.querySelector('.search'));
      side.prepend(close);
    } else {
      side.removeAttribute('popover');
      open.remove();
      close.remove();
    }
  }
  phone.addEventListener('change', sync);
  window.addEventListener('hashchange', () => {
    if (side.matches(':popover-open')) side.hidePopover();
  });
  sync();
}

if (typeof window !== 'undefined' && typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype) {
  const side = document.querySelector('body > .side');
  const top = document.querySelector('.room-header .top');
  if (side && top) bindPhoneSidebar(side, top);
}
