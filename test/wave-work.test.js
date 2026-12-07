import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { findChrome, withWorkFixture } from '../scripts/work-perf.mjs';
import { createServer } from '../src/server.js';
import { matchActions } from '../src/ui/wave/work/actions.js';
import { findInText } from '../src/ui/wave/work/find-worker.js';
import { workKeymap } from '../src/ui/wave/work/keys.js';
import { requestRoomNavigation } from '../src/ui/wave/work/navigate.js';
import { terminalErrors, terminalOverlap, terminalText } from '../src/ui/wave/work/terminal.js';

test('work keys move, open, fold, filter, find and show help', () => {
  const press = workKeymap();
  for (const [code, action, shiftKey = false] of [
    ['KeyJ', 'next'], ['KeyK', 'prev'], ['Enter', 'open'], ['NumpadEnter', 'open'], ['KeyO', 'toggle'], ['Slash', 'filter'],
    ['KeyG', 'bottom', true], ['Slash', 'help', true], ['KeyN', 'find-next'], ['KeyN', 'find-prev', true],
  ]) assert.equal(press({ code, key: 'different layout', shiftKey, timeStamp: 0 }), action, code);
  for (const [prefix, code, action] of [['KeyG', 'KeyG', 'top'], ['BracketRight', 'KeyE', 'error-next'], ['BracketLeft', 'KeyE', 'error-prev']]) {
    assert.equal(press({ code: prefix, timeStamp: 100 }), 'prefix');
    assert.equal(press({ code, timeStamp: 500 }), action);
  }
  assert.equal(press({ code: 'KeyG', timeStamp: 1000 }), 'prefix');
  assert.equal(press({ code: 'KeyG', timeStamp: 2000 }), 'prefix');
  assert.equal(press({ code: 'KeyJ', timeStamp: 2010 }), 'next');
  assert.equal(press({ code: 'KeyG', timeStamp: 2020 }), 'prefix');
});

test('work keys leave all editables, composition and modified shortcuts alone', () => {
  const press = workKeymap();
  for (const selector of ['input', 'textarea', 'select', '[role="textbox"]']) {
    const target = { closest: (query) => query.split(', ').includes(selector) ? target : null };
    assert.equal(press({ code: 'KeyJ', timeStamp: 1, target }), undefined, selector);
  }
  assert.equal(press({ code: 'KeyJ', timeStamp: 1, target: { isContentEditable: true } }), undefined);
  for (const guard of ['ctrlKey', 'metaKey', 'altKey', 'isComposing', 'defaultPrevented', 'repeat']) {
    assert.equal(press({ code: 'KeyJ', timeStamp: 2, [guard]: true }), undefined, guard);
  }
  assert.equal(press({ code: 'Enter', timeStamp: 2, keyCode: 229 }), undefined);
  assert.equal(press({ code: 'Enter', timeStamp: 2, shiftKey: true }), undefined);
  assert.equal(press({ code: 'BracketRight', timeStamp: 3 }), 'prefix');
  assert.equal(press({ code: 'KeyE', timeStamp: 4, target: { closest: () => true } }), undefined);
  assert.equal(press({ code: 'KeyE', timeStamp: 5 }), undefined);
});

test('Work asks Crossing to navigate without committing a competing hash', () => {
  const win = { location: Object.freeze({ hash: '#/acp/work-perf' }) };
  assert.equal(requestRoomNavigation(win, '#/agents/codex', 'palette'), false);
  win.__agentRoomWave = { bus: { emit(type, detail) {
    assert.equal(type, 'room:navigate');
    assert.deepEqual(detail, { to: '#/agents/codex', from: '#/acp/work-perf', via: 'palette' });
    detail.handled = true;
  } } };
  assert.equal(requestRoomNavigation(win, '#/agents/codex', 'palette'), true);
  assert.equal(win.location.hash, '#/acp/work-perf');
});

test('local palette ranks exact, fuzzy and seat-keyword matches without a request', () => {
  const open = { title: 'Open steer desk' };
  const jump = { title: 'Jump to seat Architect', keywords: 'rishi' };
  const steer = { title: 'Steer seat Architect', keywords: 'rishi' };
  const actions = [open, jump, steer];
  assert.deepEqual(matchActions(actions, '>'), actions);
  assert.equal(matchActions(actions, '> open steer desk')[0], open);
  assert.equal(matchActions(actions, '> jmp rsh')[0], jump);
  assert.equal(matchActions(actions, '> steer RISHI')[0], steer);
  assert.deepEqual(matchActions(actions, '> xyzzy'), []);
});

