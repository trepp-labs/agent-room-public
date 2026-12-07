import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { Coordinator } from '../src/coordinator/coordinator.js';
import { createDebates, ruleFor } from '../src/debate/engine.js';
import { isDebateOpener, parseOpener, pickJudge, vendorOf } from '../src/debate/seats.js';
import { judgePrompt, parseVerdict, quiet, verdictProblem } from '../src/debate/verdict.js';
import { formatDecisions } from '../src/debate/decisions.js';
import { createStandingRules } from '../src/house/standing-rules.js';
import { promptFor } from '../src/transports/codex-cli.js';

const VERDICT = [
  'DECISION: Ship the thin overlay first, then the coordinator.',
  'WINNER: A',
  'DECIDED BY: A1 and B2, because the smaller slice ships this week',
  'DISAGREEMENT: Whether rework later costs more than a week now.',
].join('\n');

function room(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-debate-'));
  const registry = loadRegistry({ dataDir });
  const coord = new Coordinator({ dataDir, registry });
  const engines = [];
  const make = (options = {}) => {
    const engine = createDebates({ dataDir, registry, coord, roundMs: 2_000, ...options });
    engines.push(engine);
    return engine;
  };
  t.after(() => {
    for (const engine of engines) engine.close();
    coord.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, registry, coord, make };
}

function sides(registry, { a = 'For it.', b = 'Against it.', judge = VERDICT } = {}) {
  const asked = { claude: [], gpt: [], steward: [] };
  registry.setReply('claude', ({ text }) => { asked.claude.push(text); return typeof a === 'function' ? a(text) : a; });
  registry.setReply('gpt', ({ text }) => { asked.gpt.push(text); return typeof b === 'function' ? b(text) : b; });
  registry.setReply('steward', ({ text }) => { asked.steward.push(text); return typeof judge === 'function' ? judge(text) : judge; });
  return asked;
}

test('the judge comes from a vendor neither side uses, and a named judge cannot be a side', () => {
  const agents = [
    { id: 'claude', name: 'Claude Hub', transport: 'hub-ask' },
    { id: 'gpt', name: 'ChatGPT Dot', transport: 'codex-cli' },
    { id: 'grok', name: 'TOP DAWG', transport: 'grok-bot' },
    { id: 'steward', name: 'Floor Steward', transport: 'grok-bot' },
    { id: 'guest', name: 'Guest', kind: 'guest' },
  ];
  assert.equal(vendorOf(agents[0]), 'anthropic');
  assert.equal(vendorOf({ transport: 'mcp-events' }), 'openai');
  assert.deepEqual(pickJudge(agents, 'claude', 'gpt'), { id: 'steward', vendorClash: false });
  assert.deepEqual(pickJudge(agents, 'gpt', 'grok'), { id: 'claude', vendorClash: false });
  assert.deepEqual(pickJudge(agents, 'claude', 'gpt', 'grok'), { id: 'grok', vendorClash: false });
  assert.deepEqual(pickJudge(agents, 'claude', 'gpt', 'grok'), { id: 'grok', vendorClash: false });
  // Every third seat shares a side's vendor: one still judges, and the record says so.
  assert.deepEqual(pickJudge(agents.slice(0, 3), 'claude', 'grok'), { id: 'gpt', vendorClash: false });
  assert.deepEqual(pickJudge(agents, 'grok', 'steward', 'claude'), { id: 'claude', vendorClash: false });
  assert.deepEqual(pickJudge(agents.slice(2, 4).concat(agents[1]), 'gpt', 'grok'), { id: 'steward', vendorClash: true });
  assert.throws(() => pickJudge(agents, 'claude', 'gpt', 'claude'), /cannot judge its own/);
  assert.throws(() => pickJudge(agents, 'claude', 'gpt', 'guest'), /must be a seat/);
});

test('a debate opener names the question, two sides in order, and an optional judge', () => {
  const agents = loadRegistry({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-opener-')) }).list();
  assert.equal(isDebateOpener('Debate: x'), true);
  assert.equal(isDebateOpener('a debate about x'), false);
  assert.deepEqual(parseOpener('Debate: Monorepo vs polyrepo? @Claude Hub vs @gpt judge @TOP DAWG', agents),
    { question: 'Monorepo vs polyrepo?', a: 'claude', b: 'gpt', judge: 'grok' });
  assert.deepEqual(parseOpener('/debate - @ChatGPT Dot vs @Claude Hub: ship the overlay first?', agents),
    { question: 'ship the overlay first?', a: 'gpt', b: 'claude', judge: null });
  assert.throws(() => parseOpener('Debate: x @claude', agents), /two seats/);
  assert.throws(() => parseOpener('Debate: x @all', agents), /not @all/);
  assert.throws(() => parseOpener('Debate: @claude vs @gpt', agents), /question/);
});

test('a verdict is read from four lines and must cite the arguments that decided it', () => {
  const labels = ['A1', 'B1', 'A2', 'B2'];
  const read = parseVerdict(`**DECISION:** Ship it small.\nWINNER: side b\nDECIDED BY: B1, a9 and the rebuttal\n- DISAGREEMENT: scope`);
  assert.deepEqual(read, { decision: 'Ship it small.', winner: 'b', decidedBy: 'B1, a9 and the rebuttal', cites: ['B1', 'A9'], disagreement: 'scope' });
  assert.equal(verdictProblem(read, labels), null);
  assert.match(verdictProblem(parseVerdict('DECISION: Ship it.\nWINNER: A\nDECIDED BY: vibes'), labels), /did not cite/);
  assert.match(verdictProblem(parseVerdict('DECISION: Ship it.\nWINNER: A\nDECIDED BY: A7'), labels), /did not cite/);
  assert.match(verdictProblem(parseVerdict('DECISION: Pay for the hosted plan.\nWINNER: A\nDECIDED BY: A1'), labels), /spend, contact, or share/);
  assert.match(verdictProblem(parseVerdict('DECISION: Email the vendor today.\nWINNER: A\nDECIDED BY: A1'), labels), /spend, contact, or share/);
  assert.match(verdictProblem(parseVerdict(`DECISION: ${'x'.repeat(161)}\nWINNER: A\nDECIDED BY: A1`), labels), /longer than 160/);
  assert.match(verdictProblem(parseVerdict('DECISION: ask @warren\nWINNER: A\nDECIDED BY: A1'), labels), /mentions/);
  assert.match(verdictProblem(parseVerdict('DECISION: Ship.\nDECIDED BY: A1'), labels), /no winner/);
  assert.equal(verdictProblem(parseVerdict('WINNER: SPLIT\nDECIDED BY: A1'), labels), null);
  // An @ sent to a seat is neutralized: some transports post to GitHub, where it would ping someone.
  assert.equal(quiet('ask @octocat now'), 'ask (at)octocat now');
  assert.match(judgePrompt({ question: 'q @x', turns: [], stances: { a: 'for', b: 'against' }, decisions: '' }), /q \(at\)x/);
});

test('both sides answer each round at once, the judge cites them, and only Warren\'s yes saves the decision', async (t) => {
  const { dataDir, registry, coord, make } = room(t);
  // Each side waits for the other to start: a debate that asked them one after the other would time out.
  let started = 0;
  let release;
  const both = new Promise((resolve) => { release = resolve; });
  const meet = async (answer) => {
    started += 1;
    if (started % 2 === 0) release();
    await both;
    return answer;
  };
  const asked = sides(registry, { a: () => meet('1. The overlay is smaller.'), b: () => meet('1. The coordinator avoids rework.') });
  const engine = make();
  const { debate: first, done } = engine.start({ question: 'Ship the overlay first?', a: 'claude', b: 'gpt' });
  assert.equal(first.status, 'running');
  assert.equal(first.judge, 'steward');
  assert.equal(first.rule, 'debate-ship-the-overlay-first');
  const debate = await done;
  assert.deepEqual(debate.rounds.map((round) => round.turns.map((turn) => `${turn.label}:${turn.source}`)),
    [['A1:seat', 'B1:seat'], ['A2:seat', 'B2:seat']]);
  assert.match(asked.claude[1], /\[B1\] Side B \(against\), opening: 1\. The coordinator avoids rework\./);
  assert.match(asked.steward[0], /\[A2\]/);
  assert.equal(debate.status, 'verdict');
  assert.deepEqual(debate.verdict.cites, ['A1', 'B2']);
  assert.deepEqual(debate.verdict.tally, { a: 1, b: 1 });
  assert.equal(debate.verdict.disagreement, 'Whether rework later costs more than a week now.');
  const card = coord.getCard(debate.cardId);
  assert.equal(card.kind, 'yesno');
  assert.equal(card.addressedTo, 'warren');
  assert.equal(card.grantsGate, false);
  assert.match(card.prompt, /Ship the thin overlay first/);
  assert.deepEqual(createStandingRules({ dataDir }).read().rules, {}, 'nothing is saved before Warren answers');
  assert.doesNotMatch(registry.systemPrompt('scout'), /Ship the thin overlay first/);

  assert.throws(() => coord.answerCard(debate.cardId, { by: 'claude', choice: 'yes' }), /only warren/);
  coord.answerCard(debate.cardId, { by: 'warren', choice: 'yes' });
  const saved = engine.get(debate.id);
  assert.equal(saved.status, 'confirmed');
  const rule = createStandingRules({ dataDir }).read().rules['debate-ship-the-overlay-first'];
  assert.equal(rule.text, 'Ship the thin overlay first, then the coordinator.');
  assert.equal(rule.via, `debate:${debate.id}`);
  assert.deepEqual(engine.decisions().map((row) => row.rule), ['debate-ship-the-overlay-first']);

  // Later turns carry it: every seat's standing context, and the next debate's prompts.
  assert.match(registry.systemPrompt('scout'), /debate-ship-the-overlay-first \(debate\): Ship the thin overlay first/);
  const next = await engine.start({ question: 'Name the next slice?', a: 'claude', b: 'gpt', rounds: 1 }).done;
  assert.equal(next.rounds.length, 1);
  assert.match(asked.claude.at(-1), /Decisions already standing[\s\S]*Ship the thin overlay first/);
});

test('a no on the card saves nothing, and a split never opens a card', async (t) => {
  const { dataDir, registry, coord, make } = room(t);
  sides(registry, { judge: (text) => (text.includes('Split this') ? 'DECISION: none\nWINNER: SPLIT\nDECIDED BY: A1, B1\nDISAGREEMENT: all of it' : VERDICT) });
  const engine = make();
  const declined = await engine.start({ question: 'Ship the overlay first?', a: 'claude', b: 'gpt' }).done;
  coord.answerCard(declined.cardId, { by: 'warren', choice: 'no' });
  assert.equal(engine.get(declined.id).status, 'declined');
  assert.deepEqual(createStandingRules({ dataDir }).read().rules, {});
  const split = await engine.start({ question: 'Split this one?', a: 'claude', b: 'gpt' }).done;
  assert.equal(split.status, 'split');
  assert.equal(split.cardId, null);
  assert.equal(coord.listCards().length, 1);
});

test('a slow side is cut at the round limit, a seat with no transport is a labelled stub, and neither can be confirmed', async (t) => {
  const { registry, coord, make } = room(t);
  sides(registry, { b: () => new Promise((resolve) => setTimeout(() => resolve('too late'), 2_000)) });
  const engine = make({ roundMs: 60 });
  const slow = await engine.start({ question: 'Ship the overlay first?', a: 'claude', b: 'gpt', rounds: 1 }).done;
  assert.equal(slow.rounds[0].turns[1].source, 'timeout');
  assert.match(slow.rounds[0].turns[1].text, /^\[timed out\] ChatGPT Dot/);
  assert.equal(slow.status, 'unconfirmable');
  assert.match(slow.verdict.reason, /no real argument/);
  assert.equal(slow.cardId, null);

  // Scout has no transport here: its turn is a stub, and it says so.
  const stub = await engine.start({ question: 'Ship the overlay first?', a: 'claude', b: 'scout', judge: 'gpt', rounds: 1, roundMs: 2_000 }).done;
  assert.equal(stub.rounds[0].turns[1].source, 'stub');
  assert.match(stub.rounds[0].turns[1].text, /^\[stub\] Scout has no transport/);
  assert.equal(stub.verdict.confirmable, false);
  assert.equal(coord.listCards().length, 0);
});

test('a verdict that names spend, contact, or share is refused, and a judge that forgot to cite gets one retry', async (t) => {
  const { registry, coord, make } = room(t);
  let tries = 0;
  sides(registry, {
    judge: (text) => {
      if (text.includes('Buy it')) return 'DECISION: Buy the paid plan today.\nWINNER: A\nDECIDED BY: A1\nDISAGREEMENT: cost';
      tries += 1;
      return tries === 1 ? 'DECISION: Ship it.\nWINNER: A\nDECIDED BY: it felt right' : VERDICT;
    },
  });
  const engine = make();
  const paid = await engine.start({ question: 'Buy it?', a: 'claude', b: 'gpt', rounds: 1 }).done;
  assert.equal(paid.status, 'unconfirmable');
  assert.match(paid.verdict.reason, /spend, contact, or share/);
  assert.equal(coord.listCards().length, 0);

  const retried = await engine.start({ question: 'Ship the overlay first?', a: 'claude', b: 'gpt' }).done;
  assert.equal(tries, 2);
  assert.equal(retried.status, 'verdict');
  assert.equal(coord.listCards().length, 1);
});

test('a card answered while the room was down settles on the next start, and a running debate is marked failed', async (t) => {
  const { dataDir, registry, coord, make } = room(t);
  sides(registry);
  const engine = make();
  const debate = await engine.start({ question: 'Ship the overlay first?', a: 'claude', b: 'gpt', rule: 'overlay-first' }).done;
  engine.close();
  coord.answerCard(debate.cardId, { by: 'warren', choice: 'yes' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'debates.json'), 'utf8')).debates[0].status, 'verdict');
  const store = JSON.parse(fs.readFileSync(path.join(dataDir, 'debates.json'), 'utf8'));
  store.debates.push({ ...store.debates[0], id: '00000000-0000-4000-8000-000000000000', status: 'running', cardId: null });
  fs.writeFileSync(path.join(dataDir, 'debates.json'), JSON.stringify(store));
  const reopened = make();
  assert.equal(reopened.get(debate.id).status, 'confirmed');
  assert.equal(reopened.get('00000000-0000-4000-8000-000000000000').status, 'failed');
  assert.equal(createStandingRules({ dataDir }).read().rules['overlay-first'].text, 'Ship the thin overlay first, then the coordinator.');
  assert.throws(() => reopened.start({ question: 'x', a: 'claude', b: 'claude' }), /itself/);
  assert.throws(() => reopened.start({ question: '', a: 'claude', b: 'gpt' }), /question/);
  assert.throws(() => reopened.start({ question: 'x', a: 'claude', b: 'gpt', rule: 'Bad Rule' }), /rule/);
  assert.throws(() => reopened.start({ question: 'x', a: 'claude', b: 'gpt', roundMs: 5 }), /roundMs/);
});

test('rule names and the decisions block stay short and quiet', () => {
  assert.equal(ruleFor(undefined, 'Should we ship the thin overlay first, or not?', 'abcdef12-x'), 'debate-should-we-ship-the-thin-overlay');
  assert.equal(ruleFor(undefined, '???', 'abcdef12-x'), 'debate-abcdef12');
  const rules = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`r${i}`, { text: `Rule ${i} @x`, at: `2026-12-0${i % 9 + 1}T00:00:00Z` }]));
  const block = formatDecisions(rules);
  assert.match(block, /^Decisions \(standing/);
  assert.doesNotMatch(block, /@/);
  assert.match(block, /4 more in \/api\/decisions\./);
  assert.equal(formatDecisions({}), '');
  assert.match(promptFor({ messages: [] }, 'id', 'hi', block), /^You are ChatGPT Dot[^\n]*\n\nDecisions \(standing/);
});

