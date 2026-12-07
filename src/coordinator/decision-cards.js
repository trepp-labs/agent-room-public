import { HttpError } from './errors.js';
import { deckUrl } from '../board/read-client.js';

// Lane 2: decision cards. A card records Warren's pick. It is never an approval.
export const BANNER = 'Not an approval: approvals happen in the Deck or with Warren directly';
export const DECK_URL = `${deckUrl().replace(/\/+$/, '')}/`;

// A card whose kind names a gate is refused outright.
export const GATE_KINDS = new Set(['approval', 'approve', 'gate', 'grant', 'spend', 'contact', 'share', 'merge', 'rules']);

// Prompts that read like a gate request still post, but carry the banner.
// shortcut: keyword match, so odd phrasings slip through; the banner is a hint, the gate itself stays on the Deck.
const GATE_WORDS = [
  ['spend', /\b(spend|pay|payment|buy|purchase|charge|invoice|subscri\w*|paid|billing)\b|\$\s?\d/i],
  ['contact', /\b(e-?mail|contact|reach out|send (?:a |an )?(?:message|dm|text|email)|tweet|dm)\b/i],
  ['share', /\b(share|publish|disclose|make (?:it )?public|secrets?|tokens?|passwords?|api keys?|credentials?)\b/i],
  ['merge', /\b(merge|auto-?merge|land the pr|approve (?:the )?pr)\b/i],
  ['rules', /\b(rule changes?|change (?:the )?rules|edit (?:the )?rules|CLAUDE\.md|AGENTS\.md|merge-policy|approvers\.json)\b/i],
  ['approval', /\b(approve|approval|authori[sz]e|sign[- ]off|green[- ]?light|permission)\b/i],
];

export function gateFlags(prompt, options = []) {
  const text = [prompt, ...options].join('\n');
  return GATE_WORDS.filter(([, re]) => re.test(text)).map(([gate]) => gate);
}

const WAIT_DEFAULT = 30_000;
const WAIT_MAX = 120_000;

// Long-poll: resolves when the card is answered, or when timeoutMs runs out.
export function waitForAnswer(coord, id, timeoutMs, res) {
  const card = coord.getCard(id);
  if (card.status !== 'open') return Promise.resolve({ card, answered: true, timedOut: false });
  const ms = timeoutMs == null || timeoutMs === '' ? WAIT_DEFAULT : Number(timeoutMs);
  if (!Number.isInteger(ms) || ms < 0 || ms > WAIT_MAX) throw new HttpError(400, `timeoutMs must be 0..${WAIT_MAX}`);
  return new Promise((resolve) => {
    const done = (body) => {
      clearTimeout(timer);
      coord.subs.delete(sub);
      coord.waiters.delete(stop);
      resolve(body);
    };
    const sub = (event) => {
      if (event.type === 'card.answered' && event.card.id === id) done({ card: event.card, answered: true, timedOut: false });
    };
    // coord.close() calls this, so a pending wait ends now instead of when its timer fires.
    const stop = () => {
      done(null);
      if (res.writableEnded) return;
      if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'room closing' }));
    };
    const timer = setTimeout(() => done({ card: coord.getCard(id), answered: false, timedOut: true }), ms);
    coord.subs.add(sub);
    coord.waiters.add(stop);
    res.on('close', () => done(null));
  });
}
