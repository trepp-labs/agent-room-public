import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FLOOD } from '../src/weather/sky.js';
import { paintWeather } from '../src/ui/weather.js';
import { installDom } from './helpers.js';

test('house light and weather move, and the flood line stays the flood line', (t) => {
  const app = fs.readFileSync(new URL('../src/ui/app.css', import.meta.url), 'utf8');
  for (const name of ['light-bright', 'light-warm', 'light-dim', 'light-dark', 'lamp-bright', 'lamp-warm', 'lamp-dim', 'lamp-pulse']) {
    assert.match(app, new RegExp(`@keyframes ${name}`));
  }
  assert.match(app, /data-house="morning"\] \.stage::after[\s\S]*light-bright 9s/);
  assert.match(app, /data-house="night"\] \.stage::after[\s\S]*light-dark 28s/);

  const houseCss = fs.readFileSync(new URL('../src/ui/house-hours.css', import.meta.url), 'utf8');
  for (const name of ['sky-sun', 'sky-cloud', 'sky-fog', 'flood-line']) {
    assert.match(houseCss, new RegExp(`@keyframes ${name}`));
  }
  assert.match(houseCss, /data-sky="sun"\]::before[\s\S]*sky-sun/);
  assert.match(houseCss, /data-sky="cloud"\]::before[\s\S]*sky-cloud/);
  assert.match(houseCss, /data-sky="fog"\]::before[\s\S]*sky-fog/);

  const dom = installDom(t);
  const house = dom.add('section', 'house');
  dom.add('p', 'house-weather', house);
  dom.add('p', 'house-flood', house);
  paintWeather(house, { sky: 'fog', word: 'Fog', flood: FLOOD });
  assert.equal(house.getAttribute('data-sky'), 'fog');
  assert.equal(house.querySelector('#house-weather').textContent, 'Fog');
  assert.equal(house.querySelector('#house-flood').textContent, FLOOD);
  assert.equal(FLOOD, 'Flash flood. The day is drowning in pulls that will not move.');
  paintWeather(house, { sky: 'sun', word: 'Sun', flood: null });
  assert.equal(house.getAttribute('data-sky'), 'sun');
  assert.equal(house.querySelector('#house-flood').hidden, true);
});

test('the lamp follows the house hour, and a flood holds it low', () => {
  const app = fs.readFileSync(new URL('../src/ui/app.css', import.meta.url), 'utf8');
  assert.match(app, /data-house="morning"\] \.house-light::before \{ animation: lamp-bright 2\.4s/);
  assert.match(app, /data-house="afternoon"\] \.house-light::before \{ animation: lamp-warm 4\.2s/);
  assert.match(app, /data-house="evening"\] \.house-light::before \{ animation: lamp-dim 6\.5s/);
  assert.match(app, /data-house="night"\] \.house-light::before \{ animation: lamp-pulse 14s/);
  assert.match(app, /@keyframes lamp-pulse \{[^}]*opacity: \.32/);
  assert.match(app, /#house-flood:not\(\[hidden\]\)\) :is\(\.house-light, \.house-lamp\)::before \{[^}]*animation: none/);
  assert.match(app, /#house-flood:not\(\[hidden\]\)\) :is\(\.house-light, \.house-lamp\)::before \{[^}]*opacity: \.28/);
  assert.doesNotMatch(app, /@keyframes lamp-dark/);
});
