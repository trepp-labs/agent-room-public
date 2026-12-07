import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findChrome, withWorkFixture } from '../scripts/work-perf.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Crossing (#255) owns navigation. Until it is on main, the test overlays a scratch copy from its branch.
const CROSSING_REF = process.env.CROSSING_REF || 'origin/lane/w1-crossing';
const CHROME = !findChrome() && process.env.WORK_BROWSER_TEST !== '1' && 'Chrome unavailable; set CHROME_PATH for this interaction test';

function crossingAvailable() {
  if (existsSync(join(ROOT, 'src/ui/wave/crossing/index.js'))) return true;
  try {
    execFileSync('git', ['cat-file', '-e', `${CROSSING_REF}:src/ui/wave/crossing/index.js`], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// A throwaway room: this checkout's src/ and public/, plus Crossing from CROSSING_REF when main lacks it.
async function withCrossingRoot(exercise) {
  const root = await mkdtemp(join(process.env.WORK_PERF_TMPDIR || tmpdir(), 'work-crossing-'));
  try {
    for (const dir of ['src', 'public']) await cp(join(ROOT, dir), join(root, dir), { recursive: true });
    if (!existsSync(join(root, 'src/ui/wave/crossing/index.js'))) {
      const archive = join(root, 'crossing.tar');
      execFileSync('git', ['archive', '-o', archive, CROSSING_REF, 'src/ui/wave/crossing'], { cwd: ROOT });
      execFileSync('tar', ['-xf', archive, '-C', root]);
    }
    return await exercise(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function drive(t, root, exercise) {
  await withWorkFixture({ root, signal: t.signal }, async ({ tab, evaluate, origin, browserErrors }) => {
    const wait = async (expression) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (await evaluate(expression).catch(() => false)) return;
        await delay(30, undefined, { signal: t.signal });
      }
      assert.fail(`Expected in browser: ${expression}`);
    };
    const enter = async () => {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await tab.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      }
    };
    // Open the palette, type with trusted input, wait until `title` is the selected row, then press Enter.
    const choose = async (text, title) => {
      await evaluate("document.querySelector('dialog.palette[open]') || document.querySelector('#palette-trigger').click()");
      await wait("document.activeElement === document.querySelector('dialog.palette[open] .palette-input')");
      await evaluate("document.querySelector('.palette-input').select()");
      await tab.send('Input.insertText', { text });
      await wait(`(() => {
        const row = document.querySelector('dialog.palette[open] [role="option"][aria-selected="true"] b');
        return row?.textContent.trim().toLowerCase() === ${JSON.stringify(title)};
      })()`);
      await evaluate('routeLog = []; requests = []');
      await enter();
    };
    // The palette closed and the route committed exactly once, to `hash`; the pause catches a late second commit.
    const routed = async (hash, extra = 'true') => {
      await wait(`!document.querySelector('dialog.palette[open]') && location.hash === ${JSON.stringify(hash)} && ${extra}`);
      await delay(250, undefined, { signal: t.signal });
      assert.deepEqual(await evaluate('routeLog'), [hash]);
    };
    const goTo = async (hash) => {
      await evaluate(`location.hash = ${JSON.stringify(hash)}`);
      await wait(`location.hash === ${JSON.stringify(hash)} && !document.documentElement.classList.contains('crossing-vt')`);
    };
    const stubSearch = () => evaluate(`(() => {
      const originalFetch = window.fetch;
      window.fetch = (url, options) => String(url).startsWith('/api/search?') && String(url).includes('q=copper')
        ? Promise.resolve(new Response(JSON.stringify({ results: [
          { type: 'thread', title: 'Copper thread', detail: '', target: '#/threads/copper-fixture' }] }),
          { headers: { 'content-type': 'application/json' } }))
        : originalFetch(url, options);
    })()`);
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await tab.send('Page.navigate', { url: `${origin}/#/acp/work-perf` });
    await wait("document.readyState === 'complete' && window.__agentRoomWave && document.querySelector('[data-work-run]')");
    await evaluate(`window.routeLog = []; window.requests = [];
      addEventListener('hashchange', (event) => { routeLog.push(new URL(event.newURL).hash); });
      __agentRoomWave.bus.on('room:navigate', ({ to, via }) => { if (via) requests.push(to); })`);
    await exercise({ evaluate, wait, choose, routed, goTo, stubSearch });
    assert.deepEqual(browserErrors, []);
  });
}

test('Chrome palette keeps an unhandled move open and leaves the route alone', {
  skip: CHROME, timeout: 30_000,
}, async (t) => {
  await drive(t, undefined, async ({ evaluate, wait, choose, stubSearch }) => {
    if (await evaluate('document.documentElement.dataset.crossing !== undefined')) t.skip('Crossing is on this checkout');
    const unmoved = async (to) => {
      await wait("document.querySelector('.palette-board').textContent.includes('room navigation') && document.querySelector('dialog.palette[open]')");
      await delay(250, undefined, { signal: t.signal });
      assert.equal(await evaluate('location.hash'), '#/acp/work-perf');
      assert.deepEqual(await evaluate('routeLog'), []);
      assert.deepEqual(await evaluate('requests'), [to]);
      assert.equal(await evaluate("document.activeElement === document.querySelector('.palette-input')"), true);
    };
    await choose('>go to room', 'go to room');
    await unmoved('#/');
    await choose('>copper', 'jump to run copper alternate');
    await unmoved('#/acp/run-0');
    await stubSearch();
    await choose('copper', 'copper thread');
    await unmoved('#/threads/copper-fixture');
  });
});

test('Chrome palette moves the route through Crossing, once per move', {
  skip: CHROME || (!crossingAvailable() && `Crossing unavailable: fetch ${CROSSING_REF} or set CROSSING_REF`), timeout: 40_000,
}, async (t) => {
  await withCrossingRoot((root) => drive(t, root, async ({ evaluate, wait, choose, routed, goTo, stubSearch }) => {
    await wait("document.documentElement.dataset.crossing !== undefined");
    await choose('>go to room', 'go to room');
    await routed('#/', "document.documentElement.dataset.roomMode === 'place'");
    assert.deepEqual(await evaluate('requests'), ['#/']);

    await goTo('#/acp/work-perf');
    await choose('>copper', 'jump to run copper alternate');
    await routed('#/acp/run-0');
    assert.deepEqual(await evaluate('requests'), ['#/acp/run-0']);

    // A server-search thread jump takes the same path as the local actions.
    await goTo('#/acp/work-perf');
    await stubSearch();
    await choose('copper', 'copper thread');
    await routed('#/threads/copper-fixture');
    assert.deepEqual(await evaluate('requests'), ['#/threads/copper-fixture']);
  }));
});
