import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry, inkFor } from '../src/agents/registry.js';
import { parseYaml } from '../src/agents/yaml.js';
import { resolveVoice } from '../src/api/lane12-voice.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Voice in config/voices.yaml, color on the agent block. Dot stays Samantha and green, effort low.
const SEATS = [
  { id: 'architect', voice: 'Rishi', color: '#6e8eae' },
  { id: 'scout', voice: 'Moira', color: '#e06ca0' },
  { id: 'steward', voice: 'Karen', color: '#c084fc' },
  { id: 'eggbot', voice: 'Tessa', color: '#5ec8d8' },
  { id: 'gpt', voice: 'Samantha', color: '#3dbe86', effort: 'low' },
];

test('five seats keep their voice and color', () => {
  const voices = parseYaml(fs.readFileSync(path.join(root, 'config/voices.yaml'), 'utf8'));
  const agents = parseYaml(fs.readFileSync(path.join(root, 'config/agents.yaml'), 'utf8'));
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const reg = loadRegistry({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-voices-')) });
  for (const seat of SEATS) {
    assert.equal(voices[seat.id], seat.voice, seat.id);
    assert.equal(resolveVoice(seat.id, voices), seat.voice, seat.id);
    assert.equal(byId.get(seat.id).color, seat.color, seat.id);
    assert.equal(reg.get(seat.id).color, seat.color.toLowerCase(), seat.id);
    const ink = inkFor(seat.color);
    const n = Number.parseInt(seat.color.slice(1), 16);
    const channel = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const lum = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
    const other = ink === '#000000' ? 0 : 1;
    const lighter = Math.max(lum, other);
    const darker = Math.min(lum, other);
    assert.ok((lighter + 0.05) / (darker + 0.05) >= 4.5, seat.id);
  }
  assert.equal(reg.get('gpt').defaultEffort, 'low');
  assert.equal(reg.get('gpt').defaultGrade, 'S');
});
