import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

test('bin/room check-in prints one line: time, online seats, open debates, honest unknowns when the Board is down', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-check-in-'));
  const atIso = '2026-12-02T16:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{
    id: 'debate-1',
    agent: 'grok',
    project: { kind: 'new', name: 'porch' },
    createdAt: atIso,
    messages: [{ id: 'm1', role: 'user', text: '[TOP DAWG] intent: debate — ship the porch first', at: atIso }],
  }]));
  const original = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const href = String(url);
    if (href.startsWith('http://127.0.0.1:') || href.startsWith('http://localhost:')) return original(url, init);
    return Promise.resolve(new Response('down', { status: 503 }));
  };
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const url = `http://${HOST}:${server.address().port}`;
    const bin = fileURLToPath(new URL('../bin/room', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [bin, 'check-in', '--url', url]);
    const [timestamp, ...counts] = stdout.trimEnd().split(' | ');
    assert.equal(new Date(timestamp).toISOString(), timestamp);
    assert.deepEqual(counts, ['online seats 2', 'open debates 1', 'blockers unknown', 'overnight merges unknown']);
  } finally {
    globalThis.fetch = original;
    await new Promise((resolve) => server.close(resolve));
  }
});
