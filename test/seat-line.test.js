import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindSeatLine, oneSeatLine, postSeatLine, roomTranscript, seatFrom, shortSeatLine } from '../src/ui/seat-line.js';
import { bindDoorway } from '../src/ui/doorway.js';
import { fillSeats } from '../src/ui/house-hearth-night.js';
import { renderHouseGlance } from '../src/ui/house-glance.js';
import { rosterButton } from '../src/ui/roster.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOUT = 'Two real leads, then the near-miss and why it tempts.';
const NAPKIN = 'A napkin: a few lines, and one wall the shape leans on.';

function click(target) {
  const event = {
    target,
    button: 0,
    defaultPrevented: false,
    immediateStopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.stopped = true; },
    stopImmediatePropagation() { event.immediateStopped = true; event.stopped = true; },
  };
  return event;
}

function hear(room, door, event) {
  const posted = room.onClick(event);
  if (!event.immediateStopped) door.onClick(event);
  return posted;
}

test('a seat line is one short line and names nobody', () => {
  assert.equal(oneSeatLine(`  ${SCOUT}  `), SCOUT);
  assert.equal(oneSeatLine('Scout @Architect stays.'), 'Scout stays.');
  assert.equal(oneSeatLine('a\0  b\nc'), 'a b c');
  assert.equal(oneSeatLine('x'.repeat(200)).length, 160);
  assert.equal(oneSeatLine(''), '');
  assert.equal(oneSeatLine(null), '');
  assert.equal(shortSeatLine({ id: 'scout' }), SCOUT);
  assert.equal(shortSeatLine({ id: 'architect', tell: `  ${NAPKIN}\n@Dot  ` }), NAPKIN);
  assert.equal(shortSeatLine({ name: 'Scout' }), SCOUT);
  assert.equal(shortSeatLine({ name: 'Guest' }), 'Guest');
  assert.equal(SCOUT.includes('@'), false);
  assert.equal(NAPKIN.includes('\n'), false);
});

test('a tap posts one line from that seat and leaves the address and the door', (t) => {
  const dom = installDom(t);
  const page = dom.add('html');
  document.documentElement = page;
  const home = dom.add('section', 'view-home');
  const log = dom.add('div', 'log');
  log.setAttribute('role', 'log');
  const list = dom.add('ul', '', home);
  fillSeats(list, [{
    id: 'scout',
    name: 'Scout',
    initials: 'SC',
    color: '#e06ca0',
    presence: { status: 'idle' },
  }], {});
  const house = list.querySelector('.house-seat');
  const glance = dom.add('section', 'house-glance', home);
  dom.add('div', '', glance).className = 'glance-seats';
  dom.add('ul', '', glance).className = 'glance-marks';
  renderHouseGlance(glance, {
    seats: [{ id: 'architect', name: 'Architect', initials: 'AR', color: '#6e8eae', live: false }],
    marks: {},
  });
  const chip = glance.querySelector('.glance-seat');
  let glanceHash = '';
  chip.onclick = () => { glanceHash = '#/agents/architect'; location.hash = glanceHash; };
  const roster = rosterButton({
    id: 'steward',
    name: 'Floor Steward',
    initials: 'FS',
    color: '#c084fc',
    tell: "A stamp: holds, or doesn't, and the line that failed.",
  }, 'idle');
  home.append(roster);
  const chair = dom.add('li', '', home);
  chair.className = 'tableau-seat';
  chair.setAttribute('data-seat', 'gpt');
  const chairName = dom.add('p', '', chair);
  chairName.className = 'tableau-name';
  chairName.textContent = 'ChatGPT Dot';
  const pillow = dom.add('i', '', chair);
  pillow.className = 'cushion pillow';
  const circle = dom.add('button', 'open-shared', home);
  circle.setAttribute('data-door', 'circle');
  circle.textContent = 'Shared thread';

  location.hash = '#/';
  document.location = location;
  let entered = 0;
  const room = bindSeatLine(document, { transcript: () => log });
  const door = bindDoorway(document, {
    onEnter() { entered += 1; },
    now: () => 1_000,
    setTimer() { return 1; },
  });

  const houseEvent = click(house);
  assert.equal(hear(room, door, houseEvent), true);
  assert.equal(houseEvent.defaultPrevented, true);
  assert.equal(houseEvent.immediateStopped, true);
  assert.equal(location.hash, '#/');
  assert.equal(entered, 0);
  assert.equal(document.getElementById('doorway'), null);
  assert.equal(page.classList.contains('is-doorway'), false);
  assert.equal(log.children.length, 1);
  const posted = log.children[0];
  assert.equal(posted.className, 'msg agent seat-line');
  assert.equal(posted.dataset.seat, 'scout');
  assert.equal(posted.dataset.speaker, 'Scout');
  assert.equal(posted.querySelector('b').textContent, 'Scout');
  assert.equal(posted.querySelectorAll('p').length, 1);
  assert.equal(posted.querySelector('p').textContent, SCOUT);
  assert.equal(log.textContent.includes('@'), false);
  assert.equal(log.textContent.includes('Warren'), false);

  const glanceEvent = click(chip.querySelector('span'));
  assert.equal(hear(room, door, glanceEvent), true);
  assert.equal(glanceEvent.immediateStopped, true);
  assert.equal(glanceHash, '');
  assert.equal(location.hash, '#/');
  assert.equal(entered, 0);
  assert.equal(log.children.length, 2);
  assert.equal(log.children[1].querySelector('p').textContent, NAPKIN);
  assert.equal(log.children[1].dataset.speaker, 'Architect');

  const rosterEvent = click(roster.querySelector('.tell'));
  assert.equal(hear(room, door, rosterEvent), true);
  assert.equal(rosterEvent.immediateStopped, true);
  assert.equal(location.hash, '#/');
  assert.equal(entered, 0);
  assert.equal(log.children[2].querySelector('p').textContent, "A stamp: holds, or doesn't, and the line that failed.");
  assert.equal(log.children[2].querySelectorAll('p').length, 1);

  let settled = false;
  const pillowEvent = click(pillow);
  assert.equal(hear(room, door, pillowEvent), true);
  assert.equal(pillowEvent.immediateStopped, false);
  assert.equal(pillowEvent.defaultPrevented, false);
  if (!pillowEvent.immediateStopped && pillowEvent.target.closest('.pillow')) settled = true;
  assert.equal(settled, true);
  assert.equal(location.hash, '#/');
  assert.equal(entered, 0);
  assert.equal(log.children.length, 4);
  assert.equal(log.children[3].dataset.seat, 'gpt');
  assert.equal(log.children[3].querySelector('p').textContent, 'A thing he put on disk, then what it proved.');

  const before = log.children.length;
  const circleEvent = click(circle);
  assert.equal(room.onClick(circleEvent), false);
  assert.equal(circleEvent.defaultPrevented, false);
  assert.equal(circleEvent.immediateStopped, false);
  door.onClick(circleEvent);
  assert.equal(entered, 1);
  assert.equal(location.hash, '#/');
  assert.equal(log.children.length, before);
  assert.equal(page.getAttribute('data-door'), 'circle');
});

