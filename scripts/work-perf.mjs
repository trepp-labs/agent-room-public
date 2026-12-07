// Node 24+ and headless Chrome. CHROME_PATH overrides Chrome discovery.
// node scripts/work-perf.mjs [--short]
// node scripts/work-perf.mjs --screenshots <dir> [--before <baseline checkout>]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, extname, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { HOST } from '../src/server.js';
import { Tab } from './shots.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ACP = '#/acp';
const RUN = `${ACP}/work-perf`;
const TERMINAL = '[data-terminal-id="build-24"]';
const PICKER_LINK = `#view-acp .acp-session-list a[href="${RUN}"]`;
const FIND = '[data-work-find-input]';
const FILTER = '[data-work-run-filter]';
const RUN_FILTER = `[data-work-run] ${FILTER}`;
const REGEX = '[data-work-find-regex]';
const PALETTE = 'dialog.palette[open] .palette-input';
const EVENT_COUNT = 5_000;
const RUN_COUNT = 200;
const TOOL_COUNT = 25;
const TAIL_BYTES = 64 * 1024;
const TICK_MS = 100;
const FULL_MS = 60_000;
const SHORT_MS = 1_500;
const SAMPLES = 24;
// Each place-only endpoint and the UI file that requests it, so a red gate names the file to fix.
const PLACE_SOURCES = {
  '/api/room-scene': 'src/ui/wave/scene/index.js', '/api/house-glance': 'src/ui/house-glance.js',
  '/api/house': 'src/ui/house-hours.js or src/ui/hearth-paper.js', '/api/weather': 'src/ui/weather.js',
  '/api/room-weather': 'an unknown caller (no file in src/ui requests it today)',
};
const PLACE = Object.keys(PLACE_SOURCES);
const AUDIO = /^\/api\/(?:voice|tts|speech)(?:\/|$)|\.(?:mp3|m4a|ogg|wav)$/i;
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
};

const BUDGETS = {
  filterP95Ms: [50, true], pickerFilterP95Ms: [50, true], findP95Ms: [50, true], regexFindP95Ms: [50, true],
  actionsP95Ms: [50, false], viewSwitchMs: [100, false],
  longestTaskMs: [50, true], rafLoops: [0, true], placePolls: [0, true], audio: [0, true],
};

export function p95(samples) {
  assert(samples.length && samples.every((n) => Number.isFinite(n) && n >= 0), 'missing or invalid timing samples');
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
}

// placeRequests ({ '/api/house-glance': 3, ... }) adds the offending files to a placePolls failure.
export function placeCulprits(placeRequests = {}) {
  return Object.entries(placeRequests).filter(([, count]) => count > 0)
    .map(([path, count]) => `${PLACE_SOURCES[path] ?? 'an unknown caller'} requested ${path} ${count}×`);
}

export function budgetFailures(metrics, placeRequests) {
  return Object.entries(BUDGETS).flatMap(([key, [limit, inclusive]]) => {
    const value = metrics[key];
    if (!Number.isFinite(value) || value < 0) return [`${key}: missing or invalid measurement`];
    if (inclusive ? value <= limit : value < limit) return [];
    const culprits = key === 'placePolls' ? placeCulprits(placeRequests) : [];
    return [`${key}: ${value} exceeds ${inclusive ? '≤' : '<'} ${limit}${culprits.length ? ` (in Work: ${culprits.join('; ')})` : ''}`];
  });
}

export function findChrome(env = process.env) {
  const configured = env.CHROME_PATH || env.CHROME;
  if (configured) return configured;
  return [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...(env.PATH || '').split(delimiter).filter(Boolean).flatMap((dir) =>
      ['google-chrome', 'chromium', 'chromium-browser'].map((name) => join(dir, name))),
  ].find((candidate) => {
    try { accessSync(candidate, constants.X_OK); return true; } catch { return false; }
  });
}

