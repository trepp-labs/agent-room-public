import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleepTimer } from 'node:timers/promises';
import { createPublicKey } from 'node:crypto';
import { readJson, writeAtomic } from '../durable.js';
import { defaultDataDir } from '../paths.js';
import { assertAdapter } from './adapter.js';
import { hubPollDelay } from './backoff.js';
import { abortableSleep, hubNudge } from './hub-push.js';
import { createGhClient } from './github.js';
import { threadWatcher } from './hub-thread.js';
import {
  loadRegistry,
  loadSigningKey,
  parseHubFence,
  rawPublicKey,
  registryFromRaw,
  signHubMsg,
  verifyHubMsg,
} from './hub-msg.js';
import { hasSecret, redactSecrets } from './redact.js';
import { closeInbox, openInbox } from '../inbox/inbox.js';

// The room signs only as its own seat. It never forges claude-hub or grok-bot.
const seatPosts = new Map();
// One gh client per process, so every transport shares one synced copy of the thread.
let sharedGh;
const defaultGh = () => (sharedGh ??= createGhClient());
// A live wait reuses a thread read this recent instead of asking GitHub again.
const READ_REUSE_MS = 900;
// Signature checks cost ~0.2 ms a comment; a 1 s watch would redo all of them every
// look. Results are kept per comment object (the thread watcher keeps unchanged
// comments as the same objects) and per key registry, and are re-checked if the body or
// times differ.
const verifyMemo = new WeakMap();
// However slow a read was, a watch never sleeps less than this between looks.
const MIN_SLEEP_MS = 250;
const FORBIDDEN_SEATS = new Set(['claude-hub', 'grok-bot']);
// Grok Bot teammates share the grok-bot seat but each has its own inbox queue.
export const GROK_AGENTS = Object.freeze(['grok', 'architect', 'scout', 'steward', 'eggbot']);
// Delivery-queue key for a Grok Bot teammate's turns; the room Inbox reads the same key.
export const grokQueueId = (agentId) => `grok-bot-${agentId}`;
// gh and lock failures can clear on retry. Any other send failure is configuration.
const TRANSIENT = new Set(['gh api request failed', 'hub-ask post failed', 'hub-ask read failed', 'hub-ask send could not lock']);
const DEFAULTS = {
  repo: 'trepp-labs/hub',
  issue: 565,
  seat: 'agent-room',
  to: 'claude-hub',
};

function stamp(date) {
  return date.toISOString().replace('Z', '+00:00');
}

function commentTimes(comment) {
  return {
    createdAt: comment.created_at || comment.createdAt || null,
    updatedAt: comment.updated_at || comment.updatedAt || null,
    lastEditedAt: comment.last_edited_at || comment.lastEditedAt || null,
  };
}

function readInt(file) {
  if (!fs.existsSync(file)) return 0;
  const value = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function withLock(lockFile, fn) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + 5_000;
  let fd;
  while (!fd) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw new Error('hub-ask send could not lock');
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > 30_000) fs.unlinkSync(lockFile);
      } catch {
        // Another sender removed it.
      }
      if (Date.now() > deadline) throw new Error('hub-ask send could not lock');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lockFile);
  }
}

