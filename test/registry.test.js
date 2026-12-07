import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inkFor, loadRegistry, assertRoomRules } from '../src/agents/registry.js';
import { findMentions } from '../src/agents/mentions.js';
import { getAgent } from '../src/agents.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const gradesFile = path.join(root, 'config', 'grades.yaml');

function registry(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'))) {
  return loadRegistry({
    agentsFile: path.join(root, 'config', 'agents.yaml'),
    gradesFile,
    dataDir: dir,
  });
}

test('roster loads from config with grades, presence, and appearance', () => {
  const reg = registry();
  assert.deepEqual(reg.list().map((agent) => agent.id), ['claude', 'gpt', 'grok', 'architect', 'scout', 'steward', 'eggbot']);
  const claude = reg.get('claude');
  assert.equal(claude.name, 'Claude Hub');
  assert.equal(claude.defaultGrade, 'A');
  assert.equal(claude.defaultEffort, 'medium');
  assert.equal(claude.presence.status, 'asleep');
  assert.equal(claude.appearance.badge, 'Claude Hub');
  assert.equal(claude.space, '/#/agents/claude');
  assert.match(claude.appearance.ink, /^#(?:000000|ffffff)$/);
  assert.equal(JSON.stringify(reg.list()).includes('model'), false);
});

test('grade letters are public and model bindings stay in-process', () => {
  const reg = registry();
  assert.deepEqual(reg.gradesPublic(), {
    effort: ['off', 'low', 'medium', 'high', 'max'],
    grades: ['S+', 'S', 'A', 'B', 'C', 'D'],
  });
  assert.equal(reg.resolveGrade('S+').model, 'grade-s-plus');
  const prompt = reg.systemPrompt('gpt');
  assert.match(prompt, /No bare acknowledgements/);
  assert.equal(prompt.includes('grade-s'), false);
  assert.equal(reg.join('gpt').ok, true);
  assert.throws(() => assertRoomRules('hello'), /room-rules/);
  assert.throws(() => reg.resolveGrade('Z'), /unknown grade/);
});

test('one config entry adds a bot with a profile and a space', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const agentsFile = path.join(dir, 'agents.yaml');
  fs.copyFileSync(path.join(root, 'config', 'agents.yaml'), agentsFile);
  fs.appendFileSync(agentsFile, `
- id: scribe
  name: Scribe
  role: Writes the notes
  color: "#7aa2f7"
  grades: [B]
  defaultGrade: B
  defaultEffort: low
  presence: online
`);
  const reg = loadRegistry({ agentsFile, gradesFile, dataDir: path.join(dir, 'data') });
  const scribe = reg.get('scribe');
  assert.equal(scribe.name, 'Scribe');
  assert.equal(scribe.role, 'Writes the notes');
  assert.equal(scribe.color, '#7aa2f7');
  assert.deepEqual(scribe.grades, ['B']);
  assert.equal(scribe.space, '/#/agents/scribe');
  assert.equal(JSON.stringify(reg.list()).includes('grade-b'), false);
  assert.match(reg.systemPrompt('scribe'), /Room rules \(v0\.2\)/);
});

test('add() is the same one-entry shape and survives a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const reg = registry(dir);
  const added = reg.add({
    id: 'meta',
    name: 'Meta stand-in',
    role: 'Draft copy',
    color: '#c084fc',
    grades: ['A'],
    defaultGrade: 'A',
    defaultEffort: 'low',
    presence: 'idle',
  });
  assert.equal(added.appearance.initials, 'MS');
  assert.throws(() => reg.add({ id: 'meta', name: 'Again', grades: ['A'], defaultGrade: 'A' }), /duplicate/);
  const again = loadRegistry({
    agentsFile: path.join(root, 'config', 'agents.yaml'),
    gradesFile,
    dataDir: dir,
  });
  assert.equal(again.get('meta').name, 'Meta stand-in');
});

