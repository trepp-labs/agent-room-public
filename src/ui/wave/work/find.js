import { findOffsets } from './find-worker.js';

const MATCH = 'work-find-match';
const CURRENT = 'work-find-current';
const WORKER_LIMIT_MS = 1000;
const INLINE_LITERAL_LIMIT = 256 * 1024;
let activeFind = null;

export function workRange(node, start, end) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range;
}

export function createFind(h, { sources, reveal, say }) {
  const toggle = h('button', { type: 'button', 'data-work-find-open': '', 'aria-expanded': 'false', text: 'Find', onclick: open });
  const input = h('input', { type: 'search', maxlength: '512', 'data-work-find-input': '', 'aria-label': 'Find in output', placeholder: 'Find in output' });
  const matchCase = h('input', { type: 'checkbox', 'data-work-find-case': '' });
  const regex = h('input', { type: 'checkbox', 'data-work-find-regex': '' });
  const status = h('span', { 'data-work-find-status': '' });
  const prev = h('button', { type: 'button', 'data-work-find-prev': '', disabled: true, text: 'Previous match', onclick: () => step(-1) });
  const next = h('button', { type: 'button', 'data-work-find-next': '', disabled: true, text: 'Next match', onclick: () => step(1) });
  const panel = h('div', { 'data-work-find': '', role: 'search', 'aria-label': 'Terminal output', hidden: true },
    input, h('label', null, matchCase, ' Match case'), h('label', null, regex, ' Regex'), prev, next,
    h('button', { type: 'button', 'data-work-find-close': '', text: 'Close find', onclick: () => close(true) }), status);

  const cache = new Map();
  let matches = [];
  let count = 0;
  let index = -1;
  let worker = null;
  let timer = null;
  let pending = false;
  let dirty = false;
  let problem = '';
  let first = false;
  let returnFocus = null;

  function stopJob() {
    clearTimeout(timer);
    worker?.terminate();
    worker = null;
    pending = false;
  }

  function currentMatch() {
    const group = matches.find(({ through }) => index < through);
    if (!group || index < 0) return null;
    const offset = group.offsets.length - 2 * (group.through - index);
    return { node: group.node, start: group.offsets[offset], end: group.offsets[offset + 1] };
  }

  function paint(move = false) {
    const registry = globalThis.CSS?.highlights;
    const current = currentMatch();
    const range = current && cache.get(current.node)?.text === current.node.data
      ? workRange(current.node, current.start, current.end) : null;
    prev.disabled = next.disabled = !count;
    const message = problem || (count ? `${index + 1} of ${count}` : input.value ? pending ? 'Finding…' : 'No matches' : '');
    if (status.textContent !== message) {
      status.textContent = message;
      if (!pending && message) say(message);
    }
    registry?.delete(CURRENT);
    if (registry && range) {
      const highlight = new Highlight(range);
      highlight.priority = 1;
      registry.set(CURRENT, highlight);
    }
    if (move && range) reveal(current.node.parentElement, range);
  }

  function collect(nodes, move = false) {
    const current = currentMatch();
    matches = [];
    count = 0;
    const registry = globalThis.CSS?.highlights;
    const highlight = registry && new Highlight();
    let paintBudget = 2000;
    let retained = -1;
    for (const node of nodes) {
      const result = cache.get(node);
      if (!result?.offsets.length || result.text !== node.data) continue;
      const { offsets } = result;
      if (current?.node === node) {
        for (let i = 0; i < offsets.length; i += 2) {
          if (offsets[i] === current.start && offsets[i + 1] === current.end) { retained = count + i / 2; break; }
        }
      }
      count += offsets.length / 2;
      matches.push({ node, offsets, through: count });
      // shortcut: paint the first 2,000 ranges plus the active match, revisit with viewport rendering if dense matches need more.
      for (let i = 0; highlight && paintBudget > 0 && i < offsets.length; i += 2, paintBudget--) {
        if (offsets[i + 1] > offsets[i]) highlight.add(workRange(node, offsets[i], offsets[i + 1]));
      }
    }
    if (registry) registry.set(MATCH, highlight);
    index = count ? (retained >= 0 ? retained : Math.min(Math.max(index, 0), count - 1)) : -1;
    paint(move && index >= 0);
    if (index >= 0) first = false;
  }

  function search() {
    if (panel.hidden || !input.value || problem || pending) return;
    dirty = false;
    const nodes = sources();
    const onScreen = new Set(nodes);
    for (const node of cache.keys()) if (!onScreen.has(node)) cache.delete(node);
    const changed = nodes.filter((node) => cache.get(node)?.text !== node.data);
    const texts = changed.map((node) => node.data);
    const options = { query: input.value, regex: regex.checked, matchCase: matchCase.checked };
    const done = ({ matches: found, error }) => {
      clearTimeout(timer);
      pending = false;
      if (error) problem = error;
      if (found) changed.forEach((node, i) => cache.set(node, { text: texts[i], offsets: found[i] }));
      if (dirty && !problem) { search(); return; }
      collect(sources(), first);
    };
    if (!changed.length && nodes.length) { collect(nodes, first); return; }
    // Escaped literal queries over a small transcript can paint on the next frame.
    if (!options.regex && texts.reduce((size, text) => size + text.length, 0) <= INLINE_LITERAL_LIMIT) {
      done({ matches: findOffsets(texts, options) });
      return;
    }
    try {
      worker ??= new Worker(new URL('./find-worker.js', import.meta.url), { type: 'module' });
      pending = true;
      const job = worker;
      job.onmessage = ({ data }) => { if (worker === job) done(data); };
      job.onerror = () => { if (worker === job) unavailable(); };
      worker.postMessage({ texts, options });
      timer = setTimeout(() => {
        stopJob();
        done({ error: 'Search took too long. Try a simpler pattern.' });
      }, WORKER_LIMIT_MS);
      paint();
    } catch { unavailable(); }

    function unavailable() {
      stopJob();
      done({ error: options.regex ? 'Regular expression search is unavailable.' : 'Search is unavailable for this much output.' });
    }
  }

  function reset() {
    if (pending) stopJob();
    cache.clear();
    problem = '';
    matches = [];
    count = 0;
    index = -1;
    first = true;
    globalThis.CSS?.highlights?.delete(MATCH);
    if (input.value) search(); else paint();
  }

  function step(direction) {
    if (!count) return;
    index = (index + direction + count) % count;
    paint(true);
  }

  function open() {
    if (panel.hidden) {
      activeFind?.();
      activeFind = close;
      returnFocus = document.activeElement;
      panel.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      reset();
    }
    input.focus();
    input.select();
  }

  function close(restore = false) {
    if (panel.hidden) return;
    stopJob();
    cache.clear();
    matches = [];
    count = 0;
    index = -1;
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    globalThis.CSS?.highlights?.delete(MATCH);
    globalThis.CSS?.highlights?.delete(CURRENT);
    activeFind = null;
    if (restore) (returnFocus?.isConnected && returnFocus !== document.body ? returnFocus : toggle).focus({ preventScroll: true });
    returnFocus = null;
  }

  input.addEventListener('input', reset);
  matchCase.addEventListener('change', reset);
  regex.addEventListener('change', reset);
  panel.addEventListener('keydown', (event) => {
    if (event.isComposing || event.defaultPrevented || event.keyCode === 229) return;
    if (event.code === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    if ((event.code === 'Enter' || event.code === 'NumpadEnter') && event.target === input) { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
  });
  return { toggle, panel, open, close, refresh() {
    if (panel.hidden || !input.value || problem) return;
    dirty = true;
    search();
  } };
}
