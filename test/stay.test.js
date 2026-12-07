import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nextScene, placeStay, stayKind } from '../src/ui/stay.js';
import { installDom } from './helpers.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

test('a menu open keeps the house and names the destination', () => {
  assert.equal(stayKind('#/', '#/agents/architect', true), 'artifact');
  assert.equal(stayKind('#/', '#/threads/room-1', true), 'circle');
  assert.equal(stayKind('#/inbox', '#/agents/architect', false), 'artifact');
  assert.equal(stayKind('#/', '#/threads/room-1', false), 'circle');
  assert.equal(stayKind('#/agents/architect', '#/agents/architect', false), '');
  assert.equal(stayKind('#/agents/architect', '#/threads/daily', false), '');
  assert.equal(stayKind('#/agents/architect', '#/threads/daily', true), 'circle');
  assert.equal(stayKind('#/agents/architect', '#/agents/architect', true), 'artifact');
  assert.equal(stayKind('#/', '#/inbox', true), '');
  assert.equal(stayKind('#/', '#/', true), '');
  assert.equal(stayKind('', '#/', false), '');
  assert.equal(nextScene('artifact', 'agent', '#/agents/architect'), true);
  assert.equal(nextScene('circle', 'thread', '#/threads/daily'), true);
  assert.equal(nextScene('', 'home', '#/'), true);
  assert.equal(nextScene('', 'room-inbox', '#/inbox'), true);
  assert.equal(nextScene('', 'agent', '#/agents/architect'), false);
  assert.equal(nextScene('', 'thread', '#/threads/daily'), false);
  assert.equal(nextScene('', 'acp', '#/acp'), false);
});

test('the destination is shown inside the house, and the house is not hidden', (t) => {
  const dom = installDom(t);
  const page = dom.add('html');
  document.documentElement = page;
  const home = dom.add('section', 'view-home');
  const agent = dom.add('section', 'view-agent');
  const thread = dom.add('section', 'view-thread');
  const inbox = dom.add('section', 'view-room-inbox');
  const acp = dom.add('section', 'view-acp');
  const house = dom.add('section', 'house', home);
  home.hidden = true;
  agent.hidden = false;
  thread.hidden = true;
  assert.equal(placeStay(document, 'artifact'), true);
  assert.equal(page.classList.contains('is-held'), true);
  assert.equal(page.getAttribute('data-held'), 'artifact');
  assert.equal(home.hidden, false);
  assert.equal(agent.hidden, false);
  assert.equal(thread.hidden, true);
  assert.equal(inbox.hidden, true);
  assert.equal(acp.hidden, true);
  assert.equal(house.hidden, false);
  assert.equal(house.parentNode, home);
  assert.equal(placeStay(document, 'circle'), true);
  assert.equal(home.hidden, false);
  assert.equal(agent.hidden, true);
  assert.equal(thread.hidden, false);
  assert.equal(page.getAttribute('data-held'), 'circle');
  home.hidden = true;
  assert.equal(placeStay(document, ''), false);
  assert.equal(page.classList.contains('is-held'), false);
  assert.equal(page.getAttribute('data-held'), null);
  assert.equal(home.hidden, true);
  const css = fs.readFileSync(new URL('../src/ui/stay.css', import.meta.url), 'utf8');
  assert.match(css, /html\.is-held #view-agent:not\(\[hidden\]\)/);
  assert.match(css, /html\.is-held #view-thread:not\(\[hidden\]\)/);
  assert.match(css, /position:\s*absolute/);
  assert.match(css, /html\.is-held body:has\(#view-agent:not\(\[hidden\]\)\)[\s\S]*height:\s*100%/);
  assert.doesNotMatch(css, /#view-home[^{]*\{[^}]*display:\s*none/);
  assert.doesNotMatch(css, /#house[^{]*\{[^}]*display:\s*none/);
  const html = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /href="\/ui\/stay\.css"/);
  const routes = fs.readFileSync(new URL('../src/api/routes.js', import.meta.url), 'utf8');
  assert.match(routes, /\/ui\/stay\.js/);
  assert.match(routes, /\/ui\/stay\.css/);
});

test('the entrance serves the in-place scene', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stay-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /href="\/ui\/stay\.css"/);
    const css = await fetch(`${base}/ui/stay.css`);
    assert.equal(css.status, 200);
    assert.match(await css.text(), /html\.is-held/);
    const js = await fetch(`${base}/ui/stay.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /export function placeStay/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