export function createHubTransport(options = {}) {
  const repo = options.repo || DEFAULTS.repo;
  const issue = Number(options.issue || DEFAULTS.issue);
  const seat = options.seat || DEFAULTS.seat;
  const to = options.to || DEFAULTS.to;
  const keyPath = options.keyPath || null;
  const dataDir = options.dataDir || defaultDataDir();
  const github = options.github || defaultGh();
  const clock = options.clock || Date.now;
  const thread = threadWatcher(github, { repo, issue, clock });
  const readThread = (readOptions) => thread.read({ ...readOptions, clock });
  const sleep = options.sleep || abortableSleep;
  const nudge = options.nudge || hubNudge;
  const log = options.log || (() => {});
  const timeoutMs = options.replyTimeoutMs ?? 180_000;
  const buildBody = options.buildBody ?? (({ id, text }) => `room:${id}\n${text}`);
  const publicKeys = options.publicKeys
    ? registryFromRaw(options.publicKeys)
    : loadRegistry(options.keysPath);

  const dir = path.join(dataDir, 'transports');
  const ledgerFile = path.join(dir, to === 'grok-bot' ? 'hub-posted-grok-bot.json' : 'hub-posted.json');
  const seqFile = path.join(dir, `${seat}.seq`);
  const lockFile = path.resolve(dir, `${seat}.lock`);

  const loadLedger = () => {
    const ledger = readJson(ledgerFile, { messages: {} });
    if (!ledger.messages) ledger.messages = {};
    return ledger;
  };
  const saveLedger = (ledger) => writeAtomic(ledgerFile, JSON.stringify(ledger));

  const registryId = `${issue}|${Object.keys(publicKeys).sort()
    .map((name) => `${name}:${rawPublicKey(publicKeys[name]).toString('base64')}`).join(',')}`;

  function check(comment) {
    const body = comment.body || '';
    const times = commentTimes(comment);
    let memo = verifyMemo.get(comment);
    const hit = memo?.get(registryId);
    if (hit && hit.body === body && hit.createdAt === times.createdAt
      && hit.updatedAt === times.updatedAt && hit.lastEditedAt === times.lastEditedAt) return hit.result;
    const parsed = parseHubFence(body);
    const result = parsed.jsonText ? verifyHubMsg(parsed.jsonText, publicKeys, { issue, ...times }) : { ok: false };
    if (!memo) {
      memo = new Map();
      verifyMemo.set(comment, memo);
    }
    memo.set(registryId, { body, ...times, result });
    return result;
  }

  function verified(comments) {
    const accepted = [];
    const last = {};
    for (const comment of comments) {
      const times = commentTimes(comment);
      const result = check(comment);
      if (!result.ok) continue;
      const sender = result.message.from;
      if (result.message.seq <= (last[sender] || 0)) continue;
      last[sender] = result.message.seq;
      accepted.push({ ...result, url: comment.html_url || comment.url, posted: times.createdAt });
    }
    return accepted;
  }

  function reserveSeq(observed) {
    return withLock(lockFile, () => {
      const sidecar = keyPath ? `${keyPath}.seq` : null;
      const previous = Math.max(readInt(seqFile), sidecar ? readInt(sidecar) : 0, observed);
      const seq = previous + 1;
      const text = `${seq}\n`;
      writeAtomic(seqFile, text);
      if (sidecar) writeAtomic(sidecar, text);
      return seq;
    });
  }

  function assertSeat() {
    if (FORBIDDEN_SEATS.has(seat) || seat !== DEFAULTS.seat) throw new Error('refusing to sign as another agent seat');
    if (!Object.hasOwn(publicKeys, seat)) throw new Error('unknown seat: agent-room');
    if (!Object.hasOwn(publicKeys, to)) throw new Error(to === 'grok-bot' ? 'unknown seat: grok-bot' : 'unknown seat');
  }

  async function postSigned(message, beforePost) {
    const run = (seatPosts.get(lockFile) ?? Promise.resolve()).then(() => publishSigned(message, beforePost));
    const tail = run.catch(() => {});
    seatPosts.set(lockFile, tail);
    try {
      return await run;
    } finally {
      if (seatPosts.get(lockFile) === tail) seatPosts.delete(lockFile);
    }
  }

  async function publishSigned(message, beforePost) {
    assertSeat();
    const key = loadSigningKey(keyPath);
    const mine = rawPublicKey(createPublicKey(key));
    if (!mine.equals(rawPublicKey(publicKeys[seat]))) throw new Error('private key does not match seat');
    // The open check and the seq read are independent: run them side by side.
    const [{ issue: state }, comments] = await Promise.all([
      github.getIssue({ repo, issue }),
      readThread({ fresh: true }),
    ]).catch(() => {
      throw new Error('gh api request failed');
    });
    const labels = state?.labels || [];
    const open = state?.state === 'open' && labels.some((label) => (label.name || label) === 'hub-ask');
    if (!open) throw new Error('thread must be an open hub-ask issue');
    const observed = verified(comments)
      .filter((row) => row.message.from === seat)
      .reduce((max, row) => Math.max(max, row.message.seq), 0);
    const seq = reserveSeq(observed);
    const { fence } = signHubMsg({ ...message, seq, sent: stamp(new Date(clock())) }, key);
    beforePost?.(seq);
    let posted;
    try {
      posted = await github.postComment({ repo, issue, body: fence });
    } catch {
      log('hub-ask post failed');
      throw new Error('hub-ask post failed');
    }
    thread.add(posted);
    return { url: posted.html_url || posted.url, seq };
  }

  async function send(message) {
    if (!message?.id || typeof message.text !== 'string') throw new Error('text required');
    if (hasSecret(message.text)) throw new Error('refusing to post a possible secret');
    const ledger = loadLedger();
    if (ledger.messages[message.id]?.url) return { ...ledger.messages[message.id] };
    const posted = await postSigned({
      v: 1,
      from: seat,
      to,
      thread: issue,
      kind: 'ask',
      body: buildBody(message),
    });
    const record = { id: message.id, url: posted.url, seq: posted.seq };
    const latest = loadLedger();
    latest.messages[message.id] = record;
    saveLedger(latest);
    log('hub-ask ask posted');
    return { ...record };
  }

  function findReply(comments, messageId) {
    for (const row of verified(comments)) {
      const msg = row.message;
      if (row.class !== 'content' || msg.from !== to || msg.to !== seat) continue;
      if (msg.kind !== 'reply' && msg.kind !== 'note') continue;
      const lines = msg.body.split('\n');
      const marker = to === 'grok-bot'
        ? lines.findIndex((line) => /^room:[A-Za-z0-9_-]+$/.test(line))
        : lines.indexOf(`room:${messageId}`);
      if (lines[marker] !== `room:${messageId}`) continue;
      const text = to === 'grok-bot' || marker === 0 ? lines.slice(marker + 1).join('\n') : msg.body;
      return { text, seq: msg.seq };
    }
    return null;
  }

  async function waitForReply(message, streamOptions = {}) {
    const limit = streamOptions.timeoutMs ?? timeoutMs;
    const deadline = clock() + limit;
    await send(message);
    const askedAt = clock();
    let status = 0;
    let strikes = 0;
    let retryAfterMs = 0;
    let shared = streamOptions.comments;
    let first = true;
    let woken = false;
    for (;;) {
      if (streamOptions.signal?.aborted) return;
      const lookedAt = clock();
      // A push wake that lands during this read still counts: the sleep below is skipped.
      const seen = nudge.generation();
      let reply = null;
      try {
        // The first look is a real read; later looks share reads with other waits.
        // After a push wake, read anew (still within the budget) instead of reusing an older read.
        const comments = shared || await readThread(first ? { fresh: true } : woken ? { woken: true } : { maxAgeMs: READ_REUSE_MS });
        first = false;
        woken = false;
        shared = null;
        reply = findReply(comments, message.id);
        status = 0;
        strikes = 0;
      } catch (error) {
        status = error.status || 0;
        if (status !== 403 && status !== 429) {
          log('hub-ask read failed');
          throw new Error('hub-ask read failed');
        }
        strikes += 1;
        retryAfterMs = error.retryAfterMs || 0;
        log('hub-ask read backed off');
      }
      streamOptions.onStatus?.(status, { retryAfterMs, strikes });
      if (reply) return reply;
      const remaining = deadline - clock();
      if (!(remaining > 0)) return;
      // Pace from the start of the look, so a slow read does not stretch the cadence.
      const delay = hubPollDelay(clock() - askedAt, { status, strikes, retryAfterMs, cap: options.pollCapMs });
      const wait = Math.min(Math.max(MIN_SLEEP_MS, delay - (clock() - lookedAt)), remaining);
      // A wake never cuts short a rate-limit backoff.
      if (status === 403 || status === 429) await sleep(wait);
      else woken = (await nudge.sleep(wait, seen, sleep)) === 'nudged';
    }
  }

  async function* stream(message, streamOptions) {
    const reply = await waitForReply(message, streamOptions);
    if (reply) yield reply.text;
  }

  async function wake() {
    // Claude Hub wakes from its own Mac unread queue once the signed ask is on #565.
    log('hub wake is the signed ask');
    return { seat: to, issue };
  }

  async function ack(messageId) {
    const row = loadLedger().messages[messageId];
    if (!row?.url) throw new Error('message has not been delivered');
    if (row.acked) return row;

    const recordAck = (fields) => {
      const ledger = loadLedger();
      const saved = Object.assign(ledger.messages[messageId], fields);
      saveLedger(ledger);
      return saved;
    };
    if (row.ackSeq) {
      const comments = await readThread({ fresh: true }).catch(() => {
        throw new Error('gh api request failed');
      });
      const already = verified(comments).some(({ message }) => (
        message.kind === 'ack' && message.from === seat && message.to === to && message.seq === row.ackSeq
      ));
      if (already) return recordAck({ acked: true });
    }

    // Persist the sequence before posting so a retry can recognize an accepted ack after a crash.
    await postSigned({ v: 1, from: seat, to, thread: issue, kind: 'ack', body: '' },
      (ackSeq) => recordAck({ ackSeq }));
    log('hub-ask ack posted');
    return recordAck({ acked: true });
  }

  return assertAdapter({
    id: to === 'grok-bot' ? 'grok' : 'claude',
    seat,
    issue,
    send,
    stream,
    waitForReply,
    wake,
    ack,
    posted: (messageId) => Boolean(loadLedger().messages[messageId]?.url),
    // A paced read is the pending-reply watch; anything else asks GitHub now.
    // A woken read follows a push wake, so it skips the reuse window but not the budget.
    listComments: ({ paced = false, woken = false } = {}) =>
      readThread(woken ? { woken: true } : paced ? { maxAgeMs: READ_REUSE_MS } : { fresh: true }),
  });
}

