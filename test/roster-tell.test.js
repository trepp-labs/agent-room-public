import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../src/agents/registry.js';
import { parseYaml } from '../src/agents/yaml.js';
import { ROOM_RULES_BLOCK } from '../src/agents/room-rules.js';
import { createServer, HOST } from '../src/server.js';
import { installDom } from './helpers.js';
import { rosterButton } from '../src/ui/roster.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const gradesFile = path.join(root, 'config', 'grades.yaml');
const agentsFile = path.join(root, 'config', 'agents.yaml');

const WARREN = 'Only Warren speaks as Warren; a card that needs his pick is left blank.';

// Words from the cast table. The prompt slot stays empty; the room appends these after the room rules.
const CAST = {
  claude: {
    side: 'The record someone will have to summarize in the morning.',
    tell: 'He names the line that will be wrong by tomorrow, and where it was said.',
    fight: 'TOP DAWG on speed. Dot, when a diff is being asked to stand in for a decision.',
    toy: 'The grudge. Three slips, no status dump.',
  },
  gpt: {
    side: 'The folder. He tries the slice, then talks.',
    tell: 'A thing he put on disk, then what it proved.',
    fight: 'Architect. Slice against shape.',
    toy: 'The proof. The smallest change that shows the idea.',
  },
  grok: {
    side: 'The front door. He deals; he leaves the answer to the chair he named.',
    tell: 'One or two names, why them, then he stops.',
    fight: 'Claude Hub, when the next move and the record want the same breath.',
    toy: 'The deal.',
  },
  architect: {
    side: 'The shape. He can say the edges, including what sits outside them.',
    tell: 'A napkin: a few lines, and one wall the shape leans on.',
    fight: 'Dot on building before the edges exist. dr eggbot, when a local fix is being asked to redesign the house.',
    toy: 'The napkin. He relays a pick onto a card and leaves the answer blank.',
  },
  scout: {
    side: 'The options, including the one he would throw out.',
    tell: 'Two real leads, then the near-miss and why it tempts.',
    fight: 'Floor Steward. A lead is a lead until something lands.',
    toy: 'The near-miss.',
  },
  steward: {
    side: 'The claim, held up against the thing itself.',
    tell: "A stamp: holds, or doesn't, and the line that failed.",
    fight: 'Scout on unlanded leads. Dot, when shipped is being counted as checked.',
    toy: 'The stamp. A stamp is a check inside the room. Approvals stay on the Deck.',
  },
  eggbot: {
    side: 'The failure on the table. He is glad to see a weird one.',
    tell: 'The specimen: one fact, the likely cause, and the test that would embarrass the theory.',
    fight: 'Architect. Treat this bug, or rebuild the path that made it.',
    toy: 'The specimen.',
  },
};

function castText(seat) {
  return `Side: ${seat.side}\nTell: ${seat.tell}\nFight: ${seat.fight}\nToy: ${seat.toy}\n${WARREN}`;
}

function registry(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'))) {
  return loadRegistry({ agentsFile, gradesFile, dataDir: dir });
}

