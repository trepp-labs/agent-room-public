#!/usr/bin/env node
// A scripted ACP v1 agent for tests: newline-delimited JSON-RPC 2.0 on stdio, no network, no deps.
// The prompt text picks the script: "hang", "escape", "ask-only", "hold-terminal", "deep", "allow-only",
// "race", "die", "env", "split-key", "interleave", "cap-run", "big-terminal", "long-run-key", "thought-then-reply", "key-across-terminal",
// "long-line", "fork-sleeper", else the default turn.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

// Built at runtime so no secret-shaped literal sits in the repo.
const TOKEN = 'ghp_' + '0123456789abcdefghijklmnopqrstuvwxyz';
const OPTIONS = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
];

const pending = new Map();
const sessions = new Map();
let nextId = 1;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  send({ id, method, params });
});
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const say = (sessionId, text, _meta) => update(sessionId, {
  sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...(_meta ? { _meta } : {}),
});
const codeOf = (promise) => promise.then(() => 'ok', (err) => err.code);
const untilCancel = (s) => new Promise((resolve) => {
  s.onCancel = resolve;
  if (s.cancelled) resolve();
});

async function defaultTurn(sessionId, s) {
  const file = path.join(s.cwd, 'notes.txt');
  say(sessionId, 'Planning ');
  update(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'Edit notes.txt', priority: 'high', status: 'in_progress' }] });
  say(sessionId, 'the change. ');
  say(sessionId, `Found ${TOKEN} in the logs. `);
  await request('fs/write_text_file', { sessionId, path: file, content: 'hello from the room' });

  const diff = { type: 'diff', path: file, oldText: 'hello from the room', newText: 'hello from Agent Room' };
  const toolCall = {
    toolCallId: 'edit-1', title: 'Edit notes.txt', kind: 'edit', status: 'pending',
    content: [diff], locations: [{ path: file }], rawInput: { path: file },
  };
  update(sessionId, { sessionUpdate: 'tool_call', ...toolCall });
  const { outcome } = await request('session/request_permission', { sessionId, toolCall, options: OPTIONS });
  const allowed = outcome.outcome === 'selected' && outcome.optionId.startsWith('allow');
  if (allowed) await request('fs/write_text_file', { sessionId, path: file, content: diff.newText });
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: allowed ? 'completed' : 'failed' });
  if (s.cancelled) return;

  const { terminalId } = await request('terminal/create', {
    sessionId, command: process.execPath, args: ['-e', 'console.log("hi from terminal")'],
  });
  update(sessionId, {
    sessionUpdate: 'tool_call', toolCallId: 'term-1', title: 'Run node', kind: 'execute', status: 'in_progress',
    content: [{ type: 'terminal', terminalId }],
  });
  await request('terminal/wait_for_exit', { sessionId, terminalId });
  await request('terminal/output', { sessionId, terminalId });
  await request('terminal/release', { sessionId, terminalId });
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'term-1', status: 'completed' });

  const child = { claudeCode: { parentToolUseId: 'task-1' } };
  update(sessionId, {
    sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'Task', kind: 'think', status: 'in_progress',
    _meta: { claudeCode: { toolName: 'Task' } },
  });
  say(sessionId, 'sub-agent looking around', child);
  update(sessionId, {
    sessionUpdate: 'tool_call', toolCallId: 'task-1-read', title: 'Read notes.txt', kind: 'read', status: 'completed', _meta: child,
  });
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'task-1', status: 'completed' });
  say(sessionId, 'All done.');
}

async function escapeTurn(sessionId, s) {
  const tries = [
    ['read /etc/hosts', request('fs/read_text_file', { sessionId, path: '/etc/hosts' })],
    ['read ../outside.txt', request('fs/read_text_file', { sessionId, path: `${s.cwd}/../outside.txt` })],
    ['write /tmp', request('fs/write_text_file', { sessionId, path: `/tmp/acp-escape-${process.pid}.txt`, content: 'escaped' })],
  ];
  for (const [label, attempt] of tries) {
    const code = await codeOf(attempt);
    say(sessionId, `${label} ${code === 'ok' ? 'allowed' : `denied:${code}`}\n`);
  }
}

async function askOnlyTurn(sessionId) {
  const toolCall = { toolCallId: 'ask-1', title: 'Run a check', kind: 'execute', status: 'pending' };
  const { outcome } = await request('session/request_permission', { sessionId, toolCall, options: OPTIONS });
  say(sessionId, `outcome:${outcome.outcome}${outcome.optionId ? `:${outcome.optionId}` : ''}`);
}

