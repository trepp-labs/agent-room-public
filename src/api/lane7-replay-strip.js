import { hasSecret, redactSecrets } from '../transports/redact.js';

import { boardUrl, createReadClient } from '../board/read-client.js';

const CACHE_MS = 15_000;

// A figure on the ledger row is kept. A missing figure says unknown.
// The figure is a trace. It does not spend, budget, or post a tool summary.
export const RUN_COST_UNKNOWN = 'unknown';
const LEDGER_BUDGET_MS = 30_000;
const TIMEOUT_MS = 3_500;
const ALIASES = {
  claude: ['claude-hub'],
  gpt: ['codex', 'chatgpt-dot'],
  grok: ['grok-bot', 'top-dawg'],
};

function clean(value) {
  return typeof value === 'string' ? redactSecrets(value).slice(0, 256) : '';
}

function spanText(value) {
  if (typeof value !== 'string' || hasSecret(value)) return;
  return clean(value) || undefined;
}

function handoffText(data) {
  const value = data?.handoff;
  if (typeof value === 'string') return spanText(value);
  if (!value || typeof value !== 'object') return spanText(data?.to_agent);
  return spanText(value.to) || spanText(value.agent) || spanText(value.label);
}

function costOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = spanText(value);
  if (!text || text.toLowerCase() === RUN_COST_UNKNOWN) return RUN_COST_UNKNOWN;
  return text;
}

function ledgerEvent(row) {
  const millis = Date.parse(row?.time);
  if (typeof row?.subject?.run !== 'string' || !row.subject.run || !Number.isSafeInteger(row.seq) || !Number.isFinite(millis)) return;
  const { subject, data, actor } = row;
  const fraction = /\.(\d{4,})/.exec(row.time)?.[1] ?? '';
  const at = millis * 1000 + Number(fraction.slice(3, 6).padEnd(3, '0'));
  const nodes = data?.graph?.nodes;
  const assignments = Array.isArray(nodes) ? nodes
    .filter((node) => typeof node?.id === 'string' && typeof node.agent === 'string')
    .map(({ id, agent }) => ({ id, agent })) : undefined;
  return {
    id: row.id, cause: row.cause,
    seq: row.seq, time: row.time, at, kind: clean(row.kind), run: subject.run,
    repo: clean(subject.repo), pr: Number.isSafeInteger(subject.pr) ? subject.pr : undefined,
    node: clean(data?.node || data?.node_id),
    agent: data?.agent || actor?.seat,
    handoff: handoffText(data) || RUN_COST_UNKNOWN,
    tool: spanText(data?.tool) || spanText(data?.tool_name) || RUN_COST_UNKNOWN,
    cost: costOf(data?.cost),
    result: clean(data?.status || data?.verdict || data?.code || data?.action),
    assignments,
  };
}

function agentEvents(id, runs, targets, history, board) {
  const names = new Set([id, ...(Object.hasOwn(ALIASES, id) ? ALIASES[id] : [])]);
  const matches = (name) => typeof name === 'string' && names.has(name.toLowerCase());
  const recorded = new Set(targets);
  const related = new Set();
  const runsById = new Map();
  const nodes = new Map();
  const starts = new Map();
  for (const run of runs) {
    runsById.set(run.id, run);
    if (run.steps?.some((step) => matches(step.agent) || step.attempts?.some((attempt) => matches(attempt.agent)))) {
      related.add(run.id);
    }
  }
  for (const event of history) {
    for (const { id: node, agent } of event.assignments ?? []) {
      nodes.set(`${event.run}\0${node}`, agent);
      if (matches(agent)) related.add(event.run);
    }
    if (event.kind === 'node.start' && event.id) starts.set(event.id, event);
    if (matches(event.agent)) related.add(event.run);
  }

  function actingAgent(event) {
    const start = starts.get(event.cause);
    const graphAgent = nodes.get(`${event.run}\0${event.node}`);
    const agent = event.agent || (start?.run === event.run && start.node === event.node ? start.agent : null) || graphAgent;
    return typeof agent === 'string' ? agent : '';
  }

  const events = history.filter((event) => {
    const { kind, run } = event;
    if (!recorded.has(run) || !related.has(run) || hasSecret(run)) return false;
    if (!kind.startsWith('node.')) return true;
    return matches(actingAgent(event));
  });

  return events.sort((a, b) => a.at - b.at || a.seq - b.seq).map((event) => {
    const { seq, time, kind, run, repo, pr, node, result, handoff, tool, cost } = event;
    const step = runsById.get(run)?.steps?.find((item) => item.id === node);
    const url = new URL('/replay', board);
    url.searchParams.set('run', run);
    return {
      seq, time, kind, run, repo, pr, node: clean(step?.label) || node, result,
      agent: spanText(actingAgent(event)) || RUN_COST_UNKNOWN,
      handoff, tool, cost, url: url.href,
    };
  });
}

