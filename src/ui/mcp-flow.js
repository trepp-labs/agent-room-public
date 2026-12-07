// Read-only Flow for Warren's decisions and the seats' inboxes.
import { officeFor, paintOfficeFlow, seatAvatar } from './office-strip.js';

const SHOWN = 5;
const FIRST_READY_MS = 2_000;
const ANNOUNCE_MS = 5_000;
const checkedTime = new Intl.DateTimeFormat('en-US', { timeStyle: 'short' });

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const viaChip = () => el('span', 'mcp-chip', 'via MCP');

function namer(agentById) {
  return (id) => (id === 'warren' ? 'Warren' : agentById(id)?.name ?? id);
}

// "via MCP · Claude → ChatGPT Dot" for a chat message posted through the MCP `post` tool.
export function mcpVia(meta, agentById) {
  if (meta?.via !== 'mcp') return null;
  const name = namer(agentById);
  const to = Array.isArray(meta.to) && meta.to.length ? meta.to : ['warren'];
  const line = el('span', 'mcp-via');
  line.append(viaChip(), el('span', 'mcp-route', `${name(meta.from)} → ${to.map(name).join(', ')}`));
  return line;
}

export function flowTimestamp(value, now) {
  // The room emits ISO timestamps. Verify the calendar as well as Date.parse:
  // Date.parse can roll impossible dates such as February 30 into March.
  const iso = typeof value === 'string' && value.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?(Z|[+-]\d\d:\d\d)$/);
  if (!iso) return null;
  const local = Date.parse(iso[1] + 'Z');
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== iso[1]) return null;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && stamp <= now ? stamp : null;
}

export function flowAge(stamp, now) {
  if (!Number.isFinite(stamp) || stamp > now) return 'Time unknown';
  const minutes = Math.floor((now - stamp) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1_440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1_440)}d ago`;
}

const stateRank = { Waiting: 0, Queued: 1, Unknown: 2, Acknowledged: 3 };
const compareRows = (a, b) => stateRank[a.state] - stateRank[b.state] ||
  (b.stamp ?? -Infinity) - (a.stamp ?? -Infinity);

export function groupFlow(cards, items, now) {
  const rows = [
    ...cards.filter((card) => card.status === 'open' && card.addressedTo === 'warren').map((card) => ({
      id: `card:${card.id}`, seat: card.from ?? null, state: 'Waiting', copy: card.prompt, context: 'On Warren',
      stamp: flowTimestamp(card.createdAt, now), via: card.meta?.via, banner: card.banner,
    })),
    ...items.map((item) => ({
      id: `inbox:${item.agent}:${item.id}`, seat: item.agent, from: item.from, copy: item.text,
      state: item.unread === true ? 'Queued' : item.unread === false ? 'Acknowledged' : 'Unknown',
      stamp: flowTimestamp(item.at, now), threadId: item.threadId,
    })),
  ];
  rows.sort(compareRows);
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.seat)) groups.set(row.seat, []);
    groups.get(row.seat).push(row);
  }
  return [...groups].map(([seat, rows]) => ({ seat, rows }));
}

export function capFlow(groups, limit) {
  const ordered = groups.flatMap(({ rows }) => rows).sort(compareRows);
  const shown = new Set(ordered.slice(0, limit));
  const visible = groups.map(({ seat, rows }) => ({ seat, rows: rows.filter((row) => shown.has(row)) }))
    .filter(({ rows }) => rows.length);
  return { visible, hidden: ordered.length - shown.size };
}

function flowRow(row, name, now) {
  const stateClass = { Waiting: 'waiting', Queued: 'queued', Acknowledged: 'acked', Unknown: 'unknown' };
  const li = el('li', `mcp-flow-row ${stateClass[row.state]}`);
  const meta = el('div', 'flow-row-meta');
  const hasThread = typeof row.threadId === 'string' && /^[\w-]+$/.test(row.threadId);
  const state = el(hasThread ? 'a' : 'b', 'mcp-state', row.state);
  if (hasThread) {
    state.href = `#/threads/${row.threadId}`;
    state.setAttribute('title', 'Open request thread');
    state.setAttribute('aria-label', `${row.state} request. Open thread`);
    state.setAttribute('data-flow-focus', row.id);
  }
  const age = el(row.stamp === null ? 'span' : 'time', 'flow-age', flowAge(row.stamp, now));
  if (row.stamp !== null) {
    const date = new Date(row.stamp);
    age.dateTime = date.toISOString();
    age.setAttribute('title', date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' }));
  }
  meta.append(state, age);
  const context = row.context || (row.from ? `From ${name(row.from)}` : 'Sender unknown');
  meta.append(el('span', 'flow-context', context));
  if (row.via === 'mcp') meta.append(viaChip());
  li.append(meta, el('p', 'flow-copy', row.copy || 'No description'));
  if (row.banner) li.append(el('p', 'mcp-banner', row.banner));
  return li;
}

