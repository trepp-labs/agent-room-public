import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { HOST, createServer } from '../src/server.js';
import { sceneMoments } from '../src/ui/wave/banners/index.js';
import { timelineData } from '../src/ui/wave/banners/timeline.js';

const chrome = process.env.CHROME;
const proofDir = process.env.BANNERS_PROOF_DIR;

test('Today shows a beat once, orders equal timestamps consistently, and identifies the recovered check', () => {
  const at = '2026-12-05T21:00:00.000Z';
  const now = new Date('2026-12-05T22:00:00.000Z');
  const events = sceneMoments({ events: [
    { id: 'toy:slip_receipt:2026-12-05:gpt', at: null, day: '2026-12-05', source: 'toy', kind: 'slip_receipt', status: 'touched' },
    { id: 'hearth:hearth_pass:paper:1', at, source: 'hearth', kind: 'hearth_pass', status: 'stopped' },
    { id: 'board-health:check_failed:ci-red:agent-room#253:stamp', at, source: 'board-health', kind: 'check_failed', status: 'fixed' },
    { id: 'thread:dot_stopped:proof', at, source: 'thread', kind: 'dot_stopped', status: 'stopped', seat: 'gpt' },
  ] });
  const first = timelineData(null, events, now);
  const second = timelineData(null, [...events].reverse(), now);
  assert.deepEqual(first.marks, second.marks);
  assert.deepEqual(first.marks.map(({ title, detail }) => [title, detail]), [
    ['Check recovered.', 'agent-room#253'], ['Dot stopped.', ''],
  ]);
  for (const id of ['toy', 'hearth']) {
    assert.equal(first.beats.find((beat) => beat.id === id).moment.kind, id === 'toy' ? 'toy' : 'fight');
  }
});

async function waitFor(check, description) {
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(75);
  }
  assert.fail(`timed out waiting for ${description}`);
}

async function escape(tab) {
  for (const type of ['keyDown', 'keyUp']) {
    await tab.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }
}

async function proof(tab, name, width) {
  if (!proofDir) return;
  fs.mkdirSync(proofDir, { recursive: true });
  const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(proofDir, `review-${name}-${width}.png`), Buffer.from(data, 'base64'));
}

