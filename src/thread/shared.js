import { findMentions } from '../agents/mentions.js';

// Mention-only. A quiet line pulls nobody.
// TOP DAWG deals Dot against Architect, says why, and stops.
// The deal names those two and no next chair. Their replies are not read for mentions.
// The lines here are written stand-ins: a seat with no transport, or a room with real group turns off
// (src/thread/group-turn.js), gets them, marked canned. No inbox row, no mention queue.

export const DEAL = 'Deal. @ChatGPT Dot against @Architect. Slice against shape: a proof, and a napkin. I am not writing either answer. I stop.';

const PROOF = 'Proof. The smallest thing on the table is this reply, under my name. It shows the slice before anyone calls it done.';

const NAPKIN = 'Napkin. The wall is mention-only. A seat speaks when it is named, and the deal stops. A verdict stays blank until you ask.';

// One line. The two sides of the deal do not write it. Warren confirms it on the sitting.
export const VERDICT_LINE = 'Verdict. The slice stands. This line is not an approval.';
const VERDICT_SIDES = new Set(['gpt', 'architect']);
const VERDICT_JUDGE = 'steward';

// When the message asks, a seat who is not one of the two sides writes the line.
// A named third seat wins. Otherwise the standing judge does.
export function verdictWriter(text, agents) {
  if (typeof text !== 'string' || !/\bverdict\b/i.test(text)) return null;
  const known = new Set((agents ?? []).map((agent) => agent.id));
  const named = findMentions(text, agents ?? []).find((id) => known.has(id) && !VERDICT_SIDES.has(id) && id !== 'grok');
  if (named) return named;
  return known.has(VERDICT_JUDGE) ? VERDICT_JUDGE : null;
}

const TELLS = new Map([
  ['grok', 'One or two names, why them, then he stops.'],
  ['claude', 'The line that will be wrong by tomorrow, and where it was said.'],
  ['gpt', 'A thing he put on disk, then what it proved.'],
  ['architect', 'A napkin: a few lines, and one wall the shape leans on.'],
  ['scout', 'Two real leads, then the near-miss and why it tempts.'],
  ['steward', 'A stamp: holds, or doesn\'t, and the line that failed.'],
  ['eggbot', 'The specimen: one fact, the likely cause, and the test that would embarrass the theory.'],
]);

export function tellFor(id) {
  return TELLS.get(id) ?? '';
}

export function toyFor(id) {
  switch (id) {
    case 'grok':
      return 'deal';
    case 'gpt':
      return 'proof';
    case 'architect':
      return 'napkin';
    case 'claude':
      return 'grudge';
    case 'scout':
      return 'near-miss';
    case 'steward':
      return 'stamp';
    case 'eggbot':
      return 'specimen';
    default:
      return '';
  }
}

export function lineFor(agent) {
  switch (agent.id) {
    case 'grok':
      return DEAL;
    case 'gpt':
      return PROOF;
    case 'architect':
      return NAPKIN;
    case 'claude':
      return 'The line that will be wrong by tomorrow is calling a quiet room empty. It was said here, before any other chair was named.';
    case 'scout':
      return 'Two leads stay on the shelf. The near-miss is a third chair in this deal. It tempts because the room is full.';
    case 'steward':
      return 'Stamp: holds. Two names, then a stop. The line that would fail is a third name.';
    case 'eggbot':
      return 'Specimen. One fact: the chairs that were not named posted nothing. Likely cause: mention-only. The test that would embarrass that is naming one of them.';
    default:
      return `${agent.name}. You named me, so I answer in this thread, and I stop.`;
  }
}

// Warren's line only. TOP DAWG's deal pulls Dot and Architect once, then the pull stops.
export function speakersFor(text, agents) {
  const mentioned = findMentions(text, agents);
  const speakers = [];
  const add = (id) => {
    if (speakers.includes(id)) return;
    if (!agents.some((agent) => agent.id === id)) return;
    speakers.push(id);
  };
  for (const id of mentioned) {
    if (id === 'grok') {
      add('grok');
      add('gpt');
      add('architect');
    } else {
      add(id);
    }
  }
  return speakers;
}

export function presentChat(chat, seatIds) {
  if (typeof chat?.room === 'string') {
    const seats = Array.isArray(chat.seats) ? [...chat.seats] : [...seatIds];
    return { ...chat, agent: null, mentionOnly: true, seats, unread: chat.unread ?? 0 };
  }
  if (chat?.shared !== true) return chat;
  return { ...chat, agent: null, shared: true, seats: [...seatIds] };
}
