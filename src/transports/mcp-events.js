import { defaultDataDir } from '../paths.js';
import { closeInbox, openInbox } from '../inbox/inbox.js';
import { assertAdapter } from './adapter.js';
import { notification, redactSecrets } from '../mcp/jsonrpc.js';

// ChatGPT Dot's MCP endpoint is not known here. Wake posts one MCP Events
// notification (SEP-3415 `notifications/events/event`) to a URL Warren sets.
// Nothing is polled. A failed wake is retried by the inbox, with backoff, and
// only while a message is still waiting.

const DEFAULT_EVENT = 'agent-room.wake';
const DEFAULT_PROTOCOL = '2026-07-28';

function endpoint(url) {
  if (!url) throw new Error('ChatGPT Dot MCP endpoint is not configured');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('ChatGPT Dot MCP endpoint is not configured');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('ChatGPT Dot MCP endpoint is not configured');
  }
  return parsed;
}

export function createMcpEventsAdapter(options = {}) {
  const eventName = options.eventName || DEFAULT_EVENT;
  const protocolVersion = options.protocolVersion || DEFAULT_PROTOCOL;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const log = options.log || (() => {});
  const sent = new Map();

  async function send(message) {
    if (!message?.id) throw new Error('invalid message id');
    sent.set(message.id, { ...message, text: redactSecrets(message.text || '') });
    return { transportId: message.id };
  }

  async function* stream() {
    // The Dot wake is one notification, not a token stream.
  }

  async function wake(hint) {
    const target = endpoint(options.url);
    const message = hint || [...sent.values()].at(-1) || null;
    const payload = notification('notifications/events/event', {
      eventId: message?.id || 'wake',
      name: eventName,
      timestamp: new Date().toISOString(),
      data: {
        agentId: 'gpt',
        messageId: message?.id || null,
        text: message ? redactSecrets(message.text || '') : '',
      },
      cursor: null,
    });
    let response;
    try {
      response = await fetchImpl(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': protocolVersion,
        },
        body: JSON.stringify(payload),
        redirect: 'error',
      });
    } catch {
      log('dot wake failed');
      throw new Error('ChatGPT Dot wake failed');
    }
    if (response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel().catch(() => {});
    }
    if (response.status !== 202) {
      log('dot wake rejected');
      throw new Error('ChatGPT Dot wake failed');
    }
    log('dot wake accepted');
    return { eventId: payload.params.eventId };
  }

  async function ack(messageId) {
    const message = sent.get(messageId);
    if (!message) throw new Error('message has not been delivered');
    message.acked = true;
    return { id: messageId, acked: true };
  }

  return assertAdapter({ id: 'gpt', send, stream, wake, ack });
}

export function createDotAgent(options = {}) {
  const env = options.env || process.env;
  const url = options.url ?? env.AGENT_ROOM_DOT_MCP_URL ?? '';
  const adapterOptions = {
    ...options,
    url,
    eventName: options.eventName || env.AGENT_ROOM_DOT_EVENT_NAME || DEFAULT_EVENT,
    protocolVersion: options.protocolVersion || env.AGENT_ROOM_DOT_PROTOCOL_VERSION || DEFAULT_PROTOCOL,
  };

  const adapter = createMcpEventsAdapter(adapterOptions);
  async function deliver(message) {
    if (message.meta.transport === 'codex-cli') return { handled: false };
    await adapter.send(message);
    await adapter.wake(message);
    await adapter.ack(message.id);
  }

  return assertAdapter({
    id: 'gpt',
    name: 'ChatGPT Dot',
    model: 'Codex · GPT-6.2',
    async send(message) {
      return adapter.send(message);
    },
    stream: adapter.stream,
    async wake(hint = {}) {
      if (!url) throw new Error('ChatGPT Dot MCP endpoint is not configured');
      const dir = hint.dataDir || defaultDataDir();
      const inbox = openInbox(dir);
      if (!inbox.pending('gpt').length && hint.id) return adapter.wake(hint);
      await inbox.wake('gpt', (item) => deliver(item));
      return { agentId: 'gpt' };
    },
    async ack(messageId) {
      return adapter.ack(messageId);
    },
    async reply({ chat, text, dataDir, messageId, deliverDotReply, onDotReply }) {
      const dir = dataDir || defaultDataDir();
      const inbox = openInbox(dir);
      if (!url && deliverDotReply) {
        const error = "ChatGPT Dot couldn't answer: AGENT_ROOM_DOT_MCP_URL is not configured";
        inbox.enqueue({
          id: messageId, agentId: 'gpt', text: 'MCP Events endpoint is not configured',
          meta: { chatId: chat.id },
        });
        let reply;
        await inbox.wake('gpt', (item) => {
          if (item.id !== messageId) return { handled: false };
          reply = deliverDotReply({ chatId: chat.id, askId: item.id, text: error });
        });
        onDotReply?.(reply);
        return error;
      }
      const message = inbox.enqueue({
        agentId: 'gpt',
        id: messageId,
        text,
        meta: { chatId: chat?.id, project: chat?.project?.name },
      });
      if (!url) throw new Error('AGENT_ROOM_DOT_MCP_URL is not configured');
      await inbox.wake('gpt', (item) => deliver(item));
      const project = chat?.project?.name || '';
      return `[ChatGPT Dot] woke on "${message.text}" in project "${project}".`;
    },
  });
}

export function closeDotAgent(dataDir) {
  closeInbox(dataDir);
}