test('find supports case-aware literal search, regex and empty results', () => {
  const rows = ['Needle. needleX\nneedle.', 'none here'];
  assert.deepEqual(findInText(rows, { query: 'needle.' }), [[[0, 7], [16, 23]], []]);
  assert.deepEqual(findInText(rows, { query: 'needle.', matchCase: true }), [[[16, 23]], []]);
  assert.deepEqual(findInText(rows, { query: 'needle[.X]', regex: true }), [[[0, 7], [8, 15], [16, 23]], []]);
  assert.deepEqual(findInText(rows, { query: 'absent' }), [[], []]);
  assert.throws(() => findInText(rows, { query: '[', regex: true }), SyntaxError);
});

test('terminal output drops control sequences and finds only complete error lines until exit', () => {
  const text = terminalText('\x1b[31merror: compiler\x1b[0m\r\nNo errors found\n\x1b]8;;https://example.test\x1b\\<a>\x1b]8;;\x1b\\\nfatal: last');
  assert.equal(text, 'error: compiler\nNo errors found\n<a>\nfatal: last');
  assert.deepEqual(terminalErrors(text).map(([lo, hi]) => text.slice(lo, hi)), ['error: compiler']);
  assert.deepEqual(terminalErrors(text, true).map(([lo, hi]) => text.slice(lo, hi)), ['error: compiler', 'fatal: last']);
  assert.equal(terminalOverlap('discard\nkeep\n', 'keep\nappend\n'), 'keep\n'.length);
  assert.equal(terminalText('[32mcut\x1b[0m\nkeep\n\x1b[31mnew\x1b[0m\n', true), 'keep\nnew\n');
  assert.equal(terminalOverlap('fixture replacement', '[redacted]\n'), 0);
});

test('the loopback room mounts and serves Work styles and scripts through Wave', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wave-work-'));
  const server = createServer({ dataDir });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    rmSync(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const { mounts } = await fetch(`${base}/api/wave/manifest`).then((res) => res.json());
  assert.deepEqual(mounts.find(({ dir }) => dir === 'work'), {
    dir: 'work', js: '/ui/wave/work/index.js', css: '/ui/wave/work/index.css',
  });
  for (const name of ['index.js', 'index.css', 'keys.js', 'actions.js', 'navigate.js', 'terminal.js', 'find.js', 'find-worker.js']) {
    const response = await fetch(`${base}/ui/wave/work/${name}`);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-type'), name.endsWith('.css') ? /text\/css/ : /javascript/);
    await response.arrayBuffer();
  }
});

