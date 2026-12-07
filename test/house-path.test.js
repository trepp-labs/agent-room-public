import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';
import { bindArtifactRoom } from '../src/ui/artifact-room.js';
import { bindCirclePresence } from '../src/ui/circle-presence.js';
import { JOINED_LINE, startCircleJoin } from '../src/ui/circle-join.js';
import { circleStep } from '../src/ui/circle-step.js';
import { atMenu, bindDoorway, entryFrom } from '../src/ui/doorway.js';
import { speakHouseLine } from '../src/ui/house-voice.js';
import { placeStay, stayKind } from '../src/ui/stay.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINE = 'The house is open. The brief is on the table.';

function click(target) {
  const event = {
    target,
    button: 0,
    defaultPrevented: false,
    preventDefault() { event.defaultPrevented = true; },
    stopImmediatePropagation() { event.immediateStopped = true; },
  };
  return event;
}

test('one house path keeps the room, joins the circle, and speaks with Kokoro', async (t) => {
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const boot = app.slice(app.indexOf('async function boot'));
  const joinAt = boot.indexOf('await startCircleJoin');
  const bindAt = boot.indexOf('bindCirclePresence(document, { api })');
  assert.ok(joinAt >= 0);
  assert.ok(bindAt > joinAt);
  const voice = fs.readFileSync(path.join(root, 'src/api/lane12-voice.js'), 'utf8');
  assert.match(voice, /af_heart/);
  assert.match(voice, /\.local', 'bin', 'read-aloud'/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-path-'));
  const spoke = path.join(dir, 'spoke.json');
  const reader = path.join(dir, 'read-aloud');
  fs.writeFileSync(reader, `#!/usr/bin/env node
const fs = require('fs');
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { text += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(spoke)}, JSON.stringify({ args: process.argv.slice(2), text }));
});
`, { mode: 0o755 });
  const server = createServer({
    dataDir: dir,
    registry: loadRegistry({ dataDir: dir }),
    voiceOptions: { readerBin: reader },
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://${HOST}:${server.address().port}`;
  const api = async (url, { method = 'GET', body } = {}) => {
    const response = await fetch(base + url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || response.statusText);
    return data;
  };

  const dom = installDom(t);
  const page = dom.add('html');
  document.documentElement = page;
  const home = dom.add('section', 'view-home');
  const house = dom.add('section', 'house', home);
  const hearth = dom.add('section', '', house);
  hearth.setAttribute('data-room', 'hearth');
  const box = dom.add('div', 'house-circle', hearth);
  const button = dom.add('button', 'join-circle', box);
  button.textContent = 'Join the circle';
  const status = dom.add('p', 'circle-status', box);
  const agentView = dom.add('section', 'view-agent');
  const threadView = dom.add('section', 'view-thread');
  agentView.hidden = true;
  threadView.hidden = true;
  location.hash = '#/';

  const agents = await api('/api/agents');
  const ids = agents.map((agent) => agent.id);
  const here = '#/agents/grok';
  assert.equal(atMenu('#/'), true);
  assert.equal(stayKind('#/', here, true), 'artifact');
  assert.equal(placeStay(document, 'artifact'), true);
  assert.equal(page.classList.contains('is-held'), true);
  assert.equal(page.getAttribute('data-held'), 'artifact');
  assert.equal(home.hidden, false);
  assert.equal(house.hidden, false);
  assert.equal(house.parentNode, home);

  await startCircleJoin({ api, root: house });
  assert.equal(status.textContent, '');
  await button.onclick();
  assert.equal(status.textContent, JOINED_LINE);
  assert.equal(box.getAttribute('data-joined'), 'true');
  assert.equal(location.hash, '#/');
  assert.equal(home.hidden, false);
  assert.equal(house.hidden, false);

  const strip = await bindCirclePresence(document, { api });
  assert.equal(strip.parentNode, box);
  assert.equal(strip.hidden, false);
  assert.equal(location.hash, '#/');
  assert.equal(home.hidden, false);
  assert.equal(strip.querySelector('a'), null);
  assert.equal(strip.querySelector('[href]'), null);
  const chips = [...strip.querySelectorAll('.circle-seat')];
  assert.deepEqual(chips.map((chip) => chip.getAttribute('data-id')), ids);
  const architect = chips.find((chip) => chip.getAttribute('data-id') === 'architect');
  assert.equal(architect.querySelector('.circle-seat-name').textContent, 'Architect');
  assert.equal(architect.getAttribute('data-voice'), 'Rishi');

  const next = circleStep('seat', ids, 'grok', 'next');
  const previous = circleStep('seat', ids, 'grok', 'previous');
  assert.equal(next.id, 'architect');
  assert.equal(previous.id, 'gpt');
  assert.equal(entryFrom(here, next.hash), null);
  assert.equal(entryFrom(here, previous.hash), null);
  assert.equal(atMenu(next.hash), false);
  assert.equal(stayKind(here, next.hash, false), '');
  assert.equal(stayKind(here, next.hash, true), 'artifact');
  assert.equal(placeStay(document, 'artifact'), true);
  location.hash = next.hash;
  assert.equal(home.hidden, false);
  assert.equal(house.hidden, false);
  assert.equal(house.parentNode, home);
  const back = circleStep('seat', ids, next.id, 'previous');
  assert.equal(back.hash, here);
  assert.equal(stayKind(next.hash, back.hash, true), 'artifact');
  assert.equal(placeStay(document, 'artifact'), true);
  location.hash = back.hash;
  assert.equal(page.getAttribute('data-held'), 'artifact');
  assert.equal(home.hidden, false);

  const link = dom.add('a', '', house);
  link.setAttribute('data-door', 'artifact');
  link.setAttribute('href', '#/agents/architect');
  link.setAttribute('title', 'Architect, napkin');
  const word = dom.add('span', '', link);
  word.className = 'office-word';
  word.textContent = 'napkin';
  let entered = 0;
  const opened = bindArtifactRoom(document);
  const door = bindDoorway(document, {
    onEnter() { entered += 1; },
    now: () => 1_000,
    setTimer() { return 1; },
  });
  const event = click(word);
  opened.onClick(event);
  if (!event.immediateStopped) door.onClick(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(entered, 0);
  assert.equal(location.hash, here);
  const frame = document.getElementById('artifact-room');
  assert.equal(frame.hidden, false);
  assert.equal(frame.parentNode, document.body);
  assert.equal(frame.querySelector('#artifact-room-title').textContent, 'Architect, napkin');
  assert.equal(frame.querySelector('p').textContent, 'napkin');
  assert.equal(home.hidden, false);
  assert.equal(house.hidden, false);

  const spoken = await speakHouseLine(LINE, {
    voice: { agent: 'grok', path: '/api/voice/speak' },
    speak: async (agent, text) => {
      const response = await fetch(`${base}/api/voice/speak`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent, text }),
      });
      assert.equal(response.status, 204);
      assert.equal(await response.text(), '');
    },
  });
  assert.equal(spoken, true);
  const heard = JSON.parse(fs.readFileSync(spoke, 'utf8'));
  assert.deepEqual(heard.args, ['--voice', 'af_heart']);
  assert.equal(heard.text, LINE);
  for (const name of ['Rishi', 'Moira', 'Karen', 'Tessa', 'Samantha', 'Daniel', 'Alex']) {
    assert.equal(heard.args.includes(name), false);
    assert.equal(heard.text.includes(name), false);
  }
  assert.equal(home.hidden, false);
  assert.equal(house.parentNode, home);

  const pageResponse = await fetch(`${base}/`);
  assert.equal(pageResponse.status, 200);
  assert.match(await pageResponse.text(), /href="\/ui\/circle-presence\.css"/);
  const style = await fetch(`${base}/ui/circle-presence.css`);
  assert.equal(style.status, 200);
  const script = await fetch(`${base}/ui/circle-presence.js`);
  assert.equal(script.status, 200);
  assert.match(await script.text(), /export function bindCirclePresence/);
});
