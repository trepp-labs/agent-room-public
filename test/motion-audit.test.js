import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const sheets = [
  'transition-frames', 'banner-layers', 'window-flood', 'house-hours',
  'doorway', 'toy-slip', 'office-strip',
];

function opacityTurns(frames, duration, iterations) {
  const peaks = [];
  const valleys = [];
  let previous;
  let direction = 0;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    for (const [offset, opacity] of frames) {
      const time = (iteration + offset) * duration;
      if (previous) {
        const change = Math.sign(opacity - previous.opacity);
        if (change === 0) continue;
        if (direction === 1 && change === -1) peaks.push(previous.time);
        if (direction === -1 && change === 1) valleys.push(previous.time);
        direction = change;
      }
      previous = { time, opacity };
    }
  }
  return [peaks, valleys];
}

test('owned room styles provide reduced motion and stay within three flashes per second', () => {
  for (const name of sheets) {
    const css = readFileSync(new URL(`../src/ui/${name}.css`, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    if (!/\b(?:animation|transition)(?:-[\w-]+)?\s*:|@keyframes\b/.test(css)) continue;

    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^{}]*\{[^{}]*(animation|transition):\s*none/, name);
    assert.doesNotMatch(css, /\b(?:animation-(?:name|duration|iteration-count|direction|timing-function)|steps)\s*[:(]/, name);

    const tokens = new Map(Array.from(css.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+);/g),
      ([, property, value]) => [property, value.trim()]));
    const animations = Array.from(css.matchAll(/\banimation\s*:\s*([^;{}]+)/g),
      ([, value]) => value.replace(/var\((--[\w-]+)\)/g, (_, property) => {
        assert.ok(tokens.has(property), `${name}: unresolved ${property}`);
        return tokens.get(property);
      }));

    const keyframeRules = [...css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]+\{[^{}]*\}\s*)+)\}/g)];
    assert.equal(keyframeRules.length, [...css.matchAll(/@keyframes\b/g)].length, name);
    for (const use of animations) {
      if (use.startsWith('none')) continue;
      assert.ok(keyframeRules.some(([, keyframes]) => use.startsWith(`${keyframes} `)), `${name}: ${use}`);
    }

    for (const [, keyframes, body] of keyframeRules) {
      const uses = animations.filter(value => value.startsWith(`${keyframes} `));
      const label = `${name}: ${keyframes}`;
      assert.ok(uses.length, label);
      const opacityStops = new Map([[0, 1], [1, 1]]);
      for (const [, selectors, declarations] of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        for (const declaration of declarations.split(';').map(value => value.trim()).filter(Boolean)) {
          const [property, value] = declaration.split(':').map(part => part.trim());
          // Additional paint properties need their own flash analysis.
          assert.match(property, /^(opacity|transform|clip-path|background-position|letter-spacing)$/, label);
          if (property !== 'opacity') continue;
          assert.match(value, /^(?:0|1|0?\.\d+)$/, label);
          for (const selector of selectors.split(',').map(value => value.trim())) {
            assert.match(selector, /^(?:from|to|\d+(?:\.\d+)?%)$/, label);
            const offset = selector === 'from' ? 0 : selector === 'to' ? 1 : parseFloat(selector) / 100;
            opacityStops.set(offset, Number(value));
          }
        }
      }
      const frames = [...opacityStops].sort(([a], [b]) => a - b);
      for (const use of uses) {
        // Strip timing function arguments so they cannot be read as an iteration count.
        const shorthand = use.replace(/cubic-bezier\([^)]*\)/g, 'ease');
        const [, amount, unit] = shorthand.match(/\s(\d*\.?\d+)(ms|s)\b/) ?? [];
        assert.ok(Number(amount) > 0, label);
        const duration = Number(amount) / (unit === 'ms' ? 1000 : 1);
        assert.doesNotMatch(shorthand, /\b(infinite|alternate|alternate-reverse|reverse)\b/, label);
        const iterations = Number(shorthand.match(/\s(\d*\.?\d+)(?=\s|$)/)?.[1] ?? 1);
        assert.ok(Number.isInteger(iterations) && iterations > 0, label);
        for (const turns of opacityTurns(frames, duration, iterations)) {
          for (let i = 3; i < turns.length; i += 1) {
            assert.ok(turns[i] - turns[i - 3] >= 1 - 1e-9, `${label} can flash four times within one second`);
          }
        }
      }
    }
  }
});

