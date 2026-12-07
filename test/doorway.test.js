import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DOOR_MS, adeOf, atMenu, bindDoorway, doorTitle, entryFrom, playDoor } from '../src/ui/doorway.js';
import { installDom } from './helpers.js';

test('menu mode opens an artifact or a circle, and stays put inside the build view', () => {
  assert.equal(atMenu(''), true);
  assert.equal(atMenu('#/'), true);
  assert.equal(atMenu('#/inbox'), true);
  assert.equal(atMenu('#/agents/architect'), false);
  assert.equal(adeOf('#/agents/architect'), 'artifact');
  assert.equal(adeOf('#/threads/room-1'), 'circle');
  assert.equal(adeOf('#/inbox'), '');
  assert.deepEqual(entryFrom('#/', '#/agents/architect'), {
    kind: 'artifact',
    title: 'Opened the artifact.',
    color: '',
  });
  assert.equal(entryFrom('#/', '#/threads/room-1').kind, 'circle');
  assert.equal(entryFrom('#/', '#/threads/room-1').title, 'Joined the circle.');
  assert.equal(entryFrom('#/agents/architect', '#/threads/room-1'), null);
  assert.equal(entryFrom('#/', '#/inbox'), null);
  assert.equal(doorTitle({ getAttribute: () => 'Architect, napkin', textContent: 'Architect napkin' }, 'artifact'), 'Architect, napkin');
  assert.equal(doorTitle({ getAttribute: () => '', textContent: 'Shared thread' }, 'circle'), 'Joined the circle.');
});

test('the door has two leaves and does not play twice in one step', (t) => {
  const dom = installDom(t);
  const page = dom.add('html');
  document.documentElement = page;
  const link = dom.add('a');
  link.setAttribute('data-door', 'artifact');
  link.setAttribute('title', 'Architect, napkin');
  link.style.setProperty('--office', '#7aa2f7');
  document.location = { hash: '#/' };
  let now = 1_000;
  let entered = 0;
  let closed = null;
  const bound = bindDoorway(document, {
    now: () => now,
    setTimer: (fn) => { closed = fn; return 1; },
    onEnter: () => { entered += 1; },
  });
  assert.equal(bound.onClick({ target: link }), true);
  assert.equal(entered, 1);
  assert.equal(page.classList.contains('is-doorway'), true);
  assert.equal(page.getAttribute('data-door'), 'artifact');
  const door = document.getElementById('doorway');
  assert.equal(door.classList.contains('is-open'), true);
  assert.equal(door.children.length, 2);
  document.location.hash = '#/agents/architect';
  bound.onHash();
  assert.equal(entered, 1);
  now += DOOR_MS;
  document.location.hash = '#/';
  bound.onHash();
  document.location.hash = '#/threads/daily';
  bound.onHash();
  assert.equal(entered, 2);
  assert.equal(page.getAttribute('data-door'), 'circle');
  closed();
  assert.equal(document.getElementById('doorway'), null);
  assert.equal(page.classList.contains('is-doorway'), false);
  const css = fs.readFileSync(new URL('../src/ui/doorway.css', import.meta.url), 'utf8');
  assert.match(css, /@keyframes door-left/);
  assert.match(css, /@keyframes door-right/);
  assert.match(css, /@keyframes door-step/);
  assert.match(css, /clip-path: inset\(7% 46% 7% 46%\)/);
  playDoor(document, { kind: 'artifact' });
  assert.equal(document.getElementById('doorway').children.length, 2);
});
