import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';
import { createStandingRules } from '../house/standing-rules.js';
import { pickJudge, seatsOf } from './seats.js';
import { decisionsBlock, readDecisions } from './decisions.js';
import {
  DECISION_LIMIT, ROUNDS, judgePrompt, parseVerdict, positionOf, quiet, sidePrompt, stanceOf, verdictProblem,
} from './verdict.js';

// Debate (SPEC.md §3): two seats argue one question, a judge from a third vendor writes the verdict,
// and Warren confirms it on a yes/no card. Only his yes saves it, and only through the standing-rules
// paper path (src/house/standing-rules.js), which keeps its own refusals: a stopped paper with a
// winning line, one paper one time, and no spend, contact or share keywords.
//
// Each round, both sides answer at once through their seats' real reply functions. A seat with no
// transport gets a stub turn, and the stub says so. A round has a time limit; a late seat is marked.
// Nothing here approves, spends, contacts anyone or shares anything.

const ROUND_MS_DEFAULT = 90_000;
const ROUND_MS_MIN = 50;
const ROUND_MS_MAX = 600_000;
const KEEP = 50;
const RUNNING_MAX = 3;
const RULE_ID = /^[a-z][a-z0-9-]{0,63}$/;
// What a transport says when it has no answer yet (src/transports/hub.js, codex-cli.js, attach.js). Not an argument.
const NOT_AN_ANSWER = /^(?:Posted to (?:TOP DAWG|hub-ask)\b|Not posted to TOP DAWG\b|[^\n]{0,80} isn't connected: |ChatGPT Dot couldn't answer: )/;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function roundMsFrom(value, fallback) {
  if (value == null || value === '') return fallback;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < ROUND_MS_MIN || ms > ROUND_MS_MAX) {
    throw fail(400, `roundMs must be a whole number from ${ROUND_MS_MIN} to ${ROUND_MS_MAX}`);
  }
  return ms;
}

function questionFrom(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw fail(400, 'a debate needs a question');
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) throw fail(400, 'a debate needs a question');
  if (text.length > 400) throw fail(400, 'a debate question is limited to 400 characters');
  return text;
}

// The rule a confirmed verdict writes. Named, or made from the question's first words.
export function ruleFor(rule, question, id) {
  if (rule != null && rule !== '') {
    if (typeof rule !== 'string' || !RULE_ID.test(rule)) throw fail(400, 'rule must be a short lowercase name');
    return rule;
  }
  const words = question.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 6);
  const slug = `debate-${words.join('-')}`.slice(0, 64).replace(/-+$/, '');
  return slug.length > 'debate-'.length ? slug : `debate-${id.slice(0, 8)}`;
}

function summary(debate) {
  const { rounds, ...rest } = debate;
  return { ...rest, turns: rounds.reduce((count, round) => count + round.turns.length, 0) };
}

