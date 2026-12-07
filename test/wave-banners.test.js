import assert from 'node:assert/strict';
import test from 'node:test';
import { createToastQueue } from '../src/ui/wave/banners/toast.js';
import { createEvent, createMomentJournal, deriveEvents, morningEvent, notifyNative, sceneMoments } from '../src/ui/wave/banners/index.js';
import { replayFrames } from '../src/ui/wave/banners/scene.js';
import { timelineData } from '../src/ui/wave/banners/timeline.js';

const at = '2026-12-05T22:00:00.000Z';

test('two source events survive reload and keep separate, deduped replay and image marks', () => {
  const evening = '2026-12-06T01:30:00.000Z';
  const storage = new Map();
  const open = () => createMomentJournal({
    getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value),
  }, () => new Date(evening));
  const snapshots = { sources: { board: { state: 'ok' } }, events: [
    { id: 'board-ledger:merge:42', source: 'board-ledger', kind: 'merge', status: 'merged', at },
    { id: 'thread:dot_stopped:11', source: 'thread', kind: 'dot_stopped', status: 'stopped', seat: 'gpt', at },
  ] };
  const moments = sceneMoments(snapshots);
  const first = open();
  first.remember(moments);
  assert.equal(first.record(moments[0], 'image', 'afternoon', at), true);
  const reloaded = open();
  assert.deepEqual(reloaded.list().map(({ key }) => key), snapshots.events.map(({ id }) => id));
  for (const event of reloaded.list()) {
    assert.equal(reloaded.record(event, 'replay', 'evening', evening), true);
    assert.equal(reloaded.record(event, 'replay', 'night', evening), false);
  }
  assert.deepEqual(open().list().map((event) => replayFrames(event)[0]), ['PR merged.', 'Dot stopped.']);
  const view = timelineData(null, open().list(), new Date(evening));
  assert.equal(view.marks.filter(({ title }) => title === 'Scene replay opened').length, 2);
  assert.equal(view.marks.filter(({ title }) => title === 'Moment image opened').length, 1);
});

test('the journal preserves v1 history and exact long IDs across tabs', () => {
  const v1 = 'agentRoom.bannerMoments.v1';
  const v2 = 'agentRoom.bannerMoments.v2';
  const evening = '2026-12-06T01:30:00.000Z';
  const key = 'board-ledger:merge:' + 'x'.repeat(239);
  const old = createEvent('seat', { id: 'msg', name: 'Dot', at });
  const oldEvening = createEvent('seat', { id: 'earlier-visit', name: 'Dot', at });
  const oldValue = JSON.stringify({ events: [old, oldEvening], interactions: [
    { id: `replay:${old.id}:2026-12-05:afternoon`, kind: 'replay', phase: 'afternoon', at },
    { id: `replay:${oldEvening.id}:2026-12-05:evening`, kind: 'replay', phase: 'evening', at: evening },
  ] });
  const storage = new Map([[v1, oldValue]]);
  let stale;
  const open = () => createMomentJournal({
    getItem: (key) => key === v2 && stale !== undefined ? stale : storage.get(key),
    setItem: (key, value) => storage.set(key, value),
  }, () => new Date(evening));
  const a = open();
  assert.equal(a.get(oldEvening).eveningAt, evening);
  const events = sceneMoments({ sources: { board: { state: 'ok' } }, events: [
    { id: key + 'a', at, source: 'board-ledger', kind: 'merge', status: 'merged' },
    { id: key + 'b', at, source: 'board-ledger', kind: 'merge', status: 'merged' },
    { id: 'thread:dot_stopped:msg', at, source: 'thread', kind: 'dot_stopped', status: 'stopped', seat: 'gpt' },
    { id: 'toy:slip_receipt:2026-12-05:gpt', at: null, day: '2026-12-05', source: 'toy', kind: 'slip_receipt', status: 'touched', seat: 'gpt' },
  ] });
  assert.equal(a.remember(events).length, 3);
  assert.equal(storage.get(v1), oldValue);
  assert.equal(a.get(events[2]).interactions.replay.at, at);
  assert.equal(a.record(events[2], 'replay', 'evening', evening), true);
  assert.equal(a.get(events[2]).interactions.replay.at, at);
  assert.equal(a.get(events[2]).eveningAt, evening);

  const b = open();
  stale = storage.get(v2);
  a.record(events[0], 'image', 'afternoon', at);
  b.record(events[0], 'replay', 'evening', evening);
  stale = undefined;
  a.refresh();
  b.refresh();
  assert.deepEqual(Object.keys(b.get(events[0]).interactions), ['image', 'replay']);
  const reloaded = open().list();
  assert.equal(reloaded.length, 5);
  assert.equal(reloaded.find(({ kind }) => kind === 'toy').at, null);
  assert.equal(timelineData(null, reloaded, new Date(evening)).beats.find(({ id }) => id === 'evening').status, 'done');
  const localSlip = createEvent('toy', { id: '2026-12-05:gpt', at, detail: 'Dot · Stamp · touched' });
  const receipts = open();
  assert.equal(receipts.remember([localSlip])[0].key, events[3].key);
  assert.deepEqual(receipts.remember([localSlip]), []);
  assert.equal(receipts.list().filter(({ kind }) => kind === 'toy').length, 1);
});

