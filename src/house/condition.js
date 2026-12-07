import { countDebates } from './glance.js';
import { readWatchReport, watchReport } from './watcher.js';

// A short sheet on the house page. It reads what is open, what landed, and
// whether the house is quiet. It does not start a job and it does not ask.

export const QUIET = 'The house is quiet.';
export const AWAKE = 'The house is awake.';
export const UNKNOWN = 'Quiet is unknown.';

const EMPTY_OPEN = 'Nothing open';
const EMPTY_LANDED = 'Nothing landed';
const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const SLOT = /<section id="condition-sheet" class="condition-sheet" aria-label="Condition sheet">[\s\S]*?<\/section>/;

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => ESCAPE[character]);
}

function plain(value, empty) {
  if (typeof value !== 'string') return empty;
  const text = value.replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || text.includes('?')) return empty;
  return text;
}

function sentence(text) {
  return /[.…]$/.test(text) ? text : `${text}.`;
}

function quietOf({ open, agents, chats }) {
  const known = typeof open === 'string' && open && Array.isArray(agents) && Array.isArray(chats);
  if (!known) return UNKNOWN;
  const holding = open !== EMPTY_OPEN;
  const live = agents.some((agent) => agent?.presence?.status === 'online');
  const debate = countDebates(chats) > 0;
  const state = holding || live || debate ? 'awake' : 'quiet';
  switch (state) {
    case 'awake':
      return AWAKE;
    case 'quiet':
      return QUIET;
    default: {
      const unexpected = state;
      throw new Error(`unknown condition ${unexpected}`);
    }
  }
}

export function conditionOf({ report, agents = [], chats = [] } = {}) {
  const room = report ?? watchReport();
  const open = plain(room?.open, EMPTY_OPEN);
  const landed = plain(room?.landed, EMPTY_LANDED);
  return { open, landed, quiet: quietOf({ open, agents, chats }) };
}

export function readCondition({ dataDir, agents, chats } = {}) {
  return conditionOf({ report: readWatchReport(dataDir), agents, chats });
}

export function conditionMarkup(sheet = conditionOf()) {
  return [
    '<section id="condition-sheet" class="condition-sheet" aria-label="Condition sheet">',
    '      <h2>Condition</h2>',
    '      <ul>',
    `        <li data-line="open"><b>Open</b> ${escapeHtml(sentence(sheet.open))}</li>`,
    `        <li data-line="landed"><b>Landed</b> ${escapeHtml(sentence(sheet.landed))}</li>`,
    `        <li data-line="quiet"><b>Quiet</b> ${escapeHtml(sentence(sheet.quiet))}</li>`,
    '      </ul>',
    '    </section>',
  ].join('\n');
}

export function stampCondition(html, sheet = conditionOf()) {
  if (!SLOT.test(html)) throw new Error('condition sheet missing');
  const next = conditionMarkup(sheet);
  if (/\?|<button|<form|<input|<textarea|<a\s/i.test(next)) throw new Error('condition sheet asks or starts');
  return html.replace(SLOT, () => next);
}