function transportOptions(options, dataDir) {
  const env = options.env || process.env;
  const keyPath = options.keyPath || env.AGENT_ROOM_HUB_KEY || env.HUB_ASK_KEY || '';
  if (!keyPath) throw new Error('signing key is not configured');
  return {
    ...options,
    dataDir: dataDir || options.dataDir || defaultDataDir(),
    keyPath,
    keysPath: options.keysPath || env.HUB_ASK_KEYS,
    repo: options.repo || env.AGENT_ROOM_HUB_REPO || DEFAULTS.repo,
    issue: options.issue || env.AGENT_ROOM_HUB_ISSUE || DEFAULTS.issue,
    seat: options.seat || env.AGENT_ROOM_HUB_SEAT || DEFAULTS.seat,
    to: options.to || env.AGENT_ROOM_HUB_TO || DEFAULTS.to,
    replyTimeoutMs: options.replyTimeoutMs ?? (env.AGENT_ROOM_HUB_REPLY_TIMEOUT_MS ? Number(env.AGENT_ROOM_HUB_REPLY_TIMEOUT_MS) : undefined),
  };
}

export function createGrokAgent(options = {}) {
  const env = options.env || process.env;
  const live = Number(env.AGENT_ROOM_GROK_REPLY_TIMEOUT_MS || 180_000);
  const late = Number(env.AGENT_ROOM_GROK_LATE_REPLY_MS || 3_600_000);
  // DEFAULTS first so explicit options win; Claude's AGENT_ROOM_HUB_* env never reaches Grok.
  return createHubAgent({
    ...DEFAULTS,
    ...options,
    seat: DEFAULTS.seat,
    to: 'grok-bot',
    buildBody: ({ id, text, meta }) => `room:${id}\nfor:${meta?.targetAgent ?? 'grok'}\n${text}`,
    replyTimeoutMs: options.replyTimeoutMs ?? (Number.isFinite(live) && live >= 0 ? live : 180_000),
    lateReplyMs: Number.isFinite(late) && late >= 0 ? late : 3_600_000,
    pollCapMs: 5 * 60_000,
  });
}

