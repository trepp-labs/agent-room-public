// <morning-brief> (lane 8): the overnight window, shown as a paper in the house.
// By day the house lays it on the table. From last light through night it lays it on the night desk.
// Drop the tag anywhere and load this script; optional start="18" end="7" attributes set the hours.
// Styles live in its shadow root. data-place drops the page margin so the sheet sits in that slot.
// Data comes only from the room's GET /api/morning-brief; links open the Board and Deck in a new tab.
// The night clerk is three lines on that paper: landed, open, still disagreed. A fourth line is not added.
import { setWidgetState } from './widget-state.js';

// Colors come from the cockpit tokens (cockpit-tokens.css), which reach into the shadow root; the hex
// fallbacks keep the card readable when it is dropped on a page without them.
const CSS = `
:host { display: block; margin: 14px 18px 0; }
:host([data-place]) { margin: 0; }
.card { background: var(--surface-raised, #1b1b20); border: 1px solid var(--border, #2c2c33); border-left: 3px solid var(--accent, #e4364a);
  border-radius: 10px; padding: 12px 14px; color: var(--text, #f4f1ea); font: inherit; }
header { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
h2 { margin: 0; font-size: 14px; letter-spacing: .02em; }
.when, .dim { color: var(--text-muted, #9b99a3); }
.links { margin-left: auto; display: flex; gap: 10px; }
a { color: var(--link, #ff6674); text-underline-offset: 3px; }
a:hover, a:focus-visible { text-decoration-thickness: 2px; }
.warn { margin: 8px 0 0; padding: 6px 8px; border-radius: 6px; background: var(--sev-down-bg, #3c1820); color: var(--sev-down, #ff6674); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px 16px; margin-top: 10px; }
section h3 { margin: 0 0 4px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: var(--text-muted, #9b99a3); }
section h3 b { color: var(--text, #f4f1ea); font-size: 13px; margin-left: 4px; }
section p { margin: 0 0 4px; }
ul { margin: 0; padding: 0; list-style: none; }
.clerk { margin-top: 8px; }
.clerk b { font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--text-muted, #9b99a3); }
li { padding: 2px 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.new { color: var(--sev-needs-you, #e2b34d); font-size: 11px; margin-left: 4px; }
.tick { display: inline-block; width: 12px; height: 12px; margin-left: 5px; vertical-align: -1px; color: var(--gold, #e2b34d);
  border: 1px solid color-mix(in srgb, var(--gold, #e2b34d) 35%, var(--line, #2c2c33)); border-radius: 50%; }
.tick svg { display: block; width: 100%; height: 100%; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
`;

// Widget states and focus ring (the page's cockpit-a11y.css cannot reach into the shadow root).
const A11Y_CSS = `
a:focus-visible { outline: 2px solid var(--focus, var(--accent, #e4364a)); outline-offset: 2px; border-radius: 2px; }
.status { margin: 8px 0 0; color: var(--text-muted, #9b99a3); }
.status[hidden] { display: none; }
.status time { margin-left: 4px; }
[data-state="loading"] .status { font-style: italic; }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; animation: none !important; } }
`;
const style = () => el('style', {}, CSS + A11Y_CSS);
const shell = (...kids) => el('div', { class: 'card', role: 'region', 'aria-label': 'Morning brief' }, ...kids);

const LIMIT = 5;
const UNKNOWN = { state: 'error', message: 'Some overnight counts are unknown.' };
const fmt = (iso, tz, zone = false) => new Date(iso).toLocaleString('en-US', {
  timeZone: tz, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: zone ? 'short' : undefined,
});

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) node.setAttribute(k, v);
  node.append(...kids.filter((k) => k !== null && k !== undefined));
  return node;
}
// Room hash links route in place; Board, Deck and GitHub links open a new tab.
const link = (href, text) => (!href ? document.createTextNode(text)
  : href.startsWith('#') ? el('a', { href }, text) : el('a', { href, target: '_blank', rel: 'noopener' }, text));

function section(title, count, items, extra, total = count ?? items.length) {
  const list = el('ul', {}, ...items.slice(0, LIMIT));
  if (total > LIMIT) list.append(el('li', { class: 'dim' }, `+${total - LIMIT} more`));
  return el('section', {}, el('h3', {}, title, el('b', {}, count === null ? '—' : String(count))), extra, list);
}

function unavailable(title) {
  return section(title, null, [el('li', { class: 'dim' }, 'Unknown')]);
}

const CLERK = [['landed', 'Landed'], ['open', 'Open'], ['disagreed', 'Still disagreed']];
const SVG = 'http://www.w3.org/2000/svg';

