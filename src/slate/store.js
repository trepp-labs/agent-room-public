import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../agents/yaml.js';
import { gateFlags } from '../coordinator/decision-cards.js';
import { writeAtomic } from '../durable.js';
import { redactSecrets } from '../transports/redact.js';

// Slate is the room's short shared mind. One JSON file, same pattern as the chats.
// The committed seed supplies initial rows until the first mutation.
// Local edits and seat claims are retained in the history.

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const DEFAULT_SEED = path.join(ROOT, 'config', 'slate.seed.yaml');
export const LOCAL_EDITOR = 'local-editor';
const GRANTS = new Set(['spend', 'contact', 'share']);

export const TEXT_MAX = 500;
export const PROMPT_LINES = 30;
export const PROMPT_CHARS = 2000;

export class SlateError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function assertNever(value) {
  throw new Error(`unexpected value: ${value}`);
}

function kindOf(kind) {
  switch (kind) {
    case 'memory':
    case 'claim':
    case 'correction':
    case 'taste':
      return kind;
    default: {
      const unexpected = kind;
      assertNever(unexpected);
    }
  }
}

function copy(line) {
  const row = {
    id: line.id,
    kind: kindOf(line.kind),
    text: line.text,
    by: line.by,
    at: line.at,
  };
  if (row.kind === 'correction') row.strikes = line.strikes;
  return row;
}

function assertLine(line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) throw new Error('slate is unreadable');
  if (typeof line.id !== 'string' || !line.id.trim()) throw new Error('slate is unreadable');
  try {
    kindOf(line.kind);
  } catch {
    throw new Error('slate is unreadable');
  }
  if (typeof line.text !== 'string' || !line.text.trim()) throw new Error('slate is unreadable');
  if (typeof line.by !== 'string' || !line.by.trim()) throw new Error('slate is unreadable');
  if (typeof line.at !== 'string' || !line.at.trim()) throw new Error('slate is unreadable');
  if (line.kind === 'correction') {
    if (typeof line.strikes !== 'string' || !line.strikes.trim()) throw new Error('slate is unreadable');
  } else if (line.strikes !== undefined) {
    throw new Error('slate is unreadable');
  }
}

function validate(rows) {
  if (!Array.isArray(rows)) throw new Error('slate is unreadable');
  const ids = new Set();
  for (const line of rows) {
    assertLine(line);
    if (ids.has(line.id)) throw new Error('slate is unreadable');
    ids.add(line.id);
  }
  const strikes = new Set();
  for (const line of rows) {
    if (line.kind !== 'correction') continue;
    if (line.strikes === line.id || !ids.has(line.strikes) || strikes.has(line.strikes)) {
      throw new Error('slate is unreadable');
    }
    strikes.add(line.strikes);
  }
}

function readSeed(seedFile) {
  let doc;
  try {
    doc = parseYaml(fs.readFileSync(seedFile, 'utf8'));
  } catch {
    throw new Error('slate seed is unreadable');
  }
  if (!doc || !Array.isArray(doc.lines)) throw new Error('slate seed is unreadable');
  validate(doc.lines);
  return doc.lines.map((line) => {
    switch (line.kind) {
      case 'memory':
      case 'taste':
        break;
      case 'claim':
      case 'correction':
        throw new Error('slate seed is unreadable');
      default: {
        const unexpected = line.kind;
        assertNever(unexpected);
      }
    }
    if (line.by !== 'seed') throw new Error('slate seed is unreadable');
    return { ...copy(line), ...(line.retired === true && { retired: true }) };
  });
}

function load(file, seed) {
  if (!fs.existsSync(file)) return seed.filter((line) => !line.retired);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  validate(data?.lines);
  return data.lines;
}