async function holdTerminalTurn(sessionId, s) {
  // The terminal writes its own pid so a test can check that closing the session kills it.
  await request('terminal/create', {
    sessionId, command: process.execPath,
    args: ['-e', 'require("fs").writeFileSync("term.pid", String(process.pid)); setInterval(() => {}, 1000)'],
  });
  say(sessionId, 'holding a terminal');
  await untilCancel(s);
}

// Hostile shapes: JSON nested past any sane depth, and key formats the shared redact pattern misses.
function deepTurn(sessionId) {
  const n = 6000;
  process.stdout.write(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sessionId}","update":`
    + `{"sessionUpdate":"tool_call","toolCallId":"deep-1","rawInput":${'{"a":'.repeat(n)}1${'}'.repeat(n)}}}}\n`);
  say(sessionId, `keys sk-ant-api03-${'x'.repeat(30)} github_pat_${'Y'.repeat(30)} still here`);
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'keyname-1', title: 'Key as a property name', rawInput: { [TOKEN]: 'v' } });
}

// Key-like runs longer than 200 characters, each in one chunk.
function longRunKeyTurn(sessionId) {
  say(sessionId, `a sk-${'a'.repeat(205)}`);
  say(sessionId, ` and ${TOKEN}-${'b'.repeat(180)}`);
  say(sessionId, ' done.');
}

// Sub-agent B streams a key in two pieces; sub-agent A's tool call and a permission request A makes land in between.
async function interleaveTurn(sessionId) {
  const B = { claudeCode: { parentToolUseId: 'task-B' } };
  const A = { claudeCode: { parentToolUseId: 'task-A' } };
  say(sessionId, `B says ${TOKEN.slice(0, 14)}`, B);
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'a-1', title: 'A reads', kind: 'read', status: 'pending', _meta: A });
  const toolCall = { toolCallId: 'a-2', title: 'A asks', kind: 'execute', status: 'pending', _meta: A };
  await request('session/request_permission', { sessionId, toolCall, options: OPTIONS });
  say(sessionId, `${TOKEN.slice(14)} done.`, B);
}

// A key-like run past the 16 000-char hold cap, with a key starting near its end and finished in the next chunk.
function capRunTurn(sessionId) {
  say(sessionId, `x ${'a'.repeat(16_100)}-${TOKEN.slice(0, 14)}`);
  say(sessionId, `${TOKEN.slice(14)} done.`);
}

// A thought whose last word is held, then the reply straight after it.
function thoughtThenReplyTurn(sessionId) {
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Check notes.txt' } });
  say(sessionId, 'Done.');
}

// A key split around a terminal that exits in between.
async function keyAcrossTerminalTurn(sessionId) {
  say(sessionId, `key ${TOKEN.slice(0, 10)}`);
  const { terminalId } = await request('terminal/create', { sessionId, command: process.execPath, args: ['-e', 'console.log("hi")'] });
  await request('terminal/wait_for_exit', { sessionId, terminalId });
  say(sessionId, `${TOKEN.slice(10)} done.`);
}

// Terminal output just over the 64 KB tail, with a key straddling where the tail is cut.
async function bigTerminalTurn(sessionId) {
  // 101 + 40 + 1 + 65_515 = 65_657 chars, so the 65_536-char tail starts 20 chars into the key.
  const text = `${'y'.repeat(100)} ${TOKEN} ${'x'.repeat(65_515)}`;
  const { terminalId } = await request('terminal/create', {
    sessionId, command: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1])', text],
  });
  await request('terminal/wait_for_exit', { sessionId, terminalId });
  say(sessionId, 'printed.');
}

async function allowOnlyTurn(sessionId) {
  const toolCall = { toolCallId: 'allow-1', title: 'Only allow offered', kind: 'execute', status: 'pending' };
  const { outcome } = await request('session/request_permission', { sessionId, toolCall, options: [OPTIONS[0]] });
  say(sessionId, `outcome:${outcome.outcome}${outcome.optionId ? `:${outcome.optionId}` : ''}`);
}

// The permission request crosses the client's cancel on the wire.
async function raceTurn(sessionId, s) {
  say(sessionId, 'waiting for cancel');
  await untilCancel(s);
  const toolCall = { toolCallId: 'race-1', title: 'Late request', kind: 'execute', status: 'pending' };
  const { outcome } = await request('session/request_permission', { sessionId, toolCall, options: OPTIONS });
  say(sessionId, `outcome:${outcome.outcome}`);
}

