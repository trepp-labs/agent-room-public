import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SEAT_PRESENCE, presenceFor } from '../src/ui/seat-presence.js';
import { fillSeats } from '../src/ui/house-hearth-night.js';
import { rosterButton } from '../src/ui/roster.js';
import { renderHouseGlance } from '../src/ui/house-glance.js';
import { installDom } from './helpers.js';

const RESTING_WEIGHT = 650;

test('five seats have their colors, and only an active one is heavy', () => {
  assert.deepEqual(Object.keys(SEAT_PRESENCE), ['architect', 'scout', 'steward', 'eggbot', 'gpt']);
  assert.equal(SEAT_PRESENCE.architect.voice, 'Rishi');
  assert.equal(SEAT_PRESENCE.architect.color, '#6e8eae');
  assert.equal(SEAT_PRESENCE.scout.voice, 'Moira');
  assert.equal(SEAT_PRESENCE.scout.color, '#e06ca0');
  assert.equal(SEAT_PRESENCE.steward.voice, 'Karen');
  assert.equal(SEAT_PRESENCE.steward.color, '#c084fc');
  assert.equal(SEAT_PRESENCE.eggbot.voice, 'Tessa');
  assert.equal(SEAT_PRESENCE.eggbot.color, '#5ec8d8');
  assert.equal(SEAT_PRESENCE.gpt.voice, 'Dot');
  assert.equal(SEAT_PRESENCE.gpt.color, '#3dbe86');
  assert.equal(SEAT_PRESENCE.gpt.size, 'small');
  assert.equal(SEAT_PRESENCE.gpt.motion, 'small');
  for (const seat of Object.values(SEAT_PRESENCE)) assert.ok(seat.weight > RESTING_WEIGHT);
  assert.equal(new Set(Object.values(SEAT_PRESENCE).map((seat) => seat.motion)).size, 5);
  assert.equal(presenceFor({ id: 'grok', presence: { status: 'online' } }), null);
  assert.equal(presenceFor({ id: 'architect', presence: { status: 'idle' } }).active, false);
  assert.equal(presenceFor({ id: 'gpt', live: true }).active, true);
});

test('an active seat takes weight and one motion, and an idle seat stays light', (t) => {
  const dom = installDom(t);
  const list = dom.add('ul');
  const dot = {
    id: 'gpt',
    name: 'ChatGPT Dot',
    initials: 'CD',
    color: '#111111',
    presence: { status: 'online', detail: 'in the room' },
  };
  fillSeats(list, [dot], {});
  const chip = list.querySelector('.house-seat');
  assert.equal(chip.className, 'chip house-seat');
  assert.equal(chip.getAttribute('data-door'), 'artifact');
  assert.equal(chip.getAttribute('data-voice'), 'Dot');
  assert.equal(chip.getAttribute('data-motion'), 'small');
  assert.equal(chip.getAttribute('data-size'), 'small');
  assert.equal(chip.getAttribute('data-active'), 'true');
  assert.equal(chip.style.getPropertyValue('--seat-weight'), '690');
  assert.equal(chip.style.getPropertyValue('--agent'), '#3dbe86');
  assert.equal(chip.querySelector('.mini').style.getPropertyValue('background'), '#3dbe86');

  const scout = rosterButton({
    id: 'scout',
    name: 'Scout',
    initials: 'SC',
    color: '#111111',
    tell: 'Two real leads.',
    presence: { status: 'asleep' },
  }, 'asleep');
  assert.equal(scout.className, 'agent-row');
  assert.equal(scout.getAttribute('data-door'), 'artifact');
  assert.equal(scout.getAttribute('data-voice'), 'Moira');
  assert.equal(scout.getAttribute('data-motion'), 'drift');
  assert.equal(scout.getAttribute('data-active'), null);
  assert.equal(scout.style.getPropertyValue('--seat-weight'), '');
  assert.equal(scout.style.getPropertyValue('--agent'), '#e06ca0');
  assert.equal(scout.children[1].children[2].nodeName, 'SMALL');

  const root = dom.add('section', 'house-glance');
  root.className = 'house-glance';
  const seats = dom.add('div', '', root);
  seats.className = 'glance-seats';
  const marks = dom.add('ul', '', root);
  marks.className = 'glance-marks';
  renderHouseGlance(root, {
    seats: [{ id: 'architect', name: 'Architect', initials: 'AR', color: '#111111', ink: '#000', live: true }],
    marks: {
      live: { count: 1, known: true },
      debate: { count: 0, known: true },
      blocker: { count: null, known: false },
      merged: { count: null, known: false },
    },
  });
  const glance = root.querySelector('.glance-seat');
  assert.equal(glance.getAttribute('data-door'), 'artifact');
  assert.equal(glance.getAttribute('data-voice'), 'Rishi');
  assert.equal(glance.getAttribute('data-motion'), 'lean');
  assert.equal(glance.getAttribute('data-active'), 'true');
  assert.equal(glance.style.getPropertyValue('--agent'), '#6e8eae');

  const css = fs.readFileSync(new URL('../src/ui/seat-presence.css', import.meta.url), 'utf8');
  assert.match(css, /content: attr\(data-voice\)/);
  assert.match(css, /box-shadow: inset 0 0 0 1px/);
  assert.doesNotMatch(css, /infinite/);
  assert.match(css, /animation-iteration-count:\s*1/);
  for (const name of ['seat-lean', 'seat-drift', 'seat-stamp', 'seat-small']) {
    assert.match(css, new RegExp(`@keyframes ${name}[\\s\\S]*100% \\{ transform: none`));
  }
  assert.match(css, /@keyframes seat-flicker[\s\S]*100% \{ opacity: 1/);
});
