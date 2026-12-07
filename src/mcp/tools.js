import { randomUUID } from 'node:crypto';
import { findMentions } from '../agents/mentions.js';
import { tellFor } from '../thread/shared.js';
import { BANNER, DECK_URL, waitForAnswer } from '../coordinator/decision-cards.js';
import { SlateError } from '../slate/store.js';
import { redactSecrets } from './jsonrpc.js';
import { loadExtraTools } from './extra-tools.js';

// The room tools. Each reuses the room's own modules in-process:
// chats store + Lane A bus for messages, the UI inbox for inbox/ack, the coordinator for cards.
// Nothing here calls the room's HTTP API, the Board, or the Deck.

const VIA = 'mcp';
const WARREN = 'warren';
const TEXT_MAX = 8000;

const CARD_SHAPE = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    kind: { type: 'string' },
    prompt: { type: 'string' },
    options: { type: 'array', items: { type: 'string' } },
    addressedTo: { type: 'string' },
    from: { type: ['string', 'null'] },
    status: { type: 'string', enum: ['open', 'answered'] },
    answer: { type: ['string', 'null'] },
    gateFlags: { type: 'array', items: { type: 'string' } },
  },
  required: ['id', 'kind', 'prompt', 'options', 'status'],
};

export const TOOLS = [
  {
    name: 'post',
    title: 'Post to a room chat',
    description: 'Post a message into a room chat as you. A solo chat lands in that chat\'s inbox and, when you @mention someone, in their mention queue. '
      + 'A shared thread records the post and does not wake anyone. Pass `to` to route a solo chat to one agent, or "warren". '
      + 'A room message is never an approval.',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Chat id, e.g. the chatId of an inbox item.' },
        text: { type: 'string', minLength: 1, maxLength: TEXT_MAX },
        to: { type: 'string', description: 'Optional agent id (or "warren") this message is for.' },
      },
      required: ['chatId', 'text'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string' },
        messageId: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'array', items: { type: 'string' } },
        via: { type: 'string' },
      },
      required: ['chatId', 'messageId', 'from', 'to', 'via'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'inbox',
    title: 'My inbox',
    description: 'List your pending room inbox items (newest first): chatId, from, text, reason, key. '
      + 'Reply with `post` using the item\'s chatId, then `ack` it.',
    inputSchema: {
      type: 'object',
      properties: { all: { type: 'boolean', description: 'Include acked items too.' } },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string' },
        unread: { type: 'integer' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              chatId: { type: ['string', 'null'] },
              from: { type: 'string' },
              text: { type: 'string' },
              reason: { type: 'string' },
              key: { type: ['string', 'null'] },
              at: { type: 'string' },
              acked: { type: 'boolean' },
            },
            required: ['id', 'chatId', 'from', 'text', 'reason', 'acked'],
          },
        },
      },
      required: ['agent', 'unread', 'items'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'ack',
    title: 'Ack an inbox item',
    description: 'Mark one of your inbox items as handled. Acking twice is safe: it never makes a second ack.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Inbox item id from `inbox`.' } },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        chatId: { type: ['string', 'null'] },
        acked: { type: 'boolean' },
        alreadyAcked: { type: 'boolean' },
        by: { type: 'string' },
      },
      required: ['id', 'acked', 'alreadyAcked', 'by'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'card_create',
    title: 'Ask Warren with a decision card',
    description: 'Post a decision card for Warren (card-create). kind "yesno" (no options) or "choice" (2-8 options). '
      + 'A card records a pick; it is never an approval. Gate kinds (approval, merge, spend, ...) are refused. '
      + 'Then call card_wait with the card id.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['choice', 'yesno'] },
        prompt: { type: 'string', minLength: 1, maxLength: 2000 },
        options: { type: 'array', items: { type: 'string' }, description: 'Only for kind "choice".' },
      },
      required: ['kind', 'prompt'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { card: CARD_SHAPE, banner: { type: 'string' }, deckUrl: { type: 'string' }, waitingOn: { type: 'string' } },
      required: ['card', 'banner', 'waitingOn'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'card_wait',
    title: 'Wait for a card answer',
    description: 'Long-poll a decision card (card-wait) until Warren answers or timeoutMs (default 30000, max 120000) runs out.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card id from card_create.' },
        timeoutMs: { type: 'integer', minimum: 0, maximum: 120000 },
      },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { card: CARD_SHAPE, answered: { type: 'boolean' }, timedOut: { type: 'boolean' }, banner: { type: 'string' } },
      required: ['card', 'answered', 'timedOut', 'banner'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'slate_read',
    title: 'Read the slate',
    description: 'Read the room\'s slate: repository standing context and the newest 50 seat claims. '
      + 'Open /slate for local corrections and complete history. '
      + 'The slate does not wake anyone and does not approve anything.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        standing: { type: 'array' },
        claims: { type: 'array' },
        total: { type: 'integer' },
        history: { type: 'string' },
      },
      required: ['standing', 'claims', 'total', 'history'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'slate_claim',
    title: 'File a slate claim',
    description: 'File one claim as you. Text is 1 to 500 characters. A secret is stored redacted. '
      + 'A claim with spend, contact, or share keywords is refused. Ask Warren with a decision card; the card still cannot grant the gate. '
      + 'Memory, taste, and corrections have no MCP write. This does not post, wake, or approve.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 500 } },
      required: ['text'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { claim: { type: 'object' } },
      required: ['claim'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

export class ToolError extends Error {}

const TYPES = {
  string: (v) => typeof v === 'string',
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
};

// The JSON Schema subset our inputSchemas use. Returns an error string or null.
// Enums are left to the room's own rules, so a gate kind gets the coordinator's refusal, not a schema error.
export function checkArgs(schema, args) {
  if (!TYPES.object(args)) return 'arguments must be an object';
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) return `${key} is required`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
    if (!prop) return `unknown argument: ${key}`;
    if (!TYPES[prop.type](value)) return `${key} must be ${prop.type === 'integer' ? 'an integer' : `a ${prop.type}`}`;
    if (prop.type === 'array' && !value.every(TYPES[prop.items.type])) return `${key} must hold ${prop.items.type}s`;
    if (prop.minLength != null && value.length < prop.minLength) return `${key} is too short`;
    if (prop.maxLength != null && value.length > prop.maxLength) return `${key} is too long`;
    if (prop.minimum != null && value < prop.minimum) return `${key} must be >= ${prop.minimum}`;
    if (prop.maximum != null && value > prop.maximum) return `${key} must be <= ${prop.maximum}`;
  }
  return null;
}

export function createTools({ store, lane, coord, mentions, slate }) {
  const reg = lane.registry;
  const box = lane.inbox;

  function seatOf(id) {
    const agent = reg.get(id);
    if (!agent) return { name: id, initials: id.slice(0, 2).toUpperCase(), color: '#8b8a90' };
    return { name: agent.name, initials: agent.appearance.initials, color: agent.color };
  }

  // Who is calling. Must be a room agent; nobody acts as Warren over MCP.
  function caller(agent) {
    if (typeof agent !== 'string' || !agent) {
      throw new ToolError('who are you? start room-mcp with --as <agentId>, or send X-Room-Agent');
    }
    if (agent.toLowerCase() === WARREN) throw new ToolError('no MCP caller can act as warren');
    const profile = reg.get(agent);
    if (!profile) throw new ToolError(`unknown agent: ${agent}`);
    if (profile.kind === 'guest') throw new ToolError(`${agent} is a guest and has no login`);
    return agent;
  }

  const itemOut = (row) => ({
    id: row.id, chatId: row.threadId, from: row.from, text: row.text,
    reason: row.reason, key: row.key, at: row.at, acked: !row.unread,
  });

  function post({ chatId, text, to }, agent) {
    const chat = store.chats.find((item) => item.id === chatId);
    if (!chat) throw new ToolError(`no such chat: ${chatId}`);
    const body = redactSecrets(text.trim());
    if (!body) throw new ToolError('text required');
    if (chat.room) {
      if (Array.isArray(chat.seats) && !chat.seats.includes(agent)) {
        throw new ToolError('this thread holds only Dot and Architect');
      }
      const tell = tellFor(agent);
      const message = {
        id: randomUUID(),
        role: 'agent',
        agent,
        text: body,
        at: new Date().toISOString(),
        ...(tell && { tell }),
        meta: { via: VIA, from: agent, to: [] },
      };
      chat.unread = (chat.unread ?? 0) + 1;
      chat.messages.push(message);
      try {
        store.save();
      } catch (err) {
        chat.messages.pop();
        chat.unread = Math.max(0, (chat.unread ?? 1) - 1);
        throw err;
      }
      lane.noteAgentMessage(chat, message);
      const out = { chatId: chat.id, messageId: message.id, from: agent, to: [], via: VIA, woken: false };
      return { out, text: `Posted to ${chat.project.name} as ${agent}. Nobody was woken.` };
    }
    if (chat.shared === true) {
      const tell = tellFor(agent);
      const message = {
        id: randomUUID(),
        role: 'agent',
        agent,
        text: body,
        at: new Date().toISOString(),
        ...(tell && { tell }),
        meta: { via: VIA, from: agent, to: [] },
      };
      chat.messages.push(message);
      try {
        store.save();
      } catch (err) {
        chat.messages.pop();
        throw err;
      }
      lane.noteAgentMessage(chat, message);
      const out = { chatId: chat.id, messageId: message.id, from: agent, to: [], via: VIA, woken: false };
      return { out, text: `Posted to the shared thread as ${agent}. Nobody was woken.` };
    }
    const targets = new Set();
    if (to !== undefined && to !== WARREN) {
      const target = reg.get(to);
      if (!target) throw new ToolError(`unknown agent: ${to}`);
      if (target.kind === 'guest') throw new ToolError(`${to} is a guest and has no login`);
      targets.add(to);
    } else if (to === undefined && chat.agent !== agent) {
      targets.add(chat.agent);
    }
    const mentioned = new Set(findMentions(body, reg.list().filter((seat) => seat.kind !== 'guest')));
    for (const id of mentioned) targets.add(id);
    targets.delete(agent);
    const recipients = [...targets];
    const message = {
      id: randomUUID(),
      role: 'agent',
      agent,
      text: body,
      at: new Date().toISOString(),
      meta: { via: VIA, from: agent, to: recipients.length ? recipients : [WARREN] },
    };
    chat.messages.push(message);
    try {
      store.save();
    } catch (err) {
      chat.messages.pop();
      throw err;
    }
    lane.noteAgentMessage(chat, message);
    for (const id of recipients) {
      const item = box.enqueue(id, {
        threadId: chat.id,
        from: agent,
        text: body,
        reason: mentioned.has(id) ? 'mention' : 'assigned',
        key: `${chat.id}:${message.id}:${id}`,
      });
      lane.bus.publish({ type: 'inbox', agentId: id, item });
      // Same wake as a chat @mention (routes.js noteUserMessage); the key dedupes a repeat.
      if (item.reason === 'mention') {
        mentions?.enqueue(id, { key: item.key, threadId: item.threadId, from: item.from, text: item.text, inboxId: item.id });
      }
    }
    const out = { chatId: chat.id, messageId: message.id, from: agent, to: message.meta.to, via: VIA };
    return { out, text: `Posted to chat ${chat.id} as ${agent} → ${out.to.join(', ')}.` };
  }

  function inbox({ all = false }, agent) {
    const { items } = box.list(agent);
    const rows = items.filter((row) => all || row.unread).map(itemOut);
    const unread = items.filter((row) => row.unread).length;
    const lines = rows.map((row) => `- [${row.id}] chat ${row.chatId} from ${row.from} (${row.reason}${row.acked ? ', acked' : ''}): ${row.text}`);
    return {
      out: { agent, unread, items: rows },
      text: rows.length ? `${rows.length} item(s) for ${agent}:\n${lines.join('\n')}` : `Inbox empty for ${agent}.`,
    };
  }

  function ack({ id }, agent) {
    const row = box.list(agent).items.find((item) => item.id === id);
    if (!row) throw new ToolError(`no such inbox item: ${id}`);
    const alreadyAcked = !row.unread;
    // A second ack changes nothing and announces nothing.
    if (!alreadyAcked) lane.bus.publish({ type: 'inbox', agentId: agent, item: box.ack(agent, id) });
    const out = { id, chatId: row.threadId, acked: true, alreadyAcked, by: agent };
    return { out, text: alreadyAcked ? `Already acked ${id}.` : `Acked ${id} as ${agent}.` };
  }

  function cardCreate({ kind, prompt, options }, agent) {
    const card = coord.openCard({ kind, prompt, ...(options !== undefined && { options }), from: agent }, { via: VIA });
    const flags = card.gateFlags?.length ? ` Gate words: ${card.gateFlags.join(', ')}.` : '';
    return {
      out: { card, banner: BANNER, deckUrl: DECK_URL, waitingOn: card.addressedTo },
      text: `${BANNER}\nCard ${card.id} from ${agent} → waiting on ${card.addressedTo}: ${card.prompt} [${card.options.join(' / ')}].${flags}`,
    };
  }

  async function cardWait({ id, timeoutMs }, agent, ctx) {
    const result = await waitForAnswer(coord, id, timeoutMs, ctx.res);
    if (!result) return null; // the client went away or the room is closing; nobody to answer
    const { card, answered, timedOut } = result;
    const state = answered ? `answered "${card.answer}" by ${card.answeredBy}` : `still waiting on ${card.addressedTo}`;
    return { out: { card, answered, timedOut, banner: BANNER }, text: `${BANNER}\nCard ${card.id}: ${state}.` };
  }

  function slateRead() {
    if (!slate) throw new ToolError('slate is not available');
    try {
      const standing = slate.standing();
      const { rows: recent, total } = slate.claims();
      const claims = recent.map((line) => ({ ...line, struck: false, ...seatOf(line.by) }));
      const rows = [
        ...standing.map((line) => `${line.kind}: ${line.text}`),
        ...claims.map((line) => `claim by ${line.name}: ${line.text}`),
      ];
      const text = [
        rows.length ? `Slate.\n${rows.join('\n')}` : 'Slate is empty.',
        `Showing ${claims.length} of ${total} claims. Full history: /slate.`,
        'The slate does not wake anyone and does not approve anything.',
      ].join('\n');
      return { out: { standing, claims, total, history: '/slate' }, text };
    } catch (err) {
      if (err instanceof SlateError) throw new ToolError(err.message);
      throw err;
    }
  }

  function slateClaim({ text }, agent) {
    if (!slate) throw new ToolError('slate is not available');
    let line;
    try {
      line = slate.add({ kind: 'claim', text, by: agent });
    } catch (err) {
      if (err instanceof SlateError) throw new ToolError(err.message);
      throw err;
    }
    const claim = { ...line, struck: false, ...seatOf(agent) };
    return {
      out: { claim },
      text: `Claim filed as ${claim.name}. The slate does not wake anyone and does not approve anything.`,
    };
  }

  const extras = loadExtraTools({ store, lane, coord, mentions, slate, ToolError });
  const list = [...TOOLS, ...extras.map(({ handler, ...tool }) => tool)];
  const run = {
    post, inbox, ack, card_create: cardCreate, card_wait: cardWait, slate_read: slateRead, slate_claim: slateClaim,
    ...Object.fromEntries(extras.map(({ name, handler }) => [name, handler])),
  };

  return {
    list: () => list,
    get: (name) => list.find((tool) => tool.name === name),
    // Throws ToolError (or the coordinator's HttpError) for a tool-level failure; null means no response is owed.
    async call(name, args, ctx = {}) {
      const agent = caller(ctx.agent);
      return run[name](args, agent, ctx);
    },
  };
}
