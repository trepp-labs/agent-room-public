import path from 'node:path';
import { proofOf } from '../coordinator/proof.js';
import { readJson } from '../durable.js';
import { pacificDay } from '../toy/slip.js';
import { HOUSE_TZ, hourInZone } from '../ui/house-light.js';
import { redactSecrets } from '../transports/redact.js';
import { normalizePaper } from './paper.js';

const RECEIPTS = new Set(['touched', 'left', 'refused']);
const OPEN_TASK = new Set(['queued', 'ready', 'claimed', 'review', 'blocked']);
const publicText = (value) => typeof value === 'string' ? redactSecrets(value).slice(0, 240) : '';

function onDay(value, date, now) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time <= +now && pacificDay(new Date(time)) === date;
}

function beat(id, slot, title, status = 'unknown', fields) {
  return { id, slot, title, status, ...fields };
}

export function projectToday({ now = new Date(), paper, slips, inbox, tasks, cards, brief } = {}) {
  const date = pacificDay(now);
  const today = (value) => onDay(value, date, now);
  const hour = hourInZone(now);

  const morning = today(brief?.window?.end)
    ? beat('morning', '7 am', 'Morning brief', 'done', {
      at: brief.window.end,
      detail: brief.board?.live === true ? '' : 'Board coverage unknown.',
    })
    : beat('morning', '7 am', 'Morning brief', hour < 7 ? 'open' : 'unknown');

  const slipsToday = (Array.isArray(slips) ? slips : [])
    .filter((row) => row?.day === date && row.stopped === true && RECEIPTS.has(row.receipt));
  const toy = beat('toy', 'Before noon', 'Toy slip',
    slipsToday.length ? 'done' : Array.isArray(slips) ? 'open' : 'unknown', {
      detail: slipsToday.map(({ name, toy, receipt }) => [name, toy, receipt].filter(Boolean).join(' · ')).join(' / '),
    });

  const normalized = normalizePaper(paper);
  const stoppedToday = normalized.stopped && today(paper?.stoppedAt);
  const hearth = stoppedToday
    ? beat('hearth', 'Afternoon', 'Hearth paper', 'done', {
      at: paper.stoppedAt,
      detail: [`${normalized.passes} passes · Stopped`, normalized.outcome || normalized.split].filter(Boolean).join(' · '),
    })
    : beat('hearth', 'Afternoon', 'Hearth paper', paper && normalized.passes === 0 ? 'open' : 'unknown');

  const events = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const status = task?.status;
    if (!(status === 'done' || status === 'failed' || OPEN_TASK.has(status)) || !today(task.updatedAt)) continue;
    events.push({ id: `task:${task.id}`, at: task.updatedAt, title: task.title,
      status: OPEN_TASK.has(status) ? 'open' : status,
      detail: status === 'done' ? proofOf(task).evidence ?? 'Proof unknown.' : '' });
  }
  for (const card of Array.isArray(cards) ? cards : []) {
    if (card?.status !== 'open' || card.addressedTo !== 'warren' || !today(card.createdAt)) continue;
    events.push({ id: `card:${card.id}`, at: card.createdAt, title: card.prompt, status: 'waiting' });
  }
  for (const item of Array.isArray(inbox) ? inbox : []) {
    if (!today(item?.at)) continue;
    events.push({ id: `inbox:${item.id}`, at: item.at, title: item.text, status: item.unread ? 'open' : 'done',
      detail: item.seat ? `To ${item.seat} · ${item.unread ? 'Unread' : 'Read'}` : '' });
  }

  return {
    date,
    timeZone: HOUSE_TZ,
    beats: [morning, toy, hearth, beat('evening', 'Evening', 'Scene visit'), beat('night', 'Night', 'House goes dark')]
      .map((row) => ({ ...row, detail: publicText(row.detail) })),
    events: events.filter(({ title }) => typeof title === 'string' && title.trim())
      .map((row) => ({ ...row, title: publicText(row.title), detail: publicText(row.detail) }))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    sources: Object.fromEntries(Object.entries({ tasks, cards, inbox }).map(([key, rows]) => [key, Array.isArray(rows)])),
  };
}

export function readTodaySources({ dataDir, registry, inbox, coord, brief } = {}) {
  const read = (file, fallback = null) => {
    if (!dataDir) return null;
    try { return readJson(path.join(dataDir, file), fallback); } catch { return null; }
  };
  const rows = (record) => record && typeof record === 'object' && !Array.isArray(record) ? Object.values(record) : null;
  const paper = read('house.json')?.paper ?? null;
  const slips = read('toy-slips.json', { slips: [] })?.slips;
  const saved = coord?.state ?? read('coordinator.json');
  let items;
  if (registry && inbox) {
    try {
      items = registry.list().flatMap(({ id, name }) => inbox.list(id).items.map((item) => ({ ...item, seat: name })));
    } catch { items = null; }
  }
  return { paper, slips: Array.isArray(slips) ? slips : null, tasks: rows(saved?.tasks), cards: rows(saved?.cards),
    inbox: items, brief: brief?.last?.() };
}