function transcript(createdAt) {
  const events = [];
  const add = (event) => events.push({ session: 'work-perf', seq: events.length + 1, at: createdAt, ...event });
  for (let group = 0; group < TOOL_COUNT; group += 1) {
    const terminalId = `build-${group}`;
    add({ kind: 'update', update: { sessionUpdate: 'tool_call', toolCallId: terminalId, kind: 'execute',
      status: 'completed', title: `Run build check ${String(group + 1).padStart(2, '0')}`, rawInput: { command: 'node --test' },
      content: [{ type: 'terminal', terminalId }] } });
    const head = group === 0 ? 'needlefirst\n' : group === 24 ? 'fixture-old-prefix\nfixture-replace-me\nneedlelast\n' : '';
    add({ kind: 'terminal', terminalId, output: head + `Fixture build ${group + 1}: PASS compile checks\n`.repeat(100),
      exitStatus: group === 24 ? null : { exitCode: 0 } });
    for (let chunk = 0; chunk < 198; chunk += 1) {
      const marker = group === 0 && chunk === 0 ? ' needlefirst' : group === 24 && chunk === 197 ? ' needlelast' : '';
      add({ kind: 'update', update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Check ${group + 1}.${chunk + 1}: reviewed fixture output.${marker}\n` } } });
    }
  }
  assert.equal(events.length, EVENT_COUNT);
  return events;
}

async function startFixture(root, dataDir) {
  const ui = await realpath(join(root, 'src/ui'));
  const publicDir = await realpath(join(root, 'public'));
  const createdAt = new Date().toISOString();
  const events = transcript(createdAt);
  const session = { id: 'work-perf', title: 'Signal benchmark', agent: 'codex', state: 'working', createdAt };
  const snapshot = { ...session, cwd: '/fixture/work-perf', events };
  const list = [session, ...Array.from({ length: RUN_COUNT - 1 }, (_, i) => ({
    ...session, id: `run-${i}`, title: i === 0 ? 'Copper alternate' : `Fixture run ${i}`, state: 'closed',
  }))];
  const json = (res, status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  const responses = new Map(Object.entries({
    '/api/home': { agents: [], threads: [], projects: [], grades: { effort: [], grades: [] }, presence: [] },
    '/api/acp/agents': [], '/api/acp/features': { lanes: false }, '/api/acp/sessions': list,
    '/api/acp/sessions/work-perf': snapshot,
    '/api/agents': [],
    '/api/chats/archived': [], '/api/room-inbox': [], '/api/inbox': { items: [], queued: [] }, '/api/coordinator/tasks': [], '/api/coordinator/cards': [],
    '/api/house-glance': { seats: [], marks: {} }, '/api/house': {},
    '/api/circle': { seats: [] }, '/api/notice': {}, '/api/toy-slip': {}, '/api/steer': [], '/api/shelf': [],
    '/api/seat-status': { seats: [] }, '/api/agent-live-status': { agents: [] }, '/api/asks-health': {},
    '/api/now-strip': {}, '/api/proof': [], '/api/search': { results: [] },
  }));
  await mkdir(dataDir, { recursive: true });
  const routes = [];
  const boardClient = { origin: 'http://127.0.0.1:1', getJson() { throw new Error('Board unavailable in the Work fixture'); } };
  for (const [name, context] of [
    ['wave-ui.js', { waveRoot: join(ui, 'wave') }],
    ['room-scene.js', { dataDir, registry: { list: () => [] }, boardClient }],
  ]) {
    const modulePath = join(root, 'src/api/extra', name);
    try {
      accessSync(modulePath);
    } catch (error) {
      if (error.code === 'ENOENT') continue; // The before screenshots can predate Wave.
      throw error;
    }
    const { default: makeRoute } = await import(pathToFileURL(modulePath).href);
    routes.push(makeRoute({ send: json, ...context }));
  }
  const streams = new Set();
  const requests = [];
  const faults = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const { pathname } = url;
      requests.push({ pathname, search: url.searchParams.get('q') });
      if (req.method !== 'GET') return json(res, 405, { error: 'fixture is read only' });
      if (['/api/acp/events', '/api/events', '/api/coordinator/events'].includes(pathname)) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(': work-perf fixture\n\n');
        if (pathname === '/api/acp/events') {
          streams.add(res);
          res.once('close', () => streams.delete(res));
        }
        return;
      }
      if (responses.has(pathname)) return json(res, 200, responses.get(pathname));
      const route = routes.find((entry) => entry.match(req, url));
      if (route) return await route.handle(req, res);
      const base = pathname === '/' || pathname.startsWith('/ui/') ? ui : publicDir;
      const file = await realpath(resolve(base, pathname === '/' ? 'index.html' : `.${pathname.replace(/^\/ui\//, '/')}`));
      const type = MIME[extname(file)];
      if (!type || !file.startsWith(`${base}${sep}`)) return res.writeHead(404).end();
      return res.writeHead(200, { 'content-type': type,
        'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; frame-src 'none'; form-action 'none'",
      }).end(await readFile(file));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EISDIR') faults.push(error.message);
      res.writeHead(404).end();
    }
  });
  server.listen(0, HOST);
  await once(server, 'listening');
  let sequence = EVENT_COUNT;
  let terminalOutput = events.find((event) => event.terminalId === 'build-24').output;
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    streams, requests, faults,
    terminal(tick, last) {
      if (tick === 1) terminalOutput = terminalOutput.replace('fixture-replace-me', '[redacted]');
      if (tick === 2) terminalOutput += '\x1b[32mfixture rollover padding\x1b[0m\n'.repeat(2_800);
      terminalOutput += `Fixture build: streamed check ${tick}${last ? ' fixture-stream-complete' : ''}\n`;
      const event = { session: 'work-perf', seq: ++sequence, at: new Date().toISOString(), kind: 'terminal', terminalId: 'build-24',
        output: terminalOutput.slice(-TAIL_BYTES), truncated: terminalOutput.length > TAIL_BYTES, exitStatus: null };
      for (const stream of streams) stream.write(`event: acp\ndata: ${JSON.stringify(event)}\n\n`);
    },
    close() {
      const closed = new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
      server.closeAllConnections();
      return closed;
    },
  };
}

async function until(check, label, { timeout = 10_000, signal } = {}) {
  const end = performance.now() + timeout;
  do {
    signal?.throwIfAborted();
    const value = await check();
    if (value) return value;
    await sleep(25, undefined, { signal });
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${label}`);
}

async function stopChrome(child, exited) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const finished = (ms) => Promise.race([exited.then(() => true), sleep(ms, false, { ref: false })]);
  child.kill('SIGTERM');
  if (await finished(2_000)) return;
  child.kill('SIGKILL');
  assert(await finished(1_000), `Chrome PID ${child.pid} did not exit`);
}

// Install before any application script. Harness frame probes use the native function directly.
function installProbes() {
  const frame = requestAnimationFrame.bind(window);
  const work = () => document.documentElement?.dataset.roomMode === 'work';
  const visible = (el) => Boolean(el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  const state = { frames: 0, rafLoops: 0, audio: 0, deliveries: 0, leftWork: 0 };
  let enabled = false;
  let inFrame = false;
  window.requestAnimationFrame = (callback) => {
    if (enabled && work()) {
      state.frames += 1;
      if (inFrame) state.rafLoops += 1;
    }
    return frame(function (time) {
      inFrame = true;
      try { callback.call(this, time); } finally { inFrame = false; }
    });
  };
  for (const [proto, name] of [[HTMLMediaElement.prototype, 'play'], [window.AudioContext?.prototype, 'resume'],
    [window.AudioScheduledSourceNode?.prototype, 'start'], [window.SpeechSynthesis?.prototype, 'speak']]) {
    if (!proto?.[name]) continue;
    const original = proto[name];
    proto[name] = function (...args) {
      if (enabled && work()) state.audio += 1;
      return original.apply(this, args);
    };
  }
  document.addEventListener('playing', () => { if (enabled && work()) state.audio += 1; }, true);
  window.EventSource = new Proxy(EventSource, {
    construct(target, args, receiver) {
      const stream = Reflect.construct(target, args, receiver);
      if (new URL(stream.url).pathname === '/api/acp/events') {
        stream.addEventListener('acp', () => { if (enabled) state.deliveries += 1; });
      }
      return stream;
    },
  });
  let observer;
  let tasks;
  let modeObserver;
  const probes = {
    visible,
    afterFrame: () => new Promise((done) => frame(() => setTimeout(done))),
    begin() {
      enabled = true;
      modeObserver = new MutationObserver(() => { if (!work()) state.leftWork += 1; });
      modeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-room-mode'] });
    },
    observeTasks() {
      if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) throw new Error('Chrome Long Tasks API unavailable');
      tasks = [];
      observer = new PerformanceObserver((list) => tasks.push(...list.getEntries().map(({ duration }) => duration)));
      observer.observe({ type: 'longtask' });
    },
    finish() {
      tasks.push(...observer.takeRecords().map(({ duration }) => duration));
      observer.disconnect();
      modeObserver.disconnect();
      enabled = false;
      return { ...state, tasks };
    },
    arm(eventName, selector, ready) {
      const afterFrame = new MessageChannel();
      let listener;
      let loop;
      probes.sample = new Promise((done, reject) => {
        const close = () => { afterFrame.port1.close(); afterFrame.port2.close(); };
        const limit = setTimeout(() => {
          cancelAnimationFrame(loop);
          window.removeEventListener(eventName, listener, true);
          close();
          reject(new Error(`No painted result for ${eventName} on ${selector}`));
        }, 3_000);
        const finish = (start) => {
          clearTimeout(limit);
          close();
          done(performance.now() - start);
        };
        listener = (event) => {
          if (!event.isTrusted || !event.target.closest?.(selector)) return;
          window.removeEventListener(eventName, listener, true);
          const start = event.timeStamp;
          const check = () => {
            if (!ready()) { loop = frame(check); return; }
            afterFrame.port1.onmessage = () => finish(start);
            afterFrame.port2.postMessage(0);
          };
          loop = frame(check);
        };
        window.addEventListener(eventName, listener, true);
      });
      probes.sample.catch(() => {});
    },
  };
  window.__workPerf = probes;
}

export async function withWorkFixture({ root = ROOT, chrome = findChrome(), signal } = {}, exercise) {
  assert(chrome, 'Chrome unavailable. Set CHROME_PATH to a Chrome or Chromium executable.');
  const scratch = process.env.WORK_PERF_TMPDIR || join(homedir(), 'Scratch', 'work-perf');
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, 'chrome-'));
  let fixture;
  let child;
  let exited;
  let tab;
  const abort = () => child?.kill('SIGTERM');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    fixture = await startFixture(resolve(root), join(profile, 'room-data'));
    signal?.throwIfAborted();
    child = spawn(chrome, ['--headless=new', '--use-mock-keychain', '--password-store=basic',
      '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`,
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank'], { stdio: 'ignore' });
    await once(child, 'spawn');
    exited = once(child, 'exit');
    const target = await until(async () => {
      if (child.exitCode != null || child.signalCode != null) throw new Error(`Chrome exited before DevTools (PID ${child.pid})`);
      const port = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').then((s) => s.split('\n')[0]).catch(() => '');
      if (!/^\d+$/.test(port)) return null;
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1_000) })
        .then((response) => response.json()).catch(() => []);
      return pages.find((page) => page.type === 'page' && page.webSocketDebuggerUrl?.startsWith(`ws://127.0.0.1:${port}/`));
    }, 'loopback Chrome DevTools', { signal });
    tab = new Tab(target.webSocketDebuggerUrl);
    await tab.open();
    const cdpMessage = tab.ws.onmessage;
    const external = [];
    const browserErrors = [];
    tab.ws.onmessage = (event) => {
      cdpMessage(event);
      const { method, params } = JSON.parse(event.data);
      if (method === 'Fetch.requestPaused') {
        const url = new URL(params.request.url);
        const local = url.origin === fixture.origin || ['data:', 'blob:'].includes(url.protocol);
        if (!local) external.push(`${url.origin}${url.pathname}`);
        void tab.send(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId: params.requestId,
          ...(local ? {} : { errorReason: 'BlockedByClient' }) }).catch(() => {});
      } else if (method === 'Runtime.exceptionThrown') {
        browserErrors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        browserErrors.push(params.args.map(({ value, description }) => value ?? description).join(' '));
      }
    };
    await Promise.all(['Page.enable', 'Runtime.enable', 'Fetch.enable'].map((method) => tab.send(method)));
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${installProbes})();` });
    const evaluate = async (expression, awaitPromise = true) => {
      const { result, exceptionDetails } = await tab.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
      if (exceptionDetails) throw new Error(result.description || exceptionDetails.text);
      return result.value;
    };
    const result = await exercise({ tab, evaluate, ...fixture, browserErrors });
    assert.deepEqual(external, [], 'page tried to access an origin outside the fixture');
    assert.deepEqual(fixture.faults, [], 'fixture server errors');
    return result;
  } finally {
    signal?.removeEventListener('abort', abort);
    tab?.ws.close();
    try { await Promise.all([stopChrome(child, exited), fixture?.close()]); }
    finally { await rm(profile, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

const js = (value) => JSON.stringify(value);
const visible = (selector) => `__workPerf.visible(document.querySelector(${js(selector)}))`;
const TERMINAL_OUT = `${TERMINAL} [data-out]`;

async function viewport(tab, width = 1_280, height = 900) {
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 720 });
}

async function navigate(tab, url) {
  const { errorText } = await tab.send('Page.navigate', { url });
  if (errorText) throw new Error(`Could not open fixture page: ${errorText}`);
}

async function click(tab, evaluate, selector) {
  const point = await evaluate(`(() => {
    const el = document.querySelector(${js(selector)});
    if (!__workPerf.visible(el)) return null;
    el.scrollIntoView({ block: 'nearest' });
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  })()`);
  assert(point, `Missing visible click target: ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await tab.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
}

