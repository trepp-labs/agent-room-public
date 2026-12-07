import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OS_NOTICE_ENV, appleScriptString, showOsNotice } from '../src/notice/os-notice.js';
import { createNotice } from '../src/notice/line.js';
import { NOTICE_LIMIT } from '../src/ui/local-notice.js';

const ON = { [OS_NOTICE_ENV]: '1' };

function recorder(error = null) {
  const calls = [];
  const run = (file, args, options, done) => {
    calls.push({ file, args, options });
    done(error);
  };
  return { calls, run };
}

test('off by default: no flag means nothing runs', async () => {
  const { calls, run } = recorder();
  assert.deepEqual(await showOsNotice('hello', { env: {}, platform: 'darwin', run }), { shown: false, reason: 'off' });
  assert.deepEqual(await showOsNotice('hello', { env: { [OS_NOTICE_ENV]: 'true' }, platform: 'darwin', run }), { shown: false, reason: 'off' });
  assert.equal(calls.length, 0);
});

test('on with the flag: one osascript call through execFile args, no shell', async () => {
  const { calls, run } = recorder();
  assert.deepEqual(await showOsNotice('The shelf can wait.', { env: ON, platform: 'darwin', run }), { shown: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'osascript');
  assert.deepEqual(calls[0].args, ['-e', 'display notification "The shelf can wait." with title "Agent Room"']);
  assert.equal(calls[0].options.shell, undefined);
  assert.doesNotMatch(calls[0].args[1], /sound/);
});

test('darwin only: elsewhere it is a no-op', async () => {
  const { calls, run } = recorder();
  for (const platform of ['linux', 'win32']) {
    assert.deepEqual(await showOsNotice('hello', { env: ON, platform, run }), { shown: false, reason: 'unsupported' });
  }
  assert.equal(calls.length, 0);
});

test('an empty line shows nothing', async () => {
  const { calls, run } = recorder();
  assert.deepEqual(await showOsNotice('', { env: ON, platform: 'darwin', run }), { shown: false, reason: 'empty' });
  assert.equal(calls.length, 0);
});

test('quotes, backslashes and newlines are escaped for AppleScript', () => {
  assert.equal(appleScriptString('say "hi"'), '"say \\"hi\\""');
  assert.equal(appleScriptString('a\\b'), '"a\\\\b"');
  assert.equal(appleScriptString('one\ntwo\rthree\0'), '"one two three "');
  assert.equal(appleScriptString('" & do shell script "rm" & "'), '"\\" & do shell script \\"rm\\" & \\""');
});

test('the text is capped at NOTICE_LIMIT', () => {
  const quoted = appleScriptString('x'.repeat(NOTICE_LIMIT + 50));
  assert.equal(quoted, `"${'x'.repeat(NOTICE_LIMIT)}"`);
});

test('a runner failure resolves, never throws', async () => {
  assert.deepEqual(await showOsNotice('hi', { env: ON, platform: 'darwin', run: recorder(new Error('no osascript')).run }), {
    shown: false,
    reason: 'no osascript',
  });
  const throwing = () => {
    throw new Error('spawn EACCES');
  };
  assert.deepEqual(await showOsNotice('hi', { env: ON, platform: 'darwin', run: throwing }), { shown: false, reason: 'spawn EACCES' });
});

async function put(notice, line) {
  const req = { method: 'PUT', socket: { localPort: 1 }, headers: { host: '127.0.0.1:1', 'content-type': 'application/json' } };
  const res = { writeHead(code) { this.code = code; }, end(body) { this.body = body; }, setHeader() {} };
  await notice.handle(req, res, new URL('http://127.0.0.1:1/api/notice'));
  return { code: res.code, data: JSON.parse(res.body) };
}

test('saving calls the injected runner, and a failing runner still keeps the line', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'os-notice-'));
  try {
    for (const run of [recorder(new Error('boom')).run, () => { throw new Error('boom'); }]) {
      const notice = createNotice({ dataDir, readJson: async () => ({ line: 'kept anyway' }), osNotice: { env: ON, platform: 'darwin', run } });
      assert.deepEqual(await put(notice, 'kept anyway'), { code: 200, data: { line: 'kept anyway' } });
      assert.equal(JSON.parse(fs.readFileSync(notice.file, 'utf8')).line, 'kept anyway');
    }
    const ok = recorder();
    const notice = createNotice({ dataDir, readJson: async () => ({ line: 'reach past' }), osNotice: { env: ON, platform: 'darwin', run: ok.run } });
    await put(notice, 'reach past');
    assert.equal(ok.calls.length, 1);
    assert.match(ok.calls[0].args[1], /"reach past"/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('no network module is imported', () => {
  for (const file of ['src/notice/os-notice.js', 'src/notice/line.js']) {
    const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const imports = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    for (const name of imports) {
      assert.doesNotMatch(name, /^(node:)?(http|https|http2|net|dgram|tls|dns)$/, `${file} imports ${name}`);
    }
    assert.doesNotMatch(text, /\bfetch\(|WebSocket|\bexec\(|shell:\s*true/);
  }
});
