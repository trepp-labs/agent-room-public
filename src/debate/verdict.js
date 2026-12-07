import { hasGrantKeywords } from '../slate/from-fight.js';
import { redactSecrets } from '../transports/redact.js';

// What each seat is asked, and how the judge's answer is read and checked.
// Every word sent to a seat has its @ neutralized: some transports post to GitHub, and an @ there pings a person.

export const DECISION_LIMIT = 160; // the hearth paper's line limit (src/house/paper.js)
const ARGUMENT_LIMIT = 1200;

export const ROUNDS = [
  { key: 'opening', title: 'Opening', words: 120 },
  { key: 'rebuttal', title: 'Rebuttal', words: 100 },
  { key: 'closing', title: 'Closing', words: 60 },
];

export function quiet(text, limit = ARGUMENT_LIMIT) {
  const clean = redactSecrets(String(text ?? ''))
    .replace(/@(?=[\w-])/g, '(at)')
    .replace(/\0/g, '')
    .trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

export function stanceOf(side, stances) {
  const named = typeof stances?.[side] === 'string' ? quiet(stances[side], 80) : '';
  return named || (side === 'a' ? 'for' : 'against');
}

function transcriptLines(turns) {
  return turns.map((turn) => `[${turn.label}] Side ${turn.side.toUpperCase()} (${turn.stance}), ${turn.round}: ${quiet(turn.text)}`);
}

function standingLines(decisions) {
  return decisions ? ['', 'Decisions already standing in this room (do not argue against them unless the question is about one):', decisions] : [];
}

export function sidePrompt({ question, side, stance, round, turns, decisions }) {
  const spec = ROUNDS.find((item) => item.key === round) ?? ROUNDS[0];
  const opponent = side === 'a' ? 'b' : 'a';
  const lines = [
    'Debate in Agent Room. Warren asked this question; a judge from another vendor decides, and only Warren confirms.',
    `Question: ${quiet(question, 400)}`,
    `You are side ${side.toUpperCase()}. Argue ${stance}.`,
    ...standingLines(decisions),
  ];
  if (turns.length) {
    lines.push('', 'Transcript so far:', ...transcriptLines(turns));
  }
  lines.push('');
  if (spec.key === 'opening') {
    lines.push(`${spec.title}: give your strongest case in at most ${spec.words} words, as 2 or 3 numbered points with one concrete reason each.`);
  } else {
    lines.push(`${spec.title}: answer side ${opponent.toUpperCase()}'s strongest point by its label, then say why your side still holds. At most ${spec.words} words.`);
  }
  lines.push('Plain text. Do not mention anyone with @. Do not ask to spend, contact anyone, or share anything.');
  return lines.join('\n');
}

export function judgePrompt({ question, turns, stances, decisions, retry }) {
  const lines = [
    'You judge a debate in Agent Room. You are not either side. Warren confirms your verdict before it counts.',
    `Question: ${quiet(question, 400)}`,
    `Side A argued ${stances.a}. Side B argued ${stances.b}.`,
    ...standingLines(decisions),
    '',
    'Transcript (each argument has a label):',
    ...transcriptLines(turns),
    '',
    'Reply with exactly these four lines and nothing else:',
    `DECISION: the one sentence the room should follow, at most ${DECISION_LIMIT} characters, no @, no spending, contacting, or sharing`,
    'WINNER: A, B, or SPLIT',
    'DECIDED BY: the labels of the arguments that decided it (for example A1, B2), then why in a few words',
    'DISAGREEMENT: one sentence on what the two sides still disagree about',
  ];
  if (retry) lines.push('', `Your last verdict could not be used: ${retry}. Answer again in the four lines.`);
  return lines.join('\n');
}

const FIELD = /^\s*[*_#>\s-]*(DECISION|WINNER|DECIDED BY|DISAGREEMENT)\s*[*_]*\s*:\s*[*_]*\s*(.*)$/i;

export function parseVerdict(text) {
  const fields = {};
  let current = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const match = raw.match(FIELD);
    if (match) {
      current = match[1].toUpperCase();
      if (fields[current] === undefined) fields[current] = match[2];
      else current = null;
    } else if (current && raw.trim()) {
      fields[current] = `${fields[current]} ${raw.trim()}`;
    }
  }
  const strip = (value) => String(value ?? '').replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim();
  const winnerWord = strip(fields.WINNER).toUpperCase();
  const winner = /^SPLIT\b/.test(winnerWord) ? 'split'
    : /^(?:SIDE\s+)?A\b/.test(winnerWord) ? 'a'
      : /^(?:SIDE\s+)?B\b/.test(winnerWord) ? 'b' : null;
  const decidedBy = strip(fields['DECIDED BY']);
  const cites = [...new Set((decidedBy.match(/\b[AB][1-9]\b/gi) ?? []).map((label) => label.toUpperCase()))];
  return {
    decision: strip(fields.DECISION).replace(/^["“]|["”]$/g, '').trim(),
    winner,
    decidedBy,
    cites,
    disagreement: strip(fields.DISAGREEMENT),
  };
}

// Why a parsed verdict cannot be confirmed, or null. The card only opens when this is null.
export function verdictProblem(verdict, labels) {
  if (!verdict.winner) return 'the judge named no winner (A, B, or SPLIT)';
  if (verdict.winner === 'split') return null;
  if (!verdict.decision) return 'the judge wrote no decision line';
  if (verdict.decision.length > DECISION_LIMIT) return `the decision is longer than ${DECISION_LIMIT} characters`;
  if (verdict.decision.includes('@')) return 'the decision mentions someone';
  if (hasGrantKeywords(verdict.decision)) return 'the decision has spend, contact, or share keywords, and a verdict never grants a gate';
  const known = verdict.cites.filter((label) => labels.includes(label));
  if (!known.length) return 'the judge did not cite which arguments decided it';
  return null;
}

// First sentence of a side's last real turn: the mechanical half of the disagreement summary.
export function positionOf(turns, side) {
  const own = turns.filter((turn) => turn.side === side && turn.source === 'seat');
  const last = own.at(-1);
  if (!last) return '';
  const text = quiet(last.text, 400).replace(/^\s*\d+[.)]\s*/, '');
  const sentence = text.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? text;
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence;
}
