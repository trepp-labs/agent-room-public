import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LAYER, POP_IMAGES, SCENE_MS, accompanyBanner, playScene, popImage, raiseMoment, sceneDue } from '../src/ui/banner-layers.js';
import { SHELF_LANDED, placeFadeBanner } from '../src/ui/fade-banner.js';
import { installDom } from './helpers.js';

test('the four layers have different weight and motion', () => {
  const motions = Object.values(LAYER).map((layer) => layer.motion);
  const weights = Object.values(LAYER).map((layer) => layer.weight);
  assert.equal(new Set(motions).size, 4);
  assert.equal(new Set(weights).size, 4);
  assert.deepEqual(motions, ['flash', 'pop', 'scene', 'mark']);
  assert.equal(SCENE_MS, 60_000);
});

test('a banner keeps its flash, and the pop, scene, and mark are the other layers', (t) => {
  const dom = installDom(t);
  const row = dom.add('ul', 'shelf-rows');
  const name = dom.add('strong', '', row);
  name.textContent = 'Agent Room';
  const list = dom.add('ol', 'house-timeline');
  let removed = 0;
  const banner = placeFadeBanner(row, SHELF_LANDED, {
    kind: 'shelf',
    setTimer: (fn) => { removed = fn; return 1; },
  });
  const painted = accompanyBanner(SHELF_LANDED, {
    kind: 'shelf',
    banner,
    color: '#3dbe86',
    setTimer: () => 1,
    doc: document,
  });
  assert.equal(row.parentNode.childNodes[0], banner);
  assert.equal(row.parentNode.childNodes[1], row);
  assert.equal(row.textContent, 'Agent Room');
  assert.equal(banner.getAttribute('data-motion'), 'flash');
  assert.equal(banner.querySelector('button'), null);
  assert.equal(painted.pop.nodeName, 'BUTTON');
  assert.equal(painted.pop.getAttribute('data-motion'), 'pop');
  assert.equal(painted.pop.getAttribute('data-weight'), 'light');
  assert.equal(painted.pop.querySelector('img').alt, SHELF_LANDED);
  assert.ok(POP_IMAGES.includes(painted.pop.querySelector('img').src));
  assert.equal(painted.mark.getAttribute('data-motion'), 'mark');
  assert.equal(painted.mark.parentNode, list);
  assert.equal(list.textContent, SHELF_LANDED);
  painted.pop.onclick();
  assert.equal(document.body.querySelector('.banner-pop'), null);
  removed();
  assert.equal(row.parentNode.childNodes.includes(banner), false);

  const due = sceneDue({ left: true, scenePlayed: false }, { atMenu: true });
  assert.equal(due, true);
  assert.equal(sceneDue({ left: false, scenePlayed: false }, { atMenu: true }), false);
  assert.equal(sceneDue({ left: true, scenePlayed: true }, { atMenu: true }), false);
  assert.equal(sceneDue(painted.moment, { atMenu: true }), false);
  let hide = null;
  const scene = playScene(document, { ...painted.moment, left: true, scenePlayed: false }, {
    setTimer: (fn) => { hide = fn; return 1; },
  });
  assert.equal(scene.getAttribute('data-motion'), 'scene');
  assert.equal(scene.getAttribute('data-weight'), 'held');
  assert.equal(scene.getAttribute('data-duration'), '60000');
  assert.equal(scene.hidden, false);
  assert.equal(scene.querySelector('p').textContent, SHELF_LANDED);
  assert.notEqual(scene.getAttribute('data-motion'), painted.pop.getAttribute('data-motion'));
  assert.notEqual(scene.getAttribute('data-motion'), painted.mark.getAttribute('data-motion'));
  hide();
  assert.equal(scene.hidden, true);
});

test('a doorway moment flashes, pops, and marks without a click on the flash', (t) => {
  const dom = installDom(t);
  dom.add('ol', 'house-timeline');
  const painted = raiseMoment('Joined the circle.', {
    kind: 'circle',
    color: 'not-a-color',
    setTimer: () => 1,
    doc: document,
  });
  assert.equal(painted.flash.className, 'banner-flash');
  assert.equal(painted.flash.getAttribute('data-motion'), 'flash');
  assert.equal(painted.flash.querySelector('button'), null);
  assert.equal(painted.pop.getAttribute('data-motion'), 'pop');
  assert.ok(POP_IMAGES.includes(popImage('Joined the circle.')));
  assert.equal(popImage('Joined the circle.'), popImage('Joined the circle.'));
  assert.ok(POP_IMAGES.includes(painted.pop.querySelector('img').src));
  assert.equal(painted.mark.textContent, 'Joined the circle.');
});

test('the stylesheets move the four layers differently', () => {
  const css = fs.readFileSync(new URL('../src/ui/banner-layers.css', import.meta.url), 'utf8');
  for (const name of ['banner-flash', 'banner-pop', 'banner-scene', 'banner-mark']) {
    assert.match(css, new RegExp(`@keyframes ${name}`));
  }
  assert.match(css, /@keyframes banner-flash[\s\S]*opacity/);
  assert.match(css, /@keyframes banner-pop[\s\S]*scale/);
  assert.match(css, /@keyframes banner-scene[\s\S]*background-position/);
  assert.match(css, /@keyframes banner-mark[\s\S]*scaleY/);
  assert.equal(css.includes('animation-duration: 60s') || css.includes('banner-scene 60s'), true);
});
