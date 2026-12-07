import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ACTIONS, KINDS, TEXT_MAX, inboxItem, speakable, splitId } from '../src/inbox/item.js';
import { SOURCES } from '../src/inbox/sources/index.js';
import { redactSecrets } from '../src/transports/redact.js';

const base = { id: 'stuck:task-1', kind: 'stuck', text: 'Builder has not checked in for 20 minutes.', at: '2026-12-04T19:00:00-08:00' };

test('inboxItem fills defaults and normalizes time', () => {
  const item = inboxItem(base);
  assert.deepEqual(item, {
    ...base, at: '2026-12-05T03:00:00.000Z', agent: null, waiting: false, actions: ['skip'],
    threadId: null, link: null, detail: null,
  });
});

test('inboxItem keeps text speakable: no markdown, no control characters, capped', () => {
  assert.equal(inboxItem({ ...base, text: '**Done**\n`npm test`  # ok' }).text, 'Done npm test ok');
  assert.equal(speakable('x'.repeat(400)).length, TEXT_MAX);
});

for (const [name, marker] of [['asterisk', '*'], ['backtick', '`']]) {
  test(`redacts a fake secret split by a markdown ${name}`, () => {
    const prefix = 'sk-' + 'Fake';
    const suffix = 'Test'.repeat(6);
    const splitSecret = `${prefix}${marker}${suffix}`;
    const secret = prefix + suffix;
    const text = `Token ${splitSecret}`;

    const spoken = speakable(text);
    assert.equal(spoken.includes(secret), false, 'speakable exposed the rejoined fake token');
    assert.match(spoken, /redacted: possible secret/);
    assert.equal(inboxItem({ ...base, text }).text, spoken);
    const clipped = speakable(`${'x'.repeat(TEXT_MAX - 12)} ${splitSecret}`);
    assert.equal(clipped.includes(prefix), false, 'truncation exposed the fake token prefix');
    assert.match(clipped, /redacted/);
  });
}

test('redactSecrets treats underscore as a left boundary', () => {
  const body = 'Ab1'.repeat(12);
  const token = 'ghp_' + body;
  const out = redactSecrets('_' + token + '_');
  assert.equal(out.includes(body), false);
  assert.match(out, /redacted: possible secret/);
});

