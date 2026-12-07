import { openInbox } from '../inbox/inbox.js';
import { grokQueueId } from '../transports/hub.js';

const hasUserTurn = (chat, id) => chat.messages.some((message) => message.role === 'user' && message.id === id);

// Lane F2: clear an agent's UI inbox rows for a thread once that agent's turn there is finished.
// A turn still waiting on a late transport reply (delivery queue has a pending item for the chat) stays unread.
// The inbox is bookkeeping: a failure here is logged and never breaks a reply.
export function createInboxSettle({ box, bus, dataDir, store }) {
  const queue = () => openInbox(dataDir);

  function safe(fn) {
    try {
      fn();
    } catch (error) {
      console.warn(`inbox settle skipped: ${error?.message ?? error}`);
    }
  }

  function pendingFor(chat) {
    try {
      const inbox = queue();
      return [chat.agent, grokQueueId(chat.agent)]
        .flatMap((id) => inbox.pending(id))
        .filter((item) => item.meta?.chatId === chat.id);
    } catch {
      return []; // unreadable queue: transports fail too, so nothing late is coming
    }
  }

  const waiting = (chat) => pendingFor(chat).length > 0;

  function ackRows(agentId, match) {
    for (const row of box.list(agentId).items) {
      if (row.unread && match(row)) bus?.publish({ type: 'inbox', agentId, item: box.ack(agentId, row.id) });
    }
  }

  const upTo = (agentId, threadId, until) =>
    ackRows(agentId, (row) => row.threadId === threadId && row.at <= until);

  const ackTurn = (chat, agentId, messageId) =>
    ackRows(agentId, (row) => row.key === `${chat.id}:${messageId}:${agentId}`);

  return {
    // Current transports key the ask by user message ID. Older queue entries use the timestamp window.
    ownAskPending(chat, userMessage) {
      const index = chat.messages.indexOf(userMessage);
      const next = chat.messages.slice(index + 1).find((m) => m.role === 'user');
      return pendingFor(chat).some((item) => item.id === userMessage.id
        || (item.enqueuedAt >= userMessage.at && (!next || item.enqueuedAt < next.at)
          && !hasUserTurn(chat, item.id)));
    },
    // One finished turn, by the user message it answered (error notes, Dot replies). Later turns stay unread.
    settleTurn(chat, agentId, messageId) {
      safe(() => ackTurn(chat, agentId, messageId));
    },
    // Replies and terminal notices settle their own turn. A :posted notice leaves the ask pending.
    settleHub(chat, reply, askId) {
      safe(() => {
        const [, id, kind] = String(askId ?? '').match(/^room:([^:]+)(?::(\w+))?$/) ?? [];
        if (kind === 'posted') return;
        if (id && hasUserTurn(chat, id)) return ackTurn(chat, reply.agent, id);
        // Legacy IDs need a timestamp window bounded by the nearest earlier pending ask.
        const item = id && queue().get(id);
        if (!item) {
          if (!waiting(chat)) upTo(reply.agent, chat.id, reply.at);
          return;
        }
        const floor = pendingFor(chat)
          .filter((other) => other.id !== item.id && other.enqueuedAt <= item.enqueuedAt)
          .reduce((max, other) => (other.enqueuedAt > max ? other.enqueuedAt : max), '');
        ackRows(reply.agent, (row) => row.threadId === chat.id && row.at <= item.enqueuedAt && row.at > floor);
      });
    },
    // One-time startup repair: mark read any row whose thread already holds a later reply from that agent,
    // except threads still waiting on a late reply (their stored message is the "no reply yet" placeholder).
    heal(agentIds) {
      safe(() => {
        for (const agentId of agentIds) {
          for (const row of box.list(agentId).items) {
            if (!row.unread || !row.threadId) continue;
            const chat = store.chats.find((item) => item.id === row.threadId);
            if (!chat || waiting(chat)) continue;
            if (chat.messages.some((m) => m.role === 'agent' && m.agent === agentId && m.at >= row.at)) box.ack(agentId, row.id);
          }
        }
      });
    },
  };
}
