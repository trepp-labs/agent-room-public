import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { decodePng, encodePng, comparePng, compareNight, archiveOld, pacificDate } from '../scripts/nightly-diff.mjs';

const image = (width, height, paint) => {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(paint(i % width, Math.floor(i / width)), i * 4);
  return { width, height, data };
};
const sky = (x, y) => [20 + x * 3, 40 + y * 5, 90, 255];
const solid = (rgb) => image(8, 8, () => [...rgb, 255]);
const red = solid([255, 0, 0]), blue = solid([0, 0, 255]), green = solid([0, 255, 0]);
const made = [];
const tmpState = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-nightly-')); made.push(dir); return dir; };
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
// A complete capture folder, as a finished run leaves it.
const put = (state, capture, screen, img, pass = 'shots') => {
  fs.mkdirSync(path.join(state, capture, pass), { recursive: true });
  fs.writeFileSync(path.join(state, capture, pass, `${screen}.png`), encodePng(img));
  fs.writeFileSync(path.join(state, capture, 'complete.json'), '{}\n');
};
const stubQueue = (dir, fail = false) => {
  const calls = path.join(dir, 'calls.log'), queue = path.join(dir, fail ? 'queue-down.mjs' : 'queue-stub.mjs');
  fs.writeFileSync(queue, fail ? "console.error('database is locked'); process.exit(1);\n"
    : `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n'); console.log('queued');\n`);
  return { queue, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
};
// The real CLI on an imported capture (--shots): screen `s` (or each screen of an object), both passes the same image.
const night = (state, queue, date, img, ...flags) => {
  const shots = fs.mkdtempSync(path.join(state, 'import-')), screens = img.data ? { s: img } : img;
  for (const pass of ['shots', 'shots-check']) {
    fs.mkdirSync(path.join(shots, pass));
    for (const [screen, pic] of Object.entries(screens)) fs.writeFileSync(path.join(shots, pass, `${screen}.png`), Buffer.isBuffer(pic) ? pic : encodePng(pic));
  }
  return spawnSync(process.execPath, ['scripts/nightly-diff.mjs', '--state', state, '--queue', queue, '--date', date, '--shots', shots, ...flags], { encoding: 'utf8' });
};
const report = (state, slug, file) => path.join(state, 'reports', slug, file);
const missing = '/nonexistent/queue.mjs';

test('comparePng ignores anti-aliasing noise and flags a real change', () => {
  const a = image(40, 40, sky);
  const noisy = image(40, 40, (x, y) => sky(x, y).map((v, c) => (c < 3 ? v + ((x + y) % 2 ? 9 : -9) : v)));
  assert.equal(comparePng(a, noisy).changed, false);
  const boxed = image(40, 40, (x, y) => (x > 10 && x < 20 && y > 10 && y < 20 ? [255, 255, 255, 255] : sky(x, y)));
  const cmp = comparePng(a, boxed);
  assert.deepEqual([cmp.changed, cmp.pixels], [true, 81]);
  const taller = comparePng(a, image(40, 41, sky));
  assert.deepEqual([taller.changed, taller.diff.width, taller.diff.height, taller.pixels], [true, 40, 41, 40]);
  assert.deepEqual(decodePng(encodePng(cmp.diff)), cmp.diff);
});

test('two seeded pairs: one job for the changed pair, none for the identical one, and a retry files nothing', () => {
  const state = tmpState(), { queue, calls } = stubQueue(state), opts = { state, capture: '2026-12-07', queue, log: () => {} };
  put(state, '2026-12-06', 'thread-night-desktop', image(30, 20, sky)); put(state, '2026-12-06', 'tableau-night-375', image(30, 20, sky));
  put(state, '2026-12-07', 'thread-night-desktop', image(30, 20, sky));
  put(state, '2026-12-07', 'tableau-night-375', image(30, 20, (x, y) => (y < 10 ? [0, 0, 0, 255] : sky(x, y))));
  const first = compareNight(opts);
  assert.deepEqual([first.same, first.filed], [['thread-night-desktop'], ['tableau-night-375']]);
  const slug = 'diff-2026-12-07-tableau-night-375';
  assert.deepEqual(calls().map((a) => a.slice(0, 7)), [['enqueue', '--kind', 'regression', '--repo', 'trepp-labs/agent-room', '--slug', slug]]);
  assert.ok(calls()[0].includes('agent-room-f3'));
  for (const f of ['before.png', 'after.png', 'diff.png', 'report.md']) assert.ok(fs.existsSync(report(state, slug, f)), f);
  assert.deepEqual(compareNight(opts).filed, []);
  assert.equal(calls().length, 1);
});

test('an unstable capture is flaky, never filed and never a baseline, so A/A, A/B, B/B still files', () => {
  const state = tmpState(), { queue, calls } = stubQueue(state), log = () => {};
  put(state, '2026-12-06', 's', red); put(state, '2026-12-06', 's', red, 'shots-check');
  put(state, '2026-12-07', 's', red); put(state, '2026-12-07', 's', blue, 'shots-check');
  assert.deepEqual(compareNight({ state, capture: '2026-12-07', queue, log }).flaky, ['s']);
  put(state, '2026-12-08', 's', blue); put(state, '2026-12-08', 's', blue, 'shots-check');
  assert.deepEqual(compareNight({ state, capture: '2026-12-08', queue, log }).filed, ['s']);
  assert.equal(calls()[0][6], 'diff-2026-12-08-s');
});

test('an incomplete capture is never a baseline', () => {
  const state = tmpState(), { queue } = stubQueue(state), log = () => {};
  put(state, '2026-12-06', 'd', red); put(state, '2026-12-06', 'm', red);
  put(state, '2026-12-07', 'd', red); fs.rmSync(path.join(state, '2026-12-07', 'complete.json'));
  put(state, '2026-12-08', 'd', red); put(state, '2026-12-08', 'm', blue);
  const result = compareNight({ state, capture: '2026-12-08', queue, log });
  assert.deepEqual([result.same, result.filed, result.added], [['d'], ['m'], []]);
});

test('without a queue.mjs that can enqueue, a report waits (no outcome, so replay retries it) and keeps the would-be command', () => {
  const old = path.join(tmpState(), 'old-queue.mjs');
  fs.writeFileSync(old, "throw new Error('usage: queue.mjs claim WORKER | done ID TOKEN | fail ID TOKEN | list');\n");
  for (const queue of [missing, old]) {
    const state = tmpState();
    put(state, '2026-12-06', 'brief-morning-desktop', image(8, 8, sky)); put(state, '2026-12-07', 'brief-morning-desktop', red);
    const result = compareNight({ state, capture: '2026-12-07', queue, log: () => {} });
    assert.deepEqual([result.changed, result.filed, result.waiting], [['brief-morning-desktop'], [], ['brief-morning-desktop']]);
    const slug = 'diff-2026-12-07-brief-morning-desktop';
    assert.ok(!fs.existsSync(report(state, slug, 'outcome.json')));
    assert.match(fs.readFileSync(report(state, slug, 'not-filed.md'), 'utf8'), new RegExp(`Would run:[\\s\\S]*"enqueue" "--kind" "regression"[\\s\\S]*"${slug}"`));
  }
});

test('CLI, round 4: a night with reports is frozen, and the next report\'s before image is the filed after image', () => {
  const state = tmpState(), up = stubQueue(state);
  assert.equal(night(state, up.queue, '2026-12-06', red).status, 0);
  assert.equal(night(state, up.queue, '2026-12-06', red).status, 0); // a retake without reports gets its own capture id
  assert.ok(fs.existsSync(path.join(state, '2026-12-06.01', 'complete.json')));
  assert.equal(night(state, up.queue, '2026-12-07', blue).status, 0);
  const retake = night(state, up.queue, '2026-12-07', green);
  assert.match(retake.stdout, /2026-12-07 has reports, so it is frozen/);
  assert.ok(!fs.existsSync(path.join(state, '2026-12-07.01')));
  assert.equal(night(state, up.queue, '2026-12-08', green).status, 0);
  assert.deepEqual(up.calls().map((a) => a[6]), ['diff-2026-12-07-s', 'diff-2026-12-08-s']);
  assert.deepEqual(fs.readFileSync(report(state, 'diff-2026-12-08-s', 'before.png')), fs.readFileSync(report(state, 'diff-2026-12-07-s', 'after.png')));
  assert.notDeepEqual(fs.readFileSync(report(state, 'diff-2026-12-08-s', 'before.png')), fs.readFileSync(report(state, 'diff-2026-12-08-s', 'after.png')));
});

test('CLI, round 5: a run stopped after its first report is resumed from its saved screenshots, never reshot', () => {
  const state = tmpState(), up = stubQueue(state), killer = path.join(state, 'queue-kill.mjs');
  // A queue that records the call, then kills the nightly run on the first enqueue: the run stops right after report a.
  fs.writeFileSync(killer, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(path.join(state, 'calls.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n'); process.kill(process.ppid, 'SIGKILL');\n`);
  night(state, up.queue, '2026-12-06', { a: red, b: red });
  assert.equal(night(state, killer, '2026-12-07', { a: blue, b: blue }).signal, 'SIGKILL');
  assert.ok(fs.existsSync(report(state, 'diff-2026-12-07-a', 'meta.json')) && !fs.existsSync(report(state, 'diff-2026-12-07-b', 'meta.json')));
  const shot = fs.readFileSync(path.join(state, '2026-12-07', 'shots', 'b.png'));
  const retry = night(state, up.queue, '2026-12-07', { a: green, b: green });
  assert.match(retry.stdout, /resuming unfinished capture 2026-12-07[\s\S]*2026-12-07 was resumed from its saved screenshots/);
  assert.ok(up.calls().some((a) => a[6] === 'diff-2026-12-07-b'));
  assert.deepEqual(fs.readFileSync(report(state, 'diff-2026-12-07-b', 'after.png')), shot); // the saved blue, not the retry's green
  assert.ok(fs.existsSync(path.join(state, '2026-12-07', 'complete.json')) && !fs.existsSync(path.join(state, '2026-12-07.01')));
});

test('CLI, round 5: a date is frozen across every capture id once any of them has a report', () => {
  const state = tmpState(), up = stubQueue(state);
  night(state, up.queue, '2026-12-06', red);
  night(state, up.queue, '2026-12-07', red); // same: no report, so the date can be retaken
  assert.equal(night(state, up.queue, '2026-12-07', blue).status, 0);
  assert.ok(fs.existsSync(report(state, 'diff-2026-12-07.01-s', 'outcome.json')));
  assert.match(night(state, up.queue, '2026-12-07', green).stdout, /2026-12-07 has reports, so it is frozen/);
  assert.ok(!fs.existsSync(path.join(state, '2026-12-07.02')));
});

test('CLI, round 6: an import that does not decode is quarantined, never saved as resumable, and filed once', () => {
  const state = tmpState(), up = stubQueue(state), bad = encodePng(red).subarray(0, 40);
  night(state, up.queue, '2026-12-06', red);
  const run = night(state, up.queue, '2026-12-07', { s: bad });
  assert.deepEqual([run.status, fs.existsSync(path.join(state, '2026-12-07'))], [0, false]);
  assert.match(fs.readFileSync(path.join(state, 'quarantine', '2026-12-07', 'reason.md'), 'utf8'), /shots\/s\.png does not decode/);
  assert.equal(night(state, up.queue, '2026-12-07', red, '--recover').status, 0);
  assert.deepEqual(up.calls().map((a) => [a[6], a[8]]), [['quarantine-2026-12-07', 'Needs Warren: nightly capture 2026-12-07 quarantined']]);
  const next = night(state, up.queue, '2026-12-08', red);
  assert.deepEqual([next.status, /same 1/.test(next.stdout)], [0, true]);
});

test('CLI, round 6: a saved capture that no longer decodes is quarantined during resume, and the run goes on', () => {
  const state = tmpState(), up = stubQueue(state), bad = encodePng(red).subarray(0, 40);
  night(state, up.queue, '2026-12-06', red);
  for (const pass of ['shots', 'shots-check']) { fs.mkdirSync(path.join(state, '2026-12-07', pass), { recursive: true }); fs.writeFileSync(path.join(state, '2026-12-07', pass, 's.png'), bad); }
  fs.writeFileSync(path.join(state, '2026-12-07', 'captured.json'), '{}\n');
  for (let i = 0; i < 2; i++) {
    const run = night(state, up.queue, `2026-12-0${8 + i}`, blue);
    assert.equal(run.status, 0, run.stderr);
  }
  assert.ok(fs.existsSync(path.join(state, 'quarantine', '2026-12-07', 'reason.md')));
  assert.deepEqual(up.calls().map((a) => a[6]), ['quarantine-2026-12-07', 'diff-2026-12-08-s']);
  assert.ok(fs.existsSync(path.join(state, '2026-12-09', 'complete.json')));
});

test('CLI, round 7: a frozen after.png that no longer decodes is quarantined as a baseline, and the next two dates file correctly', () => {
  const state = tmpState(), up = stubQueue(state);
  night(state, up.queue, '2026-12-06', red);
  assert.equal(night(state, up.queue, '2026-12-07', blue).status, 0);
  fs.writeFileSync(report(state, 'diff-2026-12-07-s', 'after.png'), encodePng(blue).subarray(0, 40));
  const eighth = night(state, up.queue, '2026-12-08', green);
  assert.equal(eighth.status, 0, eighth.stderr);
  assert.match(fs.readFileSync(path.join(state, 'quarantine', 'diff-2026-12-07-s', 'reason.md'), 'utf8'), /reports\/diff-2026-12-07-s\/after\.png does not decode/);
  // The fallback is 12-07's own stable pass (blue), not the bad evidence and not 12-06.
  assert.deepEqual(fs.readFileSync(report(state, 'diff-2026-12-08-s', 'before.png')), fs.readFileSync(path.join(state, '2026-12-07', 'shots', 's.png')));
  assert.ok(fs.existsSync(path.join(state, '2026-12-08', 'complete.json')));
  assert.equal(night(state, up.queue, '2026-12-09', red).status, 0);
  assert.deepEqual(fs.readFileSync(report(state, 'diff-2026-12-09-s', 'before.png')), fs.readFileSync(report(state, 'diff-2026-12-08-s', 'after.png')));
  assert.deepEqual(up.calls().map((a) => [a[6], a[8]]), [['diff-2026-12-07-s', 'Visual regression: s (2026-12-07)'],
    ['quarantine-diff-2026-12-07-s', 'Needs Warren: nightly evidence diff-2026-12-07-s quarantined'],
    ['diff-2026-12-08-s', 'Visual regression: s (2026-12-08)'], ['diff-2026-12-09-s', 'Visual regression: s (2026-12-09)']]);
  assert.ok(fs.existsSync(report(state, 'diff-2026-12-07-s', 'outcome.json')), 'the quarantined evidence stays where its job points');
});

test('round 7: a complete earlier capture that no longer decodes is quarantined as a baseline; tonight is compared with the one before', () => {
  const state = tmpState(), up = stubQueue(state);
  put(state, '2026-12-06', 's', red); put(state, '2026-12-07', 's', blue); put(state, '2026-12-08', 's', green);
  fs.writeFileSync(path.join(state, '2026-12-07', 'shots', 's.png'), encodePng(blue).subarray(0, 40));
  const result = compareNight({ state, capture: '2026-12-08', queue: up.queue, log: () => {} });
  assert.deepEqual([result.changed, result.filed], [['s'], ['s']]);
  assert.equal(JSON.parse(fs.readFileSync(report(state, 'diff-2026-12-08-s', 'meta.json'), 'utf8')).baseline, '2026-12-06');
  assert.deepEqual([fs.existsSync(path.join(state, '2026-12-07')), fs.existsSync(path.join(state, 'quarantine', '2026-12-07', 'reason.md'))], [false, true]);
  assert.ok(fs.existsSync(path.join(state, '2026-12-08', 'shots', 's.png')), 'tonight is never quarantined for a bad baseline');
  assert.deepEqual(up.calls().map((a) => a[6]), ['quarantine-2026-12-07', 'diff-2026-12-08-s']);
});

test('the first capture is a baseline, old captures are archived not deleted, dates are Pacific', () => {
  const state = tmpState();
  put(state, '2026-12-01', 'a', image(2, 2, sky));
  assert.deepEqual(compareNight({ state, capture: '2026-12-01', queue: missing, log: () => {} }).added, ['a']);
  for (let d = 2; d <= 16; d++) fs.mkdirSync(path.join(state, `2026-12-${String(d).padStart(2, '0')}`));
  assert.deepEqual(archiveOld(state, 14), ['2026-12-01', '2026-12-02']);
  assert.ok(fs.existsSync(path.join(state, 'archive', '2026-12-01', 'shots', 'a.png')));
  assert.equal(pacificDate(new Date('2026-12-07T09:30:00Z')), '2026-12-07');
  assert.equal(pacificDate(new Date('2026-12-07T07:30:00Z')), '2026-12-06');
});