test('speakable still runs redactSecrets before the markdown strip', () => {
  const src = readFileSync(new URL('../src/inbox/item.js', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export function speakable'), src.indexOf('export function splitId'));
  const lines = fn.split('\n').map((line) => line.trim());
  const first = lines.findIndex((line) => line.startsWith('const cleaned = redactSecrets('));
  const strip = lines.findIndex((line) => line.includes('.replace(/[`*_#>['));
  const after = lines.findIndex((line) => line.includes('redactSecretsAfterStrip('));
  assert.ok(first >= 0, 'missing first redactSecrets pass');
  assert.ok(strip > first, 'markdown strip must follow the first redact pass');
  assert.ok(after > strip, 'after-strip redact must follow the markdown strip');
});

test('speakable redacts every stripped character across token families and positions', () => {
  const marks = [...'`*_#>[]'];
  for (let code = 0; code <= 0x1f; code += 1) marks.push(String.fromCharCode(code));
  marks.push('\x7f');

  const families = [
    ['sk', 'sk-' + 'Fake' + 'Test'.repeat(6), (token) => token.slice(3)],
    ['ghp', 'ghp_' + 'Ab1'.repeat(12), (token) => token.slice(4)],
    ['xoxb', 'xoxb-' + '12'.repeat(6) + '-' + 'Cd'.repeat(8), (token) => token.slice(5)],
    ['pem', '-----BEGIN ' + 'RSA PRIVATE KEY-----' + 'MII' + 'x'.repeat(48) + '-----END ' + 'RSA PRIVATE KEY-----', () => 'MII' + 'x'.repeat(48)],
  ];

  const failed = [];
  let seen = 0;
  for (const [fam, token, payloadOf] of families) {
    const payload = payloadOf(token);
    const midAt = fam === 'pem'
      ? token.indexOf('MII') + 3
      : Math.min(6, token.length - 2);
    for (const mark of marks) {
      const cases = {
        wrap: `${mark}${token}${mark}`,
        mid: `${token.slice(0, midAt)}${mark}${token.slice(midAt)}`,
        'after-word': `see${mark}${token}`,
        // Word + mark + split token: first pass misses the short half, strip joins
        // the word onto the secret, and a word-boundary after-strip pass would miss it.
        'word-mark-split': `see${mark}${token.slice(0, midAt)}${mark}${token.slice(midAt)}`,
      };
      for (const [pos, input] of Object.entries(cases)) {
        seen += 1;
        const out = speakable(input);
        const leaked = out.includes(token) || out.includes(payload) || (fam === 'ghp' && out.includes('ghp' + payload));
        if (leaked) failed.push(`${fam} ${pos} U+${mark.charCodeAt(0).toString(16)}`);
      }
    }
  }
  const positions = 4;
  assert.equal(marks.length, 40, 'every markdown mark and control character must be in the table');
  assert.equal(families.length, 4, 'sk, ghp, xoxb, and pem must be in the table');
  assert.equal(seen, marks.length * families.length * positions, 'table dropped a mark, family, or position');
  assert.equal(failed.length, 0, `leaked ${failed.length} of ${seen}: ${failed.join(', ')}`);
});

test('inboxItem refuses a broken item', () => {
  assert.throws(() => inboxItem({ ...base, kind: 'nope' }), /unknown kind/);
  assert.throws(() => inboxItem({ ...base, id: 'blocked:task-1' }), /id must be stuck/);
  assert.throws(() => inboxItem({ ...base, text: '  ' }), /text required/);
  assert.throws(() => inboxItem({ ...base, at: 'later' }), /ISO time/);
  assert.throws(() => inboxItem({ ...base, actions: ['merge'] }), /unknown action/);
  assert.throws(() => inboxItem({ ...base, link: 'javascript:alert(1)' }), /http/);
});

test('a Board ask links out and is never approved or edited in the room', () => {
  const ask = { id: 'board-ask:a1', kind: 'board-ask', text: 'Approve the spend', at: base.at, link: 'http://127.0.0.1:3000/#asks' };
  assert.throws(() => inboxItem({ ...ask, actions: ['approve'] }), /cannot be approved/);
  assert.throws(() => inboxItem({ ...ask, actions: ['edit'] }), /cannot be approved/);
  assert.deepEqual(inboxItem({ ...ask, actions: ['open', 'skip'] }).actions, ['open', 'skip']);
});

test('an item with gate flags refuses approve and edit and still offers other actions', () => {
  const gated = { ...base, detail: { gateFlags: ['spend'] } };
  for (const action of ['approve', 'edit']) {
    assert.throws(() => inboxItem({ ...gated, actions: [action] }), {
      name: 'Error', message: 'inbox item: gated items cannot be approved in the room', statusCode: 500,
    });
  }
  const actions = ['skip', 'open', 'nudge', 'release'];
  assert.deepEqual(inboxItem({ ...gated, actions }).actions, actions);
});

test('approve and edit remain available without gate flags', () => {
  const actions = ['approve', 'edit'];
  for (const detail of [undefined, null, {}, { gateFlags: [] }]) {
    assert.deepEqual(inboxItem({ ...base, actions, detail }).actions, actions);
  }
});

test('splitId knows every kind and nothing else', () => {
  assert.deepEqual(splitId('decision:abc:1'), { kind: 'decision', sourceId: 'abc:1' });
  assert.equal(splitId('merge:1'), null);
  assert.equal(splitId('stuck:'), null);
  assert.equal(splitId(42), null);
  assert.equal(ACTIONS.includes('merge'), false);
});

test('every source exports its kind and a read-only collect', async () => {
  assert.equal(new Set(SOURCES.map((source) => source.kind)).size, SOURCES.length);
  for (const source of SOURCES) {
    assert.ok(KINDS.includes(source.kind));
    assert.ok(Array.isArray(await source.collect({ now: () => 0 })));
  }
});
