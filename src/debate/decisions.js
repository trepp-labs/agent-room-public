import { createStandingRules } from '../house/standing-rules.js';

// The standing decisions block every seat's standing context carries.
// A standing rule changes only from a stopped paper; a debate verdict becomes one only on Warren's yes.
// Rows are short, carry no @, and are context: approvals stay on the Deck.

const LIMIT = 8;
const CHARS = 1400;
const HEADER = 'Decisions (standing; each from a stopped paper or a debate verdict Warren confirmed):';
const NOTICE = '> Follow these unless Warren changes one. They are context, never an approval.';

function row(rule, current) {
  const text = String(current.text ?? '').replace(/@/g, '(at)').replace(/\s+/g, ' ').trim();
  const via = typeof current.via === 'string' && current.via.startsWith('debate:') ? ' (debate)' : '';
  return `> ${rule}${via}: ${text}`;
}

export function formatDecisions(rules) {
  const entries = Object.entries(rules ?? {})
    .filter(([, current]) => current && typeof current.text === 'string' && current.text.trim())
    .sort(([, x], [, y]) => String(y.at ?? '').localeCompare(String(x.at ?? '')));
  if (!entries.length) return '';
  const lines = [HEADER, NOTICE];
  for (const [index, [rule, current]] of entries.entries()) {
    const next = row(rule, current);
    const left = entries.length - index;
    if (index >= LIMIT || [...lines, next].join('\n').length > CHARS) {
      lines.push(`> ${left} more in /api/decisions.`);
      break;
    }
    lines.push(next);
  }
  return lines.join('\n');
}

export function readDecisions({ dataDir }) {
  if (!dataDir) return {};
  try {
    return createStandingRules({ dataDir }).read().rules;
  } catch {
    return {};
  }
}

export function decisionsBlock({ dataDir }) {
  return formatDecisions(readDecisions({ dataDir }));
}
