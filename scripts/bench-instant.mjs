import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values } = parseArgs({ options: {
  repo: { type: 'string', default: '.' },
  out: { type: 'string' },
  port: { type: 'string', default: '4322' },
  runs: { type: 'string', default: '30' },
  batches: { type: 'string', default: '2' },
  screenshot: { type: 'string' },
} });
const base = `http://127.0.0.1:${values.port}`;
const repo = path.resolve(values.repo);
const runs = Number(values.runs);
const batches = Number(values.batches);
assert.ok(Number.isInteger(runs) && runs >= 30);
assert.ok(Number.isInteger(batches) && batches >= 1);
const chrome = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find((file) => file && existsSync(file));

const { createServer, HOST } = await import(pathToFileURL(path.join(repo, 'src/server.js')));
const { loadRegistry } = await import(pathToFileURL(path.join(repo, 'src/agents/registry.js')));
assert.equal(HOST, '127.0.0.1');
const board = 'http://bench-board.invalid';
const originalFetch = globalThis.fetch;
process.env.ROOM_BOARD_URL = board;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith(board + '/')) return originalFetch(url, options);
  assert.equal(options.method, 'GET');
  await pause(20);
  return Response.json({});
};

function temp(label) {
  return mkdtempSync(path.join(process.env.BENCH_TMPDIR || os.tmpdir(), label));
}

async function fixture(run) {
  const dataDir = temp('room-perf-');
  const registry = loadRegistry({ dataDir });
  registry.setReply('grok', async function* () {
    await pause(15);
    yield 'The room is responding.';
    await pause(90);
    yield ' The full reply is now visible.';
  });
  const server = createServer({ dataDir, registry, warmBoard: true });
  try {
    await once(server.listen(Number(values.port), HOST), 'listening');
    return await run();
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function latency(apiPath, agent) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const req = http.get(base + apiPath, { agent }, (res) => {
      res.resume();
      res.on('end', () => {
        if (res.statusCode !== 200) reject(new Error(`${apiPath}: HTTP ${res.statusCode}`));
        else resolve(performance.now() - started);
      });
      res.on('error', reject);
    });
    req.setTimeout(5_000, () => req.destroy(new Error(`${apiPath}: timeout`)));
    req.on('error', reject);
  });
}

async function withChrome(run) {
  const profile = temp('room-chrome-');
  const proc = spawn(chrome, [
    '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.once('error', resolve);
  });
  const pending = new Map();
  let id = 0;
  let sessionId;
  let buffer = '';
  proc.stdio[4].setEncoding('utf8').on('data', (data) => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const timeout = setTimeout(() => {
      pending.delete(current);
      reject(new Error(`CDP timed out: ${method}`));
    }, 8_000);
    pending.set(current, ({ result, error }) => {
      clearTimeout(timeout);
      pending.delete(current);
      if (error) reject(new Error(`${method}: ${error.message}`));
      else resolve(result);
    });
    proc.stdio[3].write(JSON.stringify({ id: current, sessionId, method, params }) + '\0');
  });
  try {
    const version = await cdp('Browser.getVersion');
    const target = await cdp('Target.createTarget', { url: 'about:blank' });
    ({ sessionId } = await cdp('Target.attachToTarget', { ...target, flatten: true }));
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    const js = async (fn, ...args) => {
      const response = await cdp('Runtime.evaluate', {
        expression: `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(',')})`,
        returnByValue: true, awaitPromise: true,
      });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || 'Browser evaluation failed');
      return response.result.value;
    };
    return await run({ cdp, js, browser: version.product });
  } finally {
    proc.kill();
    await exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function installProbe() {
  window.measure = (selector, event, checks) => {
    const target = document.querySelector(selector);
    window.sample = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`No DOM result for ${JSON.stringify(checks)}`));
      }, 5000);
      const results = {};
      let started;
      function check() {
        if (started === undefined) return;
        for (const [key, match, text] of checks) {
          if (key in results) continue;
          const found = [...document.querySelectorAll(match)].some((el) =>
            !el.closest('[hidden]') && (text === undefined || el.textContent.includes(text)));
          if (found) results[key] = performance.now() - started;
        }
        if (Object.keys(results).length === checks.length) {
          clearTimeout(timer);
          observer.disconnect();
          resolve(results);
        }
      }
      const observer = new MutationObserver(check);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      target.addEventListener(event, () => { started = performance.now(); queueMicrotask(check); }, { once: true, capture: true });
    });
  };
}

async function createChat(name) {
  const response = await fetch(base + '/api/chats', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'grok', project: { kind: 'new', name } }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).id;
}

async function startChat({ cdp, js }, id) {
  await cdp('Page.navigate', { url: base + `/#/threads/${id}` });
  for (let i = 0; i < 100; i++) {
    if (await js(() => document.querySelector('#view-thread:not([hidden]) #text') !== null)) break;
    assert.ok(i < 99, 'Thread did not open');
    await pause(30);
  }
  await js(installProbe);
}

