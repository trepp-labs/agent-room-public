// Long-thread render cost: open a 600-message thread N times, with optional injected CSS. usage: node scripts/perf-audit/longthread.mjs <port> [runs] [css]
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
const [port, runs = 7, css = ''] = process.argv.slice(2); const base = `http://127.0.0.1:${port}`;
const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .find((file) => file && fs.existsSync(file));
if (!chrome) throw new Error('set CHROME_BIN to a Chrome or chrome-headless-shell executable');
const tmp = process.env.BENCH_TMPDIR || os.tmpdir();
const profile = fs.mkdtempSync(path.join(tmp, 'room-perf-chrome-'));
const proc = spawn(chrome, ['--no-sandbox', '--password-store=basic', '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const pending = new Map(); let id = 0; let sessionId; let buf = '';
proc.stdio[4].setEncoding('utf8').on('data', (d) => { buf += d; let e; while ((e = buf.indexOf('\0')) !== -1) { const m = JSON.parse(buf.slice(0, e)); buf = buf.slice(e + 1); if (m.id) pending.get(m.id)?.(m); } });
const cdp = (method, params = {}) => new Promise((res, rej) => { const c = ++id; pending.set(c, ({ result, error }) => { pending.delete(c); error ? rej(new Error(method + ': ' + error.message)) : res(result); }); proc.stdio[3].write(JSON.stringify({ id: c, sessionId, method, params }) + '\0'); });
const js = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value; };
try {
  const t = await cdp('Target.createTarget', { url: 'about:blank' }); ({ sessionId } = await cdp('Target.attachToTarget', { ...t, flatten: true }));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: base + '/' }); await pause(2500);
  if (css) await js(`(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; document.head.append(s); })()`);
  const res = [];
  for (let i = 0; i < Number(runs); i++) {
    await js(`location.hash = '#/'`); await pause(600);
    res.push(await js(`new Promise((resolve) => { const t0 = performance.now(); location.hash = '#/threads/11111111-1111-4111-8111-111111111111';
      const tick = () => { const n = document.querySelectorAll('#view-thread:not([hidden]) #log article').length; if (n >= 600) requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - t0), 0)); else requestAnimationFrame(tick); }; tick(); })`));
  }
  // scroll jank: scroll the log top to bottom in 20 steps, time each frame
  const scroll = await js(`new Promise(async (resolve) => { const log = document.getElementById('log'); log.scrollTop = 0; const frames = []; for (let i = 0; i <= 20; i++) { const t0 = performance.now(); log.scrollTop = log.scrollHeight * i / 20; await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))); frames.push(performance.now() - t0); } resolve(frames); })`);
  res.sort((a, b) => a - b);
  console.log(JSON.stringify({ css: css ? 'injected' : 'none', openMs: res.map((v) => Math.round(v)), median: Math.round(res[Math.floor(res.length / 2)]), scrollFrameMaxMs: Math.round(Math.max(...scroll)), scrollFrameMedMs: Math.round(scroll.sort((a,b)=>a-b)[10]) }));
} finally { proc.kill(); await pause(300); fs.rmSync(profile, { recursive: true, force: true }); }