test('Wave banners keep the evening visit, protect controls, and restore focus in Chrome', {
  skip: !chrome && 'Set CHROME to a headless Chrome binary',
  timeout: 120_000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-banners-browser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  const profile = path.join(dir, 'chrome');
  const registry = loadRegistry({ dataDir });
  const boardClient = { async getJson() { throw new Error('Board offline in browser fixture'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--disable-background-networking', '--hide-scrollbars',
    '--use-mock-keychain', '--password-store=basic', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => {
    browser.once('error', resolve);
    browser.once('exit', resolve);
  });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const origin = `http://${HOST}:${server.address().port}`;
    const portFile = path.join(profile, 'DevToolsActivePort');
    await waitFor(() => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const errors = [];
    tab.ws.addEventListener('message', ({ data }) => {
      const { method, params } = JSON.parse(data);
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.text);
    });
    await tab.send('Runtime.enable');
    await tab.send('Page.enable');
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      window.bannerFixtureUrl = location.href;
      const params = new URLSearchParams(location.search);
      const evening = params.has('evening');
      const RealDate = Date;
      const clock = RealDate.parse(evening ? '2026-12-06T02:49:00Z' : '2026-12-05T22:00:00Z');
      const shift = clock - RealDate.now();
      globalThis.Date = class extends RealDate {
        constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + shift); }
        static now() { return RealDate.now() + shift; }
      };
      if (params.has('legacy')) {
        localStorage.removeItem('agentRoom.bannerMoments.v2');
        localStorage.removeItem('agent-room-evening-visit');
        localStorage.setItem('agent-room-moment', JSON.stringify({text:'Shelf landed.'}));
      }
      // The help corner's first-visit tour (#267) would open over the room and take focus; these
      // checks are about the banners, so the tour counts as done. Other stored settings are kept.
      try {
        const saved = JSON.parse(localStorage.getItem('agentRoom.settings.v1') || '{}') || {};
        if (saved.tourDone !== true) localStorage.setItem('agentRoom.settings.v1', JSON.stringify({ ...saved, tourDone: true }));
      } catch {}
    }` });

    async function open(pathname, visible) {
      await tab.send('Page.navigate', { url: origin + pathname });
      try {
        await waitFor(() => tab.eval(`window.bannerFixtureUrl === ${JSON.stringify(origin + pathname)} &&
          document.documentElement.dataset.waveBanners === 'ready' && (${visible})`), pathname);
      } catch (error) {
        const state = await tab.eval(`({url:location.href, ready:document.documentElement.dataset.waveBanners,
          title:document.title, view:document.getElementById('view-home')?.hidden})`);
        throw new Error(`${error.message} ${JSON.stringify(state)}`, { cause: error });
      }
    }

    for (const [width, height] of [[1280, 900], [1600, 1000], [390, 844]]) {
      await tab.send('Storage.clearDataForOrigin', { origin, storageTypes: 'local_storage' });
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await open('/?entry=room#/', "!!document.querySelector('#view-home:not([hidden])')");
      if (width === 1280) {
        // The room's legacy layers are claimed and hidden as they land, before the next frame,
        // rather than hidden wholesale by class.
        assert.deepEqual(await tab.eval(`(async () => {
          const layers = ['banner-pop', 'banner-scene', 'fade-banner'].map((name) => {
            const node = document.createElement('div');
            node.className = name;
            node.textContent = 'Claim check';
            document.body.append(node);
            return node;
          });
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const state = layers.map((node) => [node.hasAttribute('data-wave-banners-claimed'), node.checkVisibility()]);
          layers.forEach((node) => node.remove());
          return state;
        })()`), [[true, false], [true, false], [true, false]]);
      }
      await tab.eval(`(() => {
        const {bus} = window.__agentRoomWave;
        const at = new Date(Date.now() - 3500).toISOString();
        const sources = {board:{state:'ok'}};
        const seats = [{id:'gpt',name:'Dot',color:'#9de2c3'}];
        bus.emit('scene:update', {seq:1001, snapshot:{events:[],sources,seats}});
        bus.emit('scene:update', {seq:1002, snapshot:{sources,seats,events:[
          {id:'board-ledger:merge:fixture42',kind:'merge',status:'merged',source:'board-ledger',at,
            link:'https://github.com/trepp-labs/banner-fixture/pull/42'},
          {id:'thread:dot_stopped:fixture42',kind:'dot_stopped',status:'stopped',source:'thread',seat:'gpt',at},
        ]}});
      })()`);
      await waitFor(() => tab.eval(`document.querySelector('.wave-banner-toast strong')?.textContent === 'PR merged.' &&
        getComputedStyle(document.querySelector('.wave-banner-toast')).opacity === '1'`), 'first toast');
      assert.equal(await tab.eval(`(() => {
        const toast = document.querySelector('.wave-banner-toast').getBoundingClientRect();
        return ['#local-notice-line', '#lane9-open', '#composer', '#send', '#wave-settings-open'].some((selector) => {
          const el = document.querySelector(selector);
          if (!el?.checkVisibility({visibilityProperty:true})) return false;
          const box = el.getBoundingClientRect();
          return toast.left < box.right && toast.right > box.left && toast.top < box.bottom && toast.bottom > box.top;
        });
      })()`), false);
      await tab.eval("document.querySelector('#local-notice-line').focus()");
      await escape(tab);
      assert.equal(await tab.eval("document.querySelector('.wave-banner-toast strong').textContent"), 'PR merged.');
      await tab.eval("document.querySelector('.wave-banner-thumbnail').focus()");
      await proof(tab, 'toast', width);
      await tab.eval("document.querySelector('.wave-banner-thumbnail').click()");
      await waitFor(() => tab.eval("!!document.querySelector('.wave-banner-replay[open][data-layer=pop]')"), 'image pop');
      await escape(tab);
      await waitFor(() => tab.eval("document.activeElement.matches('.wave-banner-thumbnail')"), 'focus returns to the thumbnail');
      await escape(tab);
      await waitFor(() => tab.eval("document.activeElement.id === 'local-notice-line'"), 'focus returns to Notice');
      await waitFor(() => tab.eval("document.querySelector('.wave-banner-toast strong')?.textContent === 'ChatGPT Dot stopped.'"), 'second toast');

      await open('/?entry=room&evening=1#/', "!!document.querySelector('#view-home:not([hidden])')");
      await waitFor(() => tab.eval(`document.getElementById('evening-visit')?.checkVisibility({visibilityProperty:true})`), 'automatic evening visit');
      assert.equal(await tab.eval("document.getElementById('evening-visit').dataset.duration"), '60000');
      assert.equal(await tab.eval(`(() => {
        const box = document.getElementById('evening-visit').getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight;
      })()`), true);
      assert.equal(await tab.eval("JSON.parse(localStorage.getItem('agentRoom.bannerMoments.v2')).records.filter(({eveningAt}) => eveningAt).length"), 1);
      await proof(tab, 'evening', width);

      await open('/?evening=1&entrance=1#/', "document.documentElement.classList.contains('tableau-open')");
      await tab.eval("document.querySelector('.wave-today-entrance').click()");
      await waitFor(() => tab.eval("!!document.querySelector('.wave-today[open] .wave-today-watch')"), 'Today on the entrance');
      assert.equal(await tab.eval("document.querySelector('.tableau-title').checkVisibility({visibilityProperty:true})"), false);
      assert.equal(await tab.eval("[...document.querySelectorAll('.tableau-name')].some((name) => name.checkVisibility({visibilityProperty:true}))"), false);
      const action = '.wave-today-watch[data-event-id="board-ledger:merge:fixture42"]';
      for (const type of ['keyDown', 'keyUp']) {
        await tab.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      }
      await tab.eval(`document.querySelector('${action}').focus()`);
      await waitFor(() => tab.eval("getComputedStyle(document.querySelector('.wave-today')).opacity === '1'"), 'Today transition');
      await proof(tab, 'today', width);
      await tab.eval(`document.querySelector('${action}').click()`);
      await waitFor(() => tab.eval("!!document.querySelector('.wave-banner-replay[open][data-layer=scene]')"), 'replay');
      assert.equal(await tab.eval("document.querySelector('.wave-today').checkVisibility({visibilityProperty:true})"), false);
      await tab.eval("document.querySelector('.wave-banner-replay').getAnimations({subtree:true}).forEach((animation) => { animation.currentTime = 40000; })");
      await proof(tab, 'replay', width);
      await escape(tab);
      await waitFor(() => tab.eval(`document.activeElement.matches('${action}')`), 'replay restores its exact opener');
      assert.equal(await tab.eval("document.querySelector('.wave-today').checkVisibility({visibilityProperty:true})"), true);
      const dot = '.wave-today-watch[data-event-id="thread:dot_stopped:fixture42"]';
      await tab.eval(`(() => { const button = document.querySelector('${dot}'); button.focus(); button.click(); })()`);
      await waitFor(() => tab.eval(`document.querySelector('.wave-banner-replay[open] .wave-banner-frame')?.textContent === 'ChatGPT Dot stopped.'`), 'independent Dot replay');
      await escape(tab);
      await waitFor(() => tab.eval(`document.activeElement.matches('${dot}')`), 'Dot replay restores its opener');
      assert.equal(await tab.eval('location.hash'), '#/');
    }

    await open('/?entry=room&evening=1&legacy=1#/', "!!document.querySelector('#view-home:not([hidden])')");
    await waitFor(() => tab.eval("document.getElementById('evening-visit')?.checkVisibility({visibilityProperty:true})"), 'legacy-only visit');
    assert.equal(await tab.eval("document.getElementById('evening-visit').textContent"), 'Shelf landed.');
    assert.deepEqual(errors, []);
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    if (browser.pid) browser.kill();
    await browserStopped;
  }
});
