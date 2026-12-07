import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FRAME_MS, STOPS, bindTransitionFrames, easeInOut, framesOf, keyframeLines } from '../src/ui/transition-frames.js';
import { installDom } from './helpers.js';

const doorCss = fs.readFileSync(new URL('../src/ui/doorway.css', import.meta.url), 'utf8');
const frameCss = fs.readFileSync(new URL('../src/ui/transition-frames.css', import.meta.url), 'utf8');

test('the four moves ease in and out instead of stepping', () => {
  assert.equal(FRAME_MS, 780);
  assert.equal(STOPS.length >= 8, true);
  assert.equal(easeInOut(0), 0);
  assert.equal(easeInOut(1), 1);
  assert.equal(easeInOut(0.5), 0.5);
  assert.ok(easeInOut(0.2) < 0.2);
  assert.ok(easeInOut(0.8) > 0.8);
  assert.equal(easeInOut(-2), 0);
  assert.equal(easeInOut(Number.NaN), 0);

  const swing = framesOf('door-swing');
  const hash = framesOf('hash-move');
  const artifact = framesOf('artifact-open');
  const circle = framesOf('circle-step');
  assert.equal(swing.length, STOPS.length);
  assert.equal(swing[0].left, 0);
  assert.equal(swing.at(-1).left, 88);
  assert.equal(swing.at(-1).right, -88);
  assert.ok(swing.find((frame) => frame.t === 0.2).left < 88 * 0.2);
  for (const frame of swing) assert.equal(frame.right, -frame.left);
  for (let i = 1; i < swing.length; i += 1) assert.ok(swing[i].left >= swing[i - 1].left);

  assert.equal(hash[0].opacity, 0);
  assert.equal(hash[0].y, 12);
  assert.equal(hash.at(-1).opacity, 1);
  assert.equal(hash.at(-1).y, 0);
  assert.ok(hash.find((frame) => frame.t === 0.2).opacity > 0.2);
  for (let i = 1; i < hash.length; i += 1) {
    assert.ok(hash[i].opacity >= hash[i - 1].opacity);
    assert.ok(hash[i].y <= hash[i - 1].y);
  }

  assert.equal(artifact[0].opacity, 0);
  assert.equal(artifact.at(-1).opacity, 1);
  assert.equal(artifact.at(-1).y, 0);
  assert.equal(artifact.at(-1).scale, 1);
  assert.ok(artifact.find((frame) => frame.t === 0.35).opacity < 0.35);
  for (let i = 1; i < artifact.length; i += 1) {
    assert.ok(artifact[i].opacity >= artifact[i - 1].opacity);
    assert.ok(artifact[i].y <= artifact[i - 1].y);
  }

  assert.equal(circle[0].top, 7);
  assert.equal(circle[0].right, 46);
  assert.equal(circle.at(-1).top, 0);
  assert.equal(circle.at(-1).left, 0);
  assert.ok(circle.find((frame) => frame.t === 0.2).top > 7 * 0.8);
  for (let i = 1; i < circle.length; i += 1) assert.ok(circle[i].top <= circle[i - 1].top);

  assert.throws(() => framesOf('cut'), /Unknown motion/);
});

test('the stylesheets play those frames on a linear clock', () => {
  const swing = keyframeLines('door-swing');
  for (const line of swing.left) assert.ok(doorCss.includes(line), line);
  for (const line of swing.right) assert.ok(doorCss.includes(line), line);
  for (const line of keyframeLines('circle-step')) assert.ok(doorCss.includes(line), line);
  for (const line of keyframeLines('hash-move')) assert.ok(frameCss.includes(line), line);
  for (const line of keyframeLines('artifact-open')) assert.ok(frameCss.includes(line), line);

  assert.match(doorCss, /animation: door-left 780ms linear both/);
  assert.match(doorCss, /animation: door-right 780ms linear both/);
  assert.match(doorCss, /html\.is-doorway\[data-door="circle"\][\s\S]*door-step 780ms linear both/);
  assert.match(frameCss, /html\.is-hash-move:not\(\.is-doorway\)[\s\S]*hash-move 780ms linear both/);
  assert.match(frameCss, /html\.is-doorway\[data-door="artifact"\][\s\S]*artifact-open 780ms linear both/);
  assert.equal(/scaleX|steps\(/.test(doorCss + frameCss), false);
  assert.equal(/inset\(0\)/.test(doorCss), false);
  assert.match(doorCss, /clip-path: inset\(7% 46% 7% 46%\)/);
});

test('the hash move plays when the hash changes and rests on the same hash', (t) => {
  const dom = installDom(t);
  const page = dom.add('html');
  page.offsetWidth = 4;
  document.documentElement = page;
  document.location = { hash: '#/' };
  let pending = null;
  let cleared = 0;
  const bound = bindTransitionFrames(document, {
    setTimer(fn) { pending = fn; return 7; },
    clearTimer() { cleared += 1; },
  });
  assert.equal(bound.sync(), false);
  assert.equal(page.classList.contains('is-hash-move'), false);
  assert.equal(bound.sync(), false);
  page.classList.add('is-doorway');
  document.location.hash = '#/agents/architect';
  assert.equal(bound.sync(), false);
  assert.equal(page.classList.contains('is-hash-move'), false);
  page.classList.remove('is-doorway');
  document.location.hash = '#/inbox';
  assert.equal(bound.sync(), true);
  assert.equal(page.classList.contains('is-hash-move'), true);
  document.location.hash = '#/threads/daily';
  assert.equal(bound.sync(), true);
  assert.equal(cleared, 1);
  pending();
  assert.equal(page.classList.contains('is-hash-move'), false);
  assert.equal(bound.sync(), false);
});