test('one toast at a time, with independently held hover and focus and automatic expiry', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const states = [];
  const queue = createToastQueue((event, count, leaving) => states.push([event?.id, count, leaving]));
  queue.push({ id: 'a' });
  queue.push({ id: 'b' });
  t.mock.timers.tick(2000);
  queue.hold('hover', true);
  queue.hold('focus', true);
  t.mock.timers.tick(11000);
  queue.hold('hover', false);
  t.mock.timers.tick(1000);
  assert.deepEqual(states.at(-1), ['a', 1, false]);
  queue.hold('focus', false);
  t.mock.timers.tick(5000);
  assert.deepEqual(states.at(-1), ['a', 1, true]);
  t.mock.timers.tick(240);
  assert.deepEqual(states.at(-1), ['b', 0, false]);
  queue.dismiss();
  t.mock.timers.tick(240);
  assert.deepEqual(states.at(-1), [undefined, 0, false]);
});

test('snapshot diff requires evidence and never raises hydrated or unavailable entries', () => {
  const before = { shelf: { products: [] }, paper: { stopped: false }, merges: [], asks: [],
    generatedAt: '2026-12-05T21:59:58.000Z',
    seats: [{ id: 'gpt', name: 'Dot', activity: 'working' }], runs: [{ id: 'r', status: 'running' }] };
  const after = { shelf: { products: [{ id: 's', name: 'Slate' }] },
    paper: { stopped: true, stoppedAt: at, idea: 'Keep the record', outcome: 'Write it once' },
    merges: [{ id: 'p', title: 'Timeline', at }], asks: [{ id: 'a', title: 'Choose a date', status: 'open' }],
    seats: [{ id: 'gpt', name: 'Dot', activity: 'idle', evidence: [{ source: 'seat-status', state: 'done', at, text: 'Pass finished' }] }],
    runs: [{ id: 'r', title: 'Check the receipt', status: 'failed' }] };
  assert.deepEqual(deriveEvents(null, after, at), []);
  assert.deepEqual(deriveEvents({}, after, at), []);
  assert.deepEqual(deriveEvents(before, { ...after, stale: true }, at), []);
  assert.deepEqual(deriveEvents(after, after, at), []);
  const events = deriveEvents(before, after, at);
  assert.deepEqual(events.map(({ kind }) => kind), ['shelf', 'seat', 'fight', 'merge', 'ask', 'failure']);
  assert.deepEqual(events.slice(3).map(({ title }) => title), ['PR merged.', 'Ask waiting.', 'Run failed.']);
  assert.equal(events[1].title, 'Dot stopped.');
  assert.equal(events[2].detail, 'Write it once');
});

test('the scene contract does not turn a pre-existing seat word or task failure into a new event', () => {
  const previous = { generatedAt: at, seats: [{ id: 'gpt', name: 'Dot', activity: 'working' }] };
  const tick = '2026-12-05T22:00:15.000Z';
  const withSeat = (activity, evidence) => ({ generatedAt: tick, sources: { board: { state: 'stale' } },
    seats: [{ id: 'gpt', name: 'Dot', activity, evidence: [evidence] }] });
  assert.deepEqual(deriveEvents(previous, withSeat('idle', { source: 'seat-status', text: 'done', at }), tick), []);
  assert.deepEqual(deriveEvents(previous, withSeat('failed', { source: 'coordinator', text: 'Receipt · failed', at }), tick), []);
  assert.deepEqual(deriveEvents(previous, withSeat('failed', { source: 'coordinator', text: 'Receipt · failed', at: tick }), tick)
    .map(({ kind }) => kind), ['failure']);
});

