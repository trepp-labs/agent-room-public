// The room's one MCP layer: JSON-RPC envelopes and protocol versions shared by the
// Dot wake (src/transports/mcp-events.js), the /mcp tool server, and bin/room-mcp.
// Spec: https://modelcontextprotocol.io/specification/2025-06-18
export { redactSecrets } from '../transports/redact.js';

export const LATEST_PROTOCOL = '2025-06-18';
export const PROTOCOL_VERSIONS = [LATEST_PROTOCOL, '2025-03-26', '2024-11-05'];

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

// The client's version when we speak it, else ours; the client then decides (lifecycle § Version Negotiation).
export function negotiate(requested) {
  return PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL;
}

export function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}

export function error(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined && { data }) } };
}

export function notification(method, params) {
  return { jsonrpc: '2.0', method, ...(params !== undefined && { params }) };
}