test('the line lands in the open thread, and on the house when the thread is shut', (t) => {
  const dom = installDom(t);
  const room = dom.add('section', 'panel-room');
  const thread = dom.add('section', 'view-thread');
  const log = dom.add('div', 'log', thread);
  thread.hidden = true;
  thread.setAttribute('hidden', '');
  assert.equal(roomTranscript(document), room);
  const seat = dom.add('li');
  seat.className = 'tableau-seat';
  seat.setAttribute('data-seat', 'eggbot');
  const name = dom.add('p', '', seat);
  name.className = 'tableau-name';
  name.textContent = 'dr eggbot';
  const bound = bindSeatLine(document);
  assert.equal(bound.onClick(click(name)), true);
  assert.equal(room.children.length, 1);
  assert.equal(room.querySelector('p').textContent, 'The specimen: one fact, the likely cause, and the test that would embarrass the theory.');
  assert.equal(log.children.length, 0);
  thread.hidden = false;
  thread.removeAttribute('hidden');
  assert.equal(roomTranscript(document), log);
  assert.equal(bound.onClick(click(seat)), true);
  assert.equal(log.children.length, 1);
  assert.equal(room.children.length, 1);
});

test('a seat with no line and a missing log do not invent a post', (t) => {
  const dom = installDom(t);
  const orphan = dom.add('button');
  orphan.className = 'agent-row';
  assert.equal(seatFrom(orphan), null);
  const named = dom.add('button');
  named.className = 'glance-seat';
  named.append('Scout');
  const seat = seatFrom(named);
  assert.equal(seat.id, 'scout');
  assert.equal(postSeatLine(seat, null), null);
  assert.equal(postSeatLine({ id: '', name: '', tell: '   ' }, dom.add('div')), null);
});

test('the room wires the seat tap ahead of the door', () => {
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'src/api/routes.js'), 'utf8');
  const source = fs.readFileSync(path.join(root, 'src/ui/seat-line.js'), 'utf8');
  const door = fs.readFileSync(path.join(root, 'src/ui/doorway.js'), 'utf8');
  const tableau = fs.readFileSync(path.join(root, 'src/ui/tableau.js'), 'utf8');
  const held = app.indexOf('bindSeatLine(document');
  const doorway = app.indexOf('bindDoorway(document');
  assert.ok(held >= 0 && doorway >= 0 && held < doorway);
  assert.match(routes, /\/ui\/seat-line\.js/);
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(source.includes('playDoor'), false);
  assert.equal(door.includes('bindSeatLine'), false);
  assert.equal(door.includes('postSeatLine'), false);
  assert.equal(tableau.includes('bindSeatLine'), false);
  assert.equal(tableau.includes('postSeatLine'), false);
});
