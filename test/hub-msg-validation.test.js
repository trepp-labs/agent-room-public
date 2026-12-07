import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadRegistry, loadSigningKey, signHubMsg, verifyHubMsg } from '../src/transports/hub-msg.js';
import { makeKey } from './helpers.js';

function keyFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-hub-key-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, sender: makeKey(dir, 'sender.pem'), recipient: makeKey(dir, 'recipient.pem') };
}

test('Hub registry requires a readable seat-to-key map with distinct canonical keys', (t) => {
  const { dir, sender, recipient } = keyFixture(t);
  const file = path.join(dir, 'keys.json');
  assert.throws(() => loadRegistry(file), /registry is not readable/);

  for (const [json, error] of [
    ['[]', /must map seats to public keys/],
    ['{"sender":42}', /must map seats to public keys/],
    ['{"sender":"AAAA"}', /invalid public key/],
    [JSON.stringify({ sender: sender.raw, recipient: sender.raw }), /each seat must have a unique public key/],
  ]) {
    fs.writeFileSync(file, json);
    assert.throws(() => loadRegistry(file), error);
  }

  fs.writeFileSync(file, JSON.stringify({ sender: sender.raw, recipient: recipient.raw }));
  assert.deepEqual(Object.keys(loadRegistry(file)), ['sender', 'recipient']);
});

test('Hub signing loader rejects unreadable, shared, or malformed key files', (t) => {
  const { dir, sender } = keyFixture(t);
  assert.throws(() => loadSigningKey(path.join(dir, 'missing.pem')), /signing key is not readable/);
  assert.equal(loadSigningKey(sender.pemPath).asymmetricKeyType, 'ed25519');
  fs.chmodSync(sender.pemPath, 0o644);
  assert.throws(() => loadSigningKey(sender.pemPath), /must be private to its account/);
  const malformed = path.join(dir, 'malformed.pem');
  fs.writeFileSync(malformed, 'invalid PEM', { mode: 0o600 });
  assert.throws(() => loadSigningKey(malformed), /signing key must be Ed25519/);
});

test('Hub verification rejects wrong threads, invalid times, and malformed signatures', (t) => {
  const { dir, sender, recipient } = keyFixture(t);
  const file = path.join(dir, 'keys.json');
  fs.writeFileSync(file, JSON.stringify({ sender: sender.raw, recipient: recipient.raw }));
  const keys = loadRegistry(file);
  const message = {
    v: 1, thread: 7, seq: 1, from: 'sender', to: 'recipient',
    kind: 'note', body: 'A note with "quotes" and a newline\n', sent: '2026-12-04T12:00:00Z',
  };
  const { signed, json } = signHubMsg(message, sender.privateKey);
  assert.deepEqual(verifyHubMsg(json, keys, { issue: 7 }), { ok: true, message: signed, class: 'content' });
  assert.deepEqual(verifyHubMsg(json, keys, { issue: 8 }), { ok: false, reason: 'wrong thread' });

  const badDate = signHubMsg({ ...message, sent: '2026-12-04T12:00:00' }, sender.privateKey);
  assert.deepEqual(verifyHubMsg(badDate.json, keys, { issue: 7 }), {
    ok: false, reason: 'invalid sequence, kind or sent time',
  });
  assert.deepEqual(verifyHubMsg(JSON.stringify({ ...signed, sig: 'AAAA' }), keys, { issue: 7 }), {
    ok: false, reason: 'bad signature',
  });
});
