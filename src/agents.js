// Week-1 import path. The roster lives in config/agents.yaml.
// The running server uses the registry it passes to createServer (see server.registry).
// Lane C plugs a transport in with registry.setReply(id, fn). Do not edit this list by hand.
import { loadRegistry } from './agents/registry.js';

const fallback = loadRegistry();

export function getAgent(id) {
  return fallback.getRuntime(id);
}

export const agents = fallback.listRuntime();

export { loadRegistry };