async function key(tab, key, code, modifiers = 0) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await tab.send('Input.dispatchKeyEvent', { type, key, code, modifiers,
      windowsVirtualKeyCode: ({ f: 70, k: 75, Backspace: 8 })[key] || 0 });
  }
}

async function timings(tab, evaluate, selector, cases) {
  const samples = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    const [text, ready] = cases[i % cases.length];
    await evaluate(`(() => {
      const input = document.querySelector(${js(selector)});
      input.focus();
      input.select();
      __workPerf.arm('input', ${js(selector)}, () => ${ready});
    })()`);
    await tab.send('Input.insertText', { text });
    samples.push(await evaluate('__workPerf.sample'));
  }
  return samples;
}

function pickerResult(only, hidden) {
  return `${visible(`#view-acp a[href="${only}"]`)} && !${visible(`#view-acp a[href="${hidden}"]`)}`;
}

function toolResult(only, hidden) {
  const tool = (id) => `[data-work-run] .acp-tool:has([data-terminal-id="build-${id}"]) summary`;
  return `${visible(tool(only))} && !${visible(tool(hidden))}`;
}

function findResult(word) {
  // Match the rendered highlight, whether it is a DOM mark or a CSS Custom Highlight range.
  return `(() => {
    const root = document.querySelector('#view-acp');
    const marks = root.querySelectorAll('mark, [data-work-find-match]');
    if ([...marks].some((mark) => __workPerf.visible(mark) && mark.textContent.toLowerCase() === ${js(word)})) return true;
    return [...(CSS.highlights?.values() ?? [])].some((set) => [...set].some((range) =>
      range.toString().toLowerCase() === ${js(word)} && range.getClientRects().length));
  })()`;
}

