import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactSecrets } from '../transports/redact.js';
import { spawnAcpAgent } from './client.js';
import { agentEnv, loadCatalog } from './agents.js';
import { createWorkspace } from './workspace.js';

export const ACP_BANNER = 'Not an approval — this only answers the coding agent\'s tool request. '
  + 'TOP DAWG merges when CI is green on the exact head with an approving verdict and a checker pass; Warren is asked only for locked files, changed existing tests, or holds. Deploys and Deck approvals still need Warren on the Deck.';
export const PROTOCOL_VERSION = 1;

const START_TIMEOUT_MS = 60_000;
const MAX_EVENTS = 5_000; // shortcut: oldest events drop from the replay past this; persist them if long sessions need full history
const TERMINAL_TAIL = 64 * 1024; // the UI shows the tail; the agent still reads the full output via terminal/output
const TERMINAL_EVERY_MS = 100;

function httpError(statusCode, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

// Key shapes the shared pattern misses (sk-ant-…, sk-proj-…, github_pat_…).
// shortcut: lane-local so other lanes' redact.js stays as is; fold into redact.js when they can take it.
const MORE_SECRETS = /\bsk-[A-Za-z0-9_-]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g;
const MAX_DEPTH = 64; // agent JSON is untrusted; deeper nesting would blow the stack and take the room down
const MAX_ENDED = 20; // closed sessions kept for review before the oldest drop
const HELD_MAX = 16_000; // a held key-like run or unclosed private key block longer than this is released, not held forever
const KEYISH = /[A-Za-z0-9_-]/;
const HELD_TAIL = 200; // what stays held of a run past HELD_MAX

// The tool call a sub-agent's update belongs to (claude-agent-acp: _meta.claudeCode.parentToolUseId); '' for the root agent.
export function parentOf(obj) {
  return Object.values(obj?._meta ?? {}).find((v) => v?.parentToolUseId)?.parentToolUseId ?? '';
}
const HELD_IDLE_MS = 500;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_AT_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----$/;
const STREAMED = new Set(['agent_message_chunk', 'agent_thought_chunk']);

export function redact(text) {
  // The broader lane pattern runs first, so the shared one cannot leave a partial key behind.
  return redactSecrets(String(text).replace(MORE_SECRETS, '[redacted: possible secret]'));
}

function redactDeep(value, depth = 0) {
  if (typeof value === 'string') return redact(value);
  if (!value || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), redactDeep(v, depth + 1)])); // agent JSON keys are agent text too
}

function insideGitRepo(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return true;
    if (path.dirname(at) === at) return false;
  }
}

// A coding agent walks up from its cwd for repo files and rules, so its scratch dir must sit outside any repo.
export function sessionRoot(dataDir) {
  return insideGitRepo(dataDir) ? path.join(os.tmpdir(), 'agent-room-acp') : path.join(dataDir, 'acp');
}