async function enter({ cdp, js }, text, checks) {
  await js((text, checks) => {
    const input = document.querySelector('#text');
    input.value = text;
    input.focus();
    window.measure('#text', 'keydown', checks);
  }, text, checks);
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

async function measureBrowser(context, samples) {
  const { js } = context;
  const id = await createChat('Instant feel');
  await startChat(context, id);
  await enter(context, 'Warmup', [['done', '#log .msg.agent:not(.pending) p', 'now visible']]);
  await js(() => window.sample);
  for (let i = 0; i < runs; i++) {
    const text = `Sample message ${i + 100}`;
    const index = i + 2;
    await enter(context, text, [
      ['send', '#log .msg.user p', text],
      ['first', `#log .msg.agent:nth-of-type(${index * 2}) p`, 'The room'],
      ['done', `#log .msg.agent:nth-of-type(${index * 2}):not(.pending) p`, 'now visible'],
    ]);
    const result = await js(() => window.sample);
    samples.sendToVisible.push(result.send);
    samples.replyFirstVisible.push(result.first);
    samples.replyCompleteVisible.push(result.done);
  }
  for (let i = 0; i < runs; i++) {
    const fromThread = i % 2 === 0;
    const selector = fromThread ? '#agent-list .agent-row' : '#threads .row';
    const result = await js(async (selector, fromThread) => {
      const button = document.querySelector(selector);
      button.focus();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const current = document.querySelector(selector);
      window.measure(selector, 'click', [
        ['switch', fromThread ? '#view-agent .identity h2' : '#view-thread #thread-head h2'],
      ]);
      current.click();
      return window.sample;
    }, selector, fromThread);
    samples.viewSwitch.push(result.switch);
  }
}

async function screenshot(context) {
  const { cdp, js } = context;
  const id = await createChat('Instant feel verification');
  await startChat(context, id);
  await enter(context, 'First message confirmed by the room.', [['done', '#log .msg.agent:not(.pending) p']]);
  await js(() => window.sample);

  // Fail one request locally and hold the real retry until the pending row is photographed.
  await js(() => {
    const fetch = window.fetch;
    let fail = true;
    window.fetch = (url, ...options) => {
      if (typeof url !== 'string' || !url.endsWith('/stream')) return fetch(url, ...options);
      if (fail) {
        fail = false;
        return Promise.reject(new Error('Injected lost connection'));
      }
      window.fetch = fetch;
      return new Promise((resolve) => { window.releaseRetry = resolve; }).then(() => fetch(url, ...options));
    };
  });
  const text = 'Second message appears while the server confirms it.';
  await enter(context, text, [['failed', '#log .msg.user[data-delivery=failed] p', text]]);
  await js(() => window.sample);
  await js(() => {
    window.measure('.delivery-retry', 'click', [['pending', '#log .msg.user[data-delivery=pending]']]);
    document.querySelector('.delivery-retry').click();
    return window.sample;
  });
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
  writeFileSync(values.screenshot, Buffer.from(data, 'base64'));
  await js(() => window.releaseRetry());

  await js((text) => new Promise((resolve, reject) => {
    const log = document.querySelector('#log');
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error('Retried send did not confirm exactly once'));
    }, 5000);
    const check = () => {
      const matches = [...log.querySelectorAll('.msg.user')].filter((row) => row.querySelector('p').textContent === text);
      if (matches.length !== 1 || matches[0].dataset.delivery || log.querySelector('.msg.agent.pending')) return;
      clearTimeout(timer);
      observer.disconnect();
      resolve();
    };
    const observer = new MutationObserver(check);
    observer.observe(log, { subtree: true, childList: true, attributes: true });
    check();
  }), text);
  const persisted = await (await fetch(base + '/api/chats/' + id)).json();
  assert.equal(persisted.messages.filter((row) => row.role === 'user' && row.text === text).length, 1);
  console.log(`Chrome verified failed → retry pending → one confirmed row: ${values.screenshot}`);
}

function stats(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3));
  return { n: samples.length, p50: percentile(0.50), p95: percentile(0.95), samples };
}

if (values.screenshot) {
  assert.ok(chrome, 'Set CHROME_BIN to a local Chrome or Chromium executable');
  await withChrome(screenshot);
} else {
  assert.ok(values.out, 'Pass --out path/to/results.json');
  let browser = null;
  const measurements = [];
  for (let batch = 0; batch < batches; batch++) {
    const samples = {
      sendToVisible: [], viewSwitch: [], replyFirstVisible: [], replyCompleteVisible: [],
      coldHome: [], warmHome: [], firstBrief: [], warmBrief: [],
    };
    for (let i = 0; i < runs; i++) {
      await fixture(async () => {
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        try {
          samples.coldHome.push(await latency('/api/home', agent));
          samples.warmHome.push(await latency('/api/home', agent));
          // The scenario gives startup work 50 ms before opening the brief.
          await pause(50);
          samples.firstBrief.push(await latency('/api/morning-brief', agent));
          samples.warmBrief.push(await latency('/api/morning-brief', agent));
        } finally {
          agent.destroy();
        }
      });
    }
    if (chrome) {
      await fixture(() => withChrome(async (context) => {
        browser = context.browser;
        await measureBrowser(context, samples);
      }));
    }
    measurements.push(samples);
  }
  const summary = Object.fromEntries(Object.keys(measurements[0]).map((key) => [
    key, stats(measurements.flatMap((batch) => batch[key])),
  ]));
  const result = {
    head: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    machine: { os: os.type(), release: os.release(), arch: os.arch(), cpu: os.cpus()[0]?.model, node: process.version, browser },
    batches, runsPerBatch: runs, mode: browser ? 'headless Chrome via CDP' : 'HTTP only (Chrome unavailable)',
    ...summary,
  };
  writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n');
  console.table(Object.fromEntries(Object.entries(summary).map(([key, value]) => [key, value && {
    n: value.n, p50: value.p50, p95: value.p95,
    batchP95: measurements.map((batch) => stats(batch[key]).p95).join(' / '),
  }])));
}
