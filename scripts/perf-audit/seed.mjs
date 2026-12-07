// Seeds a NEW, empty DATA_DIR with two 600-message threads and 20 short ones.
// usage: node scripts/perf-audit/seed.mjs <new-empty-dir> [messages]
import fs from 'node:fs'; import path from 'node:path'; import { randomUUID } from 'node:crypto';
const dir = process.argv[2]; const n = Number(process.argv[3] || 600);
// Refuse anything but a new or empty folder, so a real room's chats.json is never overwritten.
if (!dir || (fs.existsSync(dir) && fs.readdirSync(dir).length)) throw new Error('give a new or empty folder');
fs.mkdirSync(dir, { recursive: true });
const words = 'the room keeps one fire lit and every seat can see the board read only never writes slice proof napkin stamp'.split(' ');
const line = (i) => Array.from({ length: 20 + (i % 60) }, (_, k) => words[(i * 7 + k) % words.length]).join(' ') + (i % 5 === 0 ? '\n\nSecond paragraph with `code` and more words.' : '');
function msgs(agent) {
  const t0 = Date.parse('2026-12-01T09:00:00Z');
  return Array.from({ length: n }, (_, i) => i % 2 === 0
    ? { id: randomUUID(), role: 'user', text: line(i), at: new Date(t0 + i * 60_000).toISOString() }
    : { id: randomUUID(), role: 'agent', agent, text: line(i), at: new Date(t0 + i * 60_000).toISOString() });
}
const chats = [
  { id: '11111111-1111-4111-8111-111111111111', agent: 'grok', project: { kind: 'new', name: 'long-solo' }, createdAt: '2026-12-01T09:00:00Z', messages: msgs('grok') },
  { id: '22222222-2222-4222-8222-222222222222', shared: true, agent: null, project: { kind: 'shared', name: 'Shared thread' }, createdAt: '2026-12-01T09:00:00Z', messages: msgs('claude') },
];
for (let c = 0; c < 20; c++) chats.push({ id: randomUUID(), agent: 'grok', project: { kind: 'new', name: `small-${c}` }, createdAt: '2026-12-01T09:00:00Z', messages: msgs('grok').slice(0, 10) });
fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(chats, null, 2));
console.log('seeded', dir, fs.statSync(path.join(dir, 'chats.json')).size, 'bytes');
