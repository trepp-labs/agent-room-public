// Every agent transport exposes the same four operations.
// send: hand one message to the agent (idempotent by message id).
// stream: yield reply text as it arrives. One chunk is fine when the far side is not a token stream.
// wake: ask a sleeping agent to take its queue. Must not busy-poll.
// ack: the agent has handled the message. Call this only after handling finishes.

export const ADAPTER_METHODS = Object.freeze(['send', 'stream', 'wake', 'ack']);

export function assertAdapter(adapter) {
  if (adapter == null || typeof adapter !== 'object') throw new Error('adapter must be an object');
  for (const method of ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') throw new Error(`adapter missing ${method}`);
  }
  return adapter;
}
