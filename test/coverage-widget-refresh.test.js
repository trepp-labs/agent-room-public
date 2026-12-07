import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { startWeather } from '../src/ui/weather.js';
import { claimBadge, tickClaimBadges } from '../src/ui/lane10-expiring-claims.js';
import { installDom } from './helpers.js';

test('Now strip removes stale counts at expiry and stale links on an unlinked refresh', async (t) => {
  const { add } = installDom(t);
  const strip = add('section', 'now-strip');
  const needs = add('a', null, strip);
  const stuck = add('a', null, strip);
  const inbox = add('span', null, strip);
  const parts = { needs, stuck, inbox };
  for (const [name, el] of Object.entries(parts)) el.dataset.nowPart = name;
  // The shared stub implements simple selectors. The strip has exactly these three count parts.
  const queryAll = strip.querySelectorAll.bind(strip);
  t.mock.method(strip, 'querySelectorAll', (selector) =>
    selector === '[data-now-part]:not([data-widget-status])' ? Object.values(parts) : queryAll(selector));
  const now = 1_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  t.mock.method(performance, 'now', () => Date.now() - now);
  const { startNowStrip } = await import('../src/ui/now-strip.js');
  const snapshots = [
    { board: { needsYou: 1, stuck: 2 }, links: { deck: 'https://deck.test/', board: 'https://board.test/' },
      expiresAt: now + 2_000 },
    { board: { needsYou: 0, stuck: 0 }, links: {} },
    new Error('Board unreachable'),
  ];
  const unread = startNowStrip(async (path) => {
    assert.equal(path, '/api/now-strip');
    const next = snapshots.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  const message = () => strip.querySelector('[data-widget-status]').querySelector('.widget-status-msg').textContent;
  unread(null);
  assert.equal(strip.dataset.state, 'loading');
  assert.equal(message(), 'Checking Board…');
  await settle();
  assert.equal(message(), 'Checking inbox…');
  unread(3);
  assert.equal(strip.dataset.state, 'ok');
  assert.equal(inbox.textContent, '3 in inbox');
  assert.equal(stuck.textContent, '2 stuck');
  assert.equal(strip.dataset.stuck, 'true');
  assert.equal(needs.getAttribute('href'), 'https://deck.test/');
  t.mock.timers.tick(2_000);
  assert.equal(strip.dataset.state, 'error');
  assert.equal(message(), 'Board blockers unknown');
  assert.equal(stuck.textContent, 'Stuck: unknown');
  assert.equal(strip.dataset.stuck, 'false');

  unread(0);
  t.mock.timers.tick(8_000);
  await settle();
  assert.equal(strip.dataset.state, 'empty');
  assert.equal(message(), 'All clear');
  assert.equal(needs.hasAttribute('href'), false);
  assert.equal(stuck.hasAttribute('href'), false);

  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(strip.dataset.state, 'error');
  assert.equal(message(), 'Board unreachable');
  assert.equal(snapshots.length, 0);
});

test('Weather retains the last reading on failure and stops polling after pagehide', async (t) => {
  const { add, window } = installDom(t);
  document.defaultView = window;
  const house = add('section', 'house');
  const sky = add('p', 'house-weather', house);
  const flood = add('p', 'house-flood', house);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const readings = [{ sky: 'fog', word: 'Fog', flood: 'Flood warning' }, new Error('offline'), {}];
  startWeather({ api: async (path) => {
    assert.equal(path, '/api/weather');
    const next = readings.shift();
    if (next instanceof Error) throw next;
    return next;
  } });
  await settle();
  assert.equal(sky.textContent, 'Fog');
  assert.equal(flood.textContent, 'Flood warning');

  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(house.getAttribute('data-sky'), 'fog');
  assert.equal(flood.hidden, false);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(house.hasAttribute('data-sky'), false);
  assert.equal(flood.hidden, true);

  window.dispatch('pagehide');
  readings.push({ sky: 'sun', word: 'Sun' });
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(readings.length, 1, 'pagehide clears the next scheduled read');
});

test('Claim badges round up the display and release exactly at the deadline', (t) => {
  installDom(t);
  const now = 1_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const claim = { agent: 'Dot', expiresAt: new Date(now + 59_001).toISOString() };
  const badge = claimBadge({ claim });
  assert.equal(claimBadge({}), null);
  assert.equal(claimBadge({ claimExpiredAt: new Date(now).toISOString() }).textContent, 'Released (stale)');
  assert.equal(badge.textContent, 'Claimed by Dot · 1m 0s left');
  const tasks = { querySelectorAll: (selector) => {
    assert.equal(selector, '[data-claim-deadline]');
    return 'claimDeadline' in badge.dataset ? [badge] : [];
  } };
  t.mock.timers.tick(59_000);
  tickClaimBadges(tasks);
  assert.equal(badge.textContent, 'Claimed by Dot · 1s left');
  t.mock.timers.tick(1);
  tickClaimBadges(tasks);
  assert.equal(badge.textContent, 'Released (stale)');
  assert.ok(badge.classList.contains('stale'));
  assert.equal('claimDeadline' in badge.dataset, false);
});
