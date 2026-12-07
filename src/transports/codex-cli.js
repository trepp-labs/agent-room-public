import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openInbox } from '../inbox/inbox.js';
import { createCodexEventReader } from './codex-events.js';
import { createDotPool, dotConcurrency } from './dot-pool.js';
import { createRedactingStream, redactSecrets } from './redact.js';
import { decisionsBlock } from '../debate/decisions.js';

const PROMPT_LIMIT = 12 * 1024;
const REPLY_LIMIT = 16 * 1024;
const TRUNCATED = '\n[truncated]';
const PREAMBLE = "You are ChatGPT Dot in Warren's Agent Room. Reply in plain text. You cannot run tools that change anything.";
const PREAMBLE_BYTES = Buffer.byteLength(PREAMBLE);
// After codex reports the turn complete, the reply is delivered at once; the process gets this long to exit.
const EXIT_GRACE_MS = 5000;
const STDERR_LIMIT = 8 * 1024;
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high']);

class CodexRunError extends Error {}
class CodexStartError extends CodexRunError {}

function cap(text, bytes, truncated = false) {
  const buffer = Buffer.from(text);
  if (!truncated && buffer.length <= bytes) return text;
  return buffer.subarray(0, bytes - Buffer.byteLength(TRUNCATED) - 3)
    .toString().replace(/\uFFFD$/, '') + TRUNCATED;
}

// A history line depends only on its message, so it is built once per message text, not once per turn.
const historyLines = new WeakMap();

function historyLine(message) {
  const known = historyLines.get(message);
  if (known?.text === message.text && known.agent === message.agent && known.role === message.role) return known.line;
  const speaker = message.role === 'user' ? 'Warren: ' : !message.agent || message.agent === 'gpt' ? 'ChatGPT Dot: ' : `${message.agent}: `;
  const line = '\n' + speaker + cap(redactSecrets(message.text), 1024);
  historyLines.set(message, { text: message.text, agent: message.agent, role: message.role, line, bytes: Buffer.byteLength(line) });
  return line;
}

// Standing decisions (debate verdicts Warren confirmed, and stopped papers) ride after the preamble.
export function promptFor(chat, id, text, standing = '') {
  // The ask is almost always the newest message, so search from the end.
  const index = chat.messages.findLastIndex((message) => message.id === id);
  const current = '\n\nNew message from Warren:\n' + cap(redactSecrets(text), 8 * 1024);
  const decisions = standing ? `\n\n${standing}\n` : '';
  let budget = PROMPT_LIMIT - PREAMBLE_BYTES - Buffer.byteLength(decisions + current);
  const lines = [];
  for (let at = index - 1; index > 0 && at >= Math.max(0, index - 12); at -= 1) {
    const line = historyLine(chat.messages[at]);
    const bytes = historyLines.get(chat.messages[at]).bytes;
    if (bytes > budget) break;
    budget -= bytes;
    lines.push(line);
  }
  return PREAMBLE + decisions + lines.reverse().join('') + current;
}

function run(bin, args, { cwd, env, timeout, signal }, prompt, { onStdout } = {}) {
  let stop = () => {};
  const done = new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd, env, detached: true, stdio: ['pipe', onStdout ? 'pipe' : 'ignore', 'pipe'],
    });
    let stopping;
    let spawnError;
    let closed = false;
    let escalated = false;
    let killTimer;
    // Stderr stays private: it is kept only to recognise a codex that has no --json, never shown.
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', (data) => {
      if (stderr.length < STDERR_LIMIT) stderr += data.slice(0, STDERR_LIMIT - stderr.length);
    });
    child.stdout?.setEncoding('utf8').on('data', onStdout);
    const killGroup = (signalName) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signalName); } catch {
        // The OS may deny the signal or the process may already have exited.
      }
    };
    stop = (reason) => {
      if (stopping || closed) return;
      stopping = reason;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => {
        killGroup('SIGKILL');
        escalated = true;
        if (closed) finish();
      }, 500);
    };
    const abort = () => stop('the room stopped');
    const timer = setTimeout(() => stop(`codex timed out after ${timeout / 1000} s`), timeout);
    function finish(code) {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', abort);
      if (stopping) reject(new CodexRunError(stopping));
      else if (spawnError) reject(new CodexStartError(spawnError.code === 'ENOENT' ? 'codex executable was not found' : 'codex could not start'));
      else if (code !== 0) {
        reject(Object.assign(new CodexRunError(code === null ? 'codex was terminated' : `codex exited with status ${code}`), { status: code, stderr }));
      } else resolve();
    }
    child.on('error', (error) => { spawnError = error; });
    // A leftover grandchild can hold the stdout or stderr pipe open after codex exits.
    child.once('exit', () => {
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 1000).unref();
    });
    child.once('close', (code) => {
      closed = true;
      if (!stopping || escalated) finish(code);
    });
    child.stdin.on('error', () => {});
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdin.end(prompt);
  });
  return { done, stop: (reason) => stop(reason) };
}

function finalText(raw, truncated = false) {
  const text = redactSecrets(raw).trim();
  return text ? cap(text, REPLY_LIMIT, truncated) : undefined;
}