test('in the room: "Debate:" in the Debate thread runs a real debate, and Warren confirms it on the sitting card', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-debate-http-'));
  const registry = loadRegistry({ dataDir });
  sides(registry);
  const server = createServer({ dataDir, registry });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, body) => {
    const r = await fetch(base + url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };

  const refused = await call('/api/chats/room-debate/messages', { text: 'Debate: ship it? @Claude Hub' });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /two seats/);

  await call('/api/chats/room-debate/messages', { text: 'Debate: Ship the overlay first? @Claude Hub vs @ChatGPT Dot' });
  const [{ id }] = (await call('/api/debates')).data.debates;
  const debate = await server.debates.wait(id);
  assert.equal(debate.status, 'verdict');
  const thread = (await call('/api/chats/room-debate')).data;
  const lines = thread.messages.map((message) => `${message.agent ?? 'warren'}:${message.text.split('\n')[0].slice(0, 40)}`);
  assert.ok(lines[0].startsWith('warren:Debate: Ship the overlay first?'));
  assert.ok(lines.includes('claude:A1 · opening · for: For it.'));
  assert.ok(lines.includes('gpt:B2 · rebuttal · against: Against it.'));
  assert.ok(lines.at(-1).startsWith('steward:Verdict (side A): Ship the thin overlay'));
  assert.equal(thread.messages.at(-1).replyTo, thread.messages[0].id);

  const cards = (await call('/api/chats/room-debate/cards')).data.cards;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, debate.cardId);
  assert.equal((await call(`/api/chats/room-debate/cards/${debate.cardId}/answer`, { choice: 'yes' })).status, 200);
  assert.equal((await call(`/api/debates/${id}`)).data.debate.status, 'confirmed');
  const { decisions } = (await call('/api/decisions')).data;
  assert.deepEqual(decisions.map(({ rule, text }) => [rule, text]), [['debate-ship-the-overlay-first', 'Ship the thin overlay first, then the coordinator.']]);

  const started = await call('/api/debates?wait=1', { question: 'Name the next slice?', a: 'gpt', b: 'claude', judge: 'grok', rounds: 1 });
  assert.equal(started.status, 200);
  assert.equal(started.data.debate.judge, 'grok');
  assert.equal(started.data.debate.rounds[0].turns.length, 2);
  // Grok has no transport in this test room, so its verdict is a stub and nothing opens.
  assert.equal(started.data.debate.status, 'unconfirmable');
  assert.equal((await call('/api/debates', { question: 'x', a: 'claude', b: 'nobody' })).status, 400);
  assert.equal((await call('/api/debates/00000000-0000-4000-8000-000000000000')).status, 404);
});