function tick() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG, 'path');
  for (const [key, value] of Object.entries({
    d: 'M3.2 6.3 5.2 8.2 8.9 4.2', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) path.setAttribute(key, value);
  svg.append(path);
  return el('span', { class: 'tick', title: 'Rule changed' }, svg, el('span', { class: 'sr' }, 'rule changed'));
}

function clerkList(lines = {}) {
  return el('ul', { class: 'clerk' }, ...CLERK.map(([key, title]) => {
    const value = typeof lines[key] === 'string' ? lines[key] : '';
    const changed = key === 'landed' && lines.ruleChanged === true;
    return el('li', { 'data-line': key, 'data-rule-changed': changed ? '' : null },
      el('b', {}, title), changed ? tick() : null, value ? ` ${value}` : '');
  }));
}

export function render(root, b) {
  const tz = b.window.tz;
  const head = el('header', {},
    el('h2', {}, 'Morning brief'),
    el('span', { class: 'when' }, `${fmt(b.window.start, tz)} → ${fmt(b.window.end, tz, true)}`),
    el('span', { class: 'links' }, link(b.links.board, 'Board'), link(b.links.deck, 'Deck')));
  const parts = [head];
  const remaining = b.board.expiresAt - Date.now();
  const complete = b.board.ok && b.board.live === true && remaining > 0 &&
    b.merges?.complete === true && Number.isSafeInteger(b.inbox?.unread);
  parts.push(el('p', { class: complete ? 'status' : 'warn status', 'data-widget-status': '' }));
  parts.push(clerkList(b.lines));

  const grid = el('div', { class: 'grid' });
  grid.append(b.merges
    ? section('Merged', b.merges.complete ? b.merges.count : null, b.merges.items.map((m) => el('li', {},
      link(m.url, `#${m.pr}`), ` ${m.title ?? m.repo} `, el('span', { class: 'dim' }, fmt(m.at, tz)))),
    b.merges.complete ? null : el('p', { class: 'dim' }, 'Merge total unknown.'), b.merges.count)
    : unavailable('Merged'));
  grid.append(b.stuck
    ? section('Stuck', b.stuck.count, b.stuck.items.map((s) => el('li', { title: s.detail },
      link(s.url, s.pr ? `#${s.pr}` : 'item'), ` ${s.title}`)), link(b.links.now, 'Open on the Board'))
    : unavailable('Stuck'));
  grid.append(b.asks
    ? section('Open asks', b.asks.count, b.asks.items.slice().reverse().map((a) => el('li', {},
      link(b.links.deck, a.id), ` ${a.title}`, a.new ? el('span', { class: 'new' }, 'new') : null)),
    el('p', { class: 'dim' }, `${b.asks.newCount} new overnight · `,
      link(b.needsYou.url, `${b.needsYou.count} waiting on the Deck`)))
    : unavailable('Open asks'));
  grid.append(b.inbox
    ? section('Room inbox', b.inbox.count, b.inbox.items.map((i) => el('li', { title: i.text },
      link(i.threadId ? `#/threads/${i.threadId}` : null, `@${i.agent}`), ` ${i.text}`)),
    el('p', { class: 'dim' }, `${b.inbox.unread} unread in total`))
    : section('Room inbox', null, []));
  grid.append(b.handoff
    ? section('Handoff', b.handoff.ownerCount ?? b.handoff.owners.length, [
      ...b.handoff.watchers.map((w) => el('li', {}, 'watching ', link(w.url, `${w.repo.split('/')[1]}#${w.pr}`))),
      ...b.handoff.owners.map((o) => el('li', {}, `${o.task} `, el('span', { class: 'dim' }, `· ${o.seat}`))),
    ], el('p', { class: 'dim' }, `${b.handoff.openAsks} open asks · ${b.handoff.outstanding} outstanding actions`),
    b.handoff.itemCount ?? b.handoff.watchers.length + b.handoff.owners.length)
    : unavailable('Handoff'));
  parts.push(grid);
  const card = shell(...parts);
  root.replaceChildren(style(), card);
  const settled = (value, empty) => value == null || value === '' || value === empty;
  const clerkQuiet = !b.lines || (
    settled(b.lines.landed, 'Nothing landed.') && settled(b.lines.open, 'Nothing open.') && b.lines.disagreed === ''
  );
  const quiet = complete && clerkQuiet && b.inbox.unread === 0 && [b.merges, b.stuck, b.asks].every((part) => part?.count === 0);
  setWidgetState(card, !complete ? UNKNOWN
    : quiet ? { state: 'empty', message: 'Quiet night: nothing merged, stuck, asked or unread.' } : { state: 'ok' });
  if (quiet) setTimeout(() => { if (card.isConnected) setWidgetState(card, UNKNOWN); }, remaining);
}

class MorningBrief extends HTMLElement {
  async connectedCallback() {
    const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
    const q = new URLSearchParams({ view: 'card' });
    for (const key of ['start', 'end']) if (this.hasAttribute(key)) q.set(key, this.getAttribute(key));
    const loading = shell(el('h2', {}, 'Morning brief'), el('p', { class: 'status', 'data-widget-status': '' }));
    root.replaceChildren(style(), loading);
    setWidgetState(loading, { state: 'loading', message: 'Loading the overnight brief…' });
    try {
      const response = await fetch(`/api/morning-brief?${q}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || response.statusText);
      render(root, data);
    } catch (err) {
      const card = shell(el('h2', {}, 'Morning brief'), el('p', { class: 'warn status', 'data-widget-status': '' }));
      root.replaceChildren(style(), card);
      setWidgetState(card, { state: 'error', message: `Brief unavailable: ${err.message}` });
    }
  }
}

if (!customElements.get('morning-brief')) customElements.define('morning-brief', MorningBrief);
