import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetFailures, findChrome, p95, runWorkPerf } from '../scripts/work-perf.mjs';

const limits = { filterP95Ms: 50, pickerFilterP95Ms: 50, findP95Ms: 50, regexFindP95Ms: 50, actionsP95Ms: 49.99, viewSwitchMs: 99.99,
  longestTaskMs: 50, rafLoops: 0, placePolls: 0, audio: 0 };

test('the Work gate enforces inclusive, strict and zero budgets without rounding', () => {
  assert.deepEqual(budgetFailures(limits), []);
  const over = { filterP95Ms: 50.001, pickerFilterP95Ms: 50.001, findP95Ms: 50.001, regexFindP95Ms: 50.001, actionsP95Ms: 50, viewSwitchMs: 100,
    longestTaskMs: 50.001, rafLoops: 1, placePolls: 1, audio: 1 };
  assert.deepEqual(budgetFailures(over).map((message) => message.split(':')[0]), Object.keys(over));
  assert.match(budgetFailures({ ...limits, filterP95Ms: NaN })[0], /invalid measurement/);
});

test('nearest-rank p95 keeps a single tail outlier out of a 24-input sample', () => {
  const samples = [900, ...Array.from({ length: 23 }, (_, index) => 23 - index)];
  assert.equal(p95(samples), 23);
  assert.equal(samples[0], 900);
  assert.throws(() => p95([]), /missing or invalid/);
});

const chrome = findChrome();
const full = process.env.WORK_PERF_FULL === '1';
// Wall-clock thresholds run in a dedicated browser process rather than beside the concurrent test suite.
const browserRun = full || process.env.WORK_PERF_BROWSER === '1';
test('headless Chrome exercises the production Work view with fixture ACP and SSE', {
  skip: !browserRun && 'set WORK_PERF_FULL=1 or WORK_PERF_BROWSER=1 on a dedicated runner',
  timeout: full ? 100_000 : 40_000,
}, async (t) => {
  const report = await runWorkPerf({ chrome, short: !full, signal: t.signal });
  t.diagnostic(JSON.stringify({ metrics: report.metrics, probes: report.probes,
    bufferedEvents: report.bufferedEvents, toolCards: report.toolCards, pickerRuns: report.pickerRuns,
    streamMs: report.streamMs, streamEvents: report.streamEvents }));
  assert.equal(report.bufferedEvents, 5_000);
  assert.equal(report.toolCards, 25);
  assert.equal(report.pickerRuns, 200);
  assert.equal(report.streamEvents, full ? 600 : 15);
  assert(report.streamMs >= (full ? 60_000 : 1_500));
  assert(Object.values(report.samples).every((samples) => samples.length === 24));
  assert.deepEqual(report.browserErrors, [], 'browser runtime errors');
  assert.deepEqual(report.failures, [], 'Work performance budgets');
});
