import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './helpers.js';
import {
  housePhase, nightDeskLit, phaseLitRoom, seatLine, seatRoom, seatsIn, paintHearth, paintNightDesk,
  fillSeats, ROOM_EMPTY,
} from '../src/ui/house-hearth-night.js';

const at = (iso) => Date.parse(iso);

test('phase: Pacific edges match the brief, and the porch is never the lit room', () => {
  const cases = [
    ['2026-12-02T14:59:00Z', 'night', 'night-desk'], // 6:59am PST
    ['2026-12-02T15:00:00Z', 'morning', 'table'], // 7:00am PST
    ['2026-12-02T19:59:00Z', 'morning', 'table'], // 11:59am PST
    ['2026-12-02T20:00:00Z', 'afternoon', 'table'], // noon PST
    ['2026-12-03T00:59:00Z', 'afternoon', 'table'], // 4:59pm PST
    ['2026-12-03T01:00:00Z', 'last-light', 'night-desk'], // 5:00pm PST
    ['2026-12-03T01:59:00Z', 'last-light', 'night-desk'], // 5:59pm PST
    ['2026-12-03T02:00:00Z', 'night', 'night-desk'], // 6:00pm PST
    ['2026-03-08T14:00:00Z', 'morning', 'table'], // 7:00am PDT, spring forward
    ['2026-03-09T01:00:00Z', 'night', 'night-desk'], // 6:00pm PDT
    ['2026-07-15T14:00:00Z', 'morning', 'table'], // 7:00am PDT
    ['2026-07-15T19:00:00Z', 'afternoon', 'table'], // noon PDT
    ['2026-07-16T00:00:00Z', 'last-light', 'night-desk'], // 5:00pm PDT
    ['2026-07-16T01:00:00Z', 'night', 'night-desk'], // 6:00pm PDT
  ];
  for (const [iso, phase, lit] of cases) {
    assert.equal(housePhase(at(iso)), phase, iso);
    assert.equal(phaseLitRoom(phase), lit, iso);
    assert.equal(nightDeskLit(phase), lit === 'night-desk', iso);
    assert.notEqual(lit, 'porch', iso);
  }
  assert.throws(() => phaseLitRoom('porch'), /unknown house phase porch/);
  assert.throws(() => phaseLitRoom('dusk'), /unknown house phase dusk/);
});

test('seats: only hearth and night desk, and a missing room stays out', () => {
  const agents = [
    { id: 'claude', presence: { status: 'asleep', room: 'porch' } },
    { id: 'gpt', room: 'table', presence: { status: 'online' } },
    { id: 'grok', whereabouts: 'Hearth', presence: { status: 'online' } },
    { id: 'architect', presence: { status: 'idle', room: 'Night Desk' } },
    { id: 'scout', presence: { status: 'idle' } },
    { id: 'eggbot', room: 'nightdesk', presence: { status: 'away' } },
  ];
  assert.deepEqual(seatsIn(agents, 'hearth').map((agent) => agent.id), ['grok']);
  assert.deepEqual(seatsIn(agents, 'night-desk').map((agent) => agent.id), ['architect', 'eggbot']);
  assert.equal(seatRoom({ presence: { status: 'online' } }), '');
  assert.equal(seatRoom(null), '');
  assert.equal(seatLine({ presence: { status: 'online', detail: 'in the room' } }, 2), 'online · 2 unread');
  assert.equal(seatLine({ presence: { status: 'idle', detail: '' } }), 'idle');
});

