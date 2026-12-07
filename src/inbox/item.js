import { redactSecrets, redactSecretsAfterStrip } from '../transports/redact.js';

// The one-inbox item contract. See docs/inbox-contract.md.
export const KINDS = Object.freeze([
  'message', 'delivery', 'decision', 'board-ask', 'blocked', 'stuck', 'mismatch',
  'unproven', 'parked', 'stale-stamp',
]);
export const ACTIONS = Object.freeze(['approve', 'edit', 'skip', 'nudge', 'release', 'open']);
export const TEXT_MAX = 280;

const ID = /^[a-z-]+:[A-Za-z0-9:_.-]{1,200}$/;
const GATE_ONLY = new Set(['approve', 'edit']);

function fail(message) {
  throw Object.assign(new Error(`inbox item: ${message}`), { statusCode: 500 });
}

export function speakable(value) {
  const cleaned = redactSecrets(String(value ?? ''))
    .replace(/[`*_#>[\]]/g, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const text = redactSecretsAfterStrip(cleaned);
  return text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text;
}

export function splitId(id) {
  if (typeof id !== 'string' || !ID.test(id)) return null;
  const at = id.indexOf(':');
  const kind = id.slice(0, at);
  return KINDS.includes(kind) ? { kind, sourceId: id.slice(at + 1) } : null;
}

export function inboxItem(fields) {
  const { id, kind, agent = null, text, at, waiting = false, actions = ['skip'], threadId = null, link = null, detail = null } = fields ?? {};
  if (!KINDS.includes(kind)) fail(`unknown kind ${kind}`);
  if (splitId(id)?.kind !== kind) fail(`id must be ${kind}:<sourceId>`);
  if (agent !== null && typeof agent !== 'string') fail('agent must be a string or null');
  const said = speakable(text);
  if (!said) fail('text required');
  if (!Number.isFinite(Date.parse(at))) fail('at must be an ISO time');
  if (typeof waiting !== 'boolean') fail('waiting must be boolean');
  if (!Array.isArray(actions) || actions.some((action) => !ACTIONS.includes(action))) fail('unknown action');
  if (link !== null && !/^https?:\/\//.test(link)) fail('link must be http(s)');
  // Gates live in the Deck.
  if (kind === 'board-ask' && actions.some((action) => GATE_ONLY.has(action))) fail('board asks cannot be approved in the room');
  if (Array.isArray(detail?.gateFlags) && detail.gateFlags.length > 0 && actions.some((action) => GATE_ONLY.has(action))) fail('gated items cannot be approved in the room');
  return {
    id, kind, agent, text: said, at: new Date(at).toISOString(), waiting,
    actions: [...new Set(actions)], threadId: threadId ?? null, link, detail: detail ?? null,
  };
}
