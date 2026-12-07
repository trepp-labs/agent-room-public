// Real-browser regressions for the seat sheet: runs scripts/seat-shots.mjs in headless Chrome
// (launched with --use-mock-keychain and --password-store=basic, room on 127.0.0.1, both stopped
// by exact PID) and fails on any failed check. Set CHROME to a Chrome or headless_shell binary.
//
// What it guards, one check per fixed bug or checklist item: Esc from the composer closes the
// sheet and keeps the draft; a refused note keeps the draft; a send that may have landed says
// "Not sure it arrived"; a removed focused action hands focus to the heading; loading settles into
// Unknown within ~3 s; an unhandled route changes nothing (hash, sheet, entrance) and says so;
// Open thread, with a crossing taking the request, opens the real thread; Answer its ask opens a visible inbox,
// not a modal hidden behind the entrance; the face is a painted figure, not an empty plate; the
// open composer keeps the sheet clear of the figure row; every focus ring is painted whole and
// >= 3:1; control edges >= 3:1; text >= 4.5:1; the sheet adds no sideways scroll and stays inside
// the viewport at 1280x900, 1600x1000 and 390x844; no console errors.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('seat sheet in Chrome: keyboard, states, focus rings, contrast and console at three sizes', {
  skip: process.env.CHROME ? false : 'set CHROME to run the seat sheet browser checks',
  timeout: 1_200_000, // up to two runs of the shooter
}, async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-browser-'));
  const shoot = async () => {
    const child = spawn(process.execPath, ['scripts/seat-shots.mjs', '--out', out, '--hours', '14'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    return { code, log };
  };
  try {
    let { code, log } = await shoot();
    // headless_shell now and then stalls a DevTools call for its whole 60 s budget, or a fresh page
    // for its first 45 s (both seen with and without this lane's changes). Only those, before any
    // result is written, earn one more run; a real fault fails both. failed.jsonl is written the
    // moment any check fails, so a stall after a failure never retries.
    const stalled = code !== 0 && /timed out waiting for (Runtime\.|Input\.|Page\.|the seat lane from boot\.js)/.test(log)
      && !fs.existsSync(path.join(out, 'measure.json')) && !fs.existsSync(path.join(out, 'failed.jsonl'));
    if (stalled) {
      // The first run's own evidence is kept in the report, not replaced by the second run's.
      t.diagnostic(`stalled, retried once; first run ended: ${log.trim().split('\n').slice(-6).join(' | ').slice(-1500)}`);
      ({ code, log } = await shoot());
    }
    assert.equal(code, 0, log.slice(-4000));
    const measure = JSON.parse(fs.readFileSync(path.join(out, 'measure.json'), 'utf8'));
    const failed = measure.checks.filter((check) => !check.ok);
    assert.deepEqual(failed, []);
    for (const name of ['Esc in the composer closes the sheet', 'the draft is still there after Esc', 'loading settles into Unknown',
      'Open thread opens the thread', 'focus ring >= 3:1', 'action button edge >= 3:1', 'no console errors',
      'the portrait shows the figure, not an empty plate', 'Answer its ask opens the inbox, visible and in front',
      'the open composer keeps the sheet clear of the figure row',
      'without AbortSignal.any a background queue read ends on close', 'without AbortSignal.any a background queue read ends on a seat switch',
      'an unhandled route leaves the hash, the sheet and the entrance as they were',
      'route requests can be kept from every listener',
      'the "can\'t open" line is in view inside the sheet, and focus stays',
      'a "can\'t open" from an evidence link keeps the link focused and in view',
      'no listener saw a route request while they were kept', 'route requests reach listeners again after keeping']) {
      assert.equal(measure.checks.filter((check) => check.name.includes(name)).length, 3, `${name} at all three sizes`);
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