function actionResult(label) {
  return `(() => {
    const rows = [...document.querySelectorAll('dialog.palette[open] [role="option"]')].filter(__workPerf.visible);
    return rows.length === 1 && rows[0].getAttribute('aria-selected') === 'true'
      && rows[0].querySelector('b')?.textContent.trim().toLowerCase() === ${js(label)};
  })()`;
}

async function openBuild(evaluate) {
  await evaluate(`document.querySelector(${js(TERMINAL)}).closest('details').open = true`);
}

const METHOD = 'Trusted CDP input timestamp to the first Chrome rendering opportunity with the expected visible result. '
  + 'A native rAF plus a MessageChannel task samples after the frame. Nearest-rank p95 across 24 alternating inputs per control. '
  + 'The view switch is a trusted Room-to-ACP click ending at the ready picker. '
  + 'The steady Work probes count nested application frame scheduling, place-only API traffic and audio calls/requests. '
  + 'The active SSE window uses Chrome Long Tasks entries (maximum 0 denotes no reportable entry).';

export async function runWorkPerf({ short = false, ...options } = {}) {
  return withWorkFixture(options, async ({ tab, evaluate, origin, streams, requests, terminal, browserErrors }) => {
    const { signal } = options;
    const wait = (expression, description) => until(() => evaluate(expression), description, { signal });
    const acpLink = `.acp-link[href="${ACP}"]`;
    const runReady = `document.documentElement.dataset.roomMode === 'work' && ${visible('#view-acp .acp-stream')}`;
    await viewport(tab);
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await navigate(tab, `${origin}/?entry=room#/`);
    await wait(`${visible(acpLink)} && window.__agentRoomWave && document.querySelector('#view-acp').hidden && document.fonts.status === 'loaded'`, 'production Room home');
    await wait('Number.isSafeInteger(window.__agentRoomWave?.scene?.latest()?.seq)', 'production scene snapshot in Place');
    // First load the 5,000-event run, then measure the real navigation back through Room to the ACP picker.
    await evaluate(`location.hash = ${js(RUN)}`);
    await wait(`${runReady} && document.querySelector('.acp-stream').textContent.includes('needlelast')`, '5,000-event ACP snapshot');
    await evaluate("location.hash = '#/'");
    await wait(`${visible(acpLink)} && document.documentElement.dataset.roomMode === 'place'`, 'Place view before switch');
    await evaluate(`__workPerf.arm('click', ${js(acpLink)}, () => ${visible(PICKER_LINK)} && document.documentElement.dataset.roomMode === 'work')`);
    await click(tab, evaluate, acpLink);
    const viewSwitchMs = await evaluate('__workPerf.sample');
    await wait(visible(FILTER), 'ACP run filter');
    await wait(`document.querySelectorAll('#view-acp .acp-session-list li').length === ${RUN_COUNT}`, 'all fixture runs');
    const workRequests = requests.length;
    await evaluate('__workPerf.begin()');
    const picker = await timings(tab, evaluate, FILTER, [
      ['copper', pickerResult(`${ACP}/run-0`, RUN)], ['signal', pickerResult(RUN, `${ACP}/run-0`)],
    ]);
    await click(tab, evaluate, PICKER_LINK);
    await wait(`${runReady} && document.querySelector('.acp-stream').textContent.includes('needlefirst')`, 'first and last buffered ACP output');
    await wait(`${visible(RUN_FILTER)} && document.querySelectorAll('[data-work-run] .acp-tool').length === ${TOOL_COUNT}`, 'tool filter and all buffered tool cards');
    const filter = await timings(tab, evaluate, RUN_FILTER, [['check 01', toolResult(0, 24)], ['check 25', toolResult(24, 0)]]);
    await evaluate(`document.querySelector(${js(RUN_FILTER)}).select()`);
    await key(tab, 'Backspace', 'Backspace');
    await wait(`${visible('[data-work-run] .acp-tool:first-child summary')}`, 'cleared tool filter');
    await evaluate(`document.querySelector(${js(RUN_FILTER)}).blur()`);
    await key(tab, 'f', 'KeyF', 2); // Ctrl, supported along with Cmd by the Work shortcut.
    await wait(visible(FIND), 'the run Find field opened by Ctrl+F');
    const find = await timings(tab, evaluate, FIND, [['needlefirst', findResult('needlefirst')], ['needlelast', findResult('needlelast')]]);
    await click(tab, evaluate, REGEX);
    const regex = await timings(tab, evaluate, FIND, [['needle(?:first)', findResult('needlefirst')], ['needle(?:last)', findResult('needlelast')]]);
    await key(tab, 'Escape', 'Escape');
    await key(tab, 'k', 'KeyK', 2);
    await wait(visible(PALETTE), 'production command palette');
    const searchStart = requests.length;
    const actions = await timings(tab, evaluate, PALETTE, [
      ['>open help', actionResult('open help')], ['>open inbox', actionResult('open inbox')],
    ]);
    const actionSearches = requests.slice(searchStart).filter(({ pathname, search }) => pathname === '/api/search' && search?.startsWith('>'));
    assert.deepEqual(actionSearches, [], 'local actions must never query server search');
    await key(tab, 'Escape', 'Escape');
    await openBuild(evaluate);
    await wait(visible(TERMINAL_OUT), 'expanded live terminal');
    await click(tab, evaluate, '[data-work-find-open]');
    await click(tab, evaluate, REGEX);
    await evaluate(`document.querySelector(${js(FIND)}).select()`);
    await tab.send('Input.insertText', { text: 'fixture-stream-complete' });
    await wait(`document.querySelector('[data-work-find-status]').textContent === 'No matches'`, 'active Find before streaming');
    await until(() => streams.size === 1, 'one real ACP EventSource connection', { signal });
    await evaluate('__workPerf.observeTasks()');
    const durationMs = short ? SHORT_MS : FULL_MS;
    const streamStart = performance.now();
    const ticks = durationMs / TICK_MS;
    for (let i = 1; i <= ticks; i += 1) {
      if (i === 2) {
        await wait(`(() => {
          const text = document.querySelector(${js(TERMINAL_OUT)}).textContent;
          return text.includes('[redacted]') && !text.includes('fixture-replace-me');
        })()`, 'replacement snapshot removed the old visible text');
      }
      await sleep(Math.max(0, i * TICK_MS - (performance.now() - streamStart)), undefined, { signal });
      terminal(i, i === ticks);
    }
    await wait(`document.querySelector(${js(TERMINAL_OUT)}).textContent.includes('fixture-stream-complete')`, 'last SSE terminal snapshot painted');
    await wait(`document.querySelector('[data-work-find-status]').textContent === '1 of 1'`, 'Find observed the final terminal update');
    assert(await evaluate(`!document.querySelector(${js(TERMINAL_OUT)}).textContent.includes('fixture-old-prefix')`), 'the 64 KiB rollover left old text visible');
    assert(await evaluate(`!document.querySelector(${js(TERMINAL_OUT)}).textContent.includes('[32m')`), 'the 64 KiB rollover left ANSI controls visible');
    await evaluate('__workPerf.afterFrame()');
    const observed = await evaluate('__workPerf.finish()');
    assert.equal(observed.deliveries, ticks, 'each streamed event must reach Chrome');
    assert.equal(observed.leftWork, 0, 'the app left Work mode during measurement');
    const workTraffic = requests.slice(workRequests);
    const placeRequests = Object.fromEntries(PLACE.map((path) => [path, workTraffic.filter(({ pathname }) => pathname === path).length]));
    const audioRequests = workTraffic.filter(({ pathname }) => AUDIO.test(pathname)).length;
    const metrics = { filterP95Ms: p95(filter), pickerFilterP95Ms: p95(picker), findP95Ms: p95(find), regexFindP95Ms: p95(regex),
      actionsP95Ms: p95(actions), viewSwitchMs,
      longestTaskMs: Math.max(0, ...observed.tasks), rafLoops: observed.rafLoops,
      placePolls: Object.values(placeRequests).reduce((sum, count) => sum + count, 0), audio: observed.audio + audioRequests };
    return { methodology: METHOD, scope: 'Production Room HTML, app, ACP, Wave and palette, using a loopback API and native EventSource. '
      + 'Filter and Find cover tool cards and terminal output in the 5,000-event run. The picker filter covers 200 runs with the buffered run cached.',
      bufferedEvents: EVENT_COUNT, toolCards: TOOL_COUNT, pickerRuns: RUN_COUNT, streamMs: Math.round(performance.now() - streamStart),
      streamEvents: observed.deliveries, samples: { filter, picker, find, regex, actions }, metrics,
      probes: { applicationFrames: observed.frames, longTasks: observed.tasks, placeRequests, audioCalls: observed.audio, audioRequests },
      browserErrors, failures: budgetFailures(metrics, placeRequests) };
  });
}

