import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { createInbox } from '../src/agents/inbox.js';
import { hasSecret, redactSecrets } from '../src/transports/redact.js';

process.env.ROOM_PACE_MS = '0';

const MARK = '[redacted: possible secret]';
const pad = 'A1b2C3d4E5f6G7h8I9j0K1l2';
const SAMPLES = {
  githubPat: `github_pat_${pad}_${pad}`,
  gho: `gho_${pad}`,
  ghs: `ghs_${pad}`,
  ghu: `ghu_${pad}`,
  ghr: `ghr_${pad}`,
  anthropic: `sk-ant-api03-${pad}`,
  xai: `xai-${pad}`,
  xapp: 'xapp-1-A0123456789-0123456789-abcdef',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  bearer: 'Authorization: Bearer abc123def456ghi789',
  basicAuth: 'https://warren:hunter2pass@example.com/repo.git',
  tokenEnv: 'GITHUB_TOKEN=abc123xyz',
  keyEnv: 'OPENAI_API_KEY=abc123xyz',
  secretEnv: 'CLIENT_SECRET=abc123xyz',
  password: 'DB_PASSWORD=hunter2',
};

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-redact-'));
const mode = (file) => fs.statSync(file).mode & 0o777;

for (const [name, sample] of Object.entries(SAMPLES)) {
  test(`redactSecrets hides ${name}`, () => {
    const out = redactSecrets(`before ${sample} after`);
    assert.equal(hasSecret(sample), true);
    assert.match(out, /^before .*\[redacted: possible secret\]/);
    assert.ok(out.endsWith('after'));
    for (const piece of ['hunter2', pad, 'abc123', 'IOSFODNN7', 'dozjgNryP4J3']) {
      if (sample.includes(piece)) assert.ok(!out.includes(piece), `${name} leaked ${piece}`);
    }
  });
}

test('ordinary room text is left alone', () => {
  for (const text of [
    'see https://github.com/trepp-labs/agent-room/pull/101',
    'ghp is a prefix; sk-short; xai-model; the KEY=value idea',
    'email warren@example.com about 10:30',
    'token budget is 2000; password reset flow',
    'eyJ alone is fine',
  ]) {
    assert.equal(redactSecrets(text), text, text);
    assert.equal(hasSecret(text), false, text);
  }
});

test('the agent inbox stores redacted text in a 0600 file', () => {
  const dir = tmp();
  const box = createInbox(dir);
  const item = box.enqueue('claude', { threadId: 't', text: `use ${SAMPLES.anthropic}`, key: 'k1' });
  assert.equal(item.text, `use ${MARK}`);
  const file = path.join(dir, 'inbox.json');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(pad));
  assert.equal(mode(file), 0o600);
});

test('chat messages and inbox rows on disk never hold the secret', async () => {
  const dir = tmp();
  const registry = loadRegistry({ dataDir: dir });
  const server = createServer({ dataDir: dir, registry });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const post = (url, body) => fetch(base + url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then((r) => r.json().then((data) => ({ status: r.status, data })));
  try {
    const created = await post('/api/agents', {
      id: 'scribe', name: 'Scribe', role: 'Writes the notes', grades: ['C'], defaultGrade: 'C', defaultEffort: 'low', presence: 'online',
    });
    assert.equal(created.status, 201);
    const chat = await post('/api/chats', { agent: 'scribe', project: { kind: 'new', name: 'notes' } });
    assert.equal(chat.status, 201);
    const talked = await post(`/api/chats/${chat.data.id}/messages`, { text: `deploy with ${SAMPLES.tokenEnv} and ${SAMPLES.githubPat}` });
    assert.equal(talked.status, 200);
    assert.equal(talked.data.messages[0].text, `deploy with ${MARK} and ${MARK}`);
    const inbox = await fetch(`${base}/api/agents/scribe/inbox`).then((r) => r.json());
    assert.equal(inbox.items[0].text, `deploy with ${MARK} and ${MARK}`);
  } finally {
    server.close();
  }
  const files = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(dir);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('abc123xyz') && !text.includes(pad), `${file} holds a secret`);
  }
  assert.equal(mode(path.join(dir, 'inbox.json')), 0o600);
  assert.equal(mode(path.join(dir, 'agents.overlay.json')), 0o600);
});
