import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspace } from '../src/acp/workspace.js';
import { alive } from './helpers.js';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'acp-ws-'));
}

function setup(opts) {
  const root = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  return { root, outside, ws: createWorkspace(root, opts) };
}

const code = (rpcCode) => (err) => err.rpcCode === rpcCode;

test('write then read round trip, relative and absolute', async () => {
  const { root, ws } = setup();
  assert.equal(await ws.writeTextFile({ path: 'a/b/c.txt', content: 'héllo\n' }), null);
  assert.deepEqual(await ws.readTextFile({ path: path.join(root, 'a/b/c.txt') }), { content: 'héllo\n' });
  assert.deepEqual(await ws.readTextFile({ path: 'a/b/c.txt' }), { content: 'héllo\n' });
});

test('line and limit select lines (line is 1-based)', async () => {
  const { ws } = setup();
  await ws.writeTextFile({ path: 'f.txt', content: 'one\ntwo\nthree\nfour' });
  assert.equal((await ws.readTextFile({ path: 'f.txt', line: 2, limit: 2 })).content, 'two\nthree');
  assert.equal((await ws.readTextFile({ path: 'f.txt', line: 3 })).content, 'three\nfour');
  assert.equal((await ws.readTextFile({ path: 'f.txt', limit: 1 })).content, 'one');
  await assert.rejects(ws.readTextFile({ path: 'f.txt', line: 0 }), code(-32602));
});

test('read refuses missing and oversized files', async () => {
  const { ws } = setup({ maxReadBytes: 4 });
  await assert.rejects(ws.readTextFile({ path: 'nope.txt' }), code(-32002));
  await ws.writeTextFile({ path: 'big.txt', content: '12345' });
  await assert.rejects(ws.readTextFile({ path: 'big.txt' }), code(-32603));
});

test('../ escapes and absolute paths outside are rejected', async () => {
  const { root, outside, ws } = setup();
  const rel = path.relative(root, path.join(outside, 'secret.txt'));
  await assert.rejects(ws.readTextFile({ path: rel }), code(-32602));
  await assert.rejects(ws.readTextFile({ path: 'x/../../etc/passwd' }), code(-32602));
  await assert.rejects(ws.readTextFile({ path: path.join(outside, 'secret.txt') }), code(-32602));
  await assert.rejects(ws.writeTextFile({ path: path.join(outside, 'new.txt'), content: 'x' }), code(-32602));
  assert.throws(() => ws.resolve('/etc/passwd'), code(-32602));
  assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
});

test('a path under a regular file is invalid params, not an internal error', async () => {
  const { ws } = setup();
  await ws.writeTextFile({ path: 'notes.txt', content: 'x' });
  await assert.rejects(ws.readTextFile({ path: 'notes.txt/child' }), code(-32602));
  await assert.rejects(ws.writeTextFile({ path: 'notes.txt/child', content: 'y' }), code(-32602));
});

test('symlinks pointing outside are rejected (file, dir, dangling)', async () => {
  const { root, outside, ws } = setup();
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'file-link'));
  fs.symlinkSync(outside, path.join(root, 'dir-link'));
  fs.symlinkSync(path.join(outside, 'missing.txt'), path.join(root, 'dangling'));
  await assert.rejects(ws.readTextFile({ path: 'file-link' }), code(-32602));
  await assert.rejects(ws.readTextFile({ path: 'dir-link/secret.txt' }), code(-32602));
  await assert.rejects(ws.writeTextFile({ path: 'file-link', content: 'pwned' }), code(-32602));
  await assert.rejects(ws.writeTextFile({ path: 'dir-link/new.txt', content: 'x' }), code(-32602));
  await assert.rejects(ws.writeTextFile({ path: 'dir-link/deep/new.txt', content: 'x' }), code(-32602));
  await assert.rejects(ws.writeTextFile({ path: 'dangling', content: 'x' }), code(-32602));
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
  assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);
});

