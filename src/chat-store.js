import fs from 'node:fs';
import path from 'node:path';

// chats.json: one JSON array, rewritten whole on every save and swapped in by rename, so a crash
// leaves the previous file and a failed save throws to the caller, which rolls its change back.
//
// The bytes are the same as JSON.stringify(chats, null, 2). What changed is the cost: each chat's
// text is kept, already encoded, and only a chat that moved since the last save is stringified
// again. One new line in one chat re-encodes that chat, not the whole room.
//
// A chat is taken to be unchanged when its own fields and its message list look the same: the same
// array, the same length, the same last message. Chats only ever gain lines at the end, and every
// writer calls save() right after it changes one, so that holds. Code that edits a line already
// saved, in place, passes that chat to save(chat) so it is written fresh.

const OPEN = Buffer.from('[\n  ');
const BETWEEN = Buffer.from(',\n  ');
const CLOSE = Buffer.from('\n]');
const EMPTY = Buffer.from('[]');

// Own fields other than the messages, written compactly. Small: a project, an id, a date, a count.
function headOf(chat) {
  let head = '';
  for (const key of Object.keys(chat)) {
    if (key === 'messages') {
      head += '\u0000m';
      continue;
    }
    head += `\u0000${key}\u0001${JSON.stringify(chat[key])}`;
  }
  return head;
}

export function encodeChat(chat) {
  // Inside the array every line of a chat sits two spaces further in.
  return Buffer.from(JSON.stringify(chat, null, 2).replaceAll('\n', '\n  '));
}

const RETIRED = /^\.chats\.json\.old-/;

export function openChatStore(dataDir) {
  const file = path.join(dataDir, 'chats.json');
  fs.mkdirSync(dataDir, { recursive: true });
  const chats = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const cache = new WeakMap();
  // Old copies a crash left between the swap and their removal. Never read; only removed.
  for (const name of fs.readdirSync(dataDir)) {
    if (RETIRED.test(name)) fs.rmSync(path.join(dataDir, name), { force: true });
  }
  let retired = 0;
  // The file as last laid out: its parts in order, and the buffer that holds those bytes.
  let scratch = Buffer.alloc(0);
  let laid = [];

  function encoded(chat, force) {
    const messages = chat?.messages;
    const plain = chat !== null && typeof chat === 'object' && !Array.isArray(chat);
    if (!plain) return Buffer.from(JSON.stringify(chat, null, 2) ?? 'null');
    const head = headOf(chat);
    const length = Array.isArray(messages) ? messages.length : -1;
    const last = length > 0 ? messages[length - 1] : undefined;
    const hit = !force && cache.get(chat);
    if (hit && hit.head === head && hit.messages === messages && hit.length === length && hit.last === last) return hit.bytes;
    const bytes = encodeChat(chat);
    cache.set(chat, { head, messages, length, last, bytes });
    return bytes;
  }

  // save() with no argument checks every chat; save(chat, ...) also rewrites those chats outright.
  const save = (...changed) => {
    const force = new Set(changed);
    let body;
    if (!chats.length) {
      body = EMPTY;
      laid = [];
    } else {
      const parts = [OPEN];
      let size = OPEN.length + CLOSE.length;
      chats.forEach((chat, index) => {
        if (index) {
          parts.push(BETWEEN);
          size += BETWEEN.length;
        }
        const bytes = encoded(chat, force.has(chat));
        parts.push(bytes);
        size += bytes.length;
      });
      parts.push(CLOSE);
      // One reused buffer: a fresh multi-megabyte one each save costs more in page faults than the copy.
      // Parts before the first one that changed already sit at the right place from the last save.
      let from = 0;
      if (scratch.length < size) {
        scratch = Buffer.allocUnsafeSlow(Math.ceil(size * 1.25));
      } else {
        while (from < parts.length && parts[from] === laid[from]) from++;
      }
      let at = 0;
      for (let index = 0; index < from; index++) at += parts[index].length;
      for (let index = from; index < parts.length; index++) at += parts[index].copy(scratch, at);
      laid = parts;
      body = scratch.subarray(0, size);
    }
    // Owner-only (0600) like the other stores; chmod too, in case the .tmp was left by an older run.
    fs.writeFileSync(file + '.tmp', body, { mode: 0o600 });
    fs.chmodSync(file + '.tmp', 0o600);
    // Replacing a big file makes the rename free the old one's blocks, on this thread. A second name
    // keeps the old copy alive through the swap; it is removed after, off this thread.
    let old;
    try {
      old = path.join(dataDir, `.chats.json.old-${process.pid}-${retired++}`);
      fs.linkSync(file, old);
    } catch {
      old = undefined; // no file yet, or no hard links here: a plain swap
    }
    try {
      fs.renameSync(file + '.tmp', file); // atomic swap so a crash never leaves half a file
    } finally {
      // After this turn: the next write in the same turn (the inbox, the reply) need not wait on it.
      if (old) setImmediate(() => fs.unlink(old, () => {}));
    }
  };
  return { chats, save };
}