test('a name, a color, and a grade add one seat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const reg = registry(dir);
  const added = reg.add({ name: 'Scribe', color: '#7AA2F7', grade: 'B' });
  assert.equal(added.id, 'scribe');
  assert.equal(added.name, 'Scribe');
  assert.equal(added.color, '#7aa2f7');
  assert.deepEqual(added.grades, ['B']);
  assert.equal(added.defaultGrade, 'B');
  assert.equal(added.defaultEffort, 'medium');
  assert.equal(added.presence.status, 'idle');
  assert.equal(added.space, '/#/agents/scribe');
  const again = loadRegistry({
    agentsFile: path.join(root, 'config', 'agents.yaml'),
    gradesFile,
    dataDir: dir,
  });
  assert.equal(again.get('scribe').name, 'Scribe');
  assert.equal(again.get('scribe').color, '#7aa2f7');
  assert.deepEqual(again.get('scribe').grades, ['B']);
  const fromForm = reg.add({ name: 'Note', color: '#c084fc', grades: [], defaultGrade: 'C' });
  assert.equal(fromForm.id, 'note');
  assert.deepEqual(fromForm.grades, ['C']);
  assert.equal(fromForm.defaultGrade, 'C');
  assert.throws(() => reg.add({ name: 'Scribe', color: '#7aa2f7', grade: 'B' }), /duplicate/);
  assert.throws(() => reg.add({ name: 'Nope', color: 'blue', grade: 'B' }), /color/);
  assert.throws(() => reg.add({ name: 'Nope', color: '#7aa2f7', grade: 'Z' }), /unknown grade/);
});

test('setReply is the transport plug and presence is checked', async () => {
  const reg = registry();
  const chunks = [];
  reg.setReply('claude', async function* ({ text }) {
    yield 'a:';
    yield text;
  });
  for await (const chunk of reg.iterateReply('claude', { chat: { project: { name: 'demo' } }, text: 'hi' })) {
    chunks.push(chunk);
  }
  assert.deepEqual(chunks, ['a:', 'hi']);
  const ctx = { chat: { project: { name: 'demo' } }, text: 'yo' };
  assert.equal(await reg.getRuntime('grok').reply(ctx), await getAgent('grok').reply(ctx));
  assert.equal(reg.setPresence('gpt', { status: 'away', detail: 'out' }).presence.status, 'away');
  assert.throws(() => reg.setPresence('gpt', { status: 'nope' }), /unexpected value: nope/);
});

test('whereabouts starts from presence and stays beside it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const reg = registry(dir);
  assert.equal(reg.get('claude').presence.status, 'asleep');
  assert.equal(reg.get('claude').whereabouts, 'porch');
  assert.equal(reg.get('gpt').whereabouts, 'table');
  assert.equal(reg.get('grok').whereabouts, 'table');
  for (const id of ['architect', 'scout', 'steward', 'eggbot']) {
    assert.equal(reg.get(id).presence.status, 'idle');
    assert.equal(reg.get(id).whereabouts, 'porch');
  }

  const away = reg.setPresence('gpt', { status: 'away', detail: 'out' });
  assert.equal(away.presence.status, 'away');
  assert.equal(away.whereabouts, 'porch');
  const back = reg.setPresence('gpt', { status: 'online' });
  assert.equal(back.presence.detail, 'out');
  assert.equal(back.whereabouts, 'table');

  const moved = reg.setPresence('grok', { whereabouts: 'porch' });
  assert.equal(moved.presence.status, 'online');
  assert.equal(moved.presence.detail, 'in the room');
  assert.equal(moved.whereabouts, 'porch');
  const still = reg.setPresence('grok', { status: 'asleep' });
  assert.equal(still.presence.status, 'asleep');
  assert.equal(still.whereabouts, 'porch');
  const sat = reg.setPresence('grok', { whereabouts: 'hearth' });
  assert.equal(sat.presence.status, 'asleep');
  assert.equal(sat.presence.detail, 'in the room');
  assert.equal(sat.whereabouts, 'hearth');
  const desk = reg.setPresence('grok', { whereabouts: 'night-desk' });
  assert.equal(desk.presence.status, 'asleep');
  assert.equal(desk.whereabouts, 'night-desk');
  assert.throws(() => reg.setPresence('grok', { whereabouts: 'kitchen' }), /unexpected value: kitchen/);
  assert.equal(reg.get('grok').presence.status, 'asleep');
  assert.equal(reg.get('grok').whereabouts, 'night-desk');

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'presence.json'), 'utf8'));
  assert.equal(saved.grok.whereabouts, 'night-desk');
  assert.equal(saved.grok.status, 'asleep');
  assert.equal(Object.hasOwn(saved.claude, 'whereabouts'), false);
  assert.equal(Object.hasOwn(saved.gpt, 'whereabouts'), false);

  const again = loadRegistry({
    agentsFile: path.join(root, 'config', 'agents.yaml'),
    gradesFile,
    dataDir: dir,
  });
  assert.equal(again.get('grok').whereabouts, 'night-desk');
  assert.equal(again.get('grok').presence.status, 'asleep');
  assert.equal(again.get('claude').whereabouts, 'porch');
  assert.equal(again.get('gpt').whereabouts, 'table');

  fs.writeFileSync(path.join(dir, 'presence.json'), JSON.stringify({
    gpt: { status: 'online', detail: 'in the room', whereabouts: 'hearth' },
    claude: { status: 'asleep', detail: 'waiting on the Mac hub', whereabouts: 'attic' },
  }));
  const kept = loadRegistry({
    agentsFile: path.join(root, 'config', 'agents.yaml'),
    gradesFile,
    dataDir: dir,
  });
  assert.equal(kept.get('gpt').presence.status, 'online');
  assert.equal(kept.get('gpt').whereabouts, 'hearth');
  assert.equal(kept.get('claude').whereabouts, 'porch');
});

