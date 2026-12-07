import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeAtomic } from '../durable.js';
import { redactSecrets } from '../transports/redact.js';

// Inbox plug for lane C. Same three methods, any backing store.
//   list(agentId) -> { items, unread }
//   enqueue(agentId, item) -> item
//   ack(agentId, itemId) -> item
// `item` fields the room sets: threadId, from, text, reason ('assigned' | 'mention'), key.

export function createInbox(dataDir) {
  const file = path.join(dataDir, 'inbox.json');
  const buckets = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};

  const save = () => writeAtomic(file, JSON.stringify(buckets, null, 2));
  const rows = (agentId) => {
    if (!buckets[agentId]) buckets[agentId] = [];
    return buckets[agentId];
  };

  return {
    list(agentId) {
      const items = [...(buckets[agentId] ?? [])];
      return { items, unread: items.filter((item) => item.unread).length };
    },
    enqueue(agentId, item) {
      const list = rows(agentId);
      if (item.key) {
        const existing = list.find((row) => row.key === item.key);
        if (existing) return existing;
      }
      const row = {
        id: randomUUID(),
        unread: true,
        at: new Date().toISOString(),
        threadId: item.threadId ?? null,
        from: item.from ?? 'warren',
        text: redactSecrets(item.text ?? ''),
        reason: item.reason === 'mention' ? 'mention' : 'assigned',
        key: item.key ?? null,
      };
      list.unshift(row);
      if (list.length > 200) list.length = 200;
      save();
      return row;
    },
    removeThread(threadId) {
      let removed = 0;
      for (const [agentId, list] of Object.entries(buckets)) {
        const kept = list.filter((row) => row.threadId !== threadId);
        removed += list.length - kept.length;
        buckets[agentId] = kept;
      }
      if (removed) save();
      return removed;
    },
    ack(agentId, itemId) {
      const row = rows(agentId).find((item) => item.id === itemId);
      if (!row) return undefined;
      row.unread = false;
      save();
      return row;
    },
  };
}