test('headless Chrome settles the owned room motion when reduced motion is requested', {
  skip: process.env.CHROME ? false : 'Set CHROME to a headless Chrome binary',
  timeout: 30_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'motion-audit-'));
  const registry = loadRegistry({ dataDir: dir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in motion test'); } };
  const server = createServer({ dataDir: dir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(process.env.CHROME, [
    '--headless', '--no-sandbox', '--disable-background-networking',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise(resolve => {
    browser.once('exit', resolve);
    browser.once('error', resolve);
  });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i += 1) await delay(50);
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then(response => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 8_000);
    await tab.open();
    await tab.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/?entry=room#/` });

    const { result, exceptionDetails } = await tab.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        if (document.readyState !== 'complete') {
          await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
        }
        const root = document.documentElement;
        const home = document.querySelector('#view-home');
        const read = (node, pseudo) => {
          const style = getComputedStyle(node, pseudo);
          return { animation: style.animationName, transition: style.transitionDuration,
            clip: style.clipPath, opacity: style.opacity, transform: style.transform, display: style.display };
        };
        const { playDoor } = await import('/ui/doorway.js');
        const { raiseMoment, playScene } = await import('/ui/banner-layers.js');
        const { paintHouseWeather } = await import('/ui/house-weather.js');
        const { play } = (await import('/ui/transition-frames.js')).bindTransitionFrames(document, { setTimer() {} });
        const view = {};
        play();
        view.hash = read(home);
        const door = playDoor(document, { kind: 'circle' });
        view.circle = read(home);
        playDoor(document, { kind: 'artifact' });
        view.artifact = read(home);
        const doorLeaves = [...door.children].map(node => read(node));
        const doorDisplay = getComputedStyle(door).display;
        const weather = {};
        for (const sky of ['sun', 'cloud', 'fog']) {
          paintHouseWeather(document, { sky, flood: 'Flood line' });
          weather[sky] = read(document.querySelector('#house'), '::before');
        }
        const flood = read(document.querySelector('#house-flood'));
        const floodWindow = read(document.querySelector('.tableau-window'));
        const { flash, pop, mark, moment } = raiseMoment('Motion audit', { doc: document, setTimer() {} });
        const scene = playScene(document, moment, { setTimer() {} });
        return {
          reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
          view, doorDisplay, doorLeaves, weather, flood, floodWindow,
          banners: [read(flash), read(pop), read(mark, '::before'), read(scene)],
          shown: [home, flash, pop, mark, scene, document.querySelector('#house-flood')]
            .map(node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true })),
        };
      })()`,
    });
    assert.equal(exceptionDetails, undefined, result.description);
    const { reduced, view, doorDisplay, doorLeaves, weather, flood, floodWindow, banners, shown } = result.value;
    assert.equal(reduced, true);
    assert.equal(doorDisplay, 'none');
    assert.ok(shown.every(Boolean), JSON.stringify(shown));
    for (const state of [...Object.values(view), ...doorLeaves, ...Object.values(weather), flood, floodWindow, ...banners]) {
      assert.equal(state.animation, 'none', JSON.stringify(state));
      assert.equal(state.transition, '0s', JSON.stringify(state));
    }
    for (const state of Object.values(view)) {
      assert.equal(state.opacity, '1');
      assert.equal(state.clip, 'none');
      assert.equal(state.transform, 'none');
    }
    assert.ok(Object.values(weather).every(({ opacity }) => Number(opacity) > 0));
    assert.equal(floodWindow.opacity, '0.28');
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
    rmSync(dir, { recursive: true, force: true });
  }
});