test('mentions prefer the longest name and @all means every agent', () => {
  const agents = [
    { id: 'gpt', name: 'ChatGPT Dot' },
    { id: 'chat', name: 'Chat' },
    { id: 'claude', name: 'Claude Hub' },
  ];
  assert.deepEqual(findMentions('ping @ChatGPT Dot please', agents), ['gpt']);
  assert.deepEqual(findMentions('@claude review', agents), ['claude']);
  assert.deepEqual(findMentions('@all go', agents), ['gpt', 'chat', 'claude']);
  assert.deepEqual(findMentions('no tag', agents), []);
});

test('avatar ink is at least 4.5:1 on any agent colour', () => {
  const luminance = (hex) => {
    const n = Number.parseInt(hex.slice(1), 16);
    const channel = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  for (let r = 0; r < 256; r += 15) {
    for (let g = 0; g < 256; g += 15) {
      for (let b = 0; b < 256; b += 15) {
        const color = `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
        assert.ok(contrast(color, inkFor(color)) >= 4.5, color);
      }
    }
  }
  for (const agent of loadRegistry({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ink-')) }).list()) {
    assert.ok(contrast(agent.color, agent.appearance.ink) >= 4.5, agent.id);
  }
});

test('a guest is named on the roster and has no login', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const agentsFile = path.join(dir, 'agents.yaml');
  fs.copyFileSync(path.join(root, 'config/agents.yaml'), agentsFile);
  fs.appendFileSync(agentsFile, `
- id: ada
  kind: guest
  name: Ada Lovelace
`);
  const reg = loadRegistry({ agentsFile, gradesFile, dataDir: path.join(dir, 'data') });
  const ada = reg.get('ada');
  assert.equal(ada.kind, 'guest');
  assert.equal(ada.name, 'Ada Lovelace');
  assert.equal(ada.role, 'Guest');
  assert.equal(ada.login, null);
  assert.equal(ada.transport, '');
  assert.deepEqual(ada.grades, []);
  assert.equal(ada.appearance.initials, 'AL');
  assert.equal(reg.list().some((agent) => agent.id === 'ada'), true);
  assert.equal(reg.list().filter((agent) => agent.kind === 'agent').length, 7);
  assert.throws(() => reg.systemPrompt('ada'), /no login/);
  assert.throws(() => reg.join('ada'), /no login/);
  assert.throws(() => reg.setReply('ada', () => 'hi'), /no login/);
  assert.throws(() => reg.add({ kind: 'guest', id: 'warren', name: 'Warren' }), /not a guest/);

  const added = reg.add({ kind: 'guest', id: 'beau', name: 'Beau' });
  assert.equal(added.login, null);
  const again = loadRegistry({ agentsFile, gradesFile, dataDir: path.join(dir, 'data') });
  assert.equal(again.get('ada').name, 'Ada Lovelace');
  assert.equal(again.get('beau').kind, 'guest');
  assert.equal(again.get('beau').login, null);
});
