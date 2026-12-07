import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadCatalog, which } from '../src/acp/agents.js';
import { agentId, requiredText } from '../src/coordinator/errors.js';
import { readJson } from '../src/durable.js';

test('a missing durable file uses the fallback while corrupt data stays on disk', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-durable-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.json');
  const fallback = { entries: [] };
  assert.equal(readJson(file, fallback), fallback);

  const corrupt = '{"entries":';
  fs.writeFileSync(file, corrupt);
  assert.throws(() => readJson(file, fallback), { message: 'store is unreadable' });
  assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
});

test('ACP catalog validation reports a malformed root, id, or command list', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-acp-catalog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agents.yaml');

  for (const [yaml, error] of [
    ['agents: []', /expected a list of agents/],
    ['- id: Bad\n  command: [runner]', /agent Bad needs an id and a command list/],
    ['- id: demo\n  command: runner', /agent demo needs an id and a command list/],
  ]) {
    fs.writeFileSync(file, yaml);
    assert.throws(() => loadCatalog({ file, env: {} }), error);
  }

  fs.writeFileSync(file, '- id: demo\n  command:\n    - runner\n  auth: reuse-login\n  mode: ask\n');
  fs.mkdirSync(path.join(dir, 'runner'));
  assert.equal(which('runner', { PATH: dir }), null, 'a directory is not executable as a command');
  assert.equal(loadCatalog({ file, env: { PATH: dir } })[0].installed, false);
  fs.rmdirSync(path.join(dir, 'runner'));
  fs.writeFileSync(path.join(dir, 'runner'), '', { mode: 0o700 });
  assert.deepEqual(loadCatalog({ file, env: { PATH: dir } }), [{
    id: 'demo', name: 'demo', command: ['runner'], install: '', note: '',
    auth: 'reuse-login', mode: 'ask', installed: true,
  }]);
});

test('coordinator validation enforces id and required text limits', () => {
  assert.equal(agentId('a'.repeat(64)), 'a'.repeat(64));
  assert.throws(() => agentId('a'.repeat(65), 'seat'), { status: 400, message: 'seat required' });
  assert.throws(() => agentId(null), { status: 400, message: 'agent required' });
  assert.equal(requiredText('  done  ', 'summary', 4), 'done');
  assert.throws(() => requiredText('  ', 'summary', 4), { status: 400, message: 'summary required' });
  assert.throws(() => requiredText('  later  ', 'summary', 4), { status: 400, message: 'summary is too long' });
});
