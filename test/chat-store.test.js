import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { openChatStore } from '../src/chat-store.js';
import { chatDebating, countDebates } from '../src/house/glance.js';

function room(chats) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-store-'));
  if (chats) fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(chats, null, 2));
  return dir;
}

const onDisk = (dir) => fs.readFileSync(path.join(dir, 'chats.json'), 'utf8');
const line = (id, text) => ({ id, role: 'user', text, at: '2026-12-06T10:00:00.000Z' });

test('every save writes the same bytes JSON.stringify(chats, null, 2) would, whatever changed', () => {
  const dir = room([
    { id: 'a', agent: 'grok', project: { kind: 'new', name: 'A' }, createdAt: 'x', messages: [line('1', 'one\nline "quoted"')] },
    { id: 'b', agent: 'claude', project: { kind: 'new', name: 'B' }, createdAt: 'y', messages: [] },
  ]);
  try {
    const store = openChatStore(dir);
    const check = () => {
      store.save();
      assert.equal(onDisk(dir), JSON.stringify(store.chats, null, 2));
    };
    check();
    store.chats[0].messages.push(line('2', 'two'));
    check();
    store.chats[1].unread = 3;
    check();
    store.chats[1].project = { kind: 'new', name: 'B renamed' };
    check();
    store.chats[0].archivedAt = '2026-12-06T11:00:00.000Z';
    check();
    delete store.chats[0].archivedAt;
    check();
    store.chats.unshift({ id: 'c', agent: 'grok', project: { kind: 'new', name: 'C' }, createdAt: 'z', messages: [] });
    check();
    store.chats[2].messages = [line('3', 'a fresh list')];
    check();
    const [gone] = store.chats.splice(1, 1);
    check();
    gone.messages.push(line('4', 'not in the room any more'));
    check();
    store.chats[0].messages.pop();
    check();
    for (let i = 0; i < 40; i++) store.chats.push({ id: `n${i}`, agent: 'grok', project: { kind: 'new', name: 'N' }, createdAt: 'w', messages: [line(`m${i}`, 'x'.repeat(i * 50))] });
    check();
    store.chats.length = 0;
    check();
    assert.equal(onDisk(dir), '[]');
    store.chats.push({ id: 'd', agent: 'grok', project: { kind: 'new', name: 'D' }, createdAt: 'v', messages: [] });
    check();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a line edited in place is written when its chat is named to save()', () => {
  const dir = room([{ id: 'a', agent: 'grok', project: { kind: 'new', name: 'A' }, createdAt: 'x', messages: [line('1', 'draft')] }]);
  try {
    const store = openChatStore(dir);
    store.save();
    store.chats[0].messages[0].text = 'final';
    store.save(store.chats[0]);
    assert.equal(JSON.parse(onDisk(dir))[0].messages[0].text, 'final');
    assert.equal(onDisk(dir), JSON.stringify(store.chats, null, 2));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed save throws, keeps the old file, and the rolled-back room saves cleanly after', () => {
  const dir = room([{ id: 'a', agent: 'grok', project: { kind: 'new', name: 'A' }, createdAt: 'x', messages: [line('1', 'kept')] }]);
  const realRename = fs.renameSync;
  try {
    const store = openChatStore(dir);
    const before = onDisk(dir);
    store.chats[0].messages.push(line('2', 'lost'));
    fs.renameSync = () => { throw new Error('disk full'); };
    assert.throws(() => store.save(), /disk full/);
    fs.renameSync = realRename;
    assert.equal(onDisk(dir), before);
    store.chats[0].messages.pop();
    store.save();
    assert.equal(onDisk(dir), JSON.stringify(store.chats, null, 2));
    store.chats[0].messages.push(line('3', 'saved'));
    store.save();
    assert.deepEqual(JSON.parse(onDisk(dir))[0].messages.map((m) => m.text), ['kept', 'saved']);
  } finally {
    fs.renameSync = realRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the swap leaves only chats.json behind, and a crash leftover is cleared at open', async () => {
  const dir = room([{ id: 'a', agent: 'grok', project: { kind: 'new', name: 'A' }, createdAt: 'x', messages: [] }]);
  try {
    fs.writeFileSync(path.join(dir, '.chats.json.old-1-0'), 'stale');
    const store = openChatStore(dir);
    assert.ok(!fs.existsSync(path.join(dir, '.chats.json.old-1-0')));
    for (let i = 0; i < 5; i++) {
      store.chats[0].messages.push(line(String(i), `line ${i}`));
      store.save();
    }
    for (let i = 0; i < 50 && fs.readdirSync(dir).length > 1; i++) await pause(10);
    assert.deepEqual(fs.readdirSync(dir), ['chats.json']);
    assert.equal(JSON.parse(onDisk(dir))[0].messages.length, 5);
    assert.equal(openChatStore(dir).chats[0].messages.length, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the debate fold picks up new lines and starts over on a different list', () => {
  const chat = { messages: [{ text: 'intent: debate — porch first' }] };
  assert.equal(chatDebating(chat), true);
  chat.messages.push({ text: 'intent: note — decided' });
  assert.equal(chatDebating(chat), false);
  chat.messages.push({ meta: { intent: 'debate' }, text: 'again' });
  assert.equal(chatDebating(chat), true);
  chat.messages.pop();
  assert.equal(chatDebating(chat), false);
  chat.messages = [{ text: 'intent: debate — a fresh list' }];
  assert.equal(chatDebating(chat), true);
  chat.messages.splice(0, 1, { text: 'quiet' });
  assert.equal(chatDebating(chat), false);
  assert.equal(countDebates([chat, { messages: [{ text: 'intent: debate' }] }]), 1);
});
