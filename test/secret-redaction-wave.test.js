// Writers main gained during the wave keep secrets off disk, and the merged redact.js keeps both
// sides' rules: this branch's wider shapes, and main's "_" boundary and post-strip pass.
// Samples are made-up shapes built at run time. A failure prints only booleans, never a sample.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { hasSecret, redactSecrets } from '../src/transports/redact.js';
import { speakable } from '../src/inbox/item.js';
import { createStandingRules } from '../src/house/standing-rules.js';

const pad = 'A1b2C3d4E5f6G7h8I9j0K1l2';
const SAMPLES = {
  ghp: `ghp_${pad}`,
  gho: `gho_${pad}`,
  githubPat: `github_pat_${pad}_${pad}`,
  anthropic: `sk-ant-api03-${pad}`,
  openai: `sk-${pad}`,
  xai: `xai-${pad}`,
};

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-wave-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const onDisk = (dir) => fs.readdirSync(dir, { recursive: true })
  .map((name) => path.join(dir, String(name)))
  .filter((file) => fs.statSync(file).isFile())
  .map((file) => fs.readFileSync(file, 'utf8'))
  .join('\n');
const holds = (text) => Object.values(SAMPLES).filter((sample) => text.includes(sample)).length;

test('a token right after "_" is still a token, for main\'s shapes and this branch\'s wider ones', () => {
  for (const sample of Object.values(SAMPLES)) {
    const line = `path_${sample} and more`;
    assert.equal(hasSecret(line), true);
    assert.equal(redactSecrets(line).includes(sample), false);
  }
  assert.equal(hasSecret(`task-${pad}`), false, 'a word ending in sk- is not an sk- key');
});

test('a token the markdown strip damaged is still caught, for the wider shapes too', () => {
  for (const sample of Object.values(SAMPLES)) {
    const said = speakable(`see **${sample}** and _${sample}_ now`);
    assert.equal(said.includes(sample.replaceAll('_', '')), false);
    assert.equal(said.includes('redacted: possible secret'), true, 'the strip keeps the label words');
  }
});

test('a shelf steer line is stored redacted', async (t) => {
  const dataDir = tmp(t);
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const response = await fetch(`http://${HOST}:${server.address().port}/api/shelf`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Agent Room', pitch: 'A front door.', localUrl: 'http://127.0.0.1:4310/', steer: `use ${SAMPLES.anthropic} today` }),
  });
  assert.equal(response.status, 201);
  const body = await response.text();
  assert.equal(holds(body), 0, 'the reply carries no token');
  assert.equal(holds(onDisk(dataDir)), 0, 'no token on disk');
  assert.equal(body.includes('use [redacted: possible secret] today'), true);
});

test('a standing rule changed from a paper stores its winning line and idea redacted', (t) => {
  const dataDir = tmp(t);
  const rules = createStandingRules({ dataDir });
  const paper = { idea: `try ${SAMPLES.gho}`, winning: `keep ${SAMPLES.xai} out`, split: null, stopped: true, passes: 1 };
  const rule = rules.changeFromPaper('quiet-hours', paper);
  assert.equal(holds(JSON.stringify(rule)), 0, 'the rule read back carries no token');
  assert.equal(holds(onDisk(dataDir)), 0, 'no token on disk');
  assert.equal(JSON.stringify(rule).includes('keep [redacted: possible secret] out'), true);
});

// Review round 1 (293-v1).
const listen = async (t, dataDir) => {
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://${HOST}:${server.address().port}`;
};
const send = (base, method, route, body) => fetch(base + route, {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const modeOf = (file) => fs.statSync(file).mode & 0o777;

test('chats.json and house.json are owner-only (0600) after a write, and keep their fixed .tmp swap', async (t) => {
  const dataDir = tmp(t);
  const base = await listen(t, dataDir);
  const chat = await send(base, 'POST', '/api/chats', { agent: 'claude', project: { kind: 'new', name: 'Mode check' } });
  assert.equal(chat.status, 201);
  assert.equal(modeOf(path.join(dataDir, 'chats.json')), 0o600);
  assert.equal(fs.existsSync(path.join(dataDir, 'chats.json.tmp')), false);
  const open = await send(base, 'POST', '/api/house/open', {});
  assert.equal(open.ok, true, `house open answered ${open.status}`);
  assert.equal(modeOf(path.join(dataDir, 'house.json')), 0o600);
});

test('a notice line is stored and answered redacted', async (t) => {
  const dataDir = tmp(t);
  const base = await listen(t, dataDir);
  const res = await send(base, 'PUT', '/api/notice', { line: `deploy key ${SAMPLES.ghp} rotated` });
  assert.equal(res.status, 200);
  assert.equal(holds(await res.text()), 0, 'the reply carries no token');
  assert.equal(holds(onDisk(dataDir)), 0, 'no token on disk');
  assert.equal(fs.readFileSync(path.join(dataDir, 'notice.json'), 'utf8').includes('deploy key [redacted: possible secret] rotated'), true);
});

test('a coordinator task title is stored and answered redacted', async (t) => {
  const dataDir = tmp(t);
  const base = await listen(t, dataDir);
  const res = await send(base, 'POST', '/api/coordinator/tasks', { title: `wire ${SAMPLES.xai} in`, grade: 'A', effort: 'medium' });
  assert.equal(res.ok, true, `create answered ${res.status}`);
  const task = await res.json();
  assert.equal(task.title, 'wire [redacted: possible secret] in');
  assert.equal(holds(onDisk(dataDir)), 0, 'no token on disk');
});

test('KEY/TOKEN/SECRET assignments need an 8+ character value; a password is a secret at any length', () => {
  for (const harmless of ['SORT_KEY=name', 'PRIMARY_KEY=id', 'NEXT_TOKEN=abc']) {
    assert.equal(hasSecret(harmless), false, harmless);
    assert.equal(redactSecrets(harmless), harmless);
  }
  for (const shaped of ['OPENAI_API_KEY=abc123xyz', 'GITHUB_TOKEN=abc123xyz', 'CLIENT_SECRET=abc123xyz', 'DB_PASSWORD=hunter2']) {
    assert.equal(hasSecret(shaped), true);
  }
});
