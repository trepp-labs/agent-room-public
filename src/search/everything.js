// One search across the room: seats, chat messages, decisions, inbox rows, Slate lines and the Shelf.
// Pure: it takes plain data and returns ranked, typed results. It never reads files, calls the
// Board or the Deck, opens a card, acts on an inbox row or wakes a seat.
//
// Every text is redacted before it is matched, so a secret can neither be found nor shown,
// and every snippet goes through redactSecrets again on the way out.

import { redactSecrets } from '../transports/redact.js';
import { parseTypeFilter } from './filters.js';

export const QUERY_MAX = 200;
export const RESULT_CAP = 50;
export const PER_TYPE_CAP = 15;
export const SNIPPET_MAX = 160;
// Long bodies are matched on their first part only, so one huge message cannot stall a search.
export const MATCH_CHARS = 20_000;
export const TYPES = Object.freeze(['seat', 'message', 'decision', 'inbox', 'slate', 'shelf']);

// exact > prefix > word > substring. A title hit beats a body hit inside the same tier.
const TIER = Object.freeze({ exact: 4, prefix: 3, word: 2, substring: 1 });
const TITLE_BONUS = 10;
const ALL_WORDS_PENALTY = 5;
const TYPE_ORDER = new Map(TYPES.map((type, index) => [type, index]));
const SNIPPET_LEAD = 50;
const MAX_HITS = 64;

// Control, zero-width and bidi characters never reach a title or a snippet.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const WORD_CHAR = /[\p{L}\p{N}]/u;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// Trim, then refuse anything past QUERY_MAX with a 400. Internal spaces stay as typed.
export function readQuery(raw) {
  const query = typeof raw === 'string' ? raw.trim() : '';
  if (query.length > QUERY_MAX) throw fail(400, `search query is limited to ${QUERY_MAX} characters`);
  return query;
}

// Redact the whole string before any cut: a token that straddles the limit would otherwise leave
// a prefix too short for the secret pattern to catch.
export function cleanText(value, limit = Infinity) {
  const text = redactSecrets(String(value ?? '')).slice(0, limit).replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  return redactSecrets(text);
}

// A built doc (title and text already redacted as a whole, cut, and lower-cased) is reused while
// its inputs are unchanged, so a warm search does not clean 25,000 texts again. The reuse is
// exact: the key holds every input build() reads, and any change builds the doc afresh.
// - Messages live in memory, so their doc is kept per message object (messageCache).
// - Slate, inbox, Shelf, decision and seat rows are read again on each search, so their doc is
//   kept by content (contentCache), bounded by total characters and cleared when full.
const messageCache = new WeakMap();
const contentCache = new Map();
export const CONTENT_CACHE_CHARS = 8_000_000;
let contentChars = 0;

// Length-prefixed, so no field can run into the next one and make two inputs share a key.
const part = (value) => {
  const text = String(value);
  return `${text.length}:${text}`;
};
function keyOf(type, id, title, link, at) {
  return part(type) + part(id) + part(title) + part(link) + part(at);
}

function build(type, id, title, body, link, at) {
  const t = cleanText(title, 300);
  const b = cleanText(body, MATCH_CHARS);
  return {
    type,
    id: String(id),
    title: t,
    titleLower: t.toLowerCase(),
    body: b,
    bodyLower: b.toLowerCase(),
    link,
    at: typeof at === 'string' && Number.isFinite(Date.parse(at)) ? Date.parse(at) : 0,
  };
}

function doc(type, id, title, body, link, at, owner) {
  if (owner && typeof owner === 'object') {
    const hit = messageCache.get(owner);
    if (hit && hit.type === type && hit.id === id && hit.title === title && hit.link === link
      && hit.at === at && hit.raw === body) return hit.doc;
    const made = build(type, id, title, body, link, at);
    messageCache.set(owner, { type, id, title, link, at, raw: body, doc: made });
    return made;
  }
  const raw = String(body);
  const full = `${keyOf(type, id, title, link, at)}${raw.length}:${raw}`;
  const hit = contentCache.get(full);
  if (hit) return hit;
  const made = build(type, id, title, body, link, at);
  if (contentChars + full.length > CONTENT_CACHE_CHARS) {
    contentCache.clear();
    contentChars = 0;
  }
  if (full.length <= CONTENT_CACHE_CHARS) {
    contentCache.set(full, made);
    contentChars += full.length;
  }
  return made;
}

