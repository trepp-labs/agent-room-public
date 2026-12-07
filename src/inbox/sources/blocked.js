import { DECK_URL, gateFlags } from '../../coordinator/decision-cards.js';
import { HttpError } from '../../coordinator/errors.js';
import { openSlip } from '../../coordinator/slip-hold.js';
import { inboxItem } from '../item.js';

export const kind = 'blocked';

// A gate named anywhere in the slip (step, reason or unblock line) sends Warren to the Deck.
function actionsFor({ step, reason, unblock }) {
  return gateFlags([step, reason, unblock].filter(Boolean).join(' ')).length
    ? ['open', 'release', 'skip'] : ['approve', 'edit', 'skip'];
}

const sentence = (text) => `${text}${/[.!?]$/.test(text) ? '' : '.'}`;

// One line: who, which step, why, and what would unblock it. Slips written before
// step and unblock existed keep their old line.
export function slipLine(name, { step, reason, unblock }) {
  const who = step ? `${name} needs you (${step})` : `${name} needs you`;
  return `${who}: ${sentence(reason)}${unblock ? ` To unblock: ${sentence(unblock)}` : ''}`;
}

export function collect({ coord, registry }) {
  // Reading the inbox must not expire claims through coord.listTasks().
  return Object.values(coord?.state.tasks ?? {}).filter(openSlip).map((task) => {
    const { by, at, step = null, reason, unblock = null } = task.slip;
    const name = registry?.get(by)?.name || by;
    const actions = actionsFor(task.slip);
    return inboxItem({
      id: `blocked:${task.id}`, kind, agent: by, at, waiting: true,
      text: slipLine(name, task.slip),
      actions, threadId: task.threadId, link: actions.includes('open') ? DECK_URL : null,
      // The full lines survive here when the spoken text is cut at the item limit.
      detail: step || unblock ? { step, reason, unblock } : null,
    });
  });
}

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

export function act({ coord }, sourceId, action, body) {
  const task = Object.hasOwn(coord.state.tasks, sourceId) ? coord.state.tasks[sourceId] : null;
  if (!task) fail(404, 'no such task');
  if (!openSlip(task)) fail(409, 'no open slip');
  if (!actionsFor(task.slip).includes(action)) fail(409, 'action unavailable for this slip');
  // The caller handles navigation and skip/undo. Only the other actions change the task.
  if (action === 'open' || action === 'skip') return { ok: true };
  if (action === 'edit' && typeof body?.text !== 'string') fail(400, 'text required');
  try {
    coord.clearSlip(sourceId, { by: 'warren', ...(action === 'edit' && { note: body.text }) });
  } catch (err) {
    if (err instanceof HttpError) fail(err.status, err.message);
    throw err;
  }
  return { ok: true };
}
