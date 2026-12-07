import { claimDue } from '../../coordinator/lane10-expiring-claims.js';
import { inboxItem, speakable } from '../item.js';

export const kind = 'mismatch';

const houseClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit',
});

const SUBJECT = "(?:I|we|it|this|(?:the )?(?:task|work|change|PR|checks|tests))";
const PREFIX = `(?:${SUBJECT}(?:(?: (?:am|are|is|have|has)(?: been)?)|['’](?:m|re|s|ve))? )?`;
const DONE = '(?:done|finished|shipped|merged|landed|complete|all green)';
const DONE_CLAIM = new RegExp(`^${PREFIX}${DONE}\\b(?!\\s+(?:if|when|once|yet|except|but)\\b)`, 'i');
const OPEN_CLAIM = new RegExp(`^${PREFIX}(?:still working|working on|(?:still )?(?:blocked|failing|retrying)|not (?:yet )?${DONE})\\b`, 'i');
const NEGATED_DONE = new RegExp(`^${SUBJECT} (?:isn|aren|haven|hasn)['’]t (?:yet )?${DONE}\\b`, 'i');

const RECORD = {
  claimed: 'is still claimed',
  review: 'is in review',
  blocked: 'is marked blocked',
  failed: 'is marked failed',
  done: 'is marked done',
};

// shortcut: read explicit status updates only, and revisit if chat gains task-linked status messages.
function chatClaim(text) {
  if (typeof text !== 'string') return null;
  const clauses = text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '…')
    .replace(/^[ \t]*>[^\n]*|`[^`\n]*`|"[^"]*"|“[^”]*”|(?<!\w)['‘][^\n]*?['’](?!\w)/gm, '…')
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((clause) => clause.trim().replace(/^(?:#{1,6}\s+|[-*]\s+)/, '').replace(/[*_~]/g, '').replace(/\s+/g, ' '))
    .filter((clause) => !clause.includes('?'));
  const done = clauses.some((clause) => DONE_CLAIM.test(clause) && !/^complete\s+\w/i.test(clause));
  const open = clauses.some((clause) => OPEN_CLAIM.test(clause) || NEGATED_DONE.test(clause));
  if (done === open) return null;
  return done ? 'done' : 'not done';
}

export function claimsDone(text) {
  return chatClaim(text) === 'done';
}

export function claimsNotDone(text) {
  return chatClaim(text) === 'not done';
}

function label(value, fallback, limit) {
  const text = speakable(value) || fallback;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function findMismatches({ tasks = [], chats = [], agents = [], now } = {}) {
  const seats = new Map(agents.map(({ id, name }) => [id, name]));
  const selected = new Map();
  for (const task of tasks) {
    if (!task?.id || !Object.hasOwn(RECORD, task.status)) continue;
    const held = task.status === 'claimed';
    if (held && (!task.claim?.agent || claimDue(task, now))) continue;
    const agent = task.claim?.agent ?? task.agent;
    const updated = Date.parse(task.updatedAt);
    if (!seats.has(agent) || !Number.isFinite(updated)) continue;
    const previous = selected.get(agent);
    if (!previous || (held === previous.held ? updated >= previous.updated : held)) {
      selected.set(agent, { task, updated, held });
    }
  }

  const latest = new Map();
  for (const chat of chats) {
    if (!chat?.id) continue;
    for (const message of chat.messages ?? []) {
      if (message?.role !== 'agent' || !selected.has(message.agent)) continue;
      const stamp = Date.parse(message.at);
      if (stamp <= (now ?? Infinity) && stamp >= (latest.get(message.agent)?.stamp ?? -Infinity)) {
        latest.set(message.agent, { message, stamp, threadId: chat.id });
      }
    }
  }

  const mismatches = [];
  for (const [agent, { task, updated }] of selected) {
    const line = latest.get(agent);
    if (!line || line.stamp <= updated || line.message.meta?.error) continue;
    const chatSays = chatClaim(line.message.text);
    const recordSays = task.status;
    if (!chatSays || (chatSays === 'done') === (recordSays === 'done')) continue;
    const name = label(seats.get(agent), agent, 60);
    const title = label(task.title, 'untitled', 120);
    const reason = `${name} reported the work ${chatSays} at ${houseClock.format(line.stamp)}, but task “${title}” ${RECORD[recordSays]}.`;
    mismatches.push({ agent, taskId: task.id, threadId: line.threadId, at: line.message.at, chatSays, recordSays, reason });
  }
  return mismatches;
}

export function collect({ coord, registry, store, now }) {
  // Read state directly because the public task reads can sweep expired claims and write to disk.
  const tasks = Object.values(coord?.state?.tasks ?? {});
  // Finished unassigned tasks lose their holder; the live public event history can still name it.
  const lastClaims = new Map();
  for (const { task } of coord?.events ?? []) {
    if (!task?.claim?.agent) continue;
    const { agent, epoch } = task.claim;
    lastClaims.set(task.id, { agent, epoch });
  }
  for (const [index, task] of tasks.entries()) {
    if (!task || task.agent || task.claim) continue;
    const claim = lastClaims.get(task.id);
    if (claim && claim.epoch === task.claimEpoch) tasks[index] = { ...task, agent: claim.agent };
  }

  return findMismatches({ tasks, chats: store?.chats, agents: registry?.list(), now: now() })
    .map(({ agent, taskId, threadId, at, chatSays, recordSays, reason }) => inboxItem({
      id: `${kind}:${agent}:${taskId}`, kind, agent, text: reason, at, waiting: false,
      actions: ['open', 'skip'], threadId, detail: { taskId, chatSays, recordSays },
    }));
}
