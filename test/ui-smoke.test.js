import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_FAILURES, allowedFailure, bugFor, composerOutside, contrastRatio, formatFailure, parseArgs, parseColor,
  sampleContrast, seed, sidewaysScroll, summaryTable,
} from '../scripts/ui-smoke.mjs';

test('contrast math matches WCAG reference pairs', () => {
  assert.equal(contrastRatio([0, 0, 0], [255, 255, 255]).toFixed(1), '21.0');
  assert.equal(contrastRatio([255, 255, 255], [255, 255, 255]), 1);
  // #767676 on white is the classic 4.54:1 pass; #777 just fails.
  assert.ok(contrastRatio([0x76, 0x76, 0x76], [255, 255, 255]) >= 4.5);
  assert.ok(contrastRatio([0x77, 0x77, 0x77], [255, 255, 255]) < 4.5);
  // House rule: #c8c6d0 passes on the dark ground, #6f6e78 does not.
  assert.ok(contrastRatio([0xc8, 0xc6, 0xd0], [0x14, 0x14, 0x18]) >= 4.5);
  assert.ok(contrastRatio([0x6f, 0x6e, 0x78], [0x14, 0x14, 0x18]) < 4.5);
});

test('computed colours parse, including alpha and srgb', () => {
  assert.deepEqual(parseColor('rgb(1, 2, 3)'), [1, 2, 3, 1]);
  assert.deepEqual(parseColor('rgba(1, 2, 3, 0.5)'), [1, 2, 3, 0.5]);
  assert.deepEqual(parseColor('rgb(1 2 3 / 50%)'), [1, 2, 3, 0.5]);
  assert.deepEqual(parseColor('color(srgb 1 0 0 / 0.25)'), [255, 0, 0, 0.25]);
  assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0]);
  assert.equal(parseColor('oklch(0.5 0.1 200)'), null);
});

test('samples composite translucent layers and skip text over images', () => {
  const dark = 'rgb(20, 20, 24)';
  assert.ok(sampleContrast({ color: 'rgb(244, 241, 234)', layers: [['rgba(0, 0, 0, 0)', false], [dark, false]] }).ratio > 12);
  // Half-opacity text loses contrast.
  const full = sampleContrast({ color: 'rgb(200, 198, 208)', layers: [[dark, false]] }).ratio;
  const half = sampleContrast({ color: 'rgb(200, 198, 208)', opacity: 0.5, layers: [[dark, false]] }).ratio;
  assert.ok(half < full && half < 4.5);
  // A translucent white veil over black lifts the background.
  const veiled = sampleContrast({ color: 'rgb(255, 255, 255)', layers: [['rgba(255, 255, 255, 0.5)', false], ['rgb(0, 0, 0)', false]] }).ratio;
  assert.ok(veiled < 4.5 && veiled > 3.5);
  // No painted background: the canvas is white.
  assert.equal(sampleContrast({ color: 'rgb(255, 255, 255)', layers: [['rgba(0, 0, 0, 0)', false]] }).ratio, 1);
  assert.equal(sampleContrast({ color: 'rgb(0, 0, 0)', layers: [['rgba(0, 0, 0, 0)', true]] }).skipped, 'transparent over image');
  assert.match(sampleContrast({ color: 'oklch(0.5 0 0)', layers: [] }).skipped, /colour/);
  // An opaque layer below the text stops the walk before an image further out.
  assert.ok(sampleContrast({ color: 'rgb(0, 0, 0)', layers: [['rgb(255, 255, 255)', false], ['rgba(0, 0, 0, 0)', true]] }).ratio > 20);
});

