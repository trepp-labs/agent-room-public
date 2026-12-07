import { ROOM_RULES_BLOCK } from '../agents/room-rules.js';
import { redactSecrets } from '../transports/redact.js';

// Real group turns. Each seat a message pulls gets its own transport call, all at once.
// A seat's answer lands as soon as it is ready; a slow or failed seat never holds the others.

export const GROUP_TIMEOUT_MS = 180_000;
// The transports' own queues take at most 8000 characters per ask.
export const PROMPT_LIMIT = 7_600;
const HISTORY_LINES = 16;
const LINE_LIMIT = 600;
const ASK_LIMIT = 3_000;

export function groupTimeoutMs(env = process.env) {
  const value = Number(env.AGENT_ROOM_GROUP_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : GROUP_TIMEOUT_MS;
}

// Group turns are on unless the room is told to keep the old written lines.
export function groupRealDefault(env = process.env) {
  return env.AGENT_ROOM_GROUP_REAL !== '0';
}

// One transport ask per seat per message. Seat ids are [a-z][a-z0-9-]*, so "_" never shows up in either part,
// and the result stays inside the transport queues' id rule (letters, digits, "-", "_", at most 80).
export function askIdFor(messageId, seatId) {
  return `${messageId}_${seatId}`;
}

// Reads the seat and the asking message back out of a transport's ask id ("room:" prefix and ":kind" suffix allowed).
export function seatFromAsk(askId) {
  const match = String(askId ?? '').match(/(?:^|:)([0-9a-f-]{36})_([a-z][a-z0-9-]{0,31})(?::\w+)?$/);
  return match ? { messageId: match[1], seat: match[2] } : null;
}

export function isGroup(chat) {
  return chat?.shared === true || typeof chat?.room === 'string';
}

function clip(text, limit) {
  const flat = redactSecrets(String(text ?? '')).trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

// What a seat reads: who it is, the room rules, the thread so far, and Warren's message.
export function groupPrompt({ chat, user, seat, seats, names, verdict = false }) {
  const nameOf = (id) => names.get(id) ?? id;
  const title = chat.shared === true ? 'Shared thread' : (chat.project?.name ?? chat.room ?? 'Group thread');
  const others = seats.filter((id) => id !== seat).map(nameOf);
  const head = [
    `You are ${nameOf(seat)}, answering in the Agent Room group thread "${title}".`,
    others.length
      ? `Also asked this turn, at the same time: ${others.join(', ')}. You will not see their answers to this message, so answer for yourself.`
      : 'You are the only seat asked this turn.',
    '',
    ROOM_RULES_BLOCK,
  ];
  if (verdict) {
    head.push('', 'Warren asked for a verdict. Start with "Verdict." and give it in a line or two. The verdict is not an approval and grants no gate; say so.');
  }
  const ask = `\n\nNew message from Warren:\n${clip(user.text, ASK_LIMIT)}`;
  const index = chat.messages.indexOf(user);
  const earlier = (index < 0 ? chat.messages : chat.messages.slice(0, index)).slice(-HISTORY_LINES);
  const lines = earlier.map((message) => `${message.role === 'user' ? 'Warren' : nameOf(message.agent)}: ${clip(message.text, LINE_LIMIT)}`);
  let base = head.join('\n');
  let history = '';
  for (const line of lines.reverse()) {
    const next = `\n${line}${history}`;
    if (base.length + '\n\nRecent thread (oldest first):'.length + next.length + ask.length > PROMPT_LIMIT) break;
    history = next;
  }
  if (history) base += `\n\nRecent thread (oldest first):${history}`;
  return (base + ask).slice(0, PROMPT_LIMIT);
}

const VERDICT_RULE = 'This line is not an approval.';

// The verdict rule survives whatever the seat wrote.
export function verdictText(text) {
  const body = String(text ?? '').trim();
  return body.includes(VERDICT_RULE) ? body : `${body}${body ? ' ' : ''}${VERDICT_RULE}`;
}

// Runs one seat's call. Settles with { status, value, error, ms }; never rejects.
// On timeout the seat's signal aborts and the outcome says so; `late` still resolves with whatever the call ends with.
export function runWithTimeout(call, { timeoutMs, now = () => performance.now() } = {}) {
  const controller = new AbortController();
  const started = now();
  const late = Promise.resolve().then(() => call(controller.signal));
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort(Object.assign(new Error('timed out'), { timeout: true }));
      resolve({ status: 'timeout', ms: now() - started });
    }, timeoutMs);
    timer.unref?.();
  });
  const settled = late.then(
    (value) => ({ status: 'answered', value, ms: now() - started }),
    (error) => ({ status: 'failed', error, ms: now() - started }),
  );
  const outcome = Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
  return { outcome, late: settled, signal: controller.signal };
}