const enc = encodeURIComponent;
const isStr = (value) => typeof value === 'string' && value.length > 0;
const SLATE_LABELS = { memory: 'Slate memory', taste: 'Slate taste', claim: 'Slate claim', correction: 'Slate correction' };
const INBOX_LABELS = {
  message: 'Message for', delivery: 'Waiting delivery for', blocked: 'Blocked', stuck: 'Stuck seat', mismatch: 'Mismatch',
};

// Turns the room's own shapes into searchable docs. Unknown or broken rows are skipped.
export function collectDocs({
  agents = [], threads = [], slate = null, cards = [], inbox = [], shelf = null,
} = {}) {
  const docs = [];
  const names = new Map();
  for (const agent of agents) {
    if (!agent || !isStr(agent.id)) continue;
    names.set(agent.id, agent.name || agent.id);
    docs.push(doc('seat', agent.id, agent.name || agent.id,
      [agent.role, agent.tag, agent.id].filter(isStr).join(' · '), `#/agents/${enc(agent.id)}`, null));
  }
  const nameOf = (id) => names.get(id) ?? id ?? 'Someone';
  for (const { chat, title } of threads) {
    if (!chat || !isStr(chat.id) || !Array.isArray(chat.messages)) continue;
    const where = title || chat.project?.name || 'Thread';
    for (const message of chat.messages) {
      if (!message || !isStr(message.text)) continue;
      const who = message.role === 'user' ? 'You' : nameOf(message.agent ?? chat.agent);
      docs.push(doc('message', `${chat.id}:${message.id ?? ''}`, `${who} · ${where}`, message.text,
        `#/threads/${enc(chat.id)}`, message.at, message));
    }
  }
  if (slate && typeof slate === 'object') {
    for (const shelfName of ['memory', 'taste', 'claims', 'corrections']) {
      for (const line of Array.isArray(slate[shelfName]) ? slate[shelfName] : []) {
        if (!line || !isStr(line.id) || !isStr(line.text)) continue;
        const label = SLATE_LABELS[line.kind] ?? 'Slate';
        docs.push(doc('slate', line.id, line.struck ? `${label} (struck)` : label, line.text, '/slate', line.at));
      }
    }
  }
  for (const card of cards) {
    if (!card || !isStr(card.id) || !isStr(card.prompt)) continue;
    const options = Array.isArray(card.options)
      ? card.options.map((option) => (typeof option === 'string' ? option : option?.label)).filter(isStr) : [];
    const body = [card.status, ...options, card.answer && `answer: ${card.answer}`].filter(isStr).join(' · ');
    docs.push(doc('decision', card.id, card.prompt, body, '#/inbox', card.createdAt));
  }
  for (const row of inbox) {
    if (!row || !isStr(row.id) || !isStr(row.text)) continue;
    const label = INBOX_LABELS[row.kind] ?? 'Inbox';
    const who = row.agent ? nameOf(row.agent) : '';
    const link = isStr(row.threadId) ? `#/threads/${enc(row.threadId)}` : '#/inbox';
    docs.push(doc('inbox', row.id, who ? `${label} ${who}` : label, row.text, link, row.at));
  }
  if (shelf && typeof shelf === 'object') {
    const rows = [
      ...(Array.isArray(shelf.products) ? shelf.products : []),
      ...(Array.isArray(shelf.archived) ? shelf.archived : []),
    ];
    for (const row of rows) {
      if (!row || !isStr(row.id) || !isStr(row.name)) continue;
      // The Shelf store only keeps http://127.0.0.1 or localhost pages; anything else opens home.
      const link = isStr(row.localUrl) && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(row.localUrl) ? row.localUrl : '#/';
      docs.push(doc('shelf', row.id, row.archivedAt ? `${row.name} (archived)` : row.name,
        [row.pitch, row.steer].filter(isStr).join(' · '), link, row.archivedAt ?? null));
    }
  }
  return docs;
}

