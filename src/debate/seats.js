import { findMentions } from '../agents/mentions.js';

// Who argues and who judges. A seat's vendor is read from its transport, never from a model name.
// The judge is a seat from a vendor that is neither side's, so no one grades their own house.

const VENDORS = new Map([
  ['hub-ask', 'anthropic'],
  ['codex-cli', 'openai'],
  ['mcp-events', 'openai'],
  ['grok-bot', 'xai'],
]);

// The standing judge on the shared thread (src/thread/shared.js) goes first when it qualifies.
const PREFERRED_JUDGE = 'steward';

export function vendorOf(seat) {
  const transport = String(seat?.transport ?? '').trim();
  return VENDORS.get(transport) ?? (transport ? `transport:${transport}` : `seat:${seat?.id ?? 'unknown'}`);
}

function fail(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function seatsOf(agents) {
  return (agents ?? []).filter((agent) => agent && agent.kind !== 'guest');
}

// A named judge must not be a side. With none named, the first seat from a third vendor sits.
// If every other seat shares a side's vendor, the judge still sits, and the debate says so.
export function pickJudge(agents, a, b, named) {
  const seats = seatsOf(agents);
  const sideA = seats.find((seat) => seat.id === a);
  const sideB = seats.find((seat) => seat.id === b);
  if (!sideA || !sideB) throw fail('both sides must be seats in the room');
  const sides = new Set([vendorOf(sideA), vendorOf(sideB)]);
  if (named != null && named !== '') {
    const judge = seats.find((seat) => seat.id === named);
    if (!judge) throw fail('the judge must be a seat in the room');
    if (judge.id === a || judge.id === b) throw fail('a side cannot judge its own debate');
    return { id: judge.id, vendorClash: sides.has(vendorOf(judge)) };
  }
  const others = seats.filter((seat) => seat.id !== a && seat.id !== b);
  const third = others.filter((seat) => !sides.has(vendorOf(seat)));
  const pick = third.find((seat) => seat.id === PREFERRED_JUDGE) ?? third[0]
    ?? others.find((seat) => seat.id === PREFERRED_JUDGE) ?? others[0];
  if (!pick) throw fail('a debate needs a third seat to judge');
  return { id: pick.id, vendorClash: sides.has(vendorOf(pick)) };
}

const OPENER = /^\s*\/?debate\s*[:\-]\s*/i;
const JUDGE_SPLIT = /\bjudged?\s*(?:by)?\s*:?\s*(?=@)/i;

export function isDebateOpener(text) {
  return typeof text === 'string' && OPENER.test(text);
}

// "Debate: Ship the overlay first? @Claude Hub vs @ChatGPT Dot judge @Floor Steward"
// The first two seats named are side A and side B. A seat named after "judge" judges.
export function parseOpener(text, agents) {
  if (!isDebateOpener(text)) return null;
  const seats = seatsOf(agents);
  const body = text.replace(OPENER, '');
  if (/@all(?=$|[^\w-])/i.test(body)) throw fail('a debate names two seats, not @all');
  const [left, right = ''] = body.split(JUDGE_SPLIT);
  const sides = findMentions(left, seats);
  if (sides.length !== 2) throw fail('a debate needs two seats: Debate: question @one vs @two');
  const judges = right ? findMentions(right, seats) : [];
  if (judges.length > 1) throw fail('a debate has one judge');
  // The question is the words before the first seat is named, or, when the seats come first, the words after them.
  const first = left.indexOf('@');
  let question = left.slice(0, first).trim();
  if (!question) {
    const tail = left.slice(first);
    const lastSide = Math.max(...sides.map((id) => {
      const seat = seats.find((item) => item.id === id);
      const lower = tail.toLowerCase();
      const hits = [seat.name, seat.id].map((label) => {
        const at = lower.lastIndexOf(`@${label.toLowerCase()}`);
        return at < 0 ? -1 : at + label.length + 1;
      });
      return Math.max(...hits);
    }));
    question = tail.slice(lastSide).replace(/^\s*(?:[:\-,]|on\b|about\b)\s*/i, '').trim();
  }
  question = question.replace(/\s+/g, ' ');
  if (!question) throw fail('a debate needs a question');
  return { question, a: sides[0], b: sides[1], judge: judges[0] ?? null };
}
