import { clerkLines } from '../brief/morning-brief.js';
import { redactSecrets } from '../transports/redact.js';

const GAP_MS = 45 * 60_000;
const LIMIT = 5;

const millis = (value) => typeof value === 'number' ? value : Date.parse(value);

export function awayGap(lastSeenAt, now) {
  const start = millis(lastSeenAt);
  const end = millis(now);
  return Number.isFinite(start) && Number.isFinite(end) && end - start >= GAP_MS ? start : null;
}

export function cleanAwayText(value) {
  if (typeof value !== 'string') return '';
  const plain = redactSecrets(value).replace(/[`*]/g, '');
  return redactSecrets(plain).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(value, limit = 110) {
  const text = cleanAwayText(value);
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

const sentence = (text) => /[.!?…]$/.test(text) ? text : `${text}.`;

function section(label, items, empty) {
  const lines = items.slice(0, LIMIT).map(sentence);
  if (items.length > LIMIT) lines.push(`And ${items.length - LIMIT} more.`);
  return { label, lines: lines.length ? lines : [empty] };
}

function newest(items, field) {
  return [...items].sort((a, b) => millis(b[field]) - millis(a[field]));
}

export function buildAwayPaper({
  lastSeenAt, now, tasks = [], waiting = [], seats = [], ruleChanges = [],
}) {
  const start = awayGap(lastSeenAt, now);
  if (start === null) return null;
  const end = millis(now);
  const duringGap = (at) => millis(at) > start && millis(at) <= end;
  const done = newest(tasks.filter((task) => task.status === 'done' && duringGap(task.updatedAt)), 'updatedAt')
    .map((task) => ({ ...task, title: clip(task.title, 80).replaceAll(' · ', ' — ').replaceAll('?', '.') }))
    .filter((task) => task.title);
  // The morning clerk already orders and deduplicates landed tasks. Ask it for one page.
  const { landed } = clerkLines({ tasks: done, window: { start: start + 1, end: end + 1 } });
  const finished = landed ? landed.split(' · ') : [];
  const overflow = finished.length > LIMIT ? finished.pop().match(/^\+(\d+) more$/)?.[1] : null;
  const sections = [
    section('Finished', finished, 'Nothing finished during this gap.'),
    section('Waiting on you', newest(waiting, 'at').map((item) => clip(item.text)).filter(Boolean),
      'Nothing is waiting on you.'),
    section('Stuck', seats.filter(({ state }) => ['stuck', 'dead', 'never-started'].includes(state))
      .map((seat) => clip(seat.reason)).filter(Boolean), 'No seats are stuck.'),
    section('Changed', newest(ruleChanges.filter(({ at }) => duringGap(at)), 'at')
      .map((item) => clip(item.text)).filter(Boolean), 'No rules or decisions changed.'),
  ];
  if (overflow) sections[0].lines.push(`And ${overflow} more.`);
  return {
    since: new Date(start).toISOString(),
    sections,
    readAloud: ['While you were away.', ...sections.map(({ label, lines }) => `${label}. ${lines.join(' ')}`)].join('\n'),
  };
}
