#!/usr/bin/env node
// Fake `codex exec --json` for test/dot-stream.test.js. The prompt's last word picks the behaviour.
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1];
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
const later = (ms, fn) => setTimeout(fn, ms);
const prompt = fs.readFileSync(0, 'utf8');
const word = prompt.trim().split(/\s/).pop();
fs.appendFileSync(path.join(process.env.HOME, 'json-calls.jsonl'), JSON.stringify({ args, word, pid: process.pid }) + '\n');
const finish = (text) => {
  emit({ type: 'item.completed', item: { id: 'item_9', type: 'agent_message', text } });
  fs.writeFileSync(out, text);
  emit({ type: 'turn.completed', usage: {} });
};

if (word === 'nojson') {
  if (args.includes('--json')) {
    process.stderr.write("error: unexpected argument '--json' found\n");
    process.exitCode = 2;
  } else {
    fs.writeFileSync(out, 'plain answer');
  }
} else if (word === 'stream') {
  emit({ type: 'thread.started', thread_id: 't' });
  emit({ id: '1', msg: { type: 'agent_message_delta', delta: 'Hello' } });
  emit({ id: '1', msg: { type: 'agent_message_delta', delta: ' there,' } });
  emit({ id: '1', msg: { type: 'agent_message_delta', delta: ' friend. ' } });
  later(400, () => finish('Hello there, friend. Done.'));
} else if (word === 'secret') {
  process.stdout.write('not json at all\n');
  emit({ type: 'item.updated', item: { id: 'a', type: 'agent_message', text: 'key ghp_' + 'x'.repeat(10) } });
  emit({ type: 'item.updated', item: { id: 'a', type: 'agent_message', text: 'key ghp_' + 'x'.repeat(30) } });
  later(300, () => {
    emit({ type: 'item.updated', item: { id: 'a', type: 'agent_message', text: 'key ghp_' + 'x'.repeat(30) + ' and more ' } });
    later(300, () => finish('key ghp_' + 'x'.repeat(30) + ' and more text'));
  });
} else if (word === 'multi') {
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Checking the room.' } });
  later(300, () => finish('Final answer.'));
} else if (word === 'linger') {
  finish('Quick answer.');
  fs.writeFileSync(path.join(process.env.HOME, 'linger-pid'), String(process.pid));
  setInterval(() => {}, 1000);
} else {
  finish('Dot answer');
}