test('rooms: hearth holds a talker, the night desk lights after dark, porch and table stay as they were', (t) => {
  const dom = installDom(t);
  const view = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', '', view);
  const panel = dom.add('section', 'panel-room', view);
  const porch = dom.add('section', 'porch', view);
  porch.className = 'house-porch is-dim';
  const table = dom.add('section', 'table', view);
  table.className = 'house-table';
  const hearth = dom.add('house-hearth', '', view);
  const desk = dom.add('house-night-desk', '', view);

  const agents = [
    {
      id: 'claude', name: 'Claude Hub', initials: 'CH', color: '#d08a4c',
      presence: { status: 'asleep', detail: 'waiting on the Mac hub', room: 'porch' },
    },
    {
      id: 'gpt', name: 'ChatGPT Dot', initials: 'CD', color: '#3dbe86',
      presence: { status: 'online', detail: 'in the room', room: 'table' },
    },
    {
      id: 'grok', name: 'TOP DAWG', initials: 'TD', color: '#e2b34d',
      appearance: { ink: '#1a140e' },
      presence: { status: 'online', detail: 'in the room' },
      room: 'hearth',
    },
    {
      id: 'architect', name: 'Architect', initials: 'AR', color: '#7aa2f7',
      presence: { status: 'idle', detail: 'sketching' },
      whereabouts: 'night-desk',
    },
  ];
  const unread = { architect: 1 };

  paintHearth(hearth, { agents, unread });
  assert.equal(hearth.getAttribute('data-room'), 'hearth');
  assert.equal(hearth.classList.contains('is-lit'), false);
  assert.match(hearth.textContent, /Where people sit to talk or decide/);
  assert.match(hearth.textContent, /TOP DAWG · online · in the room/);
  assert.doesNotMatch(hearth.textContent, /Claude Hub|ChatGPT Dot|Architect/);
  const mark = hearth.querySelector('.mini');
  assert.equal(mark.textContent, 'TD');
  assert.equal(mark.style.getPropertyValue('background'), '#e2b34d');
  assert.equal(brief.parentNode, view);

  paintNightDesk(desk, { agents, unread, phase: 'night', doc: dom.body });
  assert.equal(desk.getAttribute('data-lit'), 'true');
  assert.equal(desk.classList.contains('is-lit'), true);
  assert.equal(desk.classList.contains('is-dim'), false);
  assert.match(desk.textContent, /What stays out after dark/);
  assert.match(desk.textContent, /Lamp on/);
  assert.match(desk.textContent, /Architect · idle · 1 unread/);
  assert.doesNotMatch(desk.textContent, /TOP DAWG|Claude Hub|ChatGPT Dot/);
  assert.equal(brief.parentNode, view);
  assert.equal(porch.className, 'house-porch is-dim');
  assert.equal(table.className, 'house-table');
  assert.equal(table.getAttribute('data-lit'), null);

  paintNightDesk(desk, { agents, unread, phase: 'afternoon', doc: dom.body });
  assert.equal(desk.getAttribute('data-lit'), 'false');
  assert.equal(desk.classList.contains('is-lit'), false);
  assert.equal(desk.classList.contains('is-dim'), true);
  assert.match(desk.textContent, /Lamp out/);
  assert.equal(brief.parentNode, view);
  assert.equal(brief.nextElementSibling, panel);
  assert.equal(porch.className, 'house-porch is-dim');
  assert.equal(table.className, 'house-table');
  assert.equal(hearth.classList.contains('is-lit'), false);

  paintHearth(hearth, { agents: [], unread: {} });
  assert.match(hearth.textContent, /No one is sitting/);
  paintNightDesk(desk, { agents: [], unread: {}, phase: 'last-light', doc: dom.body });
  assert.match(desk.textContent, /Lamp on/);
  assert.match(desk.textContent, /No one is at the desk/);
  assert.equal(brief.parentNode, view);
});

test('the lamp follows the phase, and a brief Warren already placed stays there', (t) => {
  const dom = installDom(t);
  const view = dom.add('section', 'view-home');
  const table = dom.add('section', 'room-table', view);
  table.setAttribute('data-room', 'table');
  const tableBody = dom.add('div', null, table);
  tableBody.setAttribute('data-room-body', 'table');
  const brief = dom.add('morning-brief', null, tableBody);
  brief.setAttribute('data-place', 'table');
  const desk = dom.add('section', 'room-night-desk', view);
  desk.setAttribute('data-room', 'night-desk');
  dom.add('h2', 'night-desk-title', desk);
  const lamp = dom.add('p', 'night-desk-lamp', desk);
  const papers = dom.add('div', 'night-desk-papers', desk);
  const line = dom.add('p', 'night-desk-paper-line', papers);
  dom.add('ul', 'night-desk-seats', desk);
  dom.add('p', 'night-desk-empty', desk);

  paintNightDesk(desk, { agents: [], unread: {}, phase: 'night' });
  assert.equal(brief.parentNode, tableBody);
  assert.equal(brief.getAttribute('data-place'), 'table');
  assert.equal(desk.getAttribute('data-lit'), 'true');
  assert.equal(desk.classList.contains('is-lit'), true);
  assert.equal(lamp.textContent, 'Lamp on');
  assert.equal(table.getAttribute('data-lit'), null);

  papers.append(brief);
  brief.setAttribute('data-place', 'night-desk');
  paintNightDesk(desk, { agents: [], unread: {}, phase: 'afternoon' });
  assert.equal(brief.parentNode, papers);
  assert.equal(desk.getAttribute('data-lit'), 'false');
  assert.equal(desk.classList.contains('is-dim'), true);
  assert.equal(lamp.textContent, 'Lamp out');
  assert.equal(line.hidden, true);
});

