#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const args = process.argv.slice(2);
const cwd = process.cwd();
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(process.env.HOME, 'calls.jsonl'), JSON.stringify({
  args, cwd, prompt, mode: fs.statSync(cwd).mode & 0o777, env: Object.keys(process.env).sort(),
}) + '\n');

const firstRun = path.join(process.env.HOME, 'first-run');
if (prompt.endsWith('restart') && !fs.existsSync(firstRun)) {
  fs.writeFileSync(firstRun, '');
  setInterval(() => {}, 1000);
} else if (prompt.endsWith('denied signal')) {
  setTimeout(() => {}, 700);
} else if (prompt.endsWith('timeout')) {
  process.on('SIGTERM', () => {});
  const child = spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => {});
    setTimeout(() => require('node:fs').writeFileSync('escaped', 'alive'), 1000);
    setInterval(() => {}, 1000);
  `], { cwd: process.env.HOME, stdio: 'ignore' });
  fs.writeFileSync(path.join(process.env.HOME, 'pid'), String(process.pid));
  child.unref();
  setInterval(() => {}, 1000);
} else if (/ (slow|hang)$/.test(prompt)) {
  // Lane F1: spans.jsonl records when each turn ran, so tests can measure overlap.
  const name = prompt.slice(prompt.lastIndexOf('\n') + 1);
  const start = Date.now();
  const span = (extra) => fs.appendFileSync(path.join(process.env.HOME, 'spans.jsonl'),
    JSON.stringify({ name, pid: process.pid, start, ...extra }) + '\n');
  const starts = path.join(process.env.HOME, 'starts.log');
  fs.appendFileSync(starts, name + '\n');
  if (prompt.endsWith('hang')) {
    span({});
    setInterval(() => {}, 1000);
  } else {
    // Barrier, not a fixed sleep: hold until a second turn has started (or 3 s), so overlap never depends on runner speed.
    // A test that expects no second turn while this one runs may shorten the wait with a barrier-ms file in HOME.
    const barrierFile = path.join(process.env.HOME, 'barrier-ms');
    const barrierMs = fs.existsSync(barrierFile) ? Number(fs.readFileSync(barrierFile, 'utf8')) : 3000;
    const timer = setInterval(() => {
      if (fs.readFileSync(starts, 'utf8').trim().split('\n').length < 2 && Date.now() - start < barrierMs) return;
      clearInterval(timer);
      setTimeout(() => {
        span({ end: Date.now() });
        fs.writeFileSync(args[args.indexOf('-o') + 1], `Dot answer: ${name}`);
      }, 100);
    }, 20);
  }
} else if (prompt.endsWith('exit')) {
  process.stderr.write('private stderr');
  process.exitCode = 7;
} else {
  if (prompt.endsWith('long')) {
    process.stdout.write('s'.repeat(512 * 1024));
    process.stderr.write('e'.repeat(512 * 1024));
  }
  const answer = prompt.endsWith('empty') ? '' : prompt.endsWith('long') ? 'é'.repeat(20000) : 'Dot answer';
  fs.writeFileSync(args[args.indexOf('-o') + 1], answer);
}
