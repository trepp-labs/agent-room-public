import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { feedScript, preload } from '../scripts/stage-shots.mjs';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME;

async function launch(t) {
  const temp = await mkdtemp(path.join(tmpdir(), 'wsep-'));
  const profile = path.join(temp, 'chrome');
  const server = createServer({
    dataDir: path.join(temp, 'data'),
    boardClient: { async getJson() { throw new Error('Board unavailable in stage tests.'); } },
  });
  let browser;
  let stopped;
  let tab;
  t.after(async () => {
    tab?.ws.close();
    browser?.kill();
    await stopped;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(temp, { force: true, recursive: true, maxRetries: 10, retryDelay: 200 });
  });
  server.listen(0, HOST);
  await once(server, 'listening');
  browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--use-mock-keychain', '--password-store=basic',
    '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  await once(browser, 'spawn');
  stopped = once(browser, 'exit');
  let devtools;
  for (let i = 0; i < 300 && !devtools; i++) {
    devtools = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    if (!devtools) await delay(50);
  }
  assert.ok(devtools, 'Chrome started its DevTools listener');
  const targets = await fetch(`http://127.0.0.1:${devtools}/json/list`).then((res) => res.json());
  tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 60000);
  await tab.open();
  await tab.send('Page.enable');
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(14) });
  return { base: `http://${HOST}:${server.address().port}`, tab };
}

async function openEntrance(tab, base, width, height) {
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 720 });
  await tab.send('Page.navigate', { url: `${base}/?viewport-test=${width}x${height}#/` });
  for (let i = 0; i < 200; i++) {
    if (await tab.eval(`location.search === '?viewport-test=${width}x${height}' && innerWidth === ${width} && innerHeight === ${height}
      && document.documentElement.classList.contains('tableau-open')
      && document.querySelectorAll('.ws-seat').length >= 7`)) {
      await tab.eval(feedScript('working'));
      await tab.eval('document.fonts.ready.then(() => true)');
      return;
    }
    await delay(100);
  }
  assert.fail('the entrance did not open with seven seats');
}

test('the phone entrance fits all twelve dock chips in three columns without stray scrolling', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { base, tab } = await launch(t);
  await openEntrance(tab, base, 390, 844);
  const { viewport, strip, overflow, chips } = await tab.eval(`(() => {
    const box = (element) => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      return { left, top, right, bottom };
    };
    const nav = document.querySelector('.ws-areas');
    return {
      viewport: [innerWidth, innerHeight],
      strip: box(nav),
      overflow: [document.scrollingElement, document.querySelector('.ws'), nav].map((element) => [
        element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight,
      ]),
      chips: [...nav.querySelectorAll('.ws-area')].map((chip) => {
        const bounds = box(chip);
        return {
          ...bounds, area: chip.dataset.area,
          hit: chip.contains(document.elementFromPoint((bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2)),
          textFits: chip.scrollWidth <= chip.clientWidth + 1,
        };
      }),
    };
  })()`);
  assert.deepEqual(viewport, [390, 844]);
  assert.equal(chips.length, 12);
  for (const chip of chips) {
    assert.ok(chip.hit, `${chip.area} is visible and not covered`);
    assert.ok(chip.textFits, `${chip.area} label fits inside its chip`);
    assert.ok(chip.left >= Math.max(0, strip.left) - 0.5 && chip.right <= Math.min(viewport[0], strip.right) + 0.5
      && chip.top >= Math.max(0, strip.top) - 0.5 && chip.bottom <= Math.min(viewport[1], strip.bottom) + 0.5,
    `${chip.area} is fully inside the dock and phone viewport`);
  }
  const rows = new Map();
  for (const chip of chips) {
    const row = Math.round(chip.top);
    if (!rows.has(row)) rows.set(row, []);
    rows.get(row).push(chip);
  }
  assert.equal(rows.size, 4, 'four visible dock rows');
  const columns = [...rows.values()].map((row) => row.map(({ left }) => Math.round(left)));
  for (const row of columns) {
    assert.equal(row.length, 3, 'three chips per row');
    assert.ok(row[0] < row[1] && row[1] < row[2], 'the three chips occupy distinct columns');
    assert.deepEqual(row, columns[0], 'the columns line up across rows');
  }
  for (const [index, label] of ['page', 'stage', 'dock'].entries()) {
    assert.ok(overflow[index].every((pixels) => pixels <= 1), `no ${label} overflow: ${overflow[index]}`);
  }

  await openEntrance(tab, base, 320, 568);
  const short = await tab.eval(`(() => {
    const plates = document.querySelector('.ws-plates');
    const enter = document.querySelector('#tableau-enter').getBoundingClientRect();
    const nav = document.querySelector('.ws-areas');
    const last = plates.querySelector('.ws-seat:last-child');
    const viewport = plates.getBoundingClientRect();
    const needsScroll = last.getBoundingClientRect().bottom > viewport.bottom;
    plates.scrollTop = plates.scrollHeight;
    const seat = last.getBoundingClientRect();
    return {
      needsScroll,
      scroll: plates.scrollTop,
      scrollbar: getComputedStyle(plates).scrollbarWidth,
      seatFits: seat.top >= viewport.top && seat.bottom <= viewport.bottom + 1 && seat.bottom < enter.top,
      enterClearsDock: enter.bottom < nav.getBoundingClientRect().top,
      labelsFit: [...nav.querySelectorAll('.ws-area')].every(chip => chip.scrollWidth <= chip.clientWidth + 1),
    };
  })()`);
  assert.ok((!short.needsScroll || short.scroll > 0) && short.seatFits,
    `the last seat is reachable above Enter on a short phone: ${JSON.stringify(short)}`);
  assert.equal(short.scrollbar, 'none');
  assert.ok(short.enterClearsDock && short.labelsFit, 'the narrow dock fits below Enter with room for every label');
});

