#!/usr/bin/env node
// A scripted ACP v1 agent for chat-seat tests and scripts/bench-direct-seat.mjs: newline-delimited JSON-RPC 2.0
// on stdio, no network, no deps. (fake-acp-agent.js covers the ACP page; this one models a chat reply's timing.)
//   FAKE_ACP_STARTUP_MS  delay before the answer to initialize (an adapter's own boot)
//   FAKE_ACP_MODEL_MS    model time for one reply
//   FAKE_ACP_CHUNKS      the reply's words, spread evenly over the model time (1: the whole reply at the end)
// The prompt picks the turn: "ask" asks permission for an edit and says the outcome, "hang" waits for cancel,
// anything else is a chat reply naming the session's turn count and whether the prompt carried chat history.
import readline from 'node:readline';

const OPTIONS = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
];
const sessions = new Map();
const pending = new Map();
let nextId = 1;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  send({ id, method, params });
});
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const say = (sessionId, text, _meta) => send({ method: 'session/update', params: { sessionId, update: {
  sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...(_meta ? { _meta } : {}),
} } });

async function chatTurn(sessionId, s, text) {
  const modelMs = Number(process.env.FAKE_ACP_MODEL_MS ?? 0);
  const chunks = Math.max(1, Number(process.env.FAKE_ACP_CHUNKS ?? 1));
  s.turns += 1;
  const words = [`turn ${s.turns}`, `history:${text.includes('Earlier in this chat:') ? 'yes' : 'no'}`];
  while (words.length < chunks) words.push(`w${words.length}`);
  const parts = chunks === 1 ? [words.join(' ')] : words.slice(0, chunks);
  // A thought and a sub-agent's words: neither belongs in the chat reply.
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking ' } } } });
  say(sessionId, 'sub-agent aside ', { claudeCode: { parentToolUseId: 'task-1' } });
  for (let i = 0; i < parts.length; i++) {
    await sleep(modelMs / parts.length);
    if (s.cancelled) return;
    say(sessionId, `${parts[i]}${i === parts.length - 1 ? '.' : ' '}`);
  }
}

async function handle({ method, params = {} }) {
  if (method === 'initialize') {
    await sleep(Number(process.env.FAKE_ACP_STARTUP_MS ?? 0));
    return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  }
  if (method === 'session/new') {
    const sessionId = `seat-${sessions.size + 1}`;
    sessions.set(sessionId, { turns: 0, cancelled: false, onCancel: null });
    return { sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Ask' }] } };
  }
  if (method === 'session/prompt') {
    const s = sessions.get(params.sessionId);
    s.cancelled = false;
    const text = (params.prompt ?? []).map((block) => block.text ?? '').join('');
    const last = text.slice(text.lastIndexOf('Warren:'));
    if (last.includes('hang')) {
      say(params.sessionId, 'waiting ');
      await new Promise((resolve) => { s.onCancel = resolve; });
    } else if (last.includes('ask')) {
      const toolCall = { toolCallId: 'edit-1', title: 'Edit notes.txt', kind: 'edit', status: 'pending' };
      const { outcome } = await request('session/request_permission', { sessionId: params.sessionId, toolCall, options: OPTIONS });
      say(params.sessionId, `outcome:${outcome.outcome}${outcome.optionId ? `:${outcome.optionId}` : ''}`);
    } else await chatTurn(params.sessionId, s, text);
    return { stopReason: s.cancelled ? 'cancelled' : 'end_turn' };
  }
  throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method && message.id !== undefined) {
    handle(message).then((result) => send({ id: message.id, result }),
      (err) => send({ id: message.id, error: { code: err.code ?? -32603, message: err.message } }));
  } else if (message.method === 'session/cancel') {
    const s = sessions.get(message.params?.sessionId);
    if (s) { s.cancelled = true; s.onCancel?.(); }
  } else if (pending.has(message.id)) {
    pending.get(message.id)(message.result);
    pending.delete(message.id);
  }
}).on('close', () => process.exit(0));