test('empty prompt slots append the cast after the room rules', () => {
  const listed = parseYaml(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(listed.map((seat) => seat.id), Object.keys(CAST));
  const reg = registry();
  for (const seat of listed) {
    assert.equal(seat.prompt ?? '', '', seat.id);
    assert.equal(seat.side, CAST[seat.id].side);
    assert.equal(seat.tell, CAST[seat.id].tell);
    assert.equal(seat.fight, CAST[seat.id].fight);
    assert.equal(seat.toy, CAST[seat.id].toy);
    const prompt = reg.systemPrompt(seat.id);
    const rulesAt = prompt.indexOf(ROOM_RULES_BLOCK);
    assert.ok(rulesAt > 0, seat.id);
    assert.equal(prompt.slice(0, rulesAt).includes('Side:'), false, seat.id);
    const cast = `${ROOM_RULES_BLOCK}\n\n${castText(CAST[seat.id])}`;
    const castAt = prompt.indexOf(cast);
    assert.ok(castAt > 0, seat.id);
    assert.ok(prompt.indexOf('Slate (standing):') > castAt, seat.id);
    assert.equal(prompt.includes('grade-s'), false, seat.id);
    assert.equal(reg.get(seat.id).side, CAST[seat.id].side);
    assert.equal(reg.get(seat.id).tell, CAST[seat.id].tell);
    assert.equal(reg.get(seat.id).fight, CAST[seat.id].fight);
    assert.equal(Object.hasOwn(reg.get(seat.id), 'toy'), false);
  }
  const roster = JSON.stringify(reg.list());
  for (const seat of Object.values(CAST)) {
    assert.equal(roster.includes(seat.side), true);
    assert.equal(roster.includes(seat.tell), true);
    assert.equal(roster.includes(seat.fight), true);
    assert.equal(roster.includes(seat.toy), false);
  }
});

test('a written prompt stays itself, and a seat with no cast gets none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const file = path.join(dir, 'agents.yaml');
  fs.writeFileSync(file, `
- id: grok
  name: TOP DAWG
  grades: [B]
  defaultGrade: B
  side: "The front door. He deals; he leaves the answer to the chair he named."
  tell: "One or two names, why them, then he stops."
  fight: "Claude Hub, when the next move and the record want the same breath."
  toy: "The deal."
  prompt: "Speak as written."
- id: scribe
  name: Scribe
  grades: [B]
  defaultGrade: B
`);
  const reg = loadRegistry({ agentsFile: file, gradesFile, dataDir: path.join(dir, 'data') });
  const written = reg.systemPrompt('grok');
  assert.ok(written.includes(`${ROOM_RULES_BLOCK}\n\nSpeak as written.`));
  assert.ok(written.indexOf('Slate (standing):') > written.indexOf('Speak as written.'));
  assert.equal(written.includes('Side:'), false);
  assert.equal(reg.get('grok').tell, CAST.grok.tell);
  const quiet = reg.systemPrompt('scribe');
  assert.ok(quiet.includes(`${ROOM_RULES_BLOCK}\n\nSlate (standing):`));
  assert.equal(quiet.includes('Side:'), false);
  assert.equal(quiet.includes(WARREN), false);
  assert.equal(reg.get('scribe').tell, '');
});

test('an added seat with an empty prompt keeps the cast across a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const reg = registry(dir);
  reg.add({
    id: 'scribe',
    name: 'Scribe',
    grades: ['B'],
    defaultGrade: 'B',
    side: 'The margin.',
    tell: 'A pencil mark.',
    fight: 'The eraser.',
    toy: 'The stub.',
  });
  const again = loadRegistry({ agentsFile, gradesFile, dataDir: dir });
  assert.equal(again.get('scribe').tell, 'A pencil mark.');
  assert.ok(again.systemPrompt('scribe').includes(`${ROOM_RULES_BLOCK}\n\n${castText({
    side: 'The margin.',
    tell: 'A pencil mark.',
    fight: 'The eraser.',
    toy: 'The stub.',
  })}`));
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'agents.overlay.json'), 'utf8'));
  assert.equal(stored.find((seat) => seat.id === 'scribe').prompt, undefined);
});

test('the roster shows each side, tell, and fight before anyone is mentioned', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const reg = registry(dir);
  const server = createServer({ dataDir: dir, registry: reg });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://${HOST}:${server.address().port}`;
  const home = await (await fetch(`${base}/api/home`)).json();
  assert.ok(home.threads.length > 0 && home.threads.every((thread) => thread.room && thread.count === 0));
  assert.deepEqual(home.agents.map((agent) => agent.id), Object.keys(CAST));
  for (const agent of home.agents) {
    assert.equal(agent.side, CAST[agent.id].side);
    assert.equal(agent.tell, CAST[agent.id].tell);
    assert.equal(agent.fight, CAST[agent.id].fight);
    assert.equal(Object.hasOwn(agent, 'toy'), false);
  }

  const dom = installDom(t);
  const list = dom.add('div', 'agent-list');
  for (const agent of home.agents) {
    list.append(rosterButton(agent, `${agent.transport} · ${agent.presence.status}`));
  }
  const rows = list.querySelectorAll('.agent-row');
  assert.equal(rows.length, 7);
  const byInitials = Object.fromEntries(home.agents.map((agent) => [agent.initials, agent]));
  for (const row of rows) {
    const agent = byInitials[row.children[0].textContent];
    const text = row.children[1];
    assert.equal(text.children[0].nodeName, 'B');
    assert.equal(text.children[0].textContent, agent.name);
    assert.equal(text.children[1].className, 'seat-side');
    assert.equal(text.children[1].textContent, agent.side);
    assert.equal(text.children[2].className, 'tell');
    assert.equal(text.children[2].textContent, agent.tell);
    assert.equal(text.children[3].className, 'seat-fight');
    assert.equal(text.children[3].textContent, agent.fight);
    assert.equal(text.children[4].nodeName, 'SMALL');
    assert.equal(row.textContent.includes('@'), false);
    assert.equal(row.textContent.includes(CAST[agent.id].toy), false);
    assert.ok(row.textContent.startsWith(agent.initials + agent.name + agent.side + agent.tell + agent.fight));
  }
});