test('sideways scroll and composer checks', () => {
  assert.equal(sidewaysScroll({ scrollWidth: 390, innerWidth: 390 }), false);
  assert.equal(sidewaysScroll({ scrollWidth: 391, innerWidth: 390 }), true);
  const vp = { width: 390, height: 844 };
  assert.equal(composerOutside(null, vp), false);
  assert.equal(composerOutside({ top: 700, left: 13, bottom: 844, right: 377 }, vp), false);
  assert.equal(composerOutside({ top: 789, left: 13, bottom: 878, right: 377 }, vp), true);
  assert.equal(composerOutside({ top: 10, left: -1, bottom: 100, right: 300 }, vp), true);
  assert.equal(composerOutside({ top: 10, left: 0, bottom: 100, right: 391 }, vp), true);
});

test('only the documented Board-less failures are allowed', () => {
  for (const rule of ALLOWED_FAILURES) assert.ok(rule.why.length > 10, 'each allowlist entry says why');
  assert.ok(allowedFailure({ url: 'http://127.0.0.1:5000/api/agents/claude/replay', status: 503 }));
  assert.equal(allowedFailure({ url: 'http://127.0.0.1:5000/api/agents/claude/replay', status: 500 }), null);
  assert.equal(allowedFailure({ url: 'http://127.0.0.1:5000/api/agents/claude/replay/x', status: 503 }), null);
  assert.equal(allowedFailure({ url: 'http://127.0.0.1:5000/api/chats', status: 503 }), null);
  assert.equal(allowedFailure({ url: 'not a url', status: 503 }), null);
});

test('failure lines are one line and name the bug', () => {
  const base = { viewport: '390x844', hour: 17.5, step: 'thread' };
  const line = formatFailure({ ...base, check: 'composer', detail: 'composer box [13,789 → 377,878] outside 390x844' });
  assert.equal(line, 'FAIL [390x844 17:30] thread · composer: composer box [13,789 → 377,878] outside 390x844 (bug 3: phone thread, C1-L3)');
  assert.match(formatFailure({ ...base, check: 'sideways-scroll', detail: 'x' }), /bug 2/);
  assert.match(formatFailure({ ...base, viewport: '1280x900', check: 'sideways-scroll', detail: 'x' }), /bug 1/);
  assert.match(formatFailure({ ...base, check: 'contrast', detail: 'x' }), /bug 10/);
  assert.equal(bugFor({ ...base, check: 'console-error' }), null);
  assert.doesNotMatch(formatFailure({ ...base, check: 'request', detail: 'GET /x -> 500' }), /\n|bug/);
});

test('summary table aligns columns', () => {
  const table = summaryTable([
    { viewport: '1280x900', hour: 9, step: 'entrance', failures: 0, checked: 3, skipped: 9, ms: 310 },
    { viewport: '390x844', hour: 22, step: 'profile', failures: 2, checked: 17, skipped: 10, ms: 371 },
  ]).split('\n');
  assert.equal(table.length, 4);
  assert.match(table[2], /^1280x900 {2}09:00 {2}entrance {2}ok /);
  assert.match(table[3], /2 fail/);
});

test('flags parse and reject unknown steps', () => {
  assert.deepEqual(parseArgs([]), { report: null, only: null, warn: false });
  assert.deepEqual(parseArgs(['--only', 'shelf', '--warn', '--report', 'r.json']), { report: 'r.json', only: 'shelf', warn: true });
  assert.throws(() => parseArgs(['--only', 'attic']), /unknown step/);
  assert.throws(() => parseArgs(['--report']), /needs a value/);
  assert.throws(() => parseArgs(['--fast']), /unknown flag/);
});

test('the fixture seeds 2 chats, 2 assigned inbox rows, 1 open card and 3 shelf rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-smoke-seed-'));
  try {
    seed(dir);
    const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.equal(read('chats.json').length, 2);
    assert.deepEqual(Object.values(read('inbox.json')).flat().map((r) => r.reason), ['assigned', 'assigned']);
    assert.deepEqual(Object.values(read('coordinator.json').cards).map((c) => [c.status, c.addressedTo, c.grantsGate]), [['open', 'warren', false]]);
    const shelf = read('shelf.json');
    assert.equal(shelf.length, 3);
    for (const row of shelf) assert.match(row.localUrl, /^http:\/\/127\.0\.0\.1:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