test('empty lines stay distinct, and every room uses one chip', (t) => {
  assert.deepEqual(ROOM_EMPTY, {
    porch: 'No one is on the porch.',
    table: 'No one is at the table.',
    hearth: 'No one is sitting.',
    'night-desk': 'No one is at the desk.',
  });
  assert.equal(new Set(Object.values(ROOM_EMPTY)).size, 4);

  const dom = installDom(t);
  const agent = {
    id: 'grok', name: 'TOP DAWG', initials: 'TD', color: '#e2b34d',
    appearance: { ink: '#1a140e' }, presence: { status: 'online', detail: 'in the room' },
  };
  const chips = ['porch', 'table', 'hearth', 'night-desk'].map((room) => {
    const list = dom.add('ul', `${room}-seats`);
    fillSeats(list, [{ ...agent, id: room }], { [room]: 0 });
    return list.querySelector('.house-seat');
  });
  assert.deepEqual(chips.map((chip) => chip.className), [
    'chip house-seat', 'chip house-seat', 'chip house-seat', 'chip house-seat',
  ]);
  assert.deepEqual(chips.map((chip) => chip.getAttribute('href')), [
    '#/agents/porch', '#/agents/table', '#/agents/hearth', '#/agents/night-desk',
  ]);
});

test('painting a merged room fills the empty line and does not build a second room', (t) => {
  const dom = installDom(t);
  const porch = dom.add('section', 'room-porch');
  porch.className = 'house-porch is-dim';
  const hearth = dom.add('section', 'room-hearth');
  hearth.className = 'house-room house-hearth';
  hearth.setAttribute('data-room', 'hearth');
  const title = dom.add('h2', 'hearth-title', hearth);
  title.textContent = 'Hearth';
  const purpose = dom.add('p', '', hearth);
  purpose.className = 'house-purpose';
  purpose.textContent = 'Where people sit to talk or decide.';
  const body = dom.add('div', '', hearth);
  body.className = 'house-room-body';
  body.setAttribute('data-room-body', 'hearth');
  const empty = dom.add('p', '', body);
  empty.className = 'hint house-empty';
  empty.textContent = ROOM_EMPTY.hearth;

  const desk = dom.add('section', 'room-night-desk');
  desk.className = 'house-room house-night-desk';
  desk.setAttribute('data-room', 'night-desk');
  const deskTitle = dom.add('h2', 'night-desk-title', desk);
  deskTitle.textContent = 'Night desk';
  const deskPurpose = dom.add('p', '', desk);
  deskPurpose.className = 'house-purpose';
  deskPurpose.textContent = 'What stays out after dark.';
  const lamp = dom.add('p', 'night-desk-lamp', desk);
  lamp.className = 'house-lamp';
  lamp.textContent = 'Lamp out';
  const papers = dom.add('div', 'night-desk-papers', desk);
  const paper = dom.add('p', 'night-desk-paper-line', papers);
  paper.className = 'house-empty hint';
  paper.textContent = 'The overnight brief sits here.';
  const deskBody = dom.add('div', '', desk);
  deskBody.className = 'house-room-body';
  deskBody.setAttribute('data-room-body', 'night-desk');
  const deskEmpty = dom.add('p', '', deskBody);
  deskEmpty.className = 'hint house-empty';
  deskEmpty.textContent = ROOM_EMPTY['night-desk'];

  paintHearth(hearth, { agents: [], unread: {} });
  assert.equal(hearth.querySelectorAll('h2').length, 1);
  assert.equal(purpose.textContent, 'Where people sit to talk or decide.');
  assert.equal(empty.textContent, 'No one is sitting.');
  assert.equal(empty.hidden, false);
  assert.equal(porch.className, 'house-porch is-dim');

  paintNightDesk(desk, { agents: [], unread: {}, phase: 'night' });
  assert.equal(desk.querySelectorAll('h2').length, 1);
  assert.equal(deskPurpose.textContent, 'What stays out after dark.');
  assert.equal(lamp.textContent, 'Lamp on');
  assert.equal(paper.textContent, 'The overnight brief sits here.');
  assert.equal(deskEmpty.textContent, 'No one is at the desk.');
  assert.equal(deskEmpty.hidden, false);

  const talker = {
    id: 'grok', name: 'TOP DAWG', initials: 'TD', color: '#e2b34d',
    appearance: { ink: '#1a140e' }, presence: { status: 'online', detail: 'in the room' },
    whereabouts: 'hearth',
  };
  paintHearth(hearth, { agents: [talker], unread: {} });
  const chip = hearth.querySelector('.house-seat');
  assert.equal(chip.className, 'chip house-seat');
  assert.equal(chip.getAttribute('href'), '#/agents/grok');
  assert.equal(empty.hidden, true);
  assert.equal(hearth.querySelectorAll('h2').length, 1);
  assert.equal(porch.className, 'house-porch is-dim');
});