function officeRows(groups, now) {
  return new Map(groups.map(({ seat, rows }) => {
    const active = rows.filter(({ state }) => state !== 'Acknowledged');
    const latest = active[0] ?? rows[0];
    const age = flowAge(latest.stamp, now);
    const state = latest.state === 'Waiting' ? 'On Warren' : latest.state;
    return [seat, {
      item: latest.copy || 'No description',
      state: active.length > 1 ? `${state} · +${active.length - 1}` : state,
      age,
      exact: latest.stamp === null ? '' : new Date(latest.stamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' }),
    }];
  }));
}

function listNode(tag, className) {
  const list = el(tag, className);
  list.setAttribute('role', 'list');
  return list;
}

export function startMcpFlow(source, api, agents) {
  const root = document.getElementById('mcp-flow');
  const head = el('header', 'mcp-flow-head');
  const heading = el('h2', '', 'Flow');
  heading.setAttribute('tabindex', '-1');
  head.append(heading);
  const body = el('div', 'flow-body');
  body.setAttribute('tabindex', '0');
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', 'Flow items');
  const footer = el('div', 'flow-footer');
  const toggle = el('button', 'flow-control');
  toggle.type = 'button';
  body.id = 'flow-items';
  toggle.setAttribute('aria-controls', body.id);
  footer.append(toggle);
  const live = el('p', 'sr');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');
  root.removeAttribute('aria-live');
  root.replaceChildren(head, body, footer, live);

  const failure = el('div', 'flow-status');
  const reason = el('p', 'hint');
  const retryButton = el('button', 'flow-control', 'Retry');
  retryButton.type = 'button';
  retryButton.onclick = () => void refresh(true);
  failure.append(reason, retryButton);

  let groups = [];
  let checked = null;
  let inFlight = false;
  let retrying = false;
  let dirty = false;
  let expanded = false;
  let state = 'loading';
  let error;
  let eventTimer;
  let announceTimer;
  let pendingAnnouncement;
  const cache = new Map();

  function announce(message) {
    pendingAnnouncement = message;
    if (!live.textContent) {
      live.textContent = message;
    } else if (!announceTimer && live.textContent !== message) {
      announceTimer = setTimeout(() => {
        if (live.textContent !== pendingAnnouncement) live.textContent = pendingAnnouncement;
        announceTimer = null;
      }, ANNOUNCE_MS);
    }
  }

  function render() {
    root.dataset.state = state;
    body.setAttribute('aria-busy', String(state === 'loading'));
    const now = Date.now();
    const active = document.activeElement;
    const inside = active === retryButton || active === toggle || active?.closest('#flow-items') === body;
    const focusKey = active?.getAttribute('data-flow-focus');
    const seats = new Map(agents().map((agent) => [agent.id, agent]));
    const name = namer((id) => seats.get(id) ?? officeFor(id));
    const empty = checked === null ? '' : `Nothing waiting. Last checked ${checkedTime.format(checked)}.`;
    const waiting = groups.flatMap(({ rows }) => rows).filter((row) => row.state === 'Waiting').length;
    const { visible, hidden } = capFlow(groups, SHOWN);
    toggle.hidden = state !== 'ready' || !hidden;
    toggle.textContent = expanded ? 'Show fewer' : `Show ${hidden} more`;
    toggle.setAttribute('aria-expanded', String(expanded));
    let content;
    let summary;
    if (state === 'loading') {
      content = el('div', 'flow-status');
      const skeleton = el('div', 'flow-skeleton');
      skeleton.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < SHOWN; i++) skeleton.append(el('span'));
      content.append(el('p', 'hint', 'Checking Flow…'), skeleton);
    } else if (state === 'failed') {
      summary = error;
      reason.textContent = error;
      retryButton.setAttribute('aria-disabled', String(retrying));
      retryButton.textContent = retrying ? 'Retrying…' : 'Retry';
      content = failure;
    } else if (!groups.length) {
      summary = 'Nothing waits on you.';
      content = el('div', 'flow-status');
      content.append(el('p', 'hint', empty));
    } else {
      const total = groups.reduce((sum, { rows }) => sum + rows.length, 0);
      summary = `Waiting on Warren · ${waiting}. Flow items · ${total}.`;
      content = el('div', 'flow-content');
      content.append(el('p', 'flow-totals', `Waiting on Warren · ${waiting}   /   Requests · ${total - waiting}`));
      const list = listNode('ul', 'flow-seats');
      list.setAttribute('tabindex', '-1');
      list.setAttribute('data-flow-focus', 'seats');
      for (const { seat, rows } of expanded ? groups : visible) {
        const profile = seats.get(seat);
        const label = seat ? name(seat) : 'Unknown seat';
        const group = el('li', 'flow-seat');
        const title = el('h3', 'flow-seat-identity');
        if (profile?.color) title.style.setProperty('--office', profile.color);
        title.append(seatAvatar(profile, label, 'flow-avatar'), el('span', 'flow-seat-name', label));
        const entries = listNode('ol', 'flow-entries');
        entries.append(...rows.map((row) => flowRow(row, name, now)));
        group.append(title, entries);
        list.append(group);
      }
      content.append(list);
    }
    if (!body.firstElementChild?.isEqualNode(content)) {
      body.replaceChildren(content);
      const match = focusKey && [...body.querySelectorAll('[data-flow-focus]')]
        .find((node) => node.getAttribute('data-flow-focus') === focusKey);
      if (inside && active !== document.activeElement) (match || heading).focus?.();
    }
    if (active === toggle && toggle.hidden) heading.focus?.();
    if (summary) announce(summary);
    paintOfficeFlow(document, {
      state, rows: state === 'ready' ? officeRows(groups, now) : new Map(),
      message: state === 'empty' ? empty : state === 'failed' ? error : '',
      retry: retryButton.onclick, retrying,
    });
  }

  async function refresh(retry = false) {
    if (inFlight) return;
    inFlight = true;
    retrying = retry;
    if (retry) {
      clearTimeout(eventTimer);
      render();
    }
    const paths = [
      ['/api/coordinator/cards', 'Decision cards', null],
      ...agents().map(({ id, name }) => [`/api/agents/${id}/inbox`, `${name || id}’s inbox`, id]),
    ];
    const reads = paths.filter(([path]) => !retry || !cache.has(path));
    const results = await Promise.allSettled(reads.map(async ([path, label, seat]) => {
      cache.delete(path);
      try {
        const data = await api(path);
        const rows = seat === null ? data : data?.items;
        if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object')) throw new Error('The room sent an unreadable answer.');
        cache.set(path, seat === null ? rows : rows.map((row) => ({ ...row, agent: seat })));
      } catch (err) {
        throw new Error(`${label} unavailable. ${err?.message || 'The room could not be reached.'}`);
      }
    }));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) {
      state = 'failed';
      error = failed.reason.message;
    } else {
      checked = Date.now();
      const [cards, ...boxes] = paths.map(([path]) => cache.get(path));
      groups = groupFlow(cards, boxes.flat(), checked);
      state = groups.length ? 'ready' : 'empty';
      if (capFlow(groups, SHOWN).hidden === 0) expanded = false;
    }
    inFlight = retrying = false;
    render();
    if (dirty) {
      dirty = false;
      soon();
    }
  }

  toggle.onclick = () => {
    expanded = !expanded;
    render();
    if (expanded) {
      const list = body.querySelector('.flow-seats');
      // Move to the list so keyboard users can reach newly shown thread links.
      list?.focus?.();
    } else {
      body.scrollTop = 0;
    }
  };

  const soon = () => {
    clearTimeout(eventTimer);
    eventTimer = setTimeout(() => {
      if (inFlight) dirty = true;
      else void refresh();
    }, 150);
  };
  render();
  // The first event means the tab is subscribed. If the stream never
  // connects, still read once. A reconnect during Retry is covered by that read.
  let first = setTimeout(() => { first = null; void refresh(); }, FIRST_READY_MS);
  source.addEventListener('ready', () => {
    if (!first) {
      if (!retrying) soon();
      return;
    }
    clearTimeout(first);
    first = null;
    void refresh();
  });
  for (const type of ['inbox', 'message', 'thread', 'card']) source.addEventListener(type, () => {
    if (!first) soon();
  });
}
