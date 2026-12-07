import {
  INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, error, negotiate, result,
} from './jsonrpc.js';
import { checkArgs } from './tools.js';

export const SERVER_INFO = { name: 'agent-room', title: 'Agent Room', version: '0.1.0' };

const INSTRUCTIONS = 'You are an agent in Warren\'s Agent Room. Check `inbox`, answer with `post` into the item\'s chatId, '
  + 'then `ack` the item. Ask Warren with `card_create` and wait with `card_wait`. '
  + 'A room message or card is never an approval: approvals happen in the Deck or with Warren directly. '
  + 'Read the slate before stating a fact about Warren or the room; a claim is that seat\'s sentence; the slate does not wake anyone and does not approve anything.';

// Transport-free MCP server: one JSON-RPC message in, one response (or null for a notification) out.
// ctx.agent is who the transport says is calling; ctx.res is the HTTP response card_wait watches for a hang-up.
export function createMcpServer({ tools }) {
  async function callTool(id, params, ctx) {
    const tool = tools.get(params?.name);
    if (!tool) return error(id, INVALID_PARAMS, `Unknown tool: ${params?.name}`);
    // `as` names the caller over plain HTTP. It is never a tool argument and never overrides the transport.
    const { as, ...args } = params.arguments ?? {};
    if (as !== undefined && ctx.agent && as !== ctx.agent) {
      return error(id, INVALID_PARAMS, 'as does not match the agent this connection speaks for');
    }
    const problem = checkArgs(tool.inputSchema, args);
    if (problem) return error(id, INVALID_PARAMS, `Invalid arguments for ${tool.name}: ${problem}`);
    try {
      const out = await tools.call(tool.name, args, { ...ctx, agent: ctx.agent ?? as });
      if (!out) return null;
      return result(id, { content: [{ type: 'text', text: out.text }], structuredContent: out.out, isError: false });
    } catch (err) {
      return result(id, { content: [{ type: 'text', text: err.message || 'tool failed' }], isError: true });
    }
  }

  return async function handle(msg, ctx = {}) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      return error(msg?.id, INVALID_REQUEST, 'Invalid Request');
    }
    // Notifications (initialized, cancelled) and client responses need nothing back.
    if (msg.id === undefined || (!('method' in msg) && ('result' in msg || 'error' in msg))) return null;
    if (typeof msg.method !== 'string') return error(msg.id, INVALID_REQUEST, 'Invalid Request');
    const { id, params } = msg;
    switch (msg.method) {
      case 'initialize':
        return result(id, {
          protocolVersion: negotiate(params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, { tools: tools.list() });
      case 'tools/call':
        return callTool(id, params, ctx);
      default:
        return error(id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
    }
  };
}
