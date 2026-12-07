import { createAcpSeat, createSeatAcpHost, seatTransportConfig } from './acp-seat.js';
import { createCodexCliAgent } from './codex-cli.js';
import { createDotAgent } from './mcp-events.js';
import { redactSecrets } from './redact.js';
import { createGrokAgent, createHubAgent, GROK_AGENTS } from './hub.js';

// Plug the lane C transports into lane A's registry. The YAML roster stays the
// agent list. setReply installs the matching transport for each agent.
export function createDotTransport({ dataDir, env = process.env, ...dot }) {
  return env.AGENT_ROOM_DOT_TRANSPORT === 'mcp-events'
    ? createDotAgent({ ...dot, env, dataDir })
    : createCodexCliAgent({ ...dot, env, dataDir });
}

// A seat with AGENT_ROOM_SEAT_TRANSPORT_<seat>=acp answers from a local ACP agent instead (acp-seat.js).
// `acp` is the server's ACP routes ({ sessions, subscribe }), so seat sessions and their cards show on the ACP page.
export function attachTransports(registry, {
  dataDir, env = process.env, hub = {}, dot = {}, acp = null,
  claude = createHubAgent({ ...hub, env, dataDir }),
  grok = createGrokAgent({ ...hub, env, dataDir }),
  gpt = createDotTransport({ ...dot, env, dataDir }),
} = {}) {
  let host = acp;
  for (const [id, base] of [['claude', claude], ['gpt', gpt], ...GROK_AGENTS.map((agentId) => [agentId, grok])]) {
    if (!registry.get(id)) continue;
    const direct = seatTransportConfig(id, env);
    let transport = base;
    if (direct) {
      host ??= createSeatAcpHost({ dataDir, env });
      transport = createAcpSeat({ seatId: id, acpAgent: direct.acpAgent, host, idleMs: direct.idleMs, spare: direct.spare });
      transport.warm();
    }
    const markDisconnect = GROK_AGENTS.includes(id);
    registry.setReply(id, async (ctx) => {
      try {
        // The SSE path (it passes the stream's signal) shows a streaming transport's text as it
        // arrives. Other callers get the saved reply's exact text.
        if (transport.replyStream && ctx.signal) return transport.replyStream({ ...ctx, dataDir });
        return await transport.reply({ ...ctx, dataDir });
      } catch (error) {
        if (!markDisconnect) throw error;
        // Only this path sets the marker, never reply text. It holds the seat id and nothing from the error.
        ctx.onReplyMeta?.({ error: { kind: 'disconnect', seat: ctx.agent.id } });
        return `${ctx.agent.name} isn't connected: ${redactSecrets(error.message)}`;
      }
    });
  }
  return registry;
}