export function createDebates({
  dataDir, registry, coord = null, post = null, findChat = () => null, publish = () => {},
  roundMs = Number(process.env.AGENT_ROOM_DEBATE_ROUND_MS) || ROUND_MS_DEFAULT, now = () => new Date(),
}) {
  const file = path.join(dataDir, 'debates.json');
  const rules = createStandingRules({ dataDir });
  const stored = readJson(file, { debates: [] });
  const debates = Array.isArray(stored?.debates) ? stored.debates : [];
  const running = new Map();
  const defaultRoundMs = roundMsFrom(roundMs, ROUND_MS_DEFAULT);
  let closed = false;

  // A restart ends a debate mid-round. It is marked, never resumed: its seats were asked once.
  for (const debate of debates) {
    if (debate.status === 'running') Object.assign(debate, { status: 'failed', reason: 'the room restarted mid-debate' });
  }

  const save = () => writeAtomic(file, `${JSON.stringify({ debates: debates.slice(-KEEP) }, null, 2)}\n`);
  const changed = (debate) => {
    save();
    try { publish({ type: 'debate', debate: summary(debate) }); } catch { /* a listener never stalls a debate */ }
  };
  const find = (id) => debates.find((debate) => debate.id === id);
  const seatName = (id) => registry.get(id)?.name ?? id;

  function say(debate, agent, text, meta) {
    if (!post || !debate.chatId) return;
    const chat = findChat(debate.chatId);
    if (!chat) return;
    try {
      post.pushAgent(chat, text, { debate: { id: debate.id, ...meta } }, randomUUID(), debate.openerId, { agent });
    } catch { /* the record in debates.json is the debate; a chat line is a view of it */ }
  }

  // One seat, one turn, inside the round's time limit. Never throws.
  async function ask(debate, seat, text, ms) {
    const started = Date.now();
    if (!registry.hasReply?.(seat)) {
      return { source: 'stub', text: `[stub] ${seatName(seat)} has no transport in this room, so no argument was made.`, ms: 0 };
    }
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ source: 'timeout', text: `[timed out] ${seatName(seat)} gave no answer within ${Math.round(ms / 1000)}s.` });
      }, ms);
    });
    // Each seat answers in a chat of its own that the store does not hold: the transcript is in the prompt,
    // and a reply that arrives after the round closes has no thread to land in.
    const turnId = randomUUID();
    const chat = { id: `debate-${debate.id}`, agent: seat, project: { kind: 'thread', name: 'Debate' }, messages: [] };
    const dotReplies = new Map();
    const call = registry.completeReply(seat, {
      chat, text, messageId: turnId, signal: controller.signal,
      getDotTurn: (_chatId, askId) => ({ chat, reply: dotReplies.get(askId) }),
      deliverDotReply: ({ askId, text: answer }) => {
        const message = { id: randomUUID(), role: 'agent', agent: seat, text: answer };
        dotReplies.set(askId, message);
        return message;
      },
    }).then((reply) => {
      const body = String(reply ?? '').trim();
      if (!body) return { source: 'error', text: `[no answer] ${seatName(seat)} replied with nothing.` };
      if (NOT_AN_ANSWER.test(body)) return { source: 'error', text: `[no answer] ${quiet(body, 300)}` };
      return { source: 'seat', text: body };
    }, (error) => ({ source: 'error', text: `[error] ${quiet(error?.message ?? error, 300)}` }));
    try {
      const out = await Promise.race([call, timeout]);
      return { ...out, ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  }

  async function runRounds(debate) {
    const turns = () => debate.rounds.flatMap((round) => round.turns);
    for (const [index, spec] of ROUNDS.slice(0, debate.roundCount).entries()) {
      if (closed) throw fail(503, 'room closing');
      const round = { key: spec.key, title: spec.title, turns: [] };
      debate.rounds.push(round);
      const prior = turns();
      const decisions = decisionsBlock({ dataDir });
      // Both sides answer at once. Each sees only the rounds before this one.
      await Promise.all(['a', 'b'].map(async (side) => {
        const seat = debate.sides[side].seat;
        const stance = debate.sides[side].stance;
        const text = sidePrompt({ question: debate.question, side, stance, round: spec.key, turns: prior, decisions });
        const out = await ask(debate, seat, text, debate.roundMs);
        const turn = {
          label: `${side.toUpperCase()}${index + 1}`, side, seat, stance, round: spec.key,
          source: out.source, text: quiet(out.text, 4000), ms: out.ms,
        };
        round.turns.push(turn);
        round.turns.sort((x, y) => x.side.localeCompare(y.side));
        changed(debate);
        say(debate, seat, `${turn.label} · ${spec.title.toLowerCase()} · ${stance}: ${turn.text}`, {
          kind: 'argument', label: turn.label, side, source: turn.source,
        });
      }));
    }
  }

  async function judge(debate) {
    const transcript = debate.rounds.flatMap((round) => round.turns);
    const labels = transcript.map((turn) => turn.label);
    const stances = { a: debate.sides.a.stance, b: debate.sides.b.stance };
    const decisions = decisionsBlock({ dataDir });
    const deadline = Date.now() + debate.roundMs;
    let retry = '';
    let out;
    let heard = null; // the judge's last real answer, kept if a retry runs out of time
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const left = deadline - Date.now();
      if (attempt && left < ROUND_MS_MIN) break;
      out = await ask(debate, debate.judge, judgePrompt({ question: debate.question, turns: transcript, stances, decisions, retry }), attempt ? left : debate.roundMs);
      if (out.source !== 'seat') break;
      const verdict = parseVerdict(out.text);
      heard = { out, verdict, problem: verdictProblem(verdict, labels) };
      if (!heard.problem) break;
      retry = heard.problem;
    }
    const positions = { a: positionOf(transcript, 'a'), b: positionOf(transcript, 'b') };
    if (!heard) {
      return { source: out.source, raw: out.text, confirmable: false, reason: `the judge gave no verdict (${out.source})`, positions };
    }
    const { verdict, problem } = heard;
    out = heard.out;
    const sidesHeard = ['a', 'b'].every((side) => transcript.some((turn) => turn.side === side && turn.source === 'seat'));
    let reason = problem;
    if (!reason && verdict.winner !== 'split' && !sidesHeard) reason = 'a side made no real argument';
    return {
      source: 'seat',
      raw: quiet(out.text, 2000),
      decision: verdict.decision.slice(0, DECISION_LIMIT * 2),
      winner: verdict.winner,
      decidedBy: verdict.decidedBy,
      cites: verdict.cites.filter((label) => labels.includes(label)),
      // How many of each side's arguments the judge leaned on: the verdict at a glance.
      tally: {
        a: verdict.cites.filter((label) => labels.includes(label) && label.startsWith('A')).length,
        b: verdict.cites.filter((label) => labels.includes(label) && label.startsWith('B')).length,
      },
      disagreement: verdict.disagreement || `A held: ${positions.a || 'nothing'} B held: ${positions.b || 'nothing'}`,
      positions,
      confirmable: !reason && verdict.winner !== 'split',
      reason: reason ?? (verdict.winner === 'split' ? 'a split has no winning line' : null),
    };
  }

  function verdictLine(debate) {
    const v = debate.verdict;
    if (!v.decision) return `Verdict: none. ${v.reason}. Nothing to confirm.`;
    const lines = [`Verdict (${v.winner === 'split' ? 'split' : `side ${v.winner.toUpperCase()}`}): ${v.decision}`];
    if (v.decidedBy) lines.push(`Decided by: ${v.decidedBy} (cited A ${v.tally.a}, B ${v.tally.b})`);
    lines.push(`Still disputed: ${v.disagreement}`);
    lines.push(v.confirmable
      ? `Warren confirms on the card; a yes saves it as standing decision "${debate.rule}". This line is not an approval.`
      : `Not confirmable: ${v.reason}.`);
    return lines.join('\n');
  }

  function openCard(debate) {
    if (!coord) {
      debate.verdict.confirmable = false;
      debate.verdict.reason = 'no card desk in this room';
      return;
    }
    const v = debate.verdict;
    const prompt = [
      `Debate verdict from ${seatName(debate.judge)}: "${v.decision}"`,
      `Decided by ${v.cites.join(', ')}. Still disputed: ${quiet(v.disagreement, 300)}`,
      `Yes saves it as standing decision "${debate.rule}" that the seats follow. No drops it. This card grants no gate.`,
    ].join('\n');
    const card = coord.openCard(
      { kind: 'yesno', prompt, from: debate.judge, addressedTo: 'warren' },
      debate.chatId ? { sittingId: debate.chatId } : {},
    );
    debate.cardId = card.id;
  }

  async function run(debate) {
    try {
      await runRounds(debate);
      debate.verdict = await judge(debate);
      if (debate.verdict.winner === 'split') debate.status = 'split';
      else if (debate.verdict.confirmable) {
        openCard(debate);
        debate.status = debate.cardId ? 'verdict' : 'unconfirmable';
      } else debate.status = 'unconfirmable';
      debate.finishedAt = now().toISOString();
      changed(debate);
      say(debate, debate.judge, verdictLine(debate), { kind: 'verdict', cardId: debate.cardId ?? null });
    } catch (error) {
      Object.assign(debate, { status: 'failed', reason: quiet(error?.message ?? error, 300), finishedAt: now().toISOString() });
      changed(debate);
    } finally {
      running.delete(debate.id);
    }
    return debate;
  }

  // Warren's answer on the card. Yes writes the paper; no drops it. Any other answerer is ignored.
  function settle(debate, card) {
    if (debate.status !== 'verdict' || card.id !== debate.cardId || card.status !== 'answered') return false;
    if (card.answeredBy !== 'warren') return false;
    if (card.answer === 'no') {
      Object.assign(debate, { status: 'declined', settledAt: card.answeredAt });
      changed(debate);
      return true;
    }
    if (card.answer !== 'yes') return false;
    const paper = {
      id: `debate:${debate.id}`,
      via: `debate:${debate.id}`,
      idea: quiet(debate.question, DECISION_LIMIT).replace(/\(at\)/g, 'at'),
      winning: debate.verdict.decision,
      split: null,
      stopped: true,
      passes: 2,
      stoppedAt: card.answeredAt,
    };
    try {
      rules.changeFromPaper(debate.rule, paper, new Date(card.answeredAt ?? now()));
      Object.assign(debate, { status: 'confirmed', settledAt: card.answeredAt, decision: { rule: debate.rule, text: debate.verdict.decision } });
    } catch (error) {
      if (/already reads that/.test(error.message)) {
        Object.assign(debate, { status: 'confirmed', settledAt: card.answeredAt, decision: { rule: debate.rule, text: debate.verdict.decision, unchanged: true } });
      } else {
        Object.assign(debate, { status: 'unsaved', settledAt: card.answeredAt, reason: error.message });
      }
    }
    changed(debate);
    return true;
  }

  const onCard = (event) => {
    if (event?.type !== 'card.answered') return;
    const debate = debates.find((item) => item.cardId === event.card?.id);
    if (debate) settle(debate, event.card);
  };
  coord?.subs?.add(onCard);

  // A card answered while the room was down settles on the next start.
  function reconcile() {
    let touched = false;
    for (const debate of debates) {
      if (debate.status !== 'verdict' || !debate.cardId || !coord) continue;
      let card;
      try { card = coord.getCard(debate.cardId); } catch { continue; }
      if (settle(debate, card)) touched = true;
    }
    return touched;
  }
  reconcile();

  // Checks everything and builds the record, but starts nothing. A bad request fails here, before any line is saved.
  function prepare(input = {}) {
    if (closed) throw fail(503, 'room closing');
    if (running.size >= RUNNING_MAX) throw fail(429, `${RUNNING_MAX} debates are already running`);
    const question = questionFrom(input.question);
    const seats = seatsOf(registry.list());
    const a = String(input.a ?? '');
    const b = String(input.b ?? '');
    if (!seats.some((seat) => seat.id === a) || !seats.some((seat) => seat.id === b)) throw fail(400, 'both sides must be seats in the room');
    if (a === b) throw fail(400, 'a seat cannot debate itself');
    const picked = pickJudge(seats, a, b, input.judge);
    const roundCount = input.rounds == null ? 2 : Number(input.rounds);
    if (![1, 2, 3].includes(roundCount)) throw fail(400, 'rounds must be 1, 2, or 3');
    const id = randomUUID();
    const chat = findChat(input.chatId ?? null);
    return {
      id,
      question,
      rule: ruleFor(input.rule, question, id),
      sides: {
        a: { seat: a, stance: stanceOf('a', input.stances) },
        b: { seat: b, stance: stanceOf('b', input.stances) },
      },
      judge: picked.id,
      judgeVendorClash: picked.vendorClash,
      roundCount,
      roundMs: roundMsFrom(input.roundMs, defaultRoundMs),
      status: 'running',
      chatId: chat?.id ?? null,
      openerId: null,
      cardId: null,
      rounds: [],
      verdict: null,
      createdAt: now().toISOString(),
    };
  }

  // openerId is Warren's line that opened it, when he typed it in the debate room.
  function launch(debate, openerId = null) {
    if (closed) throw fail(503, 'room closing');
    if (running.size >= RUNNING_MAX) throw fail(429, `${RUNNING_MAX} debates are already running`);
    debate.openerId = openerId;
    const chat = debate.chatId ? findChat(debate.chatId) : null;
    if (chat && post && !debate.openerId) {
      try {
        const names = `${seatName(debate.sides.a.seat)} vs ${seatName(debate.sides.b.seat)}, judged by ${seatName(debate.judge)}`;
        debate.openerId = post.pushUser(chat, `Debate: ${debate.question} (${names})`, undefined, true).id;
      } catch { /* the record is the debate */ }
    }
    debates.push(debate);
    if (debates.length > KEEP) debates.splice(0, debates.length - KEEP);
    changed(debate);
    const done = run(debate);
    running.set(debate.id, done);
    return { debate: summary(debate), done };
  }

  function start(input = {}) {
    return launch(prepare(input));
  }

  return {
    file,
    prepare,
    launch,
    start,
    list() {
      reconcile();
      return [...debates].reverse().map(summary);
    },
    get(id) {
      reconcile();
      const debate = find(id);
      if (!debate) throw fail(404, 'no such debate');
      return debate;
    },
    decisions() {
      return Object.entries(readDecisions({ dataDir })).map(([rule, current]) => ({ rule, ...current }));
    },
    wait(id) {
      return running.get(id) ?? Promise.resolve(find(id));
    },
    close() {
      closed = true;
      coord?.subs?.delete(onCard);
    },
  };
}