test('Chrome keeps a paused selection, finds errors and copies live output in sequence', {
  skip: !findChrome() && process.env.WORK_BROWSER_TEST !== '1' && 'Chrome unavailable; set CHROME_PATH for this interaction test', timeout: 25_000,
}, async (t) => {
  await withWorkFixture({ signal: t.signal }, async ({ tab, evaluate, origin, streams, requests, browserErrors }) => {
    const wait = async (expression) => {
      for (let attempt = 0; attempt < 150; attempt++) {
        if (await evaluate(expression).catch(() => false)) return;
        await delay(30, undefined, { signal: t.signal });
      }
      assert.fail(`Expected in browser: ${expression}`);
    };
    const send = (seq, output, exitStatus = null, truncated = false) => {
      assert.equal(streams.size, 1);
      const message = { session: 'work-perf', kind: 'terminal', terminalId: 'build-24', seq, output, exitStatus, truncated };
      for (const stream of streams) stream.write(`event: acp\ndata: ${JSON.stringify(message)}\n\n`);
    };
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await tab.send('Page.navigate', { url: `${origin}/#/acp/work-perf` });
    await wait("document.querySelector('[data-work-run] .work-key-button') && document.querySelector('[data-terminal-id=\"build-24\"]')");
    await wait("getComputedStyle(document.querySelector('.room-header .search input')).fontSize === '16px'");
    const headerFits = await evaluate(`(() => {
      const input = document.querySelector('.room-header .search input');
      const style = getComputedStyle(input);
      const canvas = document.createElement('canvas').getContext('2d');
      canvas.font = style.font;
      const available = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return innerWidth === document.documentElement.scrollWidth && canvas.measureText(input.placeholder).width <= available;
    })()`);
    assert.equal(headerFits, true, 'the mobile header contains the full search placeholder');
    await evaluate(`
      window.controls = (selector) => document.querySelector(selector);
      window.press = (target, code, options = {}) => !target.dispatchEvent(new KeyboardEvent('keydown', { code, key: 'different layout', bubbles: true, cancelable: true, ...options }));
      window.pre = controls('[data-terminal-id="build-24"] [data-out]');
      window.follow = controls('[data-work-follow]');
      window.latest = controls('[data-work-latest]');
      window.find = controls('[data-work-find-input]');
      window.count = controls('[data-work-find-status]');
      window.setFind = (value) => { find.value = value; find.dispatchEvent(new Event('input', { bubbles: true })); };
      pre.closest('details').open = true;
    `);
    assert(await evaluate("press(document.body, 'Slash', { shiftKey: true }) && controls('.work-shortcuts').open"));
    await evaluate("controls('.work-shortcuts .work-control').click()");
    assert(await evaluate("press(controls('.work-key-button'), 'KeyJ') && document.activeElement.matches('summary')"));
    assert(await evaluate("press(document.activeElement, 'Enter') && document.activeElement.closest('details').open"));
    assert(await evaluate("press(document.activeElement, 'KeyO') && !document.activeElement.closest('details').open"));
    assert(await evaluate("press(document.activeElement, 'Slash') && document.activeElement.matches('[data-work-run-filter]')"));
    assert(await evaluate("!press(controls('.acp-composer textarea'), 'KeyJ') && !press(controls('.acp-composer textarea'), 'KeyF', { ctrlKey: true })"));
    assert(await evaluate(`controls('.acp-stop').click();
      !press(document.activeElement, 'Slash', { shiftKey: true }) && !controls('.work-shortcuts').open
      && press(document.activeElement, 'Escape') && controls('.acp-stop-confirm').hidden`));
    assert(await evaluate(`(() => {
      const overlay = document.createElement('section');
      overlay.setAttribute('role', 'dialog');
      overlay.textContent = 'Fixture overlay';
      document.body.append(overlay);
      const blocked = !press(document.body, 'Slash', { shiftKey: true })
        && !press(document.body, 'KeyF', { ctrlKey: true });
      overlay.hidden = true;
      const sheet = document.createElement('section');
      sheet.className = 'condition-sheet';
      sheet.textContent = 'Inline status';
      document.body.append(sheet);
      const reachable = press(document.body, 'Slash', { shiftKey: true }) && controls('.work-shortcuts').open;
      controls('.work-shortcuts .work-control').click();
      const popover = document.createElement('section');
      popover.popover = 'auto';
      popover.textContent = 'Fixture popover';
      document.body.append(popover);
      popover.showPopover();
      const popoverBlocked = !press(document.body, 'Slash', { shiftKey: true });
      popover.hidePopover();
      popover.remove();
      sheet.remove();
      overlay.remove();
      return blocked && reachable && popoverBlocked;
    })()`));

    await evaluate('latest.click()');
    await wait("follow.getAttribute('aria-pressed') === 'true' && latest.hidden");
    const body = 'TraceAlpha\ntraceBeta\n' + Array.from({ length: 60 }, (_, i) => `Build step ${i}\n`).join('');
    send(5001, body);
    await wait("pre.textContent.includes('Build step 59') && pre.scrollTop > 0");
    await evaluate('pre.scrollTop = 0');
    await wait("follow.getAttribute('aria-pressed') === 'false'");
    await evaluate('getSelection().setBaseAndExtent(pre.lastChild, 0, pre.lastChild, 10)');
    send(5000, 'stale output');
    send(5002, `${body}error: rejected build\n`);
    await wait("pre.textContent.includes('error: rejected build') && latest.textContent.includes('(1 new)')");
    assert.deepEqual(await evaluate("[pre.scrollTop, getSelection().toString(), pre.textContent.includes('stale output')]"), [0, 'TraceAlpha', false]);
    await evaluate('getSelection().removeAllRanges(); latest.click()');
    await wait("follow.getAttribute('aria-pressed') === 'true' && latest.hidden && pre.scrollTop > 0");

    assert(await evaluate("pre.focus({ preventScroll: true }); press(pre, 'KeyF', { ctrlKey: true }) && document.activeElement === find"));
    await evaluate("setFind('trace')");
    await wait("count.textContent === '1 of 2'");
    assert(await evaluate("press(pre, 'KeyN') && count.textContent === '2 of 2'"));
    assert(await evaluate("press(pre, 'KeyN', { shiftKey: true }) && count.textContent === '1 of 2'"));
    await evaluate("controls('[data-work-find-case]').click()");
    await wait("count.textContent === '1 of 1'");
    await evaluate("controls('[data-work-find-regex]').click(); setFind('Trace[A-Z][a-z]+')");
    await wait("count.textContent === '1 of 1' && [...CSS.highlights.get('work-find-current')][0].toString() === 'TraceAlpha'");
    await evaluate("setFind('unsuccessful')");
    await wait("count.textContent === 'No matches'");
    assert(await evaluate("press(find, 'Escape') && document.activeElement === pre"));

    send(5003, `${body}error: rejected build\n`, { exitCode: 7 });
    await wait("pre.parentElement.querySelector('[data-status]').textContent === 'exit 7'");
    assert(await evaluate("press(pre, 'BracketRight') && press(pre, 'KeyE') && controls('[data-work-error-status]').textContent === 'Error 1 of 2'"));
    assert(await evaluate("press(pre, 'BracketLeft') && press(pre, 'KeyE') && controls('[data-work-error-status]').textContent === 'Error 2 of 2'"));
    assert(await evaluate("controls('[data-work-wrap-toggle]').click(), getComputedStyle(pre).whiteSpace === 'pre'"));

    await evaluate(`Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { window.copied = text; } }, configurable: true });
      pre.parentElement.querySelector('[data-work-copy="block"]').click()`);
    await wait("copied.endsWith('error: rejected build\\n') && controls('[data-work-copy-status]').textContent.trim() === 'Copied'");
    await evaluate("controls('[data-work-copy=output]').click()");
    await wait("copied.includes('Fixture build 1:') && copied.endsWith('error: rejected build\\n')");
    await evaluate(`navigator.clipboard.writeText = async () => { throw new Error('fixture denial'); };
      document.execCommand = (action) => { window.copied = document.activeElement.value; return action === 'copy'; };
      pre.closest('[data-work-tool]').querySelector('[data-work-copy="command"]').click()`);
    await wait("copied === 'node --test' && controls('[data-work-copy-status]').textContent.trim() === 'Copied'");

    await evaluate(`(() => { const start = pre.lastChild.data.indexOf('Build step 20');
      getSelection().setBaseAndExtent(pre.lastChild, start, pre.lastChild, start + 13); })()`);
    send(5004, `[32mcut line\x1b[0m\n${body.slice(body.indexOf('Build step 15'))}error: rejected build\nRollover complete\n`, { exitCode: 7 }, true);
    await wait("pre.textContent.includes('Rollover complete')");
    assert.equal(await evaluate('getSelection().toString()'), 'Build step 20');
    assert.equal(await evaluate("pre.textContent.includes('[32mcut line')"), false);
    const beforeReplacement = await evaluate('latest.textContent');
    send(5005, 'Replacement snapshot\n', { exitCode: 7 });
    await wait("pre.textContent === 'Replacement snapshot\\n'");
    assert.equal(await evaluate('latest.textContent'), beforeReplacement);
    assert.equal(await evaluate('getSelection().toString()'), '');

    await evaluate("controls('#palette-trigger').click()");
    await wait("controls('dialog.palette[open]')");
    await evaluate(`const input = controls('.palette-input'); input.value = '>open inbox'; input.dispatchEvent(new Event('input', { bubbles: true }));
      press(input, 'Enter')`);
    await wait("!controls('dialog.palette[open]') && controls('#lane9-inbox').open");
    assert(!requests.some(({ pathname, search }) => pathname === '/api/search' && search?.startsWith('>')));
    await evaluate(`controls('#lane9-inbox').close(); window.navigation = [];
      __agentRoomWave.bus.on('room:navigate', ({ from, to, via }) => { if (via) navigation.push({ from, to, via }); });
      controls('#palette-trigger').click()`);
    await wait("controls('dialog.palette[open]')");
    assert(await evaluate("press(controls('.palette-input'), 'Escape') && !controls('dialog.palette[open]') && navigation.length === 0"));
    await evaluate("controls('#palette-trigger').click()");
    await wait("controls('dialog.palette[open]')");
    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.fetch = (url, options) => String(url).includes('q=fixture-slow')
        ? new Promise((resolve, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
        : originalFetch(url, options);
      const input = controls('.palette-input'); input.value = 'fixture-slow';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait("controls('.palette-board').textContent.includes('Room search failed')");
    await evaluate(`(() => { const input = controls('.palette-input'); input.value = '>go to room';
      input.dispatchEvent(new Event('input', { bubbles: true })); press(input, 'Enter'); })()`);
    assert.deepEqual(await evaluate('navigation'), [{ from: '#/acp/work-perf', to: '#/', via: 'palette' }]);
    assert.deepEqual(browserErrors, []);
  });
});
