// Room transitions on main (the doorway), docs/statecharts/room-transitions.md, held as tests.
// Seeded random walks through the house: clicks on doors, hash moves, back to the menu, a fake clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DOOR_MS, adeOf, atMenu, bindDoorway } from '../src/ui/doorway.js';
import { installDom } from './helpers.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const PLACES = ['#/', '#/inbox', '#/agents/architect', '#/agents/scout', '#/threads/daily', '#/threads/shared', '#/acp', '#/brief'];

function house(t) {
  const dom = installDom(t);
  const page = dom.add('html');
  document.documentElement = page;
  document.location = { hash: '#/' };
  const doors = {
    artifact: Object.assign(dom.add('a'), {}),
    circle: Object.assign(dom.add('a'), {}),
  };
  doors.artifact.setAttribute('data-door', 'artifact');
  doors.circle.setAttribute('data-door', 'circle');
  const clock = { now: 10_000, timers: [] };
  const plays = [];
  const bound = bindDoorway(document, {
    now: () => clock.now,
    setTimer: (fn, ms) => { clock.timers.push({ at: clock.now + ms, fn }); return clock.timers.length; },
    onEnter: (entry) => plays.push({ at: clock.now, kind: entry.kind, from: document.location.hash }),
  });
  const advance = (ms) => {
    clock.now += ms;
    for (const timer of clock.timers.filter((x) => x.at <= clock.now)) timer.fn();
    clock.timers = clock.timers.filter((x) => x.at > clock.now);
  };
  const go = (hash) => { document.location.hash = hash; bound.onHash(); };
  return { page, doors, bound, plays, advance, go, clock };
}

test('random walks: a door plays only from the menu into a room, never twice in one swing, and never sticks', (t) => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const rand = rng(seed);
    const h = house(t);
    let from = '#/';
    for (let step = 0; step < 60; step += 1) {
      const where = `seed ${seed} step ${step}`;
      const before = h.plays.length;
      const roll = rand();
      if (roll < 0.3 && atMenu(document.location.hash)) {
        // Click a door on the menu, then the browser follows its link.
        const kind = rand() < 0.5 ? 'artifact' : 'circle';
        h.bound.onClick({ target: h.doors[kind] });
        const to = kind === 'artifact' ? '#/agents/architect' : '#/threads/daily';
        h.go(to);
        from = to;
      } else if (roll < 0.85) {
        const to = PLACES[Math.floor(rand() * PLACES.length)];
        const was = from;
        h.go(to);
        from = to;
        const played = h.plays.slice(before);
        for (const play of played) {
          assert.ok(atMenu(was), `${where}: door played leaving ${was}, which is not the menu`);
          assert.equal(play.kind, adeOf(to), `${where}: door kind for ${to}`);
        }
      } else {
        h.advance(Math.floor(rand() * DOOR_MS * 2));
      }
      assert.ok(h.plays.length - before <= 1, `${where}: one step played more than one door`);
      for (let i = 1; i < h.plays.length; i += 1) {
        assert.ok(h.plays[i].at - h.plays[i - 1].at >= DOOR_MS, `${where}: two doors inside one ${DOOR_MS} ms swing`);
      }
    }
    // Once every swing has had its time, nothing of the door is left on the page.
    h.advance(DOOR_MS);
    assert.equal(document.getElementById('doorway'), null, `seed ${seed}: the doorway overlay stuck`);
    assert.equal(h.page.classList.contains('is-doorway'), false, `seed ${seed}: is-doorway stuck`);
    assert.equal(h.page.getAttribute('data-door'), null, `seed ${seed}: data-door stuck`);
  }
});

test('a door never plays going back to the menu, or moving between rooms', (t) => {
  const h = house(t);
  h.go('#/agents/architect');
  assert.equal(h.plays.length, 1);
  h.advance(DOOR_MS);
  for (const to of ['#/threads/daily', '#/agents/scout', '#/acp', '#/', '#/inbox', '#/']) h.go(to);
  assert.equal(h.plays.length, 1, JSON.stringify(h.plays));
});

test('a door click and its own hash move play one door, even when the hash move lands after the swing', (t) => {
  const h = house(t);
  h.bound.onClick({ target: h.doors.artifact });
  h.advance(DOOR_MS + 1); // the browser is slow to follow the link
  h.go('#/agents/architect');
  assert.equal(h.plays.length, 1, 'the click and its own navigation played two doors');
});

test('a cancelled door click does not swallow the next real door', {
  todo: 'waits on Warren: fix the pending leak in #255 (crossing replaces doorway.js) or in a follow-up after it lands',
}, (t) => {
  const h = house(t);
  // A here-door whose navigation is cancelled: the click plays, the hash stays on the menu.
  h.bound.onClick({ target: h.doors.circle });
  h.advance(DOOR_MS * 2);
  assert.equal(h.plays.length, 1);
  h.go('#/agents/architect'); // later, a keyboard or back/forward move into a room
  assert.equal(h.plays.length, 2, 'the move into the room played no door');
});
