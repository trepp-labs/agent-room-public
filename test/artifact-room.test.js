import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactFrom, bindArtifactRoom, closeArtifact, openArtifact } from '../src/ui/artifact-room.js';
import { bindDoorway } from '../src/ui/doorway.js';
import { renderHouseGlance } from '../src/ui/house-glance.js';
import { rosterButton } from '../src/ui/roster.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function click(target, extra = {}) {
  const event = {
    target,
    button: 0,
    defaultPrevented: false,
    immediateStopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event.stopped = true; },
    stopImmediatePropagation() { event.immediateStopped = true; event.stopped = true; },
    ...extra,
  };
  return event;
}

test('an artifact click opens in the room and does not replace the page', (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const link = dom.add('a', '', home);
  link.setAttribute('data-door', 'artifact');
  link.setAttribute('href', '#/agents/architect');
  link.setAttribute('title', 'Architect, napkin');
  const word = dom.add('span', '', link);
  word.className = 'office-word';
  word.textContent = 'napkin';
  location.hash = '#/';
  let entered = 0;
  const room = bindArtifactRoom(document);
  const door = bindDoorway(document, {
    onEnter() { entered += 1; },
    now: () => 1_000,
    setTimer() { return 1; },
  });
  const event = click(word);
  for (const listen of [room.onClick, door.onClick]) {
    listen(event);
    if (event.immediateStopped) break;
  }
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.immediateStopped, true);
  assert.equal(entered, 0);
  assert.equal(location.hash, '#/');
  assert.equal(home.hidden, false);
  const frame = document.getElementById('artifact-room');
  assert.equal(frame.hidden, false);
  assert.equal(frame.getAttribute('role'), 'dialog');
  assert.equal(frame.parentNode, document.body);
  assert.equal(document.getElementById('artifact-room-title').textContent, 'Architect, napkin');
  assert.equal(frame.querySelector('p').textContent, 'napkin');
  assert.equal(frame.querySelector('iframe'), null);
  assert.equal(frame.dataset.artifact, 'architect');

  const shelf = dom.add('a');
  shelf.setAttribute('data-door', 'artifact');
  shelf.setAttribute('href', 'http://127.0.0.1:4310/room');
  shelf.setAttribute('target', '_blank');
  shelf.textContent = 'Open it';
  const row = dom.add('li');
  row.className = 'shelf-row';
  const name = dom.add('strong', '', row);
  name.textContent = 'Agent Room';
  row.append(shelf);
  const shelfEvent = click(shelf);
  assert.equal(room.onClick(shelfEvent), true);
  assert.equal(shelfEvent.defaultPrevented, true);
  assert.equal(location.hash, '#/');
  const view = frame.querySelector('iframe');
  assert.equal(view.getAttribute('src'), 'http://127.0.0.1:4310/room');
  assert.equal(view.getAttribute('sandbox'), 'allow-forms allow-same-origin allow-scripts');
  assert.equal(view.getAttribute('sandbox').includes('allow-top-navigation'), false);
  assert.equal(document.getElementById('artifact-room-title').textContent, 'Agent Room');
  assert.equal(document.body.querySelectorAll('#artifact-room').length, 1);

  const evil = dom.add('a');
  evil.setAttribute('data-door', 'artifact');
  evil.setAttribute('href', 'https://evil.test/leave');
  evil.textContent = 'Leave';
  assert.equal(room.onClick(click(evil)), true);
  assert.equal(location.hash, '#/');
  assert.equal(frame.querySelector('iframe'), null);
  assert.equal(document.getElementById('artifact-room-title').textContent, 'Leave');

  document.getElementById('artifact-room-close').onclick();
  assert.equal(frame.hidden, true);
  assert.equal(frame.querySelector('iframe'), null);
  assert.equal(home.hidden, false);
  assert.equal(location.hash, '#/');

  openArtifact(document, artifactFrom(link));
  assert.equal(frame.hidden, false);
  assert.equal(room.onKey({ key: 'Escape', preventDefault() {} }), true);
  assert.equal(frame.hidden, true);
  assert.equal(room.onKey({ key: 'Escape', preventDefault() {} }), false);
  assert.equal(room.onKey({ key: 'Enter' }), false);

  const circle = dom.add('button');
  circle.setAttribute('data-door', 'circle');
  const circleEvent = click(circle);
  assert.equal(room.onClick(circleEvent), false);
  assert.equal(circleEvent.defaultPrevented, false);
  assert.equal(circleEvent.immediateStopped, false);
});

test('a seat button opens in the room without writing the hash', async (t) => {
  const dom = installDom(t);
  location.hash = '#/inbox';
  const glance = dom.add('section', 'house-glance');
  dom.add('div', '', glance).className = 'glance-seats';
  dom.add('ul', '', glance).className = 'glance-marks';
  renderHouseGlance(glance, {
    seats: [{ id: 'scout', name: 'Scout', initials: 'SC', color: '#e06ca0', live: false }],
    marks: {},
  });
  const seat = glance.querySelector('.glance-seat');
  assert.equal(seat.getAttribute('data-agent'), 'scout');
  assert.equal(seat.onclick ?? null, null);
  const roster = rosterButton({ id: 'steward', name: 'Floor Steward', initials: 'FS', color: '#c084fc' }, 'idle');
  assert.equal(roster.getAttribute('data-agent'), 'steward');
  let asked = '';
  const room = bindArtifactRoom(document, {
    api(url) {
      asked = url;
      return { name: 'Scout', role: 'The options', tell: 'Two real leads.' };
    },
  });
  assert.equal(room.onClick(click(seat)), true);
  assert.equal(location.hash, '#/inbox');
  assert.equal(asked, '/api/agents/scout');
  await Promise.resolve();
  const frame = document.getElementById('artifact-room');
  assert.equal(frame.querySelector('h2').textContent, 'Scout');
  assert.equal(frame.querySelectorAll('p').length, 2);
  assert.equal(frame.querySelector('p').textContent, 'The options');
  closeArtifact(document);
  assert.equal(room.onClick(click(roster)), true);
  assert.equal(location.hash, '#/inbox');
  assert.equal(frame.dataset.artifact, 'steward');
});

test('the room wires the artifact open ahead of the door', () => {
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/ui/artifact-room.css'), 'utf8');
  const source = fs.readFileSync(path.join(root, 'src/ui/artifact-room.js'), 'utf8');
  const glance = fs.readFileSync(path.join(root, 'src/ui/house-glance.js'), 'utf8');
  const held = app.indexOf('bindArtifactRoom(document');
  const door = app.indexOf('bindDoorway(document');
  assert.ok(held >= 0 && door >= 0 && held < door);
  assert.equal(app.includes('button.onclick = () => { location.hash = `#/agents/'), false);
  assert.match(page, /href="\/ui\/artifact-room\.css"/);
  assert.match(css, /\.artifact-room\s*\{[^}]*position:\s*fixed/);
  assert.doesNotMatch(css, /\.artifact-room\s*\{[^}]*inset:\s*0/);
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(glance.includes('location.hash'), false);
  assert.equal(fs.readFileSync(path.join(root, 'src/ui/doorway.js'), 'utf8').includes('openArtifact'), false);
  assert.equal(fs.readFileSync(path.join(root, 'src/ui/tableau.js'), 'utf8').includes('openArtifact'), false);
});