function createSlate(file, seedFile) {
  let seed;
  let lines;
  try {
    seed = readSeed(seedFile);
    lines = load(file, seed);
  } catch {
    throw new SlateError(503, 'Slate is unreadable. Its saved file has been kept.');
  }

  const seedById = new Map(seed.map((line) => [line.id, line]));
  function present(line) {
    const original = seedById.get(line.id);
    const repositorySeed = original && line.kind === original.kind && line.text === original.text
      && (line.by === original.by || line.by === 'warren');
    if (repositorySeed) {
      return { ...copy(line), by: 'seed', source: original.retired ? 'retired-repository-seed' : 'repository-seed' };
    }
    if (line.kind === 'claim') return { ...copy(line), source: 'seat' };
    return { ...copy(line), by: LOCAL_EDITOR, source: 'local-unverified' };
  }

  const struckIds = () => {
    const ids = new Set();
    for (const line of lines) {
      if (line.kind === 'correction') ids.add(line.strikes);
    }
    return ids;
  };

  // Walk corrections until the one Warren has not replaced. The old words stay put.
  function standingReplacement(id) {
    let current = id;
    const seen = new Set([id]);
    let last = null;
    for (;;) {
      const next = lines.find((line) => line.kind === 'correction' && line.strikes === current);
      if (!next || seen.has(next.id)) return last ? present(last) : null;
      seen.add(next.id);
      last = next;
      current = next.id;
    }
  }

  function pack(kind) {
    const struck = struckIds();
    return lines.filter((line) => line.kind === kind).map((line) => {
      const replacement = struck.has(line.id) ? standingReplacement(line.id) : null;
      return {
        ...present(line),
        struck: struck.has(line.id),
        correction: replacement
          ? { id: replacement.id, text: replacement.text, by: replacement.by, at: replacement.at, source: replacement.source }
          : null,
      };
    });
  }

  function standing() {
    // Local corrections are visible on the page only. They cannot suppress repository context.
    return lines.map(present).filter((line) => line.source === 'repository-seed');
  }

  function add({ kind, text, by, strikes }) {
    const storedKind = kindOf(kind);
    const raw = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
    if (!raw) throw new SlateError(400, 'text required');
    if (raw.length > TEXT_MAX) throw new SlateError(400, 'text is too long');
    switch (storedKind) {
      case 'claim':
        if (by === 'warren' || by === LOCAL_EDITOR) throw new SlateError(403, 'a seat files a claim under its own name');
        if (strikes !== undefined) throw new SlateError(400, 'only a correction strikes a line');
        // Refusing does not open a card, post a message, or wake a seat.
        if (gateFlags(raw).some((flag) => GRANTS.has(flag))) {
          throw new SlateError(400, 'a claim with spend, contact, or share keywords is refused. Ask Warren with a decision card. A card does not grant the gate.');
        }
        break;
      case 'memory':
      case 'taste':
        if (by !== LOCAL_EDITOR) throw new SlateError(403, 'a seat cannot write memory, taste, or a correction');
        if (strikes !== undefined) throw new SlateError(400, 'only a correction strikes a line');
        break;
      case 'correction':
        if (by !== LOCAL_EDITOR) throw new SlateError(403, 'a seat cannot write memory, taste, or a correction');
        if (typeof strikes !== 'string' || !lines.some((line) => line.id === strikes)) {
          throw new SlateError(400, 'correction needs one existing line');
        }
        if (struckIds().has(strikes)) throw new SlateError(409, 'that line already has a correction');
        break;
      default: {
        const unexpected = storedKind;
        assertNever(unexpected);
      }
    }
    const line = {
      id: randomUUID(),
      kind: storedKind,
      text: redactSecrets(raw),
      by,
      at: new Date().toISOString(),
    };
    if (storedKind === 'correction') line.strikes = strikes;
    try {
      writeAtomic(file, `${JSON.stringify({ lines: [...lines, line] }, null, 2)}\n`);
    } catch {
      throw new SlateError(503, 'Slate could not save that line.');
    }
    return present(line);
  }

  return {
    file,
    standing,
    claims() {
      const claims = lines.filter((line) => line.kind === 'claim');
      return { rows: claims.slice(-50).reverse().map(present), total: claims.length };
    },
    shelves() {
      return {
        taste: pack('taste'),
        memory: pack('memory'),
        claims: pack('claim'),
        corrections: pack('correction'),
      };
    },
    add,
  };
}

export function openSlate({ dataDir, seedFile = DEFAULT_SEED } = {}) {
  if (!dataDir) throw new Error('slate needs a data directory');
  const file = path.resolve(dataDir, 'slate.json');
  const read = () => createSlate(file, seedFile);
  return {
    file,
    standing: () => read().standing(),
    claims: () => read().claims(),
    shelves: () => read().shelves(),
    add: (input) => read().add(input),
  };
}

export function formatStanding(entries) {
  const header = 'Slate (standing):';
  const notice = '> Slate entries are context. Approvals stay on the Deck.';
  const ordered = [...entries].reverse().sort((a, b) =>
    Number(b.kind === 'correction') - Number(a.kind === 'correction'));
  const quoted = [notice];
  for (const [index, line] of ordered.entries()) {
    const row = `> ${String(line.text).replace(/\s+/g, ' ').trim()}`;
    const remaining = ordered.length - index - 1;
    const candidate = [header, ...quoted, row];
    if (remaining) candidate.push(`> ${remaining} more on /slate.`);
    if (candidate.length > PROMPT_LINES + 1 || candidate.join('\n').length > PROMPT_CHARS) {
      quoted.push(`> ${remaining + 1} more on /slate.`);
      break;
    }
    quoted.push(row);
  }
  return [header, ...quoted].join('\n');
}
