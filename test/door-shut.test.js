import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOOR_MS } from '../src/ui/doorway.js';
import { DOOR_SHUT, bindDoorShut, postDoorShut, roomTranscript } from '../src/ui/door-shut.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the door swing finishes as one line in the room, and the address stays', (t) => {
  const dom = installDom(t);
  const page = dom.add('html');
  document.documentElement = page;
  const transcript = dom.add('div', 'house-transcript');
  transcript.setAttribute('role', 'log');
  const log = dom.add('div', 'log');
  const link = dom.add('button');
  link.setAttribute('data-door', 'circle');
  link.textContent = 'Shared thread';
  document.location = { hash: '#/' };
  let now = 1_000;
  let entered = 0;
  const timers = [];
  const bound = bindDoorShut(document, {
    now: () => now,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    onEnter: () => { entered += 1; },
  });

  assert.equal(bound.onClick({ target: link }), true);
  assert.equal(entered, 1);
  assert.equal(page.classList.contains('is-doorway'), true);
  assert.equal(page.getAttribute('data-door'), 'circle');
  assert.equal(document.getElementById('doorway').children.length, 2);
  assert.equal(transcript.children.length, 0);
  assert.equal(log.children.length, 0);
  assert.equal(document.location.hash, '#/');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, DOOR_MS);

  timers[0].fn();
  assert.equal(document.getElementById('doorway'), null);
  assert.equal(page.classList.contains('is-doorway'), false);
  assert.equal(page.hasAttribute('data-door'), false);
  assert.equal(transcript.children.length, 1);
  assert.equal(log.children.length, 0);
  const line = transcript.children[0];
  assert.equal(line.className, 'msg agent house-voice');
  assert.equal(line.dataset.speaker, 'TOP DAWG');
  assert.equal(line.querySelector('b').textContent, 'TOP DAWG');
  assert.equal(line.querySelectorAll('p').length, 1);
  assert.equal(line.querySelector('p').textContent, DOOR_SHUT);
  assert.equal(transcript.textContent.includes('@'), false);
  assert.equal(transcript.textContent.includes('Warren'), false);
  assert.equal(document.location.hash, '#/');

  assert.equal(bound.onClick({ target: link }), false);
  assert.equal(timers.length, 1);
  assert.equal(transcript.children.length, 1);
  bound.onHash();
  assert.equal(document.location.hash, '#/');
  assert.equal(timers.length, 1);

  now += DOOR_MS;
  document.location.hash = '#/threads/daily';
  bound.onHash();
  assert.equal(document.location.hash, '#/threads/daily');
  assert.equal(timers.length, 2);
  assert.equal(transcript.children.length, 1);
  timers[1].fn();
  assert.equal(transcript.children.length, 2);
  assert.equal(transcript.children[1].querySelector('p').textContent, DOOR_SHUT);
  assert.equal(log.children.length, 0);
  assert.equal(document.location.hash, '#/threads/daily');
});

test('a room with no house transcript gets the line in the message log', (t) => {
  const dom = installDom(t);
  const page = dom.add('html');
  document.documentElement = page;
  const log = dom.add('div', 'log');
  const link = dom.add('a');
  link.setAttribute('data-door', 'artifact');
  link.setAttribute('title', 'Architect, napkin');
  document.location = { hash: '#/' };
  const timers = [];
  const bound = bindDoorShut(document, {
    now: () => 5_000,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return 1; },
  });
  assert.equal(roomTranscript(document), log);
  assert.equal(bound.onClick({ target: link }), true);
  assert.equal(log.children.length, 0);
  assert.equal(document.location.hash, '#/');
  timers[0].fn();
  assert.equal(log.children.length, 1);
  assert.equal(log.querySelector('p').textContent, DOOR_SHUT);
  assert.equal(document.location.hash, '#/');
  assert.equal(postDoorShut(document).querySelector('p').textContent, DOOR_SHUT);
  assert.equal(log.children.length, 2);
});

test('a missing room does not invent a line or move the address', (t) => {
  const dom = installDom(t);
  dom.add('html');
  document.documentElement = document.body;
  document.location = { hash: '#/inbox' };
  assert.equal(roomTranscript(document), null);
  assert.equal(postDoorShut(document), null);
  assert.equal(document.location.hash, '#/inbox');
  const timers = [];
  const bound = bindDoorShut(document, {
    now: () => 9_000,
    setTimer: (fn) => { timers.push(fn); return 1; },
  });
  const idle = dom.add('button');
  idle.textContent = 'Stay';
  assert.equal(bound.onClick({ target: idle }), false);
  assert.equal(timers.length, 0);
  assert.equal(document.location.hash, '#/inbox');
});

test('the room calls the doorway and leaves its functions and the address alone', () => {
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'src/api/routes.js'), 'utf8');
  const source = fs.readFileSync(path.join(root, 'src/ui/door-shut.js'), 'utf8');
  const door = fs.readFileSync(path.join(root, 'src/ui/doorway.js'), 'utf8');
  const held = app.indexOf('bindArtifactRoom(document');
  const doorway = app.indexOf('bindDoorway(document, doorSwingOptions(document');
  assert.ok(held >= 0 && doorway >= 0 && held < doorway);
  assert.match(routes, /\/ui\/door-shut\.js/);
  assert.match(source, /bindDoorway\(/);
  assert.match(source, /postHouseLine\(DOOR_SHUT/);
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(source.includes('speakHouseLine'), false);
  assert.equal(door.includes(DOOR_SHUT), false);
  assert.equal(door.includes('postDoorShut'), false);
  assert.equal(door.includes('postHouseLine'), false);
  assert.equal(door.includes('doorSwingOptions'), false);
});