export async function workScreenshots(out, { before, ...options } = {}) {
  const shots = [];
  const versions = before ? [['before', before], ['after', ROOT]] : [['after', ROOT]];
  await mkdir(out, { recursive: true });
  for (const [version, root] of versions) {
    for (const [width, height] of [[1_280, 900], [1_600, 1_000], [390, 844]]) {
      await withWorkFixture({ ...options, root }, async ({ tab, evaluate, origin, browserErrors }) => {
        await viewport(tab, width, height);
        await navigate(tab, `${origin}/${RUN}`);
        const wait = (expression, description) => until(() => evaluate(expression), description, { signal: options.signal });
        await wait(`document.readyState === 'complete' && ${visible('#view-acp .acp-stream')}
          && Boolean(document.querySelector(${js(TERMINAL_OUT)})) && document.fonts.status === 'loaded'`, 'production terminal and styles');
        await wait("['empty', 'ready', 'failed'].includes(document.querySelector('#mcp-flow')?.dataset.state)", 'settled Flow status');
        await openBuild(evaluate);
        await evaluate(`document.querySelector(${js(TERMINAL)}).scrollIntoView({ block: 'center' })`);
        for (const surface of ['terminal', 'palette']) {
          if (surface === 'palette') {
            await evaluate("document.querySelector('#palette-trigger').click()");
            await wait(visible(PALETTE), 'production palette');
            if (version === 'after') {
              await tab.send('Input.insertText', { text: '>open help' });
              await wait(actionResult('open help'), 'local palette action');
            } else {
              await wait(visible('dialog.palette[open] .palette-list li'), 'baseline palette results');
            }
          }
          await evaluate('__workPerf.afterFrame()');
          const path = resolve(out, `${version}-${surface}-${width}x${height}.png`);
          const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
          await writeFile(path, Buffer.from(data, 'base64'));
          shots.push(path);
        }
        assert.deepEqual(browserErrors, [], 'screenshot browser errors');
      });
    }
  }
  return shots;
}

async function main() {
  const { values } = parseArgs({ options: {
    short: { type: 'boolean' }, screenshots: { type: 'string' }, before: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node scripts/work-perf.mjs [--short] | --screenshots <dir> [--before <baseline checkout>]');
    return;
  }
  assert(!values.before || values.screenshots, '--before requires --screenshots');
  assert(!values.short || !values.screenshots, '--short is a measurement option');
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Work performance run interrupted'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    if (values.screenshots) {
      const files = await workScreenshots(values.screenshots, { before: values.before, signal: controller.signal });
      files.forEach((file) => console.log(file));
    } else {
      const report = await runWorkPerf({ short: values.short, signal: controller.signal });
      console.log(JSON.stringify(report, null, 2));
      for (const failure of report.failures) console.error(`Work gate failed: ${failure}`);
      if (report.failures.length || report.browserErrors.length) process.exitCode = 1;
    }
  } finally {
    process.removeListener('SIGTERM', interrupt);
    process.removeListener('SIGINT', interrupt);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