test('the entrance title, details and dock keycaps prefer OpenMono Kinky', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { base, tab } = await launch(t);
  await openEntrance(tab, base, 1280, 900);
  const selectors = ['.tableau-title', '.ws-detail', '.ws-area-key'];
  const families = await tab.eval(`${JSON.stringify(selectors)}.map((selector) =>
    getComputedStyle(document.querySelector(selector)).fontFamily.split(',')[0].trim().replace(/^["']|["']$/g, ''))`);
  for (const [index, selector] of selectors.entries()) {
    assert.equal(families[index], 'OpenMono Kinky', `${selector} uses the room font first`);
  }
});

test('keyboard focus shows a full ring on the last seat of a short phone', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { base, tab } = await launch(t);
  await openEntrance(tab, base, 320, 568);
  await tab.eval(`(() => {
    document.querySelector('.ws-seat').focus();
    return true;
  })()`);
  for (const type of ['keyDown', 'keyUp']) {
    await tab.send('Input.dispatchKeyEvent', { type, key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  }
  const focus = await tab.eval(`(() => {
    const seat = document.activeElement;
    const style = getComputedStyle(seat);
    const reach = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset));
    const bounds = seat.getBoundingClientRect();
    const frame = document.querySelector('.ws-plates').getBoundingClientRect();
    return {
      last: seat === document.querySelector('.ws-seat:last-child'),
      ring: seat.matches(':focus-visible') && style.outlineStyle !== 'none',
      fits: bounds.top - reach >= frame.top - 1 && bounds.bottom + reach <= frame.bottom + 1,
    };
  })()`);
  assert.deepEqual(focus, { last: true, ring: true, fits: true });
});

test('a short landscape phone can reveal its last seat without covering the dock', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { base, tab } = await launch(t);
  for (const [width, height] of [[640, 360], [568, 320]]) {
    await openEntrance(tab, base, width, height);
    const layout = await tab.eval(`(() => {
    const plates = document.querySelector('.ws-plates');
    const dock = document.querySelector('.ws-areas');
    const enter = document.querySelector('#tableau-enter').getBoundingClientRect();
    const header = document.querySelector('.tableau-copy').getBoundingClientRect();
    plates.scrollTop = plates.scrollHeight;
    const last = plates.querySelector('.ws-seat:last-child');
    const seat = last.getBoundingClientRect();
    const frame = plates.getBoundingClientRect();
    const nav = dock.getBoundingClientRect();
    return {
      seatFits: seat.top >= frame.top && seat.bottom <= frame.bottom + 1 && seat.bottom < enter.top,
      seatTappable: last.contains(document.elementFromPoint(seat.x + seat.width / 2, seat.y + seat.height / 2)),
      enterClearsHeader: enter.top > header.bottom,
      enterAligned: Math.abs(enter.left - nav.left) < 1 && Math.abs(enter.right - nav.right) < 1,
      dockFits: enter.bottom < nav.top && nav.bottom <= innerHeight && dock.scrollWidth <= dock.clientWidth,
    };
  })()`);
    assert.deepEqual(layout, {
      seatFits: true, seatTappable: true, enterClearsHeader: true, enterAligned: true, dockFits: true,
    }, `${width}×${height}`);
  }
});
