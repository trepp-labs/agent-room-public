// S5 First minute, the model: at most 6 steps, offered once from the entrance on a first visit, finished inside
// 60 s on a fixed clock, replayed without the offer; the way back is taught with its real limits.
// Small local fakes: C5's test/helpers/wave-fakes.js was not on origin when this was written.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_STEPS, PRACTICE, PRACTICE_MS, ROOM_KEYS, createPractice, returnWatcher, shouldOffer, stepsFor } from '../src/ui/wave/help/practice.js';
import { SHORTCUTS } from '../src/ui/wave/help/shortcuts.js';
import { defineTourSettings, record } from '../src/ui/wave/help/tour.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import { homeKeyAction, roomKeyLabel } from '../src/ui/wave/nav/index.js';

const T0 = Date.parse('2026-12-06T17:00:00.000Z');
const s = (n) => T0 + n * 1000;
function fakeSettings(initial = {}) {
  const values = { tourDone: false, tourDismissedAt: null, ...initial };
  return { define(key, value) { if (!(key in values)) values[key] = value; }, get: (key) => values[key], set(key, value) { values[key] = value; } };
}
const facts = (settings, extra = {}) => ({
  tourDone: settings.get('tourDone'), tourDismissedAt: settings.get('tourDismissedAt'), tourOfferedAt: settings.get('tourOfferedAt'),
  startedThisPage: false, mode: 'place', tableauOpen: true, hidden: false, ...extra,
});

test('at most 6 steps: the offer, a seat, a section, the way back', () => {
  assert.ok(PRACTICE.length <= MAX_STEPS && MAX_STEPS === 6);
  assert.deepEqual(stepsFor({ fromEntrance: true }).map((x) => x.id), ['offer', 'seat', 'section', 'room']);
  assert.deepEqual(stepsFor().map((x) => x.id), ['seat', 'section', 'room']);
  assert.equal(PRACTICE_MS, 60_000);
});

test('offered on the entrance of a first visit, once', () => {
  const settings = fakeSettings();
  defineTourSettings(settings);
  assert.equal(shouldOffer(facts(settings)), true);
  for (const [key, value] of Object.entries({ tableauOpen: false, mode: 'work', hidden: true, startedThisPage: true })) {
    assert.equal(shouldOffer(facts(settings, { [key]: value })), false, key);
  }
  record('offered', settings, T0);
  assert.equal(shouldOffer(facts(settings)), false, 'never offered on its own twice');
  assert.equal(shouldOffer(facts(fakeSettings({ tourOfferedAt: null, tourDone: true }))), false);
  assert.equal(shouldOffer(facts(fakeSettings({ tourOfferedAt: null, tourDismissedAt: T0 }))), false);
});

test('scripted input finishes a run from the entrance inside 60 s; out-of-order moves do not count', () => {
  const run = createPractice({ fromEntrance: true, now: T0 });
  assert.equal(run.signal('seat', s(2)).step.id, 'offer');
  assert.equal(run.signal('start', s(4)).step.id, 'seat');
  assert.equal(run.signal('section', s(10)).step.id, 'seat');
  assert.equal(run.signal('seat', s(16)).step.id, 'section');
  assert.equal(run.back(s(17)).step.id, 'seat');
  assert.equal(run.next(s(18)).step.id, 'section');
  assert.equal(run.signal('section', s(31)).step.id, 'room');
  const end = run.signal('room', s(42));
  assert.equal(end.outcome, 'done');
  assert.ok(s(42) - T0 <= PRACTICE_MS);
});

test('the run times out at 60 s and nothing advances after', () => {
  const run = createPractice({ now: T0 });
  assert.equal(run.tick(T0 + PRACTICE_MS - 1).outcome, null);
  assert.equal(run.tick(T0 + PRACTICE_MS).outcome, 'timeout');
  assert.equal(run.signal('seat', T0 + PRACTICE_MS + 1).index, 0);
});

test('a replay (Help, Settings) has no offer, and Back never returns to it', () => {
  const run = createPractice({ now: T0 });
  assert.equal(run.state().step.id, 'seat');
  assert.equal(run.back(s(1)).step.id, 'seat');
  for (const t of [2, 3]) run.next(s(t));
  assert.equal(run.next(s(4)).outcome, 'done');
});

