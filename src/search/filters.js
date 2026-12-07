// Type filters for search-everything: a leading `slate:`, `inbox:`, `shelf:`, `seat:` or `msg:`
// (and a few plain-word spellings) keeps only that type. Pure; no I/O.
//
// The prefix is read from the query that readQuery already trimmed and length-checked, so the
// 200-character limit covers the whole string, prefix included. An unknown prefix such as
// `http:` or `todo:` is not a filter: the query stays plain text, colon and all.

export const FILTER_PREFIXES = Object.freeze({
  msg: 'message',
  message: 'message',
  messages: 'message',
  slate: 'slate',
  inbox: 'inbox',
  shelf: 'shelf',
  seat: 'seat',
  seats: 'seat',
  decision: 'decision',
  decisions: 'decision',
});

const PREFIX = /^([a-z]+):\s*/i;

// `slate: heron` -> { type: 'slate', text: 'heron' }. No known prefix -> { type: null, text: query }.
export function parseTypeFilter(query) {
  const text = typeof query === 'string' ? query : '';
  const match = PREFIX.exec(text);
  const key = match ? match[1].toLowerCase() : '';
  // Own keys only, so `constructor:` or `toString:` stays plain text.
  if (!key || !Object.hasOwn(FILTER_PREFIXES, key)) return { type: null, text };
  return { type: FILTER_PREFIXES[key], text: text.slice(match[0].length).trim() };
}