test('symlink inside the root is followed', async () => {
  const { root, ws } = setup();
  await ws.writeTextFile({ path: 'real.txt', content: 'ok' });
  fs.symlinkSync(path.join(root, 'real.txt'), path.join(root, 'inner-link'));
  assert.equal((await ws.readTextFile({ path: 'inner-link' })).content, 'ok');
});

test('terminal runs a command and reports output and exit code', async () => {
  const seen = [];
  const { root, ws } = setup({ onTerminal: (id, s) => seen.push({ id, ...s }) });
  const { terminalId } = ws.createTerminal({
    command: process.execPath,
    args: ['-e', 'console.log(process.env.GREETING, process.cwd()); console.error("err"); process.exit(3)'],
    env: [{ name: 'GREETING', value: 'hi' }],
  });
  assert.deepEqual(await ws.waitForTerminalExit({ terminalId }), { exitCode: 3, signal: null });
  const out = ws.terminalOutput({ terminalId });
  assert.match(out.output, new RegExp(`^hi ${fs.realpathSync.native(root)}\n`));
  assert.match(out.output, /err/);
  assert.equal(out.truncated, false);
  assert.deepEqual(out.exitStatus, { exitCode: 3, signal: null });
  assert.equal(seen.at(-1).id, terminalId);
  assert.deepEqual(seen.at(-1).exitStatus, { exitCode: 3, signal: null });
  assert.ok(seen.some((s) => s.exitStatus === null));
  assert.equal(ws.releaseTerminal({ terminalId }), null);
  assert.throws(() => ws.terminalOutput({ terminalId }), code(-32602));
});

test('output is capped from the front at a character boundary', async () => {
  const { ws } = setup();
  const { terminalId } = ws.createTerminal({
    command: process.execPath,
    args: ['-e', 'process.stdout.write("a".repeat(100) + "é".repeat(50) + "END")'],
    outputByteLimit: 10,
  });
  await ws.waitForTerminalExit({ terminalId });
  const { output, truncated } = ws.terminalOutput({ terminalId });
  assert.equal(truncated, true);
  assert.ok(Buffer.byteLength(output) <= 10);
  assert.ok(output.endsWith('END'));
  assert.ok(!output.includes('�'));
  assert.equal(output, 'ééééEND'.slice(-output.length));
});

test('kill ends a running terminal and wait_for_exit reports the signal', async () => {
  const { ws } = setup();
  const { terminalId } = ws.createTerminal({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
  assert.equal(ws.terminalOutput({ terminalId }).exitStatus, undefined);
  assert.equal(ws.killTerminal({ terminalId }), null);
  const status = await ws.waitForTerminalExit({ terminalId });
  assert.equal(status.exitCode, null);
  assert.equal(status.signal, 'SIGKILL');
  assert.deepEqual(ws.terminalOutput({ terminalId }).exitStatus, status);
});

test('terminal is killed after terminalTimeoutMs', async () => {
  const { ws } = setup({ terminalTimeoutMs: 200 });
  const { terminalId } = ws.createTerminal({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
  const status = await ws.waitForTerminalExit({ terminalId });
  assert.equal(status.signal, 'SIGKILL');
  assert.match(ws.terminalOutput({ terminalId }).output, /killed after 200 ms/);
});

test('missing binary exits with null code and the error in output', async () => {
  const { ws } = setup();
  const { terminalId } = ws.createTerminal({ command: 'definitely-not-a-real-binary-xyz' });
  assert.deepEqual(await ws.waitForTerminalExit({ terminalId }), { exitCode: null, signal: null });
  assert.match(ws.terminalOutput({ terminalId }).output, /ENOENT/);
});

test('cwd outside the root and unknown terminal ids are rejected', () => {
  const { outside, ws } = setup();
  assert.throws(() => ws.createTerminal({ command: process.execPath, cwd: outside }), code(-32602));
  assert.throws(() => ws.createTerminal({ command: process.execPath, cwd: '..' }), code(-32602));
  assert.throws(() => ws.createTerminal({ command: process.execPath, args: 'nope' }), code(-32602));
  for (const fn of ['terminalOutput', 'killTerminal', 'releaseTerminal']) {
    assert.throws(() => ws[fn]({ terminalId: 'term_nope' }), code(-32602));
  }
  return assert.rejects(ws.waitForTerminalExit({ terminalId: 'term_nope' }), code(-32602));
});

test('closeAll kills the child and its grandchildren', async () => {
  const { ws } = setup();
  const script = `
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(process.pid, g.pid);
    setInterval(() => {}, 1000);
  `;
  const { terminalId } = ws.createTerminal({ command: process.execPath, args: ['-e', script] });
  let pids = [];
  while (pids.length < 2) {
    await new Promise((r) => setTimeout(r, 20));
    pids = ws.terminalOutput({ terminalId }).output.trim().split(' ').filter(Boolean).map(Number);
  }
  const [child, grandchild] = pids;
  assert.ok(alive(child) && alive(grandchild));
  await ws.closeAll();
  assert.equal(ws.terminalOutput({ terminalId }).exitStatus.signal, 'SIGKILL');
  // SIGKILL is async for the orphaned grandchild; give the kernel a moment to deliver it.
  // The orphan belongs to PID 1, which may never reap it, so a zombie counts as dead (see alive).
  for (let i = 0; i < 50 && alive(grandchild); i++) await new Promise((r) => setTimeout(r, 20));
  assert.throws(() => process.kill(child, 0)); // our own child is reaped by us, so it is fully gone
  assert.equal(alive(grandchild), false);
});

const within = (promise, ms) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms).unref()),
]);

