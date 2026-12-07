import { createFind, workRange } from './find.js';

const TRUNCATED = '… (earlier output truncated)\n';
const ERROR_HIGHLIGHT = 'work-error-current';
const ERROR_LINE = /^\s*(?:(?:error(?:\[[\w-]+\])?|fatal(?: error)?|panic|[\w.]+(?:Error|Exception))\s*:|npm ERR!|\S[^\n]*?:\d+(?::\d+)?:\s+(?:fatal )?error:)/i;
let activeError = null;

// The terminal is a transcript. Drop control sequences instead of applying cursor, link, or style commands.
export function terminalText(value, truncated = false) {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/(?:\x1b\]|\x9d|\x1b[P^_X]|[\x90\x98\x9e\x9f])(?:[^\x07\x1b\x9c]|\x1b(?!\\))*(?:\x07|\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)|\x1b[ -/]*[0-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
  // A cut tail can start mid escape sequence. Match only complete leading rows.
  return truncated ? text.slice(text.indexOf('\n') + 1) : text;
}

// Longest suffix of the old tail that is still the start of the new one, in linear time.
export function terminalOverlap(before, after) {
  const prefix = new Uint32Array(after.length);
  for (let i = 1, n = 0; i < after.length; i++) {
    while (n && after[i] !== after[n]) n = prefix[n - 1];
    if (after[i] === after[n]) n++;
    prefix[i] = n;
  }
  let n = 0;
  for (let i = Math.max(0, before.length - after.length); i < before.length; i++) {
    const ch = before[i];
    while (n && ch !== after[n]) n = prefix[n - 1];
    if (ch === after[n]) n++;
  }
  return n;
}

export function terminalErrors(text, finished = false) {
  const lines = text.split('\n');
  if (!finished) lines.pop();
  let start = 0;
  const found = [];
  for (const line of lines) {
    if (ERROR_LINE.test(line)) found.push([start, start + line.length]);
    start += line.length + 1;
  }
  return found;
}

function selectionOf(node) {
  const selection = document.getSelection();
  return selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(node) ? selection : null;
}

function legacyCopy(text) {
  const active = document.activeElement;
  const selection = document.getSelection();
  const saved = selection?.rangeCount ? [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset] : null;
  const field = Object.assign(document.createElement('textarea'), { value: text, readOnly: true });
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none';
  document.body.append(field);
  try { field.select(); return document.execCommand('copy'); }
  finally {
    field.remove();
    active?.focus({ preventScroll: true });
    if (saved?.[0]?.isConnected && saved[2]?.isConnected) selection.setBaseAndExtent(...saved);
  }
}