function boundary(hay, at) {
  return at === 0 || !WORD_CHAR.test(hay[at - 1]);
}

// Best tier for one needle in one field, and where it was found.
export function matchTier(hay, needle) {
  if (!hay || !needle) return null;
  if (hay === needle) return { tier: TIER.exact, at: 0 };
  if (hay.startsWith(needle)) return { tier: TIER.prefix, at: 0 };
  const first = hay.indexOf(needle);
  if (first < 0) return null;
  let at = first;
  for (let hits = 0; at >= 0 && hits < MAX_HITS; hits += 1) {
    if (boundary(hay, at)) return { tier: TIER.word, at };
    at = hay.indexOf(needle, at + 1);
  }
  return { tier: TIER.substring, at: first };
}

function scoreDoc(item, needle, words) {
  const title = matchTier(item.titleLower, needle);
  const body = matchTier(item.bodyLower, needle);
  const titleScore = title ? title.tier * 100 + TITLE_BONUS : 0;
  const bodyScore = body ? body.tier * 100 : 0;
  if (titleScore || bodyScore) {
    return { score: Math.max(titleScore, bodyScore), at: body ? body.at : -1, length: needle.length };
  }
  // Several words that are not one phrase: every word must appear somewhere, ranked as a substring hit.
  if (words.length < 2) return null;
  let firstBody = -1;
  let firstLength = 0;
  for (const word of words) {
    const inTitle = item.titleLower.includes(word);
    const inBody = item.bodyLower.indexOf(word);
    if (!inTitle && inBody < 0) return null;
    if (inBody >= 0 && (firstBody < 0 || inBody < firstBody)) {
      firstBody = inBody;
      firstLength = word.length;
    }
  }
  return { score: TIER.substring * 100 - ALL_WORDS_PENALTY, at: firstBody, length: firstLength };
}

// A short window around the match, cut on spaces, with … where text was left out.
export function snippetAround(text, at, length = 0, max = SNIPPET_MAX) {
  if (!text) return '';
  if (text.length <= max) return redactSecrets(text);
  let start = at > SNIPPET_LEAD ? at - SNIPPET_LEAD : 0;
  if (start > 0) {
    const space = text.lastIndexOf(' ', start);
    if (space >= 0 && start - space < 20) start = space + 1;
  }
  let end = Math.min(text.length, start + max);
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space > at + length && space > start) end = space;
  }
  return redactSecrets(`${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`);
}

export function searchEverything(docs, rawQuery, { limit = RESULT_CAP, perType = PER_TYPE_CAP } = {}) {
  const query = readQuery(rawQuery); // the limit covers the whole string, filter prefix included
  const { type: only, text } = parseTypeFilter(query); // `slate: heron` searches Slate lines only
  const needle = text.toLowerCase();
  const counts = Object.fromEntries(TYPES.map((type) => [type, 0]));
  const filter = only ? { filter: only } : {};
  if (!needle) return { query, results: [], counts, truncated: false, ...filter };
  const words = needle.split(/\s+/).filter(Boolean);
  const hits = [];
  for (const item of docs) {
    if (only && item.type !== only) continue;
    const found = scoreDoc(item, needle, words);
    if (!found) continue;
    counts[item.type] = (counts[item.type] ?? 0) + 1;
    hits.push({ item, ...found });
  }
  hits.sort((a, b) => b.score - a.score
    || b.item.at - a.item.at
    || (TYPE_ORDER.get(a.item.type) ?? 99) - (TYPE_ORDER.get(b.item.type) ?? 99)
    || a.item.title.localeCompare(b.item.title));
  const taken = {};
  const results = [];
  for (const hit of hits) {
    if (results.length >= limit) break;
    const { type } = hit.item;
    if ((taken[type] ?? 0) >= perType) continue;
    taken[type] = (taken[type] ?? 0) + 1;
    const { item } = hit;
    results.push({
      type,
      id: item.id,
      title: item.title,
      snippet: snippetAround(item.body, Math.max(hit.at, 0), hit.at >= 0 ? hit.length : 0),
      link: item.link,
      score: hit.score,
    });
  }
  return { query, results, counts, truncated: results.length < hits.length, ...filter };
}