test('the way back is taught with its real limits, not "from anywhere"', () => {
  assert.doesNotMatch(ROOM_KEYS, /anywhere/i);
  const altH = { code: 'KeyH', altKey: true };
  const esc = { code: 'Escape' };
  assert.equal(homeKeyAction(altH, { hash: '#/acp' }), 'home');
  assert.equal(homeKeyAction(altH, { hash: '#/acp', editable: true }), null);
  assert.equal(homeKeyAction(altH, { hash: '#/acp', overlayOpen: true }), null);
  assert.equal(homeKeyAction(esc, { hash: '#/acp', editable: true }), 'blur');
  assert.equal(homeKeyAction(esc, { hash: '#/acp' }), 'home');
  assert.equal(homeKeyAction(esc, { hash: '#/' }), null);
  // Every limit nav enforces is taught: the entrance, a list, and a dialog over a text field (the dialog wins).
  assert.equal(homeKeyAction(altH, { hash: '#/', tableauOpen: true }), null);
  assert.equal(homeKeyAction(esc, { hash: '#/acp', tableauOpen: true }), null);
  assert.equal(homeKeyAction(esc, { hash: '#/acp', inList: true }), null);
  assert.equal(homeKeyAction(esc, { hash: '#/acp', editable: true, overlayOpen: true }), null);
  for (const limit of [/text field the first Esc only leaves the field/, /in a list, Esc stays with the list/, /on the entrance itself/, /dialog or menu is open/]) {
    assert.match(ROOM_KEYS, limit);
  }
  const where = Object.fromEntries(SHORTCUTS.map((x) => [x.keys.join('+'), x.where]));
  for (const [key, limits] of Object.entries({
    '?': [/typing/, /entrance/, /dialog/, /Work shortcuts/], 'Option+H': [/entrance/, /text field/, /dialog or menu/],
    Esc: [/text field/, /list/, /dialog or menu/, /entrance/], '`': [/typing/, /entrance/, /popup/, /crossing key is off/],
    'g+1–9': [/Home/, /dialog/, /section keys on/],
  })) for (const limit of limits) assert.match(where[key], limit, key);
  const sheet = SHORTCUTS.map((x) => x.keys.join('+'));
  for (const key of ['?', 'Option+H', 'Esc', '`']) assert.ok(sheet.includes(key), key);
  assert.ok(SHORTCUTS.every((x) => x.what && x.where));
  assert.equal(roomKeyLabel('MacIntel'), '⌥H');
  assert.equal(roomKeyLabel('Win32'), 'Alt+H');
});

test('the last step counts only a Room, Esc or Option+H request that reaches the entrance', () => {
  const bus = createBus();
  let open = false;
  const watch = returnWatcher({ bus, entranceOpen: () => open });
  // The Work switch and the crossing key ask for work: never a way back, even if the entrance opens later.
  bus.emit('room:navigate', { to: 'work', from: '#/', via: 'pill' });
  open = true;
  assert.equal(watch.arrived(), false);
  open = false;
  // The practice card's own "Open the room" is not the move being practised.
  bus.emit('room:navigate', { to: 'entrance', from: '#/', via: 'tour' });
  open = true;
  assert.equal(watch.arrived(), false);
  open = false;
  for (const via of ['button', 'escape', 'option-h']) {
    bus.emit('room:navigate', { to: 'entrance', from: '#/acp', via });
    assert.equal(watch.arrived(), false, `${via}: not there yet`);
    bus.emit('room:navigate', { from: '#/acp', to: '#/' }); // core's notice keeps the request
    open = true;
    assert.equal(watch.arrived(), true, via);
    assert.equal(watch.arrived(), false, 'once per request');
    open = false;
  }
  // A later unrelated request replaces an unfinished one.
  bus.emit('room:navigate', { to: 'entrance', from: '#/acp', via: 'button' });
  bus.emit('room:navigate', { to: 'work', from: '#/', via: 'key' });
  open = true;
  assert.equal(watch.arrived(), false);
});
