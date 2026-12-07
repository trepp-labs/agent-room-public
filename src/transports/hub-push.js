// Push for hub-ask #565. A wake is a hint and nothing more: it carries no reply text, and
// every reader it wakes still lists the comments itself and verifies each signature.
// Polling stays the fallback. A lost, forged or flooded wake costs at most a throttled read.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';

export const WAKE_PATH = '/api/hub/wake';
export const WAKE_TOKEN_FILE = 'hub-wake.token';
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// A nudge bumps a generation counter and cuts short every reply sleep in this process.
// A reader notes the generation before it reads, so a wake that lands mid-read is not lost.
export function createNudge() {
  let generation = 0;
  const sleepers = new Set();
  return {
    generation: () => generation,
    nudge() {
      generation += 1;
      const woken = sleepers.size;
      for (const wakeUp of [...sleepers]) wakeUp();
      return woken;
    },
    get sleeping() { return sleepers.size; },
    // Resolves 'slept', 'nudged' or 'aborted'. sleepFn(ms, signal) must stop its timer on abort.
    sleep(ms, seen, sleepFn) {
      if (generation !== seen) return Promise.resolve('nudged');
      const stop = new AbortController();
      return new Promise((resolve) => {
        let done = false;
        const finish = (why) => {
          if (done) return;
          done = true;
          sleepers.delete(onNudge);
          if (why === 'nudged') stop.abort();
          resolve(why);
        };
        const onNudge = () => finish('nudged');
        sleepers.add(onNudge);
        Promise.resolve()
          .then(() => sleepFn(ms, stop.signal))
          .then(() => finish('slept'), () => finish('aborted'));
      });
    },
  };
}

// One per process: every hub transport and agent in the room listens to the same wake.
export const hubNudge = createNudge();

export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export function wakeTokenPath(dataDir) {
  return path.join(dataDir, 'transports', WAKE_TOKEN_FILE);
}

// The route is off until Warren makes a token. The environment wins over the file.
export function readWakeToken({ env = process.env, dataDir } = {}) {
  const fromEnv = env.AGENT_ROOM_HUB_WAKE_TOKEN;
  if (fromEnv) return TOKEN.test(fromEnv) ? fromEnv : null;
  if (!dataDir) return null;
  try {
    const file = wakeTokenPath(dataDir);
    const stat = fs.statSync(file);
    // A token anyone on the machine can read is no token.
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return null;
    const value = fs.readFileSync(file, 'utf8').trim();
    return TOKEN.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function initWakeToken(dataDir) {
  const file = wakeTokenPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, `${randomBytes(32).toString('base64url')}\n`, { flag: 'wx', mode: 0o600 });
    return { file, created: true };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { file, created: false };
  }
}

function sameToken(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Throttles wakes: the first in a quiet spell fires at once, a burst folds into one trailing
// wake per gap, and an hourly budget caps the extra GitHub reads a stolen token could cause.
export function createWakeGate({ nudge = hubNudge, minGapMs = 2_000, perHour = 240, clock = Date.now } = {}) {
  let last = -Infinity;
  let trailing = null;
  const spent = [];
  const budgetLeft = () => {
    const now = clock();
    while (spent.length && now - spent[0] >= 3_600_000) spent.shift();
    return spent.length < perHour;
  };
  const fire = () => {
    if (!budgetLeft()) return 0;
    last = clock();
    spent.push(last);
    return nudge.nudge();
  };
  return {
    request() {
      if (!budgetLeft()) return { status: 'over-budget' };
      const wait = last + minGapMs - clock();
      if (wait <= 0) return { status: 'woke', woken: fire() };
      if (!trailing) {
        trailing = setTimeout(() => { trailing = null; fire(); }, wait);
        if (typeof trailing.unref === 'function') trailing.unref();
      }
      return { status: 'coalesced' };
    },
    close() {
      if (trailing) clearTimeout(trailing);
      trailing = null;
    },
  };
}

// POST /api/hub/wake with `Authorization: Bearer <token>`. The body is never read.
export function createHubWakeRoute({ dataDir, env = process.env, gate = createWakeGate() } = {}) {
  return {
    gate,
    handle(req, res, send) {
      req.resume();
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      if (!LOOPBACK_PEERS.has(req.socket?.remoteAddress)) return send(res, 403, { error: 'loopback required' });
      const token = readWakeToken({ env, dataDir });
      if (!token) return send(res, 404, { error: 'hub push is not configured' });
      const given = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!given || !sameToken(given, token)) return send(res, 401, { error: 'bad wake token' });
      const result = gate.request();
      return send(res, result.status === 'over-budget' ? 429 : 202, result);
    },
  };
}

// For the event service: true only for a comment created or edited on the hub-ask thread.
// The caller must have verified the GitHub signature first. Nothing here is trusted beyond
// "something may have changed"; the room re-reads and verifies.
export function isHubWakeEvent(event, payload, { repo = 'trepp-labs/hub', issue = 565 } = {}) {
  return event === 'issue_comment'
    && ['created', 'edited'].includes(payload?.action)
    && payload?.repository?.full_name?.toLowerCase() === repo
    && payload?.issue?.number === issue
    && !payload?.issue?.pull_request;
}

// Sends one wake to a room on this machine. Refuses any non-loopback URL so the token stays local.
export async function sendHubWake({ url = `http://127.0.0.1:4310${WAKE_PATH}`, token, timeoutMs = 2_000, fetchImpl = fetch } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname)) {
    throw new Error('hub wake URL must be loopback http');
  }
  if (!token || !TOKEN.test(token)) throw new Error('hub wake token is not configured');
  const res = await fetchImpl(target, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
