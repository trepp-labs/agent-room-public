import fs from 'node:fs';
import path from 'node:path';
import { openInbox } from '../inbox/inbox.js';

// Lane F3: archive (reversible) and delete (forever, archived chats only).
const ID = /^[\w-]{1,80}$/;

export const isLive = (chat) => !chat.archivedAt;

function fail(code, message) {
  throw Object.assign(new Error(message), { statusCode: code });
}

// A browser on another site sends its own Origin; refuse it so a page can't archive or delete chats.
// Fixed hosts (not the Host header) so a DNS-rebound name can't pass as the room.
// shortcut: only this lane's routes check Origin; older POST routes are a follow-up.
export function requireLocal(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return; // curl, CLI and bots send no Origin
  const port = req.socket.localPort;
  if (origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) fail(403, 'cross-origin request refused');
}

export function summarize({ messages, ...chat }) {
  return { ...chat, count: messages.length, title: chat.project.name };
}

export function createChatArchive({ dataDir, store, box, bus, mentions }) {
  function find(id) {
    if (!ID.test(id)) fail(400, 'invalid chat id');
    const chat = store.chats.find((item) => item.id === id);
    if (!chat) fail(404, 'no such chat');
    return chat;
  }

  function setArchived(chat, archived) {
    if (chat.room) fail(400, 'this thread stays');
    const before = chat.archivedAt;
    if (archived) chat.archivedAt = before ?? new Date().toISOString();
    else delete chat.archivedAt;
    try {
      store.save();
    } catch (error) {
      if (before) chat.archivedAt = before;
      else delete chat.archivedAt;
      throw error;
    }
  }

  function remove(chat) {
    if (chat.room) fail(400, 'this thread stays');
    if (isLive(chat)) fail(409, 'archive the chat before deleting it');
    // Derived rows go first: if a later step fails, the chat stays but nothing can answer into it.
    // No queue file means nothing was ever queued; don't create one just to look.
    if (fs.existsSync(path.join(dataDir, 'delivery-queue.json'))) openInbox(dataDir).dropChat(chat.id);
    box.removeThread?.(chat.id);
    mentions?.removeThread(chat.id);
    const index = store.chats.indexOf(chat);
    store.chats.splice(index, 1);
    try {
      store.save();
    } catch (error) {
      store.chats.splice(index, 0, chat);
      throw error;
    }
  }

  return {
    async handle(req, res, url) {
      const action = url.pathname.match(/^\/api\/chats\/([^/]+)\/(archive|restore)$/);
      const one = url.pathname.match(/^\/api\/chats\/([^/]+)$/);
      if (action && req.method === 'POST') {
        requireLocal(req);
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) fail(415, 'content-type must be application/json');
        const chat = find(action[1]);
        setArchived(chat, action[2] === 'archive');
        bus.publish({ type: 'chat', action: action[2] === 'archive' ? 'archived' : 'restored', chatId: chat.id });
        send(res, 200, summarize(chat));
        return true;
      }
      if (one && req.method === 'DELETE') {
        requireLocal(req);
        const chat = find(one[1]);
        remove(chat);
        bus.publish({ type: 'mention' });
        bus.publish({ type: 'chat', action: 'deleted', chatId: chat.id });
        send(res, 200, { id: chat.id, deleted: true });
        return true;
      }
      return false;
    },
  };
}

function send(res, code, data) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}
