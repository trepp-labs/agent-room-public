import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindArtifactRoom } from '../src/ui/artifact-room.js';
import { renderHouseGlance } from '../src/ui/house-glance.js';
import { rosterButton } from '../src/ui/roster.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function click(target) {
  const event = {
    target,
    defaultPrevented: false,
    preventDefault() { event.defaultPrevented = true; },
    stopImmediatePropagation() { event.immediateStopped = true; },
  };
  return event;
}

function officeTile(dom, id) {
  const tile = dom.add('a');
  tile.className = 'office';
  tile.setAttribute('data-door', 'artifact');
  tile.setAttribute('href', `#/agents/${id}`);
  tile.setAttribute('data-office', id);
  tile.setAttribute('title', 'Architect, napkin');
  return tile;
}

function glanceChip(dom, id) {
  const glance = dom.add('section');
  dom.add('div', '', glance).className = 'glance-seats';
  dom.add('ul', '', glance).className = 'glance-marks';
  renderHouseGlance(glance, { seats: [{ id, name: 'Scout', initials: 'SC', color: '#e06ca0' }], marks: {} });
  return glance.querySelector('.glance-seat');
}

function rosterRow(dom, id) {
  const row = rosterButton({ id, name: 'Floor Steward', initials: 'FS', color: '#c084fc' }, 'idle');
  dom.body.append(row);
  return row;
}

function profileLink() {
  return document.getElementById('artifact-room').querySelector('.artifact-room-profile');
}

test('every seat entry point offers a real Open profile link', (t) => {
  const dom = installDom(t);
  location.hash = '#/';
  const room = bindArtifactRoom(document);
  for (const [entry, make, id] of [
    ['office tile', officeTile, 'architect'],
    ['glance chip', glanceChip, 'scout'],
    ['roster row', rosterRow, 'steward'],
  ]) {
    const event = click(make(dom, id));
    assert.equal(room.onClick(event), true, entry);
    assert.equal(event.defaultPrevented, true, entry);
    const link = profileLink();
    assert.ok(link, `${entry} has a profile link`);
    assert.equal(link.nodeName, 'A', entry);
    assert.equal(link.getAttribute('href'), `#/agents/${id}`, entry);
    assert.equal(link.textContent, 'Open profile', entry);
    assert.equal(link.hasAttribute('tabindex'), false, `${entry}: reachable by Tab`);
    assert.equal(link.getAttribute('data-door'), null, `${entry}: the room does not catch its own link`);
    assert.equal(room.onClick(click(link)), false, `${entry}: the link click is not swallowed`);
    assert.equal(location.hash, '#/', `${entry}: opening the dialog does not route`);
  }
});

test('following the link closes the dialog and leaves the navigation to the browser', (t) => {
  const dom = installDom(t);
  const timers = [];
  document.defaultView = { setTimeout: (fn) => timers.push(fn) };
  const room = bindArtifactRoom(document);
  room.onClick(click(rosterRow(dom, 'steward')));
  const frame = document.getElementById('artifact-room');
  const link = profileLink();
  const event = click(link);
  link.onclick(event);
  assert.equal(event.defaultPrevented, false, 'the href is followed');
  assert.equal(frame.hidden, true);
  assert.equal(link.parentNode?.className, 'artifact-room-body', 'the link stays in the page until the click is done');
  for (const run of timers) run();
  assert.equal(frame.querySelector('.artifact-room-profile'), null);
});

test('focus lands on the profile heading once the router draws it', (t) => {
  const dom = installDom(t);
  const watchers = [];
  document.defaultView = {
    setTimeout() {},
    MutationObserver: class {
      constructor(fn) { this.fn = fn; watchers.push(this); }
      observe(node) { this.node = node; }
      disconnect() { this.off = true; }
    },
  };
  const profile = dom.add('div', 'profile');
  const old = dom.add('article', '', profile);
  old.className = 'identity';
  const oldHeading = dom.add('h2', '', old);
  oldHeading.focus = () => assert.fail('the old seat heading must not take focus');
  const room = bindArtifactRoom(document);
  room.onClick(click(glanceChip(dom, 'scout')));
  profileLink().onclick(click(profileLink()));
  assert.equal(watchers.length, 1);
  watchers[0].fn();
  assert.equal(watchers[0].off, undefined, 'still waiting for the new profile');
  profile.replaceChildren();
  const identity = dom.add('article', '', profile);
  identity.className = 'identity';
  const heading = dom.add('h2', '', identity);
  let focused = 0;
  heading.focus = () => { focused += 1; };
  watchers[0].fn();
  assert.equal(focused, 1);
  assert.equal(heading.getAttribute('tabindex'), '-1');
  assert.equal(watchers[0].off, true);
});

test('odd seat ids get no profile link, and Escape and Close still work', (t) => {
  const dom = installDom(t);
  const room = bindArtifactRoom(document);
  for (const id of ['Scout', '../x', 'a b', 'x"y', '9lives', '', 'a'.repeat(65)]) {
    const chip = dom.add('button');
    chip.setAttribute('data-door', 'artifact');
    chip.setAttribute('data-agent', id);
    chip.textContent = 'Seat';
    assert.equal(room.onClick(click(chip)), true, JSON.stringify(id));
    assert.equal(profileLink(), null, JSON.stringify(id));
  }
  const frame = document.getElementById('artifact-room');
  room.onClick(click(officeTile(dom, 'architect')));
  assert.ok(profileLink());
  assert.equal(room.onKey({ key: 'Escape', preventDefault() {} }), true);
  assert.equal(frame.hidden, true);
  assert.equal(profileLink(), null);
  room.onClick(click(officeTile(dom, 'architect')));
  document.getElementById('artifact-room-close').onclick();
  assert.equal(frame.hidden, true);
});

test('the profile link loads after the profile fetch and keeps the role and tell lines', async (t) => {
  const dom = installDom(t);
  const room = bindArtifactRoom(document, { api: () => ({ name: 'Scout', role: 'The options', tell: 'Two real leads.' }) });
  room.onClick(click(glanceChip(dom, 'scout')));
  await Promise.resolve();
  const body = document.getElementById('artifact-room').querySelector('.artifact-room-body');
  assert.equal(body.querySelectorAll('p').length, 2);
  assert.equal(body.lastElementChild.className, 'artifact-room-profile');
  assert.equal(body.querySelectorAll('.artifact-room-profile').length, 1);
});

test('the link style meets contrast and tap size, and the module still never writes the hash', () => {
  const css = fs.readFileSync(path.join(root, 'src/ui/artifact-room.css'), 'utf8');
  const rule = css.match(/\.artifact-room-profile\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /color:\s*var\(--text\)/);
  assert.ok(Number(rule.match(/min-height:\s*(\d+)px/)?.[1]) >= 24);
  assert.ok(Number(rule.match(/min-width:\s*(\d+)px/)?.[1]) >= 24);
  const source = fs.readFileSync(path.join(root, 'src/ui/artifact-room.js'), 'utf8');
  assert.equal(source.includes('location.hash'), false);
  assert.match(source, /encodeURIComponent\(id\)/);
});