test('dated records in the shared scene drive flashes and mark the day without flashing on hydration', () => {
  const before = { generatedAt: '2026-12-05T21:59:59.000Z', events: [], sources: { board: { state: 'ok' } } };
  const after = { ...before, generatedAt: at, events: [
    { id: 'board-ledger:merge:42', source: 'board-ledger', kind: 'merge', status: 'merged', at,
      link: 'https://github.com/trepp-labs/agent-room/pull/251' },
    { id: 'thread:dot_stopped:m1', source: 'thread', kind: 'dot_stopped', status: 'stopped', at, seat: 'gpt' },
    { id: 'inbox:ask_opened:decision:d1', source: 'inbox', kind: 'ask_opened', status: 'open', at },
  ] };
  assert.deepEqual(deriveEvents(null, after, at), []);
  assert.deepEqual(deriveEvents(before, after, at).map(({ id }) => id),
    ['merge:board-ledger:merge:42', 'seat:m1', 'ask:inbox:ask_opened:decision:d1']);
  assert.equal(sceneMoments(after)[0].detail, 'PR #251');
  assert.equal(sceneMoments(after)[2].sourceId, 'card:d1');
  assert.equal(sceneMoments({ ...after, sources: { board: { state: 'stale' } } }).some(({ kind }) => kind === 'merge'), false);
  const stale = { ...before, sources: { board: { state: 'stale' } } };
  assert.equal(deriveEvents(stale, after, at).some(({ kind }) => kind === 'merge'), false);
  const later = '2026-12-05T22:02:00.000Z';
  assert.equal(deriveEvents({ ...before, generatedAt: later }, after, later).some(({ kind }) => kind === 'merge'), true);
  assert.deepEqual(deriveEvents({ ...before, generatedAt: later }, after, '2026-12-05T23:00:00.000Z'), []);
});

test('the typed ACP record takes precedence over the same failed session in seat data', () => {
  const previous = { generatedAt: '2026-12-05T21:59:59.000Z', events: [],
    seats: [{ id: 'gpt', activity: 'working', lastRun: { id: 'r1', state: 'working' } }] };
  const current = { ...previous, events: [
    { id: 'acp:run_failed:r1:2', kind: 'run_failed', source: 'acp', at, status: 'failed', seat: 'gpt' },
  ], seats: [{ id: 'gpt', activity: 'working', lastRun: { id: 'r1', state: 'error' } }] };
  assert.deepEqual(deriveEvents(previous, current, at).map(({ id }) => id), ['failure:acp:run_failed:r1:2']);
});

test('dawn alone does not produce a morning brief banner', () => {
  const observed = '2026-12-05T15:00:10.000Z';
  assert.equal(morningEvent(null, observed), null);
  assert.equal(morningEvent({ window: { end: '2026-12-04T15:00:00.000Z' } }, observed), null);
  assert.equal(morningEvent({ window: { end: '2026-12-05T15:00:00.000Z' } }, observed).kind, 'morning');
});

test('the moment carries four layers and its replay uses only recorded fields', () => {
  const event = createEvent('failure', { id: 'run', at, detail: 'Tests exited with code 1' });
  assert.deepEqual(Object.keys(event.layers), ['flash', 'pop', 'scene', 'timeline']);
  assert.equal(event.layers.scene.duration, 60_000);
  assert.deepEqual(replayFrames(event), ['Run failed.', 'Tests exited with code 1']);
  assert.equal(createEvent('unverified', { id: 'run', at }), null);
});

test('native notice transport requires the explicit setting and uses no browser permission prompt', async () => {
  const requests = [];
  const send = (...args) => requests.push(args);
  const event = createEvent('merge', { id: 'p', at });
  await notifyNative(event, false, send);
  assert.deepEqual(requests, []);
  await notifyNative(event, true, send);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0][1].body), { id: 'merge:p', kind: 'merge' });
});