export function createHubAgent(options = {}) {
  const build = (dataDir) => createHubTransport(transportOptions(options, dataDir));
  const waiting = new Map();
  const grok = options.to === 'grok-bot';
  const queueFor = (agentId) => (grok ? grokQueueId(agentId) : 'claude');
  const queueIds = grok ? GROK_AGENTS.map(queueFor) : ['claude'];
  const pendingCount = (inbox) => queueIds.reduce((sum, id) => sum + inbox.pending(id).length, 0);
  const clock = options.clock || Date.now;

  const polls = new WeakMap();
  const nudge = options.nudge || hubNudge;
  // The push generation as of each inbox's last comment read; a wake after it skips the sleep.
  const readAt = new WeakMap();
  const log = options.log ?? console.warn;
  const pollSleep = options.pollSleep ?? (process.env.NODE_TEST_CONTEXT || options.sleep || options.clock
    ? undefined
    : (ms, signal) => sleepTimer(ms, undefined, { signal, ref: false }));

  function cancelPoll(inbox) {
    polls.get(inbox)?.abort();
    polls.delete(inbox);
  }

  // When the newest ask in each data dir was posted, so the pending watch can pace itself
  // on the ask's age: fast while a reply is likely, slower as the ask gets old.
  const askedAt = new Map();

  function schedulePoll(dir, inbox, rate = { status: 0, strikes: 0, retryAfterMs: 0 }) {
    if (!pollSleep || inbox.closed || polls.has(inbox) || !pendingCount(inbox)) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([inbox.signal, controller.signal]);
    // A watch picked up after a restart has no ask time: start it now and let it stretch.
    if (!askedAt.has(dir)) askedAt.set(dir, clock());
    const paced = hubPollDelay(clock() - askedAt.get(dir), { ...rate, cap: options.pollCapMs });
    const delay = Math.max(MIN_SLEEP_MS, paced - (rate.spentMs || 0));
    polls.set(inbox, controller);
    void (async () => {
      let next = { status: 0, strikes: 0, retryAfterMs: 0 };
      try {
        const seen = readAt.get(inbox) ?? nudge.generation();
        // A wake never cuts short a rate-limit backoff.
        let woken = false;
        if (rate.status === 403 || rate.status === 429) await pollSleep(delay, signal);
        else woken = (await nudge.sleep(delay, seen, (ms, stop) => pollSleep(ms, AbortSignal.any([signal, stop])))) === 'nudged';
        const lookedAt = clock();
        next.spentMs = 0;
        if (!signal.aborted && pendingCount(inbox)) {
          await wake(dir, inbox, (value, info = {}) => {
            if (!value || next.status) return;
            next = { status: value, strikes: rate.strikes + 1, retryAfterMs: info.retryAfterMs || 0 };
          }, true, woken);
        }
        next.spentMs = clock() - lookedAt;
      } catch {
        if (!signal.aborted) log('hub-ask pending reply poll failed');
      } finally {
        if (!signal.aborted) {
          polls.delete(inbox);
          schedulePoll(dir, inbox, next);
        }
      }
    })();
  }

  async function flush(inbox, queueId, transport, onStatus, comments) {
    // The inbox keeps this handler for timer retries, so the shared snapshot is valid for this flush only.
    let shared = comments;
    try {
      await inbox.wake(queueId, async (item) => {
        const result = await deliver(transport, item, onStatus, shared);
        if (!result && pendingCount(inbox) === 1) cancelPoll(inbox);
        return result;
      });
    } finally {
      shared = undefined;
    }
  }

  const expired = (item) => grok && clock() >= item.meta.expiresAt;

  async function wake(dir, inbox, onStatus, paced = false, woken = false) {
    const ids = queueIds.filter((id) => inbox.pending(id).length);
    if (!ids.length) return;
    const transport = build(dir);
    // One comment read per poll, shared by every pending item. Expired items need no read.
    let comments;
    if (ids.some((id) => inbox.pending(id).some((item) => !expired(item)))) {
      readAt.set(inbox, nudge.generation());
      try {
        comments = await transport.listComments({ paced, woken });
      } catch (error) {
        if (error.status !== 403 && error.status !== 429) throw error;
        onStatus?.(error.status, { retryAfterMs: error.retryAfterMs || 0 });
        return;
      }
    }
    // Queues flush side by side so one teammate's live wait never holds another's ask.
    await Promise.all(ids.map((id) => flush(inbox, id, transport, onStatus, comments)));
    return transport.wake();
  }

  async function notify(item, kind, text) {
    const message = await options.deliverReply?.({ chatId: item.meta.chatId, askId: `room:${item.id}:${kind}`, text });
    if (!message) log('hub-ask notice was not delivered');
  }

  async function deliver(transport, item, onStatus, comments) {
    const live = waiting.get(item.id);
    const timeoutMs = live && !live.polled ? undefined : 0;
    if (live) live.polled = true;
    const name = item.meta.targetName ?? 'TOP DAWG';
    if (timeoutMs === 0 && expired(item)) {
      await notify(item, 'expired', `No reply from ${name} within the hour; ask again.`);
      return;
    }
    let reply;
    try {
      if (grok && !live && !transport.posted(item.id)) {
        await transport.send(item);
        await notify(item, 'posted', `Posted to TOP DAWG for ${name} on hub-ask #${transport.issue} after a retry. The reply will appear here. room:${item.id}`);
      }
      reply = await transport.waitForReply(item, {
        timeoutMs,
        onStatus,
        comments: timeoutMs === 0 ? comments : undefined,
        signal: timeoutMs === 0 ? undefined : live.signal,
      });
    } catch (error) {
      if (!grok || TRANSIENT.has(error.message)) throw error;
      // A configuration error will not clear on retry: finish the item so nothing posts later.
      if (live) live.error = error;
      else await notify(item, 'failed', `Could not post to TOP DAWG for ${name}: ${redactSecrets(error.message)}. Ask again once it is fixed.`);
      return;
    }
    if (!reply) return { handled: false };

    if (options.deliverReply) {
      const message = await options.deliverReply({
        chatId: item.meta.chatId,
        askId: `room:${item.id}`,
        ...reply,
      });
      if (!message) log('hub-ask reply chat no longer exists');
      live?.onHubReply?.(message);
    } else {
      log('hub-ask reply delivery callback is unavailable');
    }
    await transport.ack(item.id);
    if (live) live.answer = reply.text;
  }

  return assertAdapter({
    id: grok ? 'grok' : 'claude',
    name: grok ? 'TOP DAWG' : 'Claude Hub',
    ...(!grok && { model: 'Claude Opus' }),
    async send(message) {
      return build(message.dataDir).send(message);
    },
    stream(message, streamOptions) {
      return build(message.dataDir).stream(message, streamOptions);
    },
    async wake(hint = {}) {
      const dir = hint.dataDir || options.dataDir || defaultDataDir();
      const inbox = openInbox(dir);
      try {
        return await wake(dir, inbox);
      } finally {
        schedulePoll(dir, inbox);
      }
    },
    async ack(messageId) {
      return build().ack(messageId);
    },
    async reply({ chat, text, agent, dataDir, signal, messageId, onHubReply }) {
      const dir = dataDir || options.dataDir || defaultDataDir();
      const transport = build(dir);
      const inbox = openInbox(dir);
      const name = agent?.name ?? 'TOP DAWG';
      const message = inbox.enqueue({
        agentId: queueFor(agent?.id ?? 'grok'),
        id: messageId,
        autoWake: !grok,
        text,
        meta: {
          chatId: chat?.id,
          project: chat?.project?.name,
          ...(grok && {
            targetAgent: agent?.id ?? 'grok',
            targetName: name,
            expiresAt: clock() + options.replyTimeoutMs + options.lateReplyMs,
          }),
        },
      });
      // A retried room message keeps its inbox id; once answered, replay the stored reply.
      if (message.status === 'done') {
        let answer = '';
        for await (const chunk of transport.stream(message, { timeoutMs: 0, signal })) answer += chunk;
        if (answer) return answer;
      }
      if (message.status !== 'done') askedAt.set(dir, clock());
      const live = { signal, onHubReply };
      waiting.set(message.id, live);
      try {
        await flush(inbox, message.agentId, transport);
      } catch (error) {
        if (!grok || !TRANSIENT.has(error.message)) throw error;
        if (!transport.posted(message.id)) {
          return `Not posted to TOP DAWG for ${name} yet (${error.message}). The room will retry and report here. room:${message.id}`;
        }
      } finally {
        waiting.delete(message.id);
        schedulePoll(dir, inbox);
      }
      if (live.error) throw live.error;
      if (live.answer != null) return live.answer;
      if (grok) return `Posted to TOP DAWG for ${name} on hub-ask #${transport.issue}. No reply yet; it will appear here when it arrives. room:${message.id}`;
      return `Posted to hub-ask #${transport.issue} for Claude Hub. No reply yet. room:${message.id}`;
    },
  });
}

export function closeHubAgent(dataDir) {
  closeInbox(dataDir);
}
