// Page-load, long-thread, idle and hidden-tab numbers for a running room, via headless Chrome over CDP.
// usage: [LOAD_ONLY=1] [IDLE=0] [HIDDEN_S=120] node scripts/perf-audit/measure.mjs <port> <out.json>
// --password-store=basic stops Linux Chrome waiting on the desktop keyring before its first request.
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
const port = process.argv[2]; const outFile = process.argv[3]; const label = path.basename(outFile ?? 'run', '.json'); const base = `http://127.0.0.1:${port}`;
const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .find((file) => file && fs.existsSync(file));
if (!chrome) throw new Error('set CHROME_BIN to a Chrome or chrome-headless-shell executable');
const tmp = process.env.BENCH_TMPDIR || os.tmpdir();
const profile = fs.mkdtempSync(path.join(tmp, 'room-perf-chrome-'));
const proc = spawn(chrome, ['--headless', '--no-sandbox', '--password-store=basic', '--remote-debugging-pipe', '--no-first-run', '--disable-background-networking', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const pending = new Map(); const listeners = []; let id = 0; let sessionId; let buf = '';
proc.stdio[4].setEncoding('utf8').on('data', (d) => { buf += d; let e; while ((e = buf.indexOf('\0')) !== -1) { const m = JSON.parse(buf.slice(0, e)); buf = buf.slice(e + 1); if (m.id) pending.get(m.id)?.(m); else listeners.forEach((l) => l(m)); } });
const cdp = (method, params = {}) => new Promise((res, rej) => { const c = ++id; pending.set(c, ({ result, error }) => { pending.delete(c); error ? rej(new Error(method + ': ' + error.message)) : res(result); }); proc.stdio[3].write(JSON.stringify({ id: c, sessionId, method, params }) + '\0'); });
const js = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; };
const out = { label };
try {
  const t = await cdp('Target.createTarget', { url: 'about:blank' });
  ({ sessionId } = await cdp('Target.attachToTarget', { ...t, flatten: true }));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp('Network.enable'); await cdp('Page.enable'); await cdp('Performance.enable');
  await cdp('Network.setCacheDisabled', { cacheDisabled: false });
  const reqs = new Map();
  listeners.push((m) => {
    if (m.method === 'Network.requestWillBeSent') reqs.set(m.params.requestId, { url: m.params.request.url, type: m.params.type, t: m.params.timestamp });
    const r = reqs.get(m.params?.requestId);
    if (!r) return;
    if (m.method === 'Network.responseReceived') {
      r.status = m.params.response.status;
      r.receivedAtHeaders = m.params.response.encodedDataLength;
      r.fromCache ||= m.params.response.fromDiskCache;
    }
    if (m.method === 'Network.requestServedFromCache') r.fromCache = true;
    if (m.method === 'Network.responseReceivedExtraInfo') {
      // Chrome exposes the cached 200 in responseReceived and the wire 304 here.
      r.wireStatus = m.params.statusCode;
      r.headerBytes = m.params.headersText && Buffer.byteLength(m.params.headersText);
    }
    if (m.method === 'Network.dataReceived') r.receivedBody = (r.receivedBody ?? 0) + m.params.encodedDataLength;
    if (m.method === 'Network.loadingFinished') { r.encoded = m.params.encodedDataLength; r.done = m.params.timestamp; }
  });
  const status = (r) => r.wireStatus ?? r.status;
  const bytes = (r) => status(r) === 304
    ? (r.headerBytes ?? r.encoded ?? 0)
    : (r.encoded ?? (r.receivedAtHeaders ?? 0) + (r.receivedBody ?? 0));
  const totalBytes = (rows) => rows.reduce((sum, r) => sum + bytes(r), 0);
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__lcp = 0; window.__cls = 0; window.__inp = []; window.__long = [];
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__inp.push({ name: e.name, d: e.duration, id: e.interactionId }); }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ type: 'longtask', buffered: true });` });
  // 1. Cold page load (empty browser cache)
  await cdp('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 200; i++) { const st = await js('document.readyState').catch(() => 'x'); if (st === 'complete') break; if (i === 199) out.loadNeverCompleted = st; await pause(50); }
  await pause(3000);
  const nav = await js(`(() => { const n = performance.getEntriesByType('navigation')[0]; const fcp = performance.getEntriesByName('first-contentful-paint')[0]; return { ttfb: n.responseStart, dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd, fcp: fcp?.startTime, lcp: window.__lcp, cls: window.__cls, longTasks: window.__long.length, longTaskMs: window.__long.reduce((a,b)=>a+b,0), heap: performance.memory?.usedJSHeapSize, domNodes: document.getElementsByTagName('*').length }; })()`);
  out.home = nav;
  const list = [...reqs.values()].filter((r) => r.url.startsWith(base));
  const kind = (r) => r.type === 'EventSource' ? 'sse' : r.url.endsWith('.js') ? 'js' : r.url.endsWith('.css') ? 'css' : r.url.includes('/api/') ? 'api' : r.type.toLowerCase();
  const agg = {}; for (const r of list) { const k = kind(r); agg[k] ??= { count: 0, bytes: 0 }; agg[k].count++; agg[k].bytes += bytes(r); }
  out.apiDetail = list.filter((r) => kind(r) === 'api').map((r) => ({ u: r.url.replace(base, ''), kb: +((r.encoded ?? 0) / 1024).toFixed(1), ms: r.done ? Math.round((r.done - r.t) * 1000) : null }));
  out.homeRequests = { total: list.length, bytes: totalBytes(list), byKind: agg, sse: list.filter((r) => r.type === 'EventSource').map((r) => r.url.replace(base, '')), api: list.filter((r) => kind(r) === 'api').map((r) => r.url.replace(base, '')) };
  // 2. Warm reload (browser cache allowed)
  reqs.clear();
  await cdp('Page.reload'); await pause(3000);
  const warm = [...reqs.values()].filter((r) => r.url.startsWith(base));
  out.warmReload = { total: warm.length, fromCache: warm.filter((r) => r.fromCache).length, notModified: warm.filter((r) => status(r) === 304).length, bytes: totalBytes(warm), fcp: await js(`performance.getEntriesByName('first-contentful-paint')[0]?.startTime`), lcp: await js('window.__lcp') };
  if (process.env.LOAD_ONLY !== '1') {
    // 3. Long conversation render
    for (const [name, cid] of [['solo600', '11111111-1111-4111-8111-111111111111'], ['shared600', '22222222-2222-4222-8222-222222222222']]) {
      await js(`location.hash = '#/'`); await pause(800);
      const r = await js(`new Promise((resolve) => { const t0 = performance.now(); const id = '${cid}'; location.hash = '#/threads/' + id;
        const tick = () => { const n = document.querySelectorAll('#view-thread:not([hidden]) #log article').length; if (n >= 600) requestAnimationFrame(() => setTimeout(() => resolve({ ms: performance.now() - t0, articles: n, nodes: document.getElementsByTagName('*').length, heap: performance.memory?.usedJSHeapSize }), 0)); else if (performance.now() - t0 > 15000) resolve({ timeout: true, articles: n }); else requestAnimationFrame(tick); }; tick(); })`);
      out[name] = r;
    }
    // 3b. Interaction latency in long thread: type into composer + scroll
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 700, y: 950, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 700, y: 950, button: 'left', clickCount: 1 });
    for (const ch of 'hello room') { await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: ch }); await cdp('Input.dispatchKeyEvent', { type: 'keyUp' }); }
    await js(`location.hash = '#/'`); await pause(1500);
    out.inpEvents = await js(`(() => { const by = {}; for (const e of window.__inp) if (e.id) by[e.id] = Math.max(by[e.id] || 0, e.d); const v = Object.values(by).sort((a,b)=>b-a); return { interactions: v.length, worst: v[0] ?? 0, p98: v[Math.floor(v.length * 0.02)] ?? 0 }; })()`);
    // 4. Idle memory over 5 minutes, network during idle
    if (process.env.IDLE !== '0') {
      reqs.clear(); const samples = [];
      for (let s = 0; s <= 300; s += 30) { await cdp('HeapProfiler.collectGarbage').catch(() => {}); const m = await cdp('Performance.getMetrics'); const g = Object.fromEntries(m.metrics.map((x) => [x.name, x.value])); samples.push({ s, heapMB: +(g.JSHeapUsedSize / 1e6).toFixed(2), nodes: g.Nodes, listeners: g.JSEventListeners }); if (s < 300) await pause(30000); }
      const idle = [...reqs.values()].filter((r) => r.url.startsWith(base));
      out.idle = { samples, requests: idle.length, byUrl: Object.entries(idle.reduce((a, r) => { const u = r.url.replace(base, '').split('?')[0]; a[u] = (a[u] || 0) + 1; return a; }, {})).sort((a, b) => b[1] - a[1]), bytes: idle.reduce((a, r) => a + (r.encoded ?? 0), 0) };
    }
    if (process.env.HIDDEN_S) {
      await js(`location.hash = '#/'`); await pause(1000);
      await js(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); })()`);
      reqs.clear(); await pause(Number(process.env.HIDDEN_S) * 1000);
      const hid = [...reqs.values()].filter((r) => r.url.startsWith(base));
      reqs.clear();
      await js(`(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); })()`);
      await pause(2000);
      const back = [...reqs.values()].filter((r) => r.url.startsWith(base));
      out.hidden = { seconds: Number(process.env.HIDDEN_S), requests: hid.length, byUrl: hid.map((r) => r.url.replace(base, '')), onShowWithin2s: back.map((r) => r.url.replace(base, '')) };
    }
  }
} finally { proc.kill(); await pause(300); fs.rmSync(profile, { recursive: true, force: true }); }
if (outFile) fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