export function createReplay({ board = boardUrl(), fetcher, boardClient } = {}) {
  let cursor = 0;
  let cursorId;
  // shortcut: run history stays in memory, move to a disk index if it outgrows the process.
  const history = [];
  let snapshot;
  let expires = 0;
  let pending;
  const client = boardClient ?? createReadClient({ base: board, fetcher, timeoutMs: TIMEOUT_MS });

  async function read(path, deadline = Infinity) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error();
    const data = await client.getJson(path, { signal: AbortSignal.timeout(Math.min(TIMEOUT_MS, remaining)) });
    if (performance.now() >= deadline) throw new Error();
    return data;
  }

  async function catchUp() {
    const deadline = performance.now() + LEDGER_BUDGET_MS;
    async function readPage(since) {
      const page = await read(`/api/ledger?since=${since}`, deadline);
      if (!Array.isArray(page?.events) || !Number.isSafeInteger(page.next)) throw new Error();
      if (!page.events.length && page.next === since) return page;
      const last = page.events.at(-1);
      if (page.next <= since || last?.seq !== page.next || typeof last.id !== 'string') throw new Error();
      return page;
    }

    // Overlap the saved row so a new ledger cannot be appended to an old cache.
    let page = await readPage(Math.max(0, cursor - 1));
    if (cursor && (page.events[0]?.seq !== cursor || page.events[0].id !== cursorId)) {
      cursor = 0;
      history.length = 0;
      page = await readPage(0);
    }
    // The read client shares parsed JSON across lanes, so never mutate a page in place.
    if (cursor) page = { ...page, events: page.events.slice(1) };
    while (page.events.length) {
      for (const row of page.events) {
        const event = ledgerEvent(row);
        if (event) history.push(event);
      }
      cursor = page.next;
      cursorId = page.events.at(-1).id;
      page = await readPage(cursor);
    }
  }

  async function refresh() {
    // Wait for ledger work to settle even when a metadata request fails.
    const results = await Promise.allSettled([
      read('/api/status'), read('/api/board/runs'), catchUp(),
    ]);
    const [status, runs] = results.map((item) => item.value);
    if (results.some((item) => item.status === 'rejected') || !Array.isArray(status?.runs?.runs)
      || !Array.isArray(runs?.runs)) throw new Error();
    const replay = await read('/api/board/replay');
    if (!Array.isArray(replay?.runs)) throw new Error();
    const allRuns = [...status.runs.runs, ...runs.runs];
    return { runs: allRuns, targets: replay.runs };
  }

  return async (id) => {
    try {
      if (Date.now() >= expires) {
        pending ??= refresh().then((value) => {
          snapshot = value;
          expires = Date.now() + CACHE_MS;
        }).finally(() => { pending = undefined; });
        await pending;
      }
      return { events: agentEvents(id, snapshot.runs, snapshot.targets, history, board) };
    } catch {
      return { error: 'Board unreachable' };
    }
  };
}