// A pruned session's folder may hold the agent's work, so it moves next door instead of being deleted.
// shortcut: the archive is never trimmed; delete <root>-archive by hand when it gets big.
export function archiveScratch(cwd) {
  const archive = `${path.dirname(cwd)}-archive`;
  try {
    fs.mkdirSync(archive, { recursive: true });
    fs.renameSync(cwd, path.join(archive, path.basename(cwd)));
  } catch (err) {
    console.warn(`acp: could not archive ${cwd}: ${err.code ?? err.message}`);
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export function createAcpSessions({
  dataDir,
  catalog = () => loadCatalog(),
  publish = () => {},
  permissionTimeoutMs = 300_000,
  spawn = spawnAcpAgent,
  env = process.env,
}) {
  const sessions = new Map();

  function find(id) {
    const rec = sessions.get(id);
    if (!rec) throw httpError(404, 'no such ACP session');
    return rec;
  }

  // A key split across streamed chunks must be redacted whole, so the tail that could still be part of a key
  // (a key-like run, or a private key block not closed yet) waits for the next chunk of the same stream.
  function heldTail(text) {
    const pem = text.lastIndexOf('-----BEGIN');
    if (pem >= 0 && text.length - pem <= HELD_MAX && !PEM_END.test(text.slice(pem))) return pem;
    if (PEM_END_AT_END.test(text)) return text.length; // a block that just closed goes out whole
    // Hold the whole trailing run: a cut anywhere inside it could be a cut inside a key.
    let at = text.length;
    while (at > 0 && KEYISH.test(text[at - 1])) at--;
    // shortcut: past the cap the run is cut 200 chars from its end, so a key straddling that exact point can still
    // split; raise HELD_MAX if agents stream longer unbroken runs.
    return text.length - at <= HELD_MAX ? at : text.length - HELD_TAIL;
  }

  function streamChunk(rec, update) {
    const parent = parentOf(update);
    const key = `${update.sessionUpdate}|${parent}`;
    flushHeld(rec, parent, key); // a reply after a thought (or the reverse) closes the other stream's run first
    const text = (rec.held.get(key)?.text ?? '') + update.content.text;
    const at = heldTail(text);
    if (at < text.length) rec.held.set(key, { update, text: text.slice(at) });
    else rec.held.delete(key);
    if (at > 0) push(rec, 'update', { update: { ...update, content: { ...update.content, text: text.slice(0, at) } } });
    clearTimeout(rec.heldTimer);
    // Real keys arrive in pieces milliseconds apart; a pause this long shows the last word instead of hiding it.
    if (rec.held.size) rec.heldTimer = setTimeout(() => flushHeld(rec), HELD_IDLE_MS).unref();
  }

  // Releases held tails: all of them (turn end, exit, close, idle), or only one agent's streams (`parent`), never
  // another agent's: a sub-agent's run may still be mid-key while a sibling or the room does something else.
  function flushHeld(rec, parent = null, keep = null) {
    clearTimeout(rec.heldTimer);
    for (const [key, { update, text }] of rec.held) {
      if (key === keep || (parent !== null && !key.endsWith(`|${parent}`))) continue;
      rec.held.delete(key);
      push(rec, 'update', { update: { ...update, content: { ...update.content, text } } });
    }
  }

  function emit(rec, kind, payload) {
    flushHeld(rec); // a session state change or Warren's prompt ends every chunk run in front of it
    push(rec, kind, payload);
  }

  function push(rec, kind, payload) {
    const event = { type: 'acp', session: rec.id, seq: ++rec.seq, at: new Date().toISOString(), kind, ...redactDeep(payload) };
    if (kind === 'terminal') rec.events = rec.events.filter((e) => !(e.kind === 'terminal' && e.terminalId === event.terminalId));
    rec.events.push(event);
    if (rec.events.length > MAX_EVENTS) rec.events.splice(0, rec.events.length - MAX_EVENTS);
    publish(event);
  }

  function setState(rec, state, extra = {}) {
    rec.state = state;
    Object.assign(rec, redactDeep(extra)); // the snapshot serves these fields too, so they must be clean
    emit(rec, 'state', { state, ...extra });
  }

  function settleCard(rec, card, status, choice = null) {
    if (card.status !== 'open') return;
    clearTimeout(card.timer);
    card.status = status;
    card.choice = choice;
    card.resolve(choice ? { outcome: { outcome: 'selected', optionId: choice } } : { outcome: { outcome: 'cancelled' } });
    push(rec, 'permission', { card: publicCard(card) }); // room-side (answer, timeout, cancel): it ends no agent's chunk run
  }

  const publicCard = ({ id, toolCall, options, status, choice, deadline }) => (
    { id, toolCall, options, status, choice, deadline, banner: ACP_BANNER });

  function cancelCards(rec) {
    for (const card of rec.cards.values()) settleCard(rec, card, 'cancelled');
  }

  function requestPermission(rec, params) {
    const options = Array.isArray(params.options) ? params.options : [];
    return new Promise((resolve) => {
      const card = {
        id: String(rec.cards.size + 1),
        toolCall: params.toolCall ?? {},
        options: options.map(({ optionId, name, kind }) => ({ optionId: String(optionId), name: String(name ?? optionId), kind })),
        status: 'open',
        choice: null,
        deadline: new Date(Date.now() + permissionTimeoutMs).toISOString(),
        resolve,
      };
      // No answer in time means no: the safe default for a tool request.
      card.timer = setTimeout(() => {
        const reject = card.options.find((o) => o.kind === 'reject_once') ?? card.options.find((o) => o.kind === 'reject_always');
        settleCard(rec, card, 'timed-out', reject?.optionId ?? null);
      }, permissionTimeoutMs);
      rec.cards.set(card.id, card);
      // A request that crosses a cancel on the wire must not open a card that outlives the turn.
      if (rec.state !== 'working' || rec.cancelling) return settleCard(rec, card, 'cancelled');
      flushHeld(rec, parentOf(card.toolCall)); // only the asking agent's run ends here
      push(rec, 'permission', { card: publicCard(card) });
    });
  }

  function terminalFeed(rec) {
    const latest = new Map();
    let timer = null;
    const flush = () => {
      clearTimeout(timer); // an exit flushes at once; the pending throttle must not fire after it
      timer = null;
      for (const [terminalId, { output, truncated, exitStatus }] of latest) {
        // Redact the whole output before cutting the tail, or a key cut at the boundary would no longer match.
        const clean = redact(output);
        const tail = clean.length > TERMINAL_TAIL ? clean.slice(-TERMINAL_TAIL) : clean;
        // push, not emit: terminal output lands in its own block, so it must not flush a key held mid-stream.
        push(rec, 'terminal', { terminalId, output: tail, truncated: truncated || tail !== clean, exitStatus: exitStatus ?? null });
      }
      latest.clear();
    };
    return (terminalId, data) => {
      latest.set(terminalId, data);
      if (data.exitStatus) flush();
      else timer ??= setTimeout(flush, TERMINAL_EVERY_MS);
    };
  }

  function snapshot(rec) {
    const { id, agent, cwd, state, stopReason, createdAt, title, mode = null, warning = null, events } = rec;
    return { id, agent, cwd, state, stopReason, createdAt, title, mode, warning, events };
  }

  // `title` is for in-process callers (a chat seat): it names the session on the ACP page and survives the first prompt.
  async function start(agentId, { title } = {}) {
    const entry = catalog().find((agent) => agent.id === agentId);
    if (!entry) throw httpError(400, `unknown ACP agent: ${agentId}`);
    if (!entry.installed) throw httpError(409, `not installed: ${entry.command[0]}`, { install: entry.install });

    const id = randomUUID();
    const root = sessionRoot(dataDir);
    fs.mkdirSync(path.join(root, id), { recursive: true });
    const cwd = fs.realpathSync(path.join(root, id)); // macOS /var is a symlink; agents compare real paths
    const rec = {
      id, cwd, agent: { id: entry.id, name: entry.name }, state: 'starting', stopReason: null,
      createdAt: new Date().toISOString(), title: title ? redact(String(title)).slice(0, 120) : `${entry.name} · new session`,
      fixedTitle: Boolean(title), events: [], seq: 0, cards: new Map(), held: new Map(),
    };
    sessions.set(id, rec);
    const cleanEnv = agentEnv(env);
    rec.ws = createWorkspace(cwd, { env: cleanEnv, onTerminal: terminalFeed(rec) });
    const ws = rec.ws;
    rec.client = spawn({
      command: entry.command[0],
      args: entry.command.slice(1),
      cwd,
      env: cleanEnv,
      handlers: {
        'session/request_permission': (params) => requestPermission(rec, params),
        'fs/read_text_file': (params) => ws.readTextFile(params),
        'fs/write_text_file': (params) => ws.writeTextFile(params),
        'terminal/create': (params) => ws.createTerminal(params),
        'terminal/output': (params) => ws.terminalOutput(params),
        'terminal/wait_for_exit': (params) => ws.waitForTerminalExit(params),
        'terminal/kill': (params) => ws.killTerminal(params),
        'terminal/release': (params) => ws.releaseTerminal(params),
      },
      onNotification(method, params) {
        const u = params.update;
        if (method !== 'session/update' || !u) return;
        if (STREAMED.has(u.sessionUpdate) && typeof u.content?.text === 'string') streamChunk(rec, u);
        else {
          flushHeld(rec, parentOf(u)); // this agent's own next step ends its chunk run; a sibling's run stays held
          push(rec, 'update', { update: u });
        }
      },
      onExit({ code, signal, error }) {
        cancelCards(rec);
        ws.closeAll();
        rec.ended = true;
        if (rec.state !== 'closed' && rec.state !== 'error') setState(rec, 'error', { error: error ?? `agent exited (${signal ?? code})` });
        const ended = [...sessions.values()].filter((r) => r.ended);
        for (const old of ended.slice(0, -MAX_ENDED)) {
          sessions.delete(old.id);
          archiveScratch(old.cwd);
        }
      },
    });
    emit(rec, 'state', { state: 'starting', cwd, agent: rec.agent });

    let mode = null;
    try {
      const init = await withTimeout(rec.client.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: 'agent-room', title: 'Agent Room', version: '0.1.0' },
      }), START_TIMEOUT_MS, 'agent did not answer initialize');
      if (init?.protocolVersion !== PROTOCOL_VERSION) throw new Error(`agent speaks ACP v${init?.protocolVersion}, the room speaks v${PROTOCOL_VERSION}`);
      if (entry.auth) {
        await withTimeout(rec.client.request('authenticate', { methodId: entry.auth }), START_TIMEOUT_MS, 'agent did not authenticate');
      }
      const created = await withTimeout(rec.client.request('session/new', { cwd, mcpServers: [] }),
        START_TIMEOUT_MS, 'agent did not open a session');
      rec.acpSessionId = created.sessionId;
      // The room wants the agent to ask before it acts, whatever mode the user's own agent settings pick.
      const modes = created.modes;
      const offered = Boolean(entry.mode && modes?.availableModes?.some((m) => m.id === entry.mode));
      if (offered && modes.currentModeId !== entry.mode) {
        await withTimeout(rec.client.request('session/set_mode', { sessionId: rec.acpSessionId, modeId: entry.mode }),
          START_TIMEOUT_MS, 'agent did not set its mode');
      }
      mode = offered ? entry.mode : modes?.currentModeId ?? null; // agent text: reaches the record only via setState
    } catch (err) {
      if (rec.state === 'closed') throw httpError(409, 'session closed while starting');
      setState(rec, 'error', { error: err.message });
      await rec.client.close();
      throw httpError(502, `${entry.name} did not start: ${redact(err.message)}`);
    }
    // close() may land while the last start reply is in flight; a closed session must stay closed.
    if (rec.state === 'closed') throw httpError(409, 'session closed while starting');
    const unasked = entry.mode && mode !== entry.mode;
    setState(rec, 'ready', { mode, ...(unasked ? { warning: `${entry.name} has no "${entry.mode}" mode, so it may act without asking` } : {}) });
    return snapshot(rec);
  }

  // Checks run before the returned promise, so a route can refuse a bad prompt without awaiting the turn.
  function prompt(id, text) {
    const rec = find(id);
    if (typeof text !== 'string' || !text.trim()) throw httpError(400, 'text is required');
    if (rec.state !== 'ready' && rec.state !== 'idle' && rec.state !== 'cancelled') {
      throw httpError(409, `session is ${rec.state}`);
    }
    if (!rec.fixedTitle && rec.events.every((e) => e.kind !== 'user')) rec.title = `${rec.agent.name} · ${redact(text.trim()).slice(0, 60)}`; // redact first: a cut key no longer matches
    rec.cancelling = false;
    emit(rec, 'user', { text });
    setState(rec, 'working', { stopReason: null });
    return runTurn(rec, text);
  }

  async function runTurn(rec, text) {
    try {
      const { stopReason } = await rec.client.request('session/prompt', {
        sessionId: rec.acpSessionId, prompt: [{ type: 'text', text }],
      });
      if (rec.state === 'working') setState(rec, stopReason === 'cancelled' ? 'cancelled' : 'idle', { stopReason });
      return stopReason;
    } catch (err) {
      if (rec.state === 'working') setState(rec, 'error', { error: err.message });
      throw err;
    } finally {
      cancelCards(rec); // no card outlives its turn
    }
  }

  function cancel(id) {
    const rec = find(id);
    if (rec.state !== 'working') return snapshot(rec);
    rec.cancelling = true;
    rec.client.notify('session/cancel', { sessionId: rec.acpSessionId });
    cancelCards(rec); // the spec asks the client to answer open permission requests with `cancelled`
    rec.ws.closeAll();
    return snapshot(rec);
  }

  function answer(id, cardId, optionId) {
    const rec = find(id);
    const card = rec.cards.get(String(cardId));
    if (!card) throw httpError(404, 'no such permission request');
    if (card.status !== 'open') throw httpError(409, `already ${card.status}`);
    if (!card.options.some((o) => o.optionId === optionId)) throw httpError(400, 'unknown option');
    settleCard(rec, card, 'answered', optionId);
    return redactDeep(publicCard(card));
  }

  async function close(id) {
    const rec = find(id);
    if (rec.state === 'closed') return snapshot(rec);
    setState(rec, 'closed');
    cancelCards(rec);
    await Promise.all([rec.ws.closeAll(), rec.client.close()]);
    return snapshot(rec);
  }

  return {
    start,
    prompt,
    cancel,
    answer,
    close,
    async closeAll() {
      await Promise.all([...sessions.keys()].map(close));
    },
    get: (id) => snapshot(find(id)),
    // State only, without copying the event log: a chat seat checks this before every turn.
    state: (id) => sessions.get(id)?.state ?? null,
    setTitle(id, title) {
      const rec = find(id);
      rec.title = redact(String(title)).slice(0, 120);
      rec.fixedTitle = true;
    },
    list: () => [...sessions.values()].map((rec) => ({
      id: rec.id, agent: rec.agent, state: rec.state, createdAt: rec.createdAt, title: rec.title,
      openPermissions: [...rec.cards.values()].filter((card) => card.status === 'open').length,
    })),
  };
}
