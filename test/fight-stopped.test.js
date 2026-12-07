import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { FADE_MS, FIGHT_STOPPED } from '../src/ui/fade-banner.js';
import { paperHoldsStopped, placeFightStopped, watchFightStopped } from '../src/ui/fight-stopped.js';
import { installDom } from './helpers.js';

function hearth(dom, { stopped = false, word = 'stopped' } = {}) {
  const section = dom.add('section');
  const paper = dom.add('article', 'hearth-paper', section);
  const line = dom.add('p', 'hearth-stopped-line', paper);
  line.textContent = word;
  line.setAttribute('data-stopped', stopped ? 'true' : 'false');
  const idea = dom.add('span', 'hearth-idea', paper);
  idea.textContent = 'Keep the kettle.';
  return { section, paper, line };
}

test('the word on an open paper does not raise the line', (t) => {
  const dom = installDom(t);
  const { paper } = hearth(dom);
  assert.equal(paperHoldsStopped(), false);
  assert.equal(placeFightStopped(), null);
  assert.equal(paper.textContent.includes(FIGHT_STOPPED), false);
  assert.equal(dom.body.querySelector('.fight-stopped'), null);
});

test('a stopped paper puts Fight stopped above itself, then the line fades', (t) => {
  const dom = installDom(t);
  const { paper } = hearth(dom, { stopped: true });
  let remove = null;
  const banner = placeFightStopped(dom.body.ownerDocument ?? globalThis.document, {
    reduced: false,
    setTimer: (fn) => { remove = fn; return { unref() {} }; },
  });
  assert.equal(FIGHT_STOPPED, 'Fight stopped.');
  assert.equal(banner.textContent, FIGHT_STOPPED);
  assert.equal(banner.getAttribute('role'), 'status');
  assert.equal(banner.getAttribute('data-banner'), 'fight');
  assert.equal(banner.className, 'fight-stopped');
  assert.equal(banner.querySelector('button'), null);
  assert.equal(banner.onclick, undefined);
  assert.equal(paper.querySelector('.fight-stopped'), null);
  assert.equal(paper.textContent.includes(FIGHT_STOPPED), false);
  const siblings = paper.parentNode.children;
  assert.equal(siblings[siblings.indexOf(paper) - 1], banner);
  assert.equal(placeFightStopped(globalThis.document, { reduced: false, setTimer: () => { throw new Error('again'); } }), null);
  assert.equal(dom.body.querySelectorAll('.fight-stopped').length, 1);
  remove();
  assert.equal(dom.body.querySelector('.fight-stopped'), null);
  assert.equal(paper.textContent.includes('Keep the kettle.'), true);
  assert.equal(FADE_MS, 4200);
});

test('a different word does not count, and reduced motion leaves the line still', (t) => {
  const dom = installDom(t);
  const { line, paper } = hearth(dom, { stopped: true, word: 'halt' });
  assert.equal(paperHoldsStopped(), false);
  assert.equal(placeFightStopped(globalThis.document, { reduced: true }), null);
  line.textContent = 'stopped';
  let removed = false;
  const banner = placeFightStopped(globalThis.document, {
    reduced: true,
    setTimer: () => { removed = true; return 1; },
  });
  assert.equal(removed, false);
  assert.equal(banner.textContent, 'Fight stopped.');
  assert.equal(paper.querySelector('.fight-stopped'), null);
  assert.equal(banner.parentNode, paper.parentNode);
});

test('the watch places the line when the paper comes to hold the word', (t) => {
  const dom = installDom(t);
  const seen = [];
  globalThis.MutationObserver = class {
    constructor(fn) { this.fn = fn; seen.push(this); }
    observe() {}
    disconnect() {}
  };
  t.after(() => { delete globalThis.MutationObserver; });
  const { line } = hearth(dom);
  let remove = null;
  watchFightStopped(globalThis.document, {
    setTimer: (fn) => { remove = fn; return { unref() {} }; },
  });
  assert.equal(dom.body.querySelector('.fight-stopped'), null);
  line.setAttribute('data-stopped', 'true');
  seen[0].fn();
  const banner = dom.body.querySelector('.fight-stopped');
  assert.equal(banner.textContent, 'Fight stopped.');
  assert.equal(line.parentNode.querySelector('.fight-stopped'), null);
  seen[0].fn();
  assert.equal(dom.body.querySelectorAll('.fight-stopped').length, 1);
  remove();
  assert.equal(dom.body.querySelector('.fight-stopped'), null);
});

test('the page serves the line and leaves the paper and the shared banner alone', async () => {
  const css = fs.readFileSync(new URL('../src/ui/fight-stopped.css', import.meta.url), 'utf8');
  const src = fs.readFileSync(new URL('../src/ui/fight-stopped.js', import.meta.url), 'utf8');
  const fade = fs.readFileSync(new URL('../src/ui/fade-banner.js', import.meta.url), 'utf8');
  const paper = fs.readFileSync(new URL('../src/ui/hearth-paper.js', import.meta.url), 'utf8');
  const page = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const routes = fs.readFileSync(new URL('../src/api/routes.js', import.meta.url), 'utf8');
  assert.match(css, /animation: fight-stopped 4\.2s ease forwards/);
  assert.match(css, /@keyframes fight-stopped \{[\s\S]*opacity: 0/);
  assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]*\.fight-stopped\s*\{[^}]*animation:\s*none[^}]*opacity:\s*1/);
  assert.match(css, /pointer-events:\s*none/);
  assert.equal(src.includes("addEventListener('click'"), false);
  assert.equal(src.includes('Fight stopped.'), false);
  assert.match(src, /FIGHT_STOPPED/);
  assert.equal(fade.includes('placeFightStopped'), false);
  assert.equal(paper.includes('Fight stopped'), false);
  assert.equal(paper.includes('fight-stopped'), false);
  const hearth = page.slice(page.indexOf('data-room="hearth"'), page.indexOf('data-room="night-desk"'));
  assert.equal(hearth.includes('Fight stopped.'), false);
  assert.match(page, /href="\/ui\/fight-stopped\.css"/);
  assert.match(page, /src="\/ui\/fight-stopped\.js"/);
  assert.match(routes, /\['\/ui\/fight-stopped\.js', 'fight-stopped\.js'\]/);
  assert.match(routes, /\['\/ui\/fight-stopped\.css', 'fight-stopped\.css'\]/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fight-stopped-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  try {
    const script = await fetch(`${base}/ui/fight-stopped.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /paperHoldsStopped/);
    const sheet = await fetch(`${base}/ui/fight-stopped.css`);
    assert.equal(sheet.status, 200);
    assert.match(await sheet.text(), /fight-stopped 4\.2s/);
    const home = await fetch(`${base}/`);
    const html = await home.text();
    assert.match(html, /src="\/ui\/fight-stopped\.js"/);
    assert.match(html, /href="\/ui\/fight-stopped\.css"/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