export function createTerminalTools(h, { scroller, stream, onJump, say }) {
  const blocks = new Map(); // terminal ID -> the corresponding tool and permission blocks, if both refer to it
  const textBlocks = new WeakMap();
  const lastScroll = new WeakMap();
  let following = true;
  let wrap = true;
  let newLines = 0;
  let partialLine = false;
  let errorTarget = null;
  let copyRequest = 0;
  let copyTimer = null;
  scroller.dataset.workWrap = String(wrap);

  const button = (marker, text, onclick, attrs = {}) => h('button', { type: 'button', [marker]: '', text, onclick, ...attrs });
  const follow = button('data-work-follow', 'Follow live', () => following ? pause() : jump(), { 'aria-pressed': 'true' });
  const latestText = document.createTextNode('Jump to latest');
  const latest = button('data-work-latest', null, jump, { hidden: true });
  latest.append(latestText);
  const wrapButton = button('data-work-wrap-toggle', 'Wrap', () => {
    wrap = !wrap;
    scroller.dataset.workWrap = String(wrap);
    wrapButton.setAttribute('aria-pressed', String(wrap));
    for (const group of blocks.values()) for (const block of group) block.pre.dataset.workWrap = String(wrap);
    if (following) tailBlocks();
  }, { 'aria-pressed': 'true' });
  const prevError = button('data-work-error-prev', 'Previous error', () => stepError(-1));
  const nextError = button('data-work-error-next', 'Next error', () => stepError(1));
  const errorStatus = h('span', { 'data-work-error-status': '' });
  const copyStatus = h('span', { 'data-work-copy-status': '' });
  const copyOutput = copyButton('Copy output', 'output', () => {
    const seen = new Set();
    const output = [];
    for (const pre of stream.querySelectorAll('[data-work-text]')) {
      const block = textBlocks.get(pre);
      if (!block || seen.has(block.terminalId)) continue;
      seen.add(block.terminalId);
      output.push(block.text.data);
    }
    return output.filter(Boolean).join('\n');
  });
  const find = createFind(h, { sources: () => [...stream.querySelectorAll('[data-work-text]')]
    .filter((pre) => !pre.closest('[hidden]')).map((pre) => textBlocks.get(pre).text), reveal, say });
  const toolbar = h('div', { 'data-work-terminal-toolbar': '', role: 'group', 'aria-label': 'Terminal controls' },
    follow, latest, find.toggle, copyOutput, prevError, nextError, wrapButton, copyStatus, errorStatus);

  function copyButton(label, kind, getText) {
    return h('button', { type: 'button', 'data-work-copy': kind, text: label, onclick: async () => {
      const request = ++copyRequest;
      const text = getText();
      let message = 'Nothing to copy';
      if (text) {
        try { await navigator.clipboard.writeText(text); message = 'Copied'; }
        catch {
          if (request !== copyRequest) return;
          try { message = legacyCopy(text) ? 'Copied' : 'Copy failed'; }
          catch { message = 'Copy failed'; }
        }
      }
      if (request !== copyRequest) return;
      clearTimeout(copyTimer);
      copyStatus.textContent = copyStatus.textContent === message ? `${message}\u00a0` : message;
      say(copyStatus.textContent);
      copyTimer = setTimeout(() => { copyStatus.textContent = ''; }, 2000);
    } });
  }

  function paintFollow() {
    latest.hidden = following;
    follow.setAttribute('aria-pressed', String(following));
    const unseen = newLines + Number(partialLine);
    const label = unseen ? `Jump to latest (${unseen} new)` : 'Jump to latest';
    if (latestText.data !== label) latestText.data = label;
  }

  function pause() {
    if (!following) return;
    following = false;
    paintFollow();
  }

  function watchScroll(el) {
    lastScroll.set(el, el.scrollTop);
    el.addEventListener('scroll', () => {
      const at = el.scrollTop;
      if (at < lastScroll.get(el) && at + el.clientHeight < el.scrollHeight - 2) pause();
      lastScroll.set(el, at);
    }, { passive: true });
  }

  function setTop(el, top) {
    el.scrollTop = top;
    lastScroll.set(el, el.scrollTop);
  }

  function tail(el) {
    if (!el.closest('details:not([open])')) setTop(el, el.scrollHeight);
  }

  function tailBlocks() {
    for (const group of blocks.values()) for (const block of group) tail(block.pre);
  }

  function jump() {
    onJump();
    following = true;
    newLines = 0;
    partialLine = false;
    if (document.activeElement === latest) follow.focus({ preventScroll: true });
    paintFollow();
    tailBlocks();
    tail(scroller);
  }

  function reveal(target, range) {
    pause();
    for (let el = target.parentElement; el && el !== stream; el = el.parentElement) {
      if (el.tagName === 'DETAILS') el.open = true;
    }
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (!range) { target.focus({ preventScroll: true }); return; }
    const rect = range.getBoundingClientRect();
    const bounds = target.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) target.scrollTop += rect.top - bounds.top - target.clientHeight / 2;
    if (rect.left < bounds.left || rect.right > bounds.right) target.scrollLeft += rect.left - bounds.left;
  }

  function stepError(direction) {
    const targets = [];
    for (const el of stream.querySelectorAll('[data-work-error]')) {
      if (el.closest('[hidden]')) continue;
      const block = textBlocks.get(el);
      if (block) for (const [start, end] of block.errors) targets.push({ el, start, end, text: block.text });
      else targets.push({ el });
    }
    if (!targets.length) { errorStatus.textContent = 'No errors in output'; say(errorStatus.textContent); return; }
    const was = targets.findIndex((target) => target.el === errorTarget?.el && target.start === errorTarget.start);
    const index = was < 0 ? (direction > 0 ? 0 : targets.length - 1) : (was + direction + targets.length) % targets.length;
    activeError = errorTarget = targets[index];
    const { el, text, start, end } = errorTarget;
    const range = text && workRange(text, start, end);
    if (globalThis.CSS?.highlights) {
      CSS.highlights.delete(ERROR_HIGHLIGHT);
      if (range) CSS.highlights.set(ERROR_HIGHLIGHT, new Highlight(range));
    }
    reveal(el, range);
    errorStatus.textContent = `Error ${index + 1} of ${targets.length}`;
    say(errorStatus.textContent);
  }

  function add(terminalId, snapshot) {
    const text = document.createTextNode('');
    const truncated = document.createTextNode('');
    const status = h('span', { class: 'acp-term-status', 'data-status': '', tabindex: '-1' });
    const statusText = document.createTextNode('running…');
    status.append(statusText);
    const pre = h('pre', { class: 'acp-term-out', 'data-out': '', 'data-work-text': '', 'data-work-wrap': String(wrap), tabindex: '0',
      role: 'region', 'aria-label': `Terminal ${terminalId} output` }, truncated, text);
    const el = h('div', { class: 'acp-term', 'data-terminal-id': terminalId },
      h('header', null, h('span', { text: `Terminal ${terminalId}` }), status, copyButton('Copy block', 'block', () => text.data)), pre);
    const block = { terminalId, pre, text, truncated, status, statusText, errors: [] };
    if (!blocks.has(terminalId)) blocks.set(terminalId, new Set());
    blocks.get(terminalId).add(block);
    textBlocks.set(pre, block);
    watchScroll(pre);
    if (snapshot) paint(block, snapshot, terminalText(snapshot.output, snapshot.truncated), false);
    return el;
  }

  function drop(parent) {
    for (const pre of parent.querySelectorAll('[data-work-text]')) {
      const block = textBlocks.get(pre);
      if (!block) continue;
      const group = blocks.get(block.terminalId);
      group.delete(block);
      if (!group.size) blocks.delete(block.terminalId);
      if (errorTarget?.el === pre || errorTarget?.el === block.status) clearError();
    }
  }

  function clearError() {
    if (activeError === errorTarget) {
      activeError = null;
      globalThis.CSS?.highlights?.delete(ERROR_HIGHLIGHT);
    }
    errorTarget = null;
  }

  function paint(block, snapshot, after, live) {
    const { text, truncated, pre, status, statusText } = block;
    const before = text.data;
    const selected = live ? selectionOf(text) : null;
    if (selected) pause();
    let added = '';
    if (before !== after) {
      if (after.startsWith(before)) {
        added = after.slice(before.length);
        text.appendData(added);
      } else {
        const overlap = snapshot.truncated && after ? terminalOverlap(before, after) : 0;
        if (overlap) {
          text.deleteData(0, before.length - overlap);
          added = after.slice(overlap);
          text.appendData(added);
        } else {
          selected?.removeAllRanges();
          text.data = after;
        }
        if (errorTarget?.text === text) clearError();
      }
    }
    const notice = snapshot.truncated ? TRUNCATED : '';
    if (truncated.data !== notice) truncated.data = notice;
    const exit = snapshot.exitStatus;
    const label = !exit ? 'running…' : exit.signal ? `killed (${exit.signal})` : `exit ${exit.exitCode}`;
    if (before !== after || statusText.data !== label) {
      block.errors = terminalErrors(after, Boolean(exit));
      pre.toggleAttribute('data-work-error', Boolean(block.errors.length));
    }
    if (statusText.data !== label) {
      statusText.data = label;
      status.dataset.ok = String(!exit ? '' : !exit.signal && exit.exitCode === 0);
      status.toggleAttribute('data-work-error', Boolean(exit?.signal || (Number.isInteger(exit?.exitCode) && exit.exitCode !== 0)));
    }
    if (live && following && before !== after) tail(pre);
    return added;
  }

  watchScroll(scroller);
  stream.addEventListener('toggle', (event) => {
    if (!following || event.target.tagName !== 'DETAILS' || !event.target.open) return;
    for (const pre of event.target.querySelectorAll('[data-work-text]')) tail(pre);
  }, true);

  return { toolbar, find, add, drop, copyButton, setTop, tail, tailBlocks, following: () => following,
    selectionChanged() { if (selectionOf(stream)) pause(); },
    update(snapshot, live) {
      const group = blocks.get(snapshot.terminalId);
      if (!group?.size) return;
      const output = terminalText(snapshot.output, snapshot.truncated);
      let appended = '';
      let changed = false;
      for (const block of group) {
        changed ||= block.text.data !== output;
        appended = paint(block, snapshot, output, live) || appended;
      }
      if (live && !following && appended) {
        newLines += appended.match(/\n/g)?.length || 0;
        partialLine = !appended.endsWith('\n');
        paintFollow();
      }
      if (live && changed) find.refresh();
    },
    dispose() {
      find.close();
      copyRequest++;
      clearTimeout(copyTimer);
      if (errorTarget) clearError();
    },
  };
}