// A key and a private key block, each streamed across several chunks.
function splitKeyTurn(sessionId) {
  const [begin, end] = ['BEGIN', 'END'].map((word) => `-----${word} PRIVATE ${'KEY'}-----`); // no key-shaped literal in the repo
  const pem = [`${begin}\nMIIEv`, 'QIBADANBgkqhkiG9w0BAQEFAA', `SCBKcwggSjAgEAAoIBAQ\n${end.slice(0, 9)}`, end.slice(9)];
  for (const piece of ['key ', TOKEN.slice(0, 10), TOKEN.slice(10, 25), TOKEN.slice(25), ' then ', ...pem, ' done.']) {
    say(sessionId, piece);
  }
}

// One long session/update line written in small pieces, then a normal chunk.
async function longLineTurn(sessionId) {
  const line = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'tool_call', toolCallId: 'long-1', title: 'Long', kind: 'read', status: 'completed', rawInput: { blob: 'z'.repeat(4_000_000) },
  } } });
  for (let at = 0; at < line.length; at += 65_536) {
    if (!process.stdout.write(line.slice(at, at + 65_536))) await new Promise((r) => process.stdout.once('drain', r));
  }
  process.stdout.write('\n');
  say(sessionId, 'after the long line.');
}

// Forks a helper in the agent's own process group that ignores SIGTERM, as some tool runners do.
function forkSleeperTurn(sessionId, s) {
  spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('fs').writeFileSync('sleeper.pid', String(process.pid)); setInterval(() => {}, 1000)"], { cwd: s.cwd, stdio: 'ignore' });
  say(sessionId, 'forked a sleeper.');
}

function dieTurn(sessionId) {
  const toolCall = { toolCallId: 'die-1', title: 'Ask, then crash', kind: 'execute', status: 'pending' };
  request('session/request_permission', { sessionId, toolCall, options: OPTIONS });
  setTimeout(() => process.exit(3), 100);
  return new Promise(() => {});
}

async function handle({ method, params = {} }) {
  if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  if (method === 'session/new') {
    const sessionId = `fake-${sessions.size + 1}`;
    sessions.set(sessionId, { cwd: params.cwd, cancelled: false, onCancel: null });
    fs.writeFileSync(path.join(params.cwd, 'agent.pid'), String(process.pid));
    return { sessionId };
  }
  if (method === 'session/prompt') {
    const { sessionId } = params;
    const s = sessions.get(sessionId);
    if (!s) throw Object.assign(new Error('unknown session'), { code: -32602 });
    s.cancelled = false;
    const text = (params.prompt ?? []).map((block) => block.text ?? '').join('');
    if (text.includes('hang')) {
      say(sessionId, 'waiting for cancel');
      await untilCancel(s);
    } else if (text.includes('escape')) await escapeTurn(sessionId, s);
    else if (text.includes('ask-only')) await askOnlyTurn(sessionId);
    else if (text.includes('hold-terminal')) await holdTerminalTurn(sessionId, s);
    else if (text.includes('deep')) deepTurn(sessionId);
    else if (text.includes('split-key')) splitKeyTurn(sessionId);
    else if (text.includes('interleave')) await interleaveTurn(sessionId);
    else if (text.includes('cap-run')) capRunTurn(sessionId);
    else if (text.includes('big-terminal')) await bigTerminalTurn(sessionId);
    else if (text.includes('long-run-key')) longRunKeyTurn(sessionId);
    else if (text.includes('thought-then-reply')) thoughtThenReplyTurn(sessionId);
    else if (text.includes('key-across-terminal')) await keyAcrossTerminalTurn(sessionId);
    else if (text.includes('long-line')) await longLineTurn(sessionId);
    else if (text.includes('fork-sleeper')) forkSleeperTurn(sessionId, s);
    else if (text.includes('allow-only')) await allowOnlyTurn(sessionId);
    else if (text.includes('race')) await raceTurn(sessionId, s);
    else if (text.includes('die')) await dieTurn(sessionId);
    else if (text.includes('env')) {
      say(sessionId, ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CURSOR_API_KEY'].map((k) => `${k}:${process.env[k] ? 'set' : 'unset'}`).join(' '));
    }
    else await defaultTurn(sessionId, s);
    return { stopReason: s.cancelled ? 'cancelled' : 'end_turn' };
  }
  throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method && message.id !== undefined) {
    handle(message).then(
      (result) => send({ id: message.id, result }),
      (err) => send({ id: message.id, error: { code: err.code ?? -32603, message: err.message } }),
    );
  } else if (message.method === 'session/cancel') {
    const s = sessions.get(message.params?.sessionId);
    if (s) {
      s.cancelled = true;
      s.onCancel?.();
    }
  } else if (pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else resolve(message.result);
  }
});
rl.on('close', () => process.exit(0));