// Redacted, capped visible text for the live stream. The saved reply replaces it when the turn ends.
function liveText(onDelta) {
  const redacting = createRedactingStream();
  let sent = 0;
  let started = false;
  const emit = (chunk) => {
    if (!chunk || sent >= REPLY_LIMIT) return;
    let text = started ? chunk : chunk.trimStart();
    if (!text) return;
    started = true;
    if (Buffer.byteLength(text) > REPLY_LIMIT - sent) {
      text = Buffer.from(text).subarray(0, REPLY_LIMIT - sent).toString().replace(/\uFFFD$/, '');
    }
    sent += Buffer.byteLength(text);
    if (text) onDelta(text);
  };
  return { push: (text) => emit(redacting.push(text)), end: () => emit(redacting.end()) };
}

export function createCodexCliAgent({ dataDir, env = process.env, getTurn, deliverReply }) {
  const bin = env.AGENT_ROOM_DOT_CODEX_BIN || 'codex';
  const configuredTimeout = Number(env.AGENT_ROOM_DOT_CODEX_TIMEOUT_MS);
  const timeout = Number.isInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 2 ** 31 - 1
    ? configuredTimeout : 180_000;
  const childEnv = Object.fromEntries(['HOME', 'PATH', 'CODEX_HOME', 'TMPDIR', 'LANG']
    .filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));

  const model = env.AGENT_ROOM_DOT_CODEX_MODEL;
  const effort = EFFORTS.has(env.AGENT_ROOM_DOT_CODEX_EFFORT) ? env.AGENT_ROOM_DOT_CODEX_EFFORT : undefined;
  // --json lets the room show agent messages as codex prints them and deliver on turn.completed.
  // AGENT_ROOM_DOT_CODEX_JSON=0, or a codex that rejects the flag, falls back to the -o file alone.
  let json = env.AGENT_ROOM_DOT_CODEX_JSON !== '0';

  function argsFor(dir, output, withJson) {
    const args = ['--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--ignore-rules',
      '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
      '--color', 'never', '-C', dir, '-o', output];
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    if (withJson) args.push('--json');
    return [...args, '-'];
  }

  // One codex process. Resolves when it has exited, with the answer its events gave, if any.
  // onEarly gets the answer as soon as codex reports the turn complete, before the process exits.
  function attempt(dir, output, withJson, prompt, signal, onDelta, onEarly) {
    const live = liveText(onDelta);
    let early;
    let grace;
    let handle;
    const reader = !withJson ? undefined : createCodexEventReader({
      onText: live.push,
      onTurnDone(final) {
        live.end();
        early = typeof final === 'string' ? finalText(final) : undefined;
        if (!early) return;
        onEarly(early);
        grace = setTimeout(() => handle.stop('codex did not exit after its turn'), EXIT_GRACE_MS);
      },
    });
    handle = run(bin, argsFor(dir, output, withJson), { cwd: dir, env: childEnv, timeout, signal }, prompt,
      reader ? { onStdout: (data) => reader.write(data) } : {});
    return handle.done.then(() => {
      reader?.end();
      return early ?? reader?.final;
    }, (error) => {
      // The reply already went out: a slow or failed shutdown does not take it back.
      if (early) return early;
      throw error;
    }).finally(() => clearTimeout(grace));
  }

  async function answer(prompt, signal, askId, { onDelta = () => {}, onEarly = () => {} } = {}) {
    let dir;
    try {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-room-dot-'));
      const output = path.join(dir, 'answer.txt');
      let events;
      let early;
      const first = (text) => {
        early = text;
        onEarly(text);
      };
      for (;;) {
        const withJson = json;
        try {
          events = await attempt(dir, output, withJson, prompt, signal, onDelta, first);
          break;
        } catch (error) {
          // An older codex without --json exits 2 with a usage error that names the flag. Retry without it.
          if (!withJson || !(error instanceof CodexRunError) || error.status !== 2 || !/--json/.test(error.stderr ?? '')) throw error;
          json = false;
        }
      }
      if (early) return early;
      const file = await fs.open(output, 'r').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (file) {
        try {
          const buffer = Buffer.alloc(REPLY_LIMIT + 1);
          const { bytesRead } = await file.read(buffer, 0, buffer.length);
          const text = finalText(buffer.subarray(0, bytesRead).toString(), bytesRead > REPLY_LIMIT);
          if (text) return text;
        } finally {
          await file.close();
        }
      }
      if (typeof events === 'string' && finalText(events)) return finalText(events);
      return "ChatGPT Dot couldn't answer: codex returned an empty reply";
    } catch (error) {
      if (error instanceof CodexStartError && !waiters.has(askId)) throw error;
      if (error instanceof CodexRunError) return `ChatGPT Dot couldn't answer: ${error.message}`;
      return "ChatGPT Dot couldn't answer: codex scratch or output could not be accessed";
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
  }

  const pool = createDotPool(dotConcurrency(env));
  const inflight = new Map();
  const waiters = new Map();
  const listeners = new Map(); // askId -> live chunk listener of a streaming send
  let failure;

  // The inbox handler only starts a turn and leaves the item pending; the turn acks it after delivery.
  // So the queue stays durable and restart recovery works, while turns in different chats overlap.
  const wake = (lookup, deliver) => {
    const inbox = openInbox(dataDir);
    const handler = (item) => {
      if (inbox.signal.aborted) return { handled: false };
      if (failure) {
        // Throw before starting anything: the inbox schedules one backoff retry for all failed turns.
        const error = failure;
        failure = undefined;
        throw error;
      }
      if (inflight.has(item.id)) return { handled: false };
      let ran = false;
      const turn = pool.lane(item.meta.chatId, async () => {
        ran = true;
        if (inbox.signal.aborted) return;
        const { chat, reply } = lookup(item.meta.chatId, item.id);
        if (chat) {
          let text;
          try {
            // The answer resolves as soon as codex reports the turn complete; the slot is held until it exits.
            text = reply?.text ?? await new Promise((resolve, reject) => {
              pool.slot(() => (inbox.signal.aborted ? undefined : answer(promptFor(chat, item.id, item.text, decisionsBlock({ dataDir })), inbox.signal, item.id, {
                onDelta: (chunk) => listeners.get(item.id)?.(chunk),
                onEarly: resolve,
              }))).then(resolve, reject);
            });
          } catch (error) {
            // Keep the lane resolved so a later live send in this chat can still run.
            if (!(error instanceof CodexStartError) || waiters.has(item.id)) throw error;
            if (inbox.signal.aborted || failure) return;
            failure = error;
            inbox.wake('gpt', handler).catch(() => {});
            return;
          }
          if (inbox.signal.aborted) return;
          deliver({ chatId: chat.id, askId: item.id, text });
        }
        inbox.ack('gpt', item.id);
        // An empty flush resets the inbox backoff counter, which acks alone never do.
        if (!inbox.pending('gpt').length) inbox.wake('gpt', handler).catch(() => {});
      });
      inflight.set(item.id, turn);
      turn.then(() => {
        inflight.delete(item.id);
        waiters.get(item.id)?.();
      }, (error) => {
        inflight.delete(item.id);
        // A turn rejected only because an earlier turn in its chat failed just waits, pending, for that retry.
        if (!ran) return;
        waiters.get(item.id)?.(error);
        if (inbox.signal.aborted || failure) return;
        failure = error ?? new Error('Dot turn failed');
        inbox.wake('gpt', handler).catch(() => {});
      });
      return { handled: false };
    };
    return inbox.wake('gpt', handler);
  };

  // One send: queue the ask, yield live text while its turn runs (when live), and return the saved reply.
  async function* send({
    chat, text, messageId, onDotReply,
    getDotTurn = getTurn, deliverDotReply = deliverReply,
  }, live) {
    const inbox = openInbox(dataDir);
    const askId = messageId;
    const queued = inbox.enqueue({
      agentId: 'gpt', id: askId, text: cap(redactSecrets(text), 7900),
      meta: { chatId: chat.id, transport: 'codex-cli' },
    });
    const chunks = [];
    let wakeUp;
    let finished = queued.status === 'done';
    let failed;
    const listen = (chunk) => {
      chunks.push(chunk);
      wakeUp?.();
    };
    // Wait on this ask's own turn, not the flush, so another chat's failure never fails this reply.
    if (!finished) {
      const onAbort = () => done();
      const done = (error) => {
        waiters.delete(askId);
        inbox.signal.removeEventListener('abort', onAbort);
        finished = true;
        failed = error;
        wakeUp?.();
      };
      waiters.set(askId, done);
      inbox.signal.addEventListener('abort', onAbort, { once: true });
      if (live) listeners.set(askId, listen);
    }
    try {
      wake(getDotTurn, deliverDotReply).catch(() => {});
      for (;;) {
        while (chunks.length) yield chunks.shift();
        if (finished) break;
        await new Promise((resolve) => { wakeUp = resolve; });
        wakeUp = undefined;
      }
    } finally {
      if (listeners.get(askId) === listen) listeners.delete(askId);
    }
    if (failed) throw failed;
    const reply = getDotTurn(chat.id, askId).reply;
    if (!reply) throw new Error('Dot reply could not be saved');
    onDotReply?.(reply);
    return reply;
  }

  return {
    recover: () => wake(getTurn, deliverReply),
    async reply(ctx) {
      const turn = send(ctx, false);
      for (;;) {
        const step = await turn.next();
        if (step.done) return step.value.text;
      }
    },
    // The streaming send: live text first, then whatever the saved reply adds. The room's stream
    // swaps the live draft for the saved reply, so a redaction or cap that differs is never kept.
    async* replyStream(ctx) {
      let shown = '';
      const turn = send(ctx, true);
      let step;
      try {
        while (!(step = await turn.next()).done) {
          shown += step.value;
          yield step.value;
        }
      } finally {
        // A reader that leaves early still unhooks the live listener; the turn itself goes on.
        if (!step?.done) await turn.return();
      }
      const { text } = step.value;
      if (!shown) yield text;
      else if (text.length > shown.length && text.startsWith(shown)) yield text.slice(shown.length);
    },
  };
}