test('args reach the program verbatim, never through a shell', async () => {
  const { ws } = setup();
  const payload = '$(echo pwned);`id`';
  const { terminalId } = ws.createTerminal({ command: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1])', payload] });
  await ws.waitForTerminalExit({ terminalId });
  assert.equal(ws.terminalOutput({ terminalId }).output, payload);
});

test('an agent-requested outputByteLimit cannot exceed defaultOutputLimit', async () => {
  const { ws } = setup({ defaultOutputLimit: 100 });
  const { terminalId } = ws.createTerminal({
    command: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(1000))'],
    outputByteLimit: 1e15,
  });
  await ws.waitForTerminalExit({ terminalId });
  const { output, truncated } = ws.terminalOutput({ terminalId });
  assert.equal(truncated, true);
  assert.equal(output, 'x'.repeat(100));
});

test('a FIFO inside the root is refused without blocking the thread pool', async () => {
  const { root, ws } = setup();
  execFileSync('mkfifo', [path.join(root, 'p')]);
  const calls = [];
  for (let i = 0; i < 4; i++) calls.push(ws.readTextFile({ path: 'p' }), ws.writeTextFile({ path: 'p', content: 'x' }));
  for (const result of await within(Promise.allSettled(calls), 1000)) {
    assert.equal(result.status, 'rejected');
    assert.ok(result.reason.rpcCode, result.reason.message);
  }
  await within(fs.promises.stat(root), 1000);
});

test('write truncates an existing longer file', async () => {
  const { ws } = setup();
  await ws.writeTextFile({ path: 'f.txt', content: 'long old content' });
  await ws.writeTextFile({ path: 'f.txt', content: 'new' });
  assert.equal((await ws.readTextFile({ path: 'f.txt' })).content, 'new');
});

test('a grandchild that leaves the group and holds stdout does not stall exit', async () => {
  const { ws } = setup({ terminalTimeoutMs: 500 });
  const script = "const g = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); console.log(g.pid); g.unref(); process.exit(0)";
  const { terminalId } = ws.createTerminal({ command: process.execPath, args: ['-e', script] });
  try {
    assert.deepEqual(await within(ws.waitForTerminalExit({ terminalId }), 3000), { exitCode: 0, signal: null });
    await within(ws.closeAll(), 500);
  } finally {
    const gpid = parseInt(ws.terminalOutput({ terminalId }).output, 10);
    if (gpid) try { process.kill(gpid, 'SIGKILL'); } catch { /* already gone */ }
  }
});
