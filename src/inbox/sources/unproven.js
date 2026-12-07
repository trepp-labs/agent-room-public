import { isLive } from '../../api/chat-archive.js';
import { unproven } from '../../coordinator/proof.js';
import { inboxItem } from '../item.js';

// S3: a task marked done with nothing behind it. Contract: docs/inbox-contract.md.
export const kind = 'unproven';
export const enabled = true;
export const quietHealth = true;

// listTasks() sweeps expired leases and writes, and collect() must not, so read the store as is.
// The open action lands on the shared thread, whose handoff list shows the task with its proof chip.
export function collect({ coord, registry, store, now }) {
  const tasks = Object.values(coord?.state.tasks ?? {});
  const late = unproven(tasks, now?.() ?? Date.now());
  if (!late.length) return [];
  const threadId = store?.chats?.find((chat) => chat.shared === true && isLive(chat))?.id ?? null;
  return late.map((task) => {
    const seat = typeof task.agent === 'string' && task.agent ? task.agent : null;
    const name = (seat && registry?.get(seat)?.name) || seat || 'A seat';
    return inboxItem({
      id: `${kind}:${task.id}`,
      kind,
      agent: seat,
      text: `${name} marked '${task.title}' done, no proof attached`,
      at: task.updatedAt,
      waiting: task.important === true,
      actions: threadId ? ['open', 'skip'] : ['skip'],
      threadId,
      detail: { taskId: task.id },
    });
  });
}
