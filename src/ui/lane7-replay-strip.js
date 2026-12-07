import { setWidgetState } from './widget-state.js';

const pacific = { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', second: '2-digit' };
const eventClock = new Intl.DateTimeFormat('en-US', { ...pacific, year: 'numeric', timeZoneName: 'short' });
const timelineClock = new Intl.DateTimeFormat('en-US', pacific);
const PREVIEW_ROWS = 4;

export function formatReplayTime(value, compact = false) {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? (compact ? timelineClock : eventClock).format(at) : 'Time unknown';
}

function named(value) {
  return typeof value === 'string' && value !== '' && value !== 'unknown';
}

function carries(event) {
  if (named(event.agent) || named(event.handoff) || named(event.tool)) return true;
  return event.cost != null && event.cost !== 'unknown' && event.cost !== '';
}

// The same replay events, folded into the run: agent, then handoff, then tool, then cost.
// Two different figures for one tool stay unknown. Nothing is added up.
export function runCostTree(events, run) {
  const rows = (Array.isArray(events) ? events : []).filter((event) => event?.run === run);
  const useful = rows.filter(carries);
  const source = useful.length ? useful : rows.slice(0, 1);
  const agents = new Map();
  for (const event of source) {
    const agent = named(event.agent) ? event.agent : 'unknown';
    const handoff = named(event.handoff) ? event.handoff : 'unknown';
    const tool = named(event.tool) ? event.tool : 'unknown';
    const cost = event.cost == null || event.cost === '' ? 'unknown' : event.cost;
    let handoffs = agents.get(agent);
    if (!handoffs) agents.set(agent, handoffs = new Map());
    let tools = handoffs.get(handoff);
    if (!tools) handoffs.set(handoff, tools = new Map());
    const prior = tools.get(tool);
    tools.set(tool, prior === undefined || prior === cost ? cost : 'unknown');
  }
  const built = [...agents].map(([agent, handoffs]) => ({
    agent,
    handoffs: [...handoffs].map(([handoff, tools]) => ({
      handoff,
      tools: [...tools].map(([tool, cost]) => ({ tool, cost })),
    })),
  }));
  return built.map((agent) => {
    const informed = (handoff, tool) => handoff !== 'unknown' || tool.tool !== 'unknown'
      || (tool.cost !== 'unknown' && tool.cost != null);
    const specific = agent.handoffs.some((handoff) => handoff.tools.some((tool) => informed(handoff.handoff, tool)));
    if (!specific) return agent;
    const handoffs = agent.handoffs.map((handoff) => ({
      handoff: handoff.handoff,
      tools: handoff.tools.filter((tool) => informed(handoff.handoff, tool)),
    })).filter((handoff) => handoff.tools.length);
    return { agent: agent.agent, handoffs };
  }).filter((agent) => agent.handoffs.length);
}

function traceRows(branches) {
  return branches.flatMap(({ agent, handoffs }) => handoffs.flatMap(({ handoff, tools }) =>
    tools.map(({ tool, cost }) => ({ agent, handoff, tool, cost }))));
}

function traceKey({ agent, handoff, tool }) {
  return JSON.stringify([agent, handoff, tool].map((value) => named(value) ? value : 'unknown'));
}

// The API returns chronological events. Keep the first recorded time for each
// agent/handoff/tool entry and use the cost resolved across the whole run.
export function replayTimeline(events, run) {
  const rows = new Map(traceRows(runCostTree(events, run)).map((row) => [traceKey(row), row]));
  const timeline = [];
  for (const event of events) {
    if (event?.run !== run) continue;
    const key = traceKey(event);
    const row = rows.get(key);
    if (!row) continue;
    rows.delete(key);
    timeline.push({ ...row, time: event.time });
  }
  return timeline;
}

export function replayPreview(rows, expanded = false) {
  return {
    visible: expanded ? rows : rows.slice(0, PREVIEW_ROWS),
    extra: Math.max(0, rows.length - PREVIEW_ROWS),
  };
}

const SEAT_ALIASES = new Map([
  ['codex', 'gpt'], ['chatgpt-dot', 'gpt'], ['claude-hub', 'claude'],
  ['grok-bot', 'grok'], ['top-dawg', 'grok'],
]);

function roomSeats() {
  const seats = new Map();
  for (const pill of document.getElementById('pills')?.children ?? []) {
    const id = pill.dataset.key?.slice('pill:'.length);
    const name = pill.lastElementChild?.textContent;
    const color = pill.style.getPropertyValue('--agent');
    if (id && name) {
      const seat = { name, color };
      seats.set(id, seat);
      seats.set(seatKey(name), seat);
    }
  }
  return seats;
}

function seatKey(name) {
  return name.toLowerCase().replaceAll(' ', '-');
}

function textNode(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function seatLabel(name, seats) {
  const key = seatKey(name);
  const seat = seats.get(key) ?? seats.get(SEAT_ALIASES.get(key));
  const label = textNode('span', 'replay-seat', seat?.name ?? name);
  if (seat?.color) label.style.setProperty('--seat-color', seat.color);
  return label;
}

function detail(type, content) {
  const item = document.createElement('li');
  item.dataset.runPart = type;
  item.append(content);
  return item;
}

function paintTimeline(list, rows, seats) {
  list.replaceChildren();
  for (const row of rows) {
    const agent = detail('agent', textNode('span', 'sr', 'Agent · '));
    agent.className = 'replay-step';
    if (row.time != null) {
      const stamp = textNode('time', 'replay-step-time', formatReplayTime(row.time, true));
      if (Number.isFinite(Date.parse(row.time))) {
        stamp.dateTime = row.time;
        stamp.title = formatReplayTime(row.time);
      }
      agent.append(stamp);
    }
    const body = document.createElement('div');
    body.className = 'replay-step-body';
    body.append(seatLabel(row.agent, seats));

    const handoff = document.createElement('li');
    handoff.dataset.runPart = 'handoff';
    const arrow = textNode('span', 'replay-arrow', '→');
    arrow.setAttribute('aria-hidden', 'true');
    handoff.append(arrow, textNode('span', 'sr', 'Handoff · '), seatLabel(row.handoff, seats));
    handoff.className = 'replay-handoff';
    handoff.hidden = !named(row.handoff);

    const tool = detail('tool', textNode('span', 'sr', 'Tool · '));
    tool.append(textNode('span', 'replay-chip', row.tool));
    tool.hidden = !named(row.tool);

    const cost = detail('cost', textNode('span', 'replay-cost',
      row.cost == null || row.cost === 'unknown' ? 'Cost unknown' : `Cost ${row.cost}`));
    const facts = document.createElement('ul');
    facts.className = 'replay-facts';
    facts.setAttribute('role', 'list');
    facts.append(handoff, tool, cost);
    body.append(facts);
    agent.append(body);
    list.append(agent);
  }
}

export function paintRunCost(list, branches) {
  paintTimeline(list, traceRows(branches), roomSeats());
}

function replayButton(className, text) {
  const button = textNode('button', `replay-action ${className}`, text);
  button.type = 'button';
  button.hidden = true;
  return button;
}

export function replayStrip(id, api) {
  const strip = document.createElement('section');
  strip.className = 'replay-strip';
  strip.setAttribute('aria-labelledby', 'replay-strip-title');
  strip.innerHTML = `
    <header>
      <h2 id="replay-strip-title">Replay</h2>
      <span class="replay-position" aria-hidden="true"></span>
    </header>
    <p class="hint" role="status" data-widget-status tabindex="-1">Loading Board history…</p>
    <div class="replay-track" hidden>
      <label class="sr" for="replay-strip-slider">Replay event</label>
      <input id="replay-strip-slider" type="range" min="0" step="1">
      <div class="replay-ends" aria-hidden="true"><span>Oldest</span><span>Latest</span></div>
      <article class="replay-event">
        <div class="replay-meta"><span></span><time></time></div>
        <p class="replay-description"></p>
        <button type="button" class="replay-run" aria-expanded="false" aria-controls="run-cost-tree"></button>
        <ol id="run-cost-tree" class="run-cost-tree" aria-label="Run timeline" role="list" hidden></ol>
        <a target="_blank" rel="noopener noreferrer">Open Board Replay ↗</a>
      </article>
    </div>`;

  const track = strip.querySelector('.replay-track');
  const slider = strip.querySelector('input');
  const position = strip.querySelector('.replay-position');
  const sequence = strip.querySelector('.replay-meta span');
  const time = strip.querySelector('time');
  const description = strip.querySelector('.replay-description');
  const runButton = strip.querySelector('.replay-run');
  const tree = strip.querySelector('.run-cost-tree');
  const link = strip.querySelector('a');
  const more = replayButton('replay-more', 'Show all');
  more.setAttribute('aria-controls', 'run-cost-tree');
  tree.parentNode?.insertBefore(more, link);
  const retry = replayButton('replay-retry', 'Retry');
  strip.append(retry);

  let events = [];
  let openRun;
  let timeline = [];
  let expanded = false;
  let loading = false;

  function paintPreview() {
    const { visible, extra } = replayPreview(timeline, expanded);
    paintTimeline(tree, visible, roomSeats());
    more.hidden = tree.hidden || !extra;
    more.textContent = expanded ? 'Show fewer' : `Show all ${timeline.length} steps`;
    more.setAttribute('aria-expanded', String(expanded));
  }

  runButton.addEventListener('click', () => {
    tree.hidden = !tree.hidden;
    runButton.setAttribute('aria-expanded', String(!tree.hidden));
    more.hidden = tree.hidden || !replayPreview(timeline).extra;
  });

  more.onclick = () => {
    expanded = !expanded;
    paintPreview();
  };

  function showEvent() {
    const index = slider.valueAsNumber;
    const event = events[index];
    const label = [event.kind, event.node, event.result].filter(Boolean).join(' · ');
    position.textContent = `${index + 1} / ${events.length}`;
    sequence.textContent = `Sequence ${event.seq}`;
    if (Number.isFinite(Date.parse(event.time))) time.dateTime = event.time;
    else time.removeAttribute('datetime');
    time.textContent = formatReplayTime(event.time);
    description.textContent = label;
    const project = event.pr ? `${event.repo} #${event.pr}` : event.repo;
    runButton.textContent = [project, event.run].filter(Boolean).join(' · ');
    runButton.setAttribute('aria-label', `Open run ${event.run}`);
    if (openRun !== event.run) {
      openRun = event.run;
      expanded = false;
      timeline = replayTimeline(events, event.run);
      tree.hidden = false;
      runButton.setAttribute('aria-expanded', 'true');
      paintPreview();
    }
    link.removeAttribute('href');
    link.hidden = true;
    try {
      const url = new URL(event.url);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        link.href = url.href;
        link.hidden = false;
      }
    } catch { /* No Board link for a malformed URL. */ }
    slider.setAttribute('aria-valuetext', `Event ${index + 1} of ${events.length}, ${label}, ${time.textContent}`);
  }

  slider.addEventListener('input', showEvent);
  async function load() {
    if (loading) return;
    loading = true;
    retry.setAttribute('aria-disabled', 'true');
    setWidgetState(strip, { state: 'loading', message: 'Loading Board history…' });
    try {
      const result = await api(`/api/agents/${encodeURIComponent(id)}/replay`);
      if (!Array.isArray(result?.events)) throw new Error('Board unreachable');
      events = result.events;
      if (events.length) {
        slider.max = events.length - 1;
        slider.value = slider.max;
        slider.disabled = events.length === 1;
        showEvent();
        track.hidden = false;
        setWidgetState(strip, { state: 'ok' });
      } else {
        setWidgetState(strip, { state: 'empty', message: 'No run activity recorded for this agent.' });
      }
      if (document.activeElement === retry) {
        (events.length ? runButton : strip.querySelector('[data-widget-status]')).focus();
      }
      retry.hidden = true;
    } catch {
      setWidgetState(strip, { state: 'error', message: 'Board unreachable' });
      retry.hidden = false;
    } finally {
      retry.removeAttribute('aria-disabled');
      loading = false;
    }
  }

  retry.onclick = load;
  void load();
  return strip;
}
