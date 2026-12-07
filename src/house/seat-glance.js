import { redactSecrets } from '../transports/redact.js';
import { classifySeats } from './stuck.js';

const MAX_LINE = 80;
const MINUTE = 60_000;
// Coordinator claim tokens are 32 random bytes encoded as hex.
const CLAIM_TOKEN = /[a-f0-9]{64,}/gi;

function clean(value) {
  return redactSecrets(value)
    .replace(CLAIM_TOKEN, '[redacted]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shorten(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).toWellFormed().trimEnd()}…`;
}

export function projectSeatGlance({ agents = [], tasks = [], deliveries = [], mentions = [], now }) {
  const pending = new Set([
    ...deliveries.map(({ agent }) => agent),
    ...mentions.filter(({ ackedAt }) => !ackedAt).map(({ agent }) => agent),
  ]);
  const claims = new Map(tasks.filter(({ status }) => status === 'claimed').map((task) => [task.id, task]));
  return classifySeats({ agents, tasks, deliveries, mentions, now }).map((seat, i) => {
    const { agent, taskId, since } = seat;
    const state = seat.state === 'ok' ? (taskId !== null || pending.has(agent) ? 'working' : 'idle') : seat.state;
    const minutes = since && state !== 'working' ? ` ${Math.floor((now - Date.parse(since)) / MINUTE)} min` : '';
    const status = `${state}${minutes}`;
    const title = clean(claims.get(taskId)?.title ?? '');
    const name = shorten(clean(agents[i].name || agent), title ? 30 : MAX_LINE - status.length - 3);
    const label = `${name} · ${status}`;
    const line = title ? `${label} on '${shorten(title, MAX_LINE - label.length - 6)}'` : label;
    return { agent, state, line };
  });
}
