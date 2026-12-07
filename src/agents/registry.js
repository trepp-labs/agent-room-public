import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './yaml.js';
import { castBlock } from './cast.js';
import { ROOM_RULES_BLOCK, VISUALS_NOTE, assertRoomRules } from './room-rules.js';
import { formatStanding, openSlate, SlateError } from '../slate/store.js';
import { redactSecrets } from '../transports/redact.js';
import { decisionsBlock } from '../debate/decisions.js';
import { writeAtomic } from '../durable.js';

// Registry interface for other lanes (also documented in docs/agent-api.md):
//
//   const registry = loadRegistry({ agentsFile, gradesFile, dataDir })
//   registry.list()                         public profiles. No model names, no reply function.
//   registry.get(id)                        one public profile, or undefined.
//   registry.add(entry)                     one config-shaped object. Persists. Returns the profile.
//   registry.getRuntime(id)                 { ...profile, reply(ctx) -> Promise<string> }
//   registry.setReply(id, fn)               Lane C transport. fn({ chat, text, agent, signal })
//                                           returns a string, a Promise<string>, or an async iterable of chunks.
//   registry.iterateReply(id, ctx)          async iterable of string chunks (the SSE path).
//   registry.hasReply(id)                   true once a transport is set. Otherwise replies are the stub.
//   registry.resolveGrade(grade)            { grade, model }. In-process only. Never send `model` to a client or a prompt.
//   registry.gradesPublic()                 { effort, grades }. No models.
//   registry.systemPrompt(id)               identity, the visuals note, then room rules. An empty prompt then gets the cast. The slate standing block
//                                           follows, then standing decisions (src/debate/decisions.js). Grade letters only.
//   registry.join(id)                       checks the room-rules block, then returns { id, ok, systemPrompt }.
//   registry.setPresence(id, { status, detail, whereabouts })
//                                          status is online, asleep, idle, or away.
//                                          whereabouts is porch, table, hearth, or
//                                          night-desk, beside presence. Omit it and
//                                          the room stays. A room change does not
//                                          change status.
//
// Inbox plug (lane C) is createInbox / the `inbox` option on createLaneA:
//   { list(agentId), enqueue(agentId, item), ack(agentId, itemId) }
//
// Week-1 `reply({ chat, text })` still works through getRuntime.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(HERE));
const DEFAULT_AGENTS = path.join(ROOT, 'config', 'agents.yaml');
const DEFAULT_GRADES = path.join(ROOT, 'config', 'grades.yaml');

const PRESENCE = ['online', 'asleep', 'idle', 'away'];

// Asleep, away, and idle start on the porch. Online starts at the table.
// Nobody starts at the hearth or the night desk. A saved whereabouts overrides that start.
export function defaultWhereabouts(status) {
  switch (status) {
    case 'online':
      return 'table';
    case 'asleep':
    case 'away':
    case 'idle':
      return 'porch';
    default: {
      const unexpected = status;
      assertNever(unexpected);
    }
  }
}

function readRoom(room) {
  switch (room) {
    case 'porch':
    case 'table':
    case 'hearth':
    case 'night-desk':
      return room;
    default:
      return null;
  }
}

function resolvedWhereabouts(agent) {
  return agent.whereabouts ?? defaultWhereabouts(agent.presence.status);
}

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

// Same slug as the add-agent form (src/ui/app.js). A name is enough for an id.
function slugFromName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
}
const REQUIRED_GRADES = ['S+', 'S', 'A', 'B', 'C', 'D'];
const REQUIRED_EFFORT = ['off', 'low', 'medium', 'high', 'max'];
const PALETTE = ['#d08a4c', '#3dbe86', '#e2b34d', '#7aa2f7', '#e06ca0', '#c084fc', '#5ec8d8'];

function assertNever(value) {
  throw new Error(`unexpected value: ${value}`);
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Pure black or white, split where their contrast is equal, is at least 4.5:1 (WCAG AA) on any colour.
export function inkFor(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  const channel = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const r = channel((n >> 16) & 255);
  const g = channel((n >> 8) & 255);
  const b = channel(n & 255);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.179 ? '#000000' : '#ffffff';
}

function colorFor(id) {
  let hash = 0;
  for (const ch of id) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}

function initialsFrom(name) {
  const parts = name.split(/\s+/).filter(Boolean);
  if (!parts.length) return 'AG';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function loadGrades(file) {
  const doc = parseYaml(fs.readFileSync(file, 'utf8'));
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('grades config must be a map');
  const effort = doc.effort;
  if (!Array.isArray(effort) || REQUIRED_EFFORT.some((level) => !effort.includes(level))) {
    throw new Error(`effort must include ${REQUIRED_EFFORT.join(', ')}`);
  }
  const grades = doc.grades;
  if (!grades || typeof grades !== 'object' || Array.isArray(grades)) throw new Error('grades must be a map');
  for (const grade of REQUIRED_GRADES) {
    const row = grades[grade];
    if (!row || typeof row.model !== 'string' || !row.model.trim()) {
      throw new Error(`grade ${grade} needs a model binding`);
    }
  }
  return { effort: effort.map(String), grades };
}

function asGradeList(value, id) {
  if (Array.isArray(value) && value.length) return value.map(String);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  throw new Error(`agent ${id} needs a grades list`);
}

// A non-empty grades list wins. Otherwise one grade is enough: `grade`, then defaultGrade.
function gradesFrom(entry, id) {
  if (Array.isArray(entry.grades) && entry.grades.length) return entry.grades.map(String);
  if (typeof entry.grades === 'string' && entry.grades.trim()) return [entry.grades.trim()];
  if (entry.grades != null && !Array.isArray(entry.grades) && typeof entry.grades !== 'string') {
    throw new Error(`agent ${id} needs a grades list`);
  }
  return asGradeList(entry.defaultGrade ?? entry.grade, id);
}

export function normalizeEntry(entry, gradesDoc) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('agent entry must be a map');
  const name = String(entry.name ?? '').trim();
  const id = String(entry.id ?? '').trim() || slugFromName(name);
  if (!ID_RE.test(id)) throw new Error(`agent id must be a short lowercase slug, got "${id}"`);
  if (!name) throw new Error(`agent ${id} needs a name`);
  const color = entry.color ? String(entry.color).trim() : colorFor(id);
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error(`agent ${id} color must be #rrggbb`);
  const grades = gradesFrom(entry, id);
  for (const grade of grades) {
    if (!gradesDoc.grades[grade]) throw new Error(`agent ${id} uses unknown grade ${grade}`);
  }
  const defaultGrade = String(entry.defaultGrade ?? grades[0]);
  if (!grades.includes(defaultGrade)) throw new Error(`agent ${id} defaultGrade must be one of its grades`);
  const defaultEffort = String(entry.defaultEffort ?? 'medium');
  if (!gradesDoc.effort.includes(defaultEffort)) throw new Error(`agent ${id} unknown effort ${defaultEffort}`);
  const status = String(entry.presence ?? 'idle');
  switch (status) {
    case 'online':
    case 'asleep':
    case 'idle':
    case 'away':
      break;
    default: {
      const unexpected = status;
      throw new Error(`agent ${id} unknown presence ${unexpected}`);
    }
  }
  const initials = String(entry.initials ?? initialsFrom(name)).trim().slice(0, 3).toUpperCase();
  if (!initials) throw new Error(`agent ${id} needs initials`);
  return {
    id,
    kind: 'agent',
    name,
    transport: String(entry.transport ?? '').trim(),
    initials,
    avatar: entry.avatar ? String(entry.avatar).slice(0, 8) : null,
    color: color.toLowerCase(),
    role: String(entry.role ?? 'Agent').trim() || 'Agent',
    tag: String(entry.tag ?? name).trim() || name,
    grades,
    defaultGrade,
    defaultEffort,
    presence: { status, detail: entry.detail ? String(entry.detail).slice(0, 160) : '' },
    whereabouts: null,
    side: String(entry.side ?? '').trim(),
    tell: String(entry.tell ?? '').trim(),
    fight: String(entry.fight ?? '').trim(),
    toy: String(entry.toy ?? '').trim(),
    extraPrompt: entry.prompt ? String(entry.prompt) : '',
  };
}

export function normalizeGuest(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('guest entry must be a map');
  const id = String(entry.id ?? '').trim();
  if (!ID_RE.test(id)) throw new Error(`guest id must be a short lowercase slug, got "${id}"`);
  if (id === 'warren') throw new Error('warren is not a guest');
  const name = String(entry.name ?? '').trim();
  if (!name) throw new Error(`guest ${id} needs a name`);
  const color = entry.color ? String(entry.color).trim() : colorFor(id);
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error(`guest ${id} color must be #rrggbb`);
  const initials = String(entry.initials ?? initialsFrom(name)).trim().slice(0, 3).toUpperCase();
  if (!initials) throw new Error(`guest ${id} needs initials`);
  const status = String(entry.presence ?? 'idle');
  switch (status) {
    case 'online':
    case 'asleep':
    case 'idle':
    case 'away':
      break;
    default: {
      const unexpected = status;
      throw new Error(`guest ${id} unknown presence ${unexpected}`);
    }
  }
  return {
    id,
    kind: 'guest',
    name,
    transport: '',
    initials,
    avatar: null,
    color: color.toLowerCase(),
    role: 'Guest',
    tag: name,
    grades: [],
    defaultGrade: '',
    defaultEffort: '',
    presence: { status, detail: entry.detail ? String(entry.detail).slice(0, 160) : '' },
    whereabouts: null,
    side: '',
    tell: '',
    fight: '',
    toy: '',
    extraPrompt: '',
  };
}

function normalizeRosterEntry(entry, gradesDoc) {
  const kind = entry?.kind == null || entry.kind === 'agent' ? 'agent' : String(entry.kind);
  switch (kind) {
    case 'agent':
      return normalizeEntry(entry, gradesDoc);
    case 'guest':
      return normalizeGuest(entry);
    default: {
      const unexpected = kind;
      throw new Error(`unknown roster kind: ${unexpected}`);
    }
  }
}

function toStored(agent) {
  if (agent.kind === 'guest') {
    return {
      id: agent.id,
      kind: 'guest',
      name: agent.name,
      initials: agent.initials,
      color: agent.color,
      presence: agent.presence.status,
      detail: agent.presence.detail,
    };
  }
  return {
    id: agent.id,
    kind: 'agent',
    name: agent.name,
    transport: agent.transport,
    initials: agent.initials,
    avatar: agent.avatar,
    color: agent.color,
    role: agent.role,
    tag: agent.tag,
    grades: agent.grades,
    defaultGrade: agent.defaultGrade,
    defaultEffort: agent.defaultEffort,
    presence: agent.presence.status,
    detail: agent.presence.detail,
    side: agent.side || undefined,
    tell: agent.tell || undefined,
    fight: agent.fight || undefined,
    toy: agent.toy || undefined,
    prompt: agent.extraPrompt || undefined,
  };
}

export function toPublic(agent) {
  const ink = inkFor(agent.color);
  return {
    id: agent.id,
    kind: agent.kind,
    name: agent.name,
    transport: agent.transport,
    initials: agent.initials,
    avatar: agent.avatar,
    color: agent.color,
    role: agent.role,
    tag: agent.tag,
    grades: [...agent.grades],
    defaultGrade: agent.defaultGrade,
    defaultEffort: agent.defaultEffort,
    presence: { status: agent.presence.status, detail: agent.presence.detail },
    side: agent.side,
    tell: agent.tell,
    fight: agent.fight,
    whereabouts: resolvedWhereabouts(agent),
    appearance: {
      color: agent.color,
      ink,
      initials: agent.initials,
      avatar: agent.avatar,
      tag: agent.tag,
      badge: agent.tag,
    },
    space: `/#/agents/${agent.id}`,
    ...(agent.kind === 'guest' ? { login: null } : {}),
  };
}

export async function defaultReply({ chat, text, agent }) {
  const name = agent?.name ?? 'agent';
  const project = chat?.project?.name ?? 'this project';
  return `[${name} · stub] got "${text}" in project "${project}". Real ${name} transport lands later.`;
}

function isAsyncIter(value) {
  return Boolean(value) && typeof value[Symbol.asyncIterator] === 'function';
}

function createRegistry(fileEntries, gradesDoc, { dataDir, overlayEntries = [] } = {}) {
  const byId = new Map();
  const order = [];
  const replies = new Map();
  const overlay = [];
  const presenceFile = dataDir ? path.join(dataDir, 'presence.json') : null;
  const overlayFile = dataDir ? path.join(dataDir, 'agents.overlay.json') : null;

  const remember = (agent) => {
    if (byId.has(agent.id)) throw new Error(`duplicate agent id: ${agent.id}`);
    byId.set(agent.id, agent);
    order.push(agent.id);
    if (agent.kind === 'guest') return;
    assertRoomRules(systemPrompt(agent.id, { includeSlate: false }));
  };

  for (const entry of fileEntries) remember(normalizeRosterEntry(entry, gradesDoc));
  for (const entry of overlayEntries) {
    const agent = normalizeRosterEntry(entry, gradesDoc);
    remember(agent);
    overlay.push(toStored(agent));
  }

  if (presenceFile) {
    const saved = readJson(presenceFile, {});
    for (const [id, row] of Object.entries(saved)) {
      const agent = byId.get(id);
      if (!agent || !row || typeof row !== 'object') continue;
      const status = String(row.status ?? agent.presence.status);
      if (!PRESENCE.includes(status)) continue;
      agent.presence = {
        status,
        detail: typeof row.detail === 'string' ? row.detail : agent.presence.detail,
      };
      const room = readRoom(row.whereabouts);
      if (room) agent.whereabouts = room;
    }
  }

  function systemPrompt(id, { includeSlate = true } = {}) {
    const agent = byId.get(id);
    if (!agent) throw new Error(`unknown agent: ${id}`);
    if (agent.kind === 'guest') throw new Error(`${id} is a guest and has no login`);
    const lines = [
      `You are ${agent.name} (${agent.tag}) in Agent Room.`,
      `Role: ${agent.role}.`,
      `Grade: ${agent.defaultGrade}. Effort: ${agent.defaultEffort}.`,
      '',
      VISUALS_NOTE,
      '',
      ROOM_RULES_BLOCK,
    ];
    const extra = agent.extraPrompt || castBlock(agent);
    if (extra) lines.push('', extra);
    if (dataDir && includeSlate) {
      try {
        lines.push('', formatStanding(openSlate({ dataDir }).standing()));
      } catch (err) {
        if (!(err instanceof SlateError)) throw err;
        lines.push('', 'Slate is unavailable.');
      }
      // Standing decisions: rules changed only by a stopped paper or a debate verdict Warren confirmed.
      const decisions = decisionsBlock({ dataDir });
      if (decisions) lines.push('', decisions);
    }
    return lines.join('\n');
  }

  function savePresence() {
    if (!presenceFile) return;
    const out = {};
    for (const id of order) {
      const agent = byId.get(id);
      out[id] = { status: agent.presence.status, detail: agent.presence.detail };
      if (agent.whereabouts) out[id].whereabouts = agent.whereabouts;
    }
    writeAtomic(presenceFile, JSON.stringify(out, null, 2));
  }

  function saveOverlay() {
    if (!overlayFile) return;
    writeAtomic(overlayFile, JSON.stringify(overlay, null, 2));
  }

  const registry = {
    dataDir: dataDir ?? null,
    list() {
      return order.map((id) => toPublic(byId.get(id)));
    },
    get(id) {
      const agent = byId.get(id);
      return agent ? toPublic(agent) : undefined;
    },
    add(entry) {
      const agent = normalizeRosterEntry(entry, gradesDoc);
      remember(agent);
      overlay.push(toStored(agent));
      saveOverlay();
      savePresence();
      return toPublic(agent);
    },
    getRuntime(id) {
      const agent = byId.get(id);
      if (!agent) return undefined;
      return {
        ...toPublic(agent),
        reply(ctx) {
          return registry.completeReply(id, ctx ?? {});
        },
      };
    },
    listRuntime() {
      return order.map((id) => registry.getRuntime(id));
    },
    // True once a transport is installed. Without one, a reply is the labelled stub.
    hasReply(id) {
      return replies.has(id);
    },
    setReply(id, fn) {
      const agent = byId.get(id);
      if (!agent) throw new Error(`unknown agent: ${id}`);
      if (agent.kind === 'guest') throw new Error(`${id} is a guest and has no login`);
      if (typeof fn !== 'function') throw new Error('reply must be a function');
      replies.set(id, fn);
    },
    async *iterateReply(id, ctx) {
      const agent = byId.get(id);
      if (!agent) throw new Error(`unknown agent: ${id}`);
      if (agent.kind === 'guest') throw new Error(`${id} is a guest and has no login`);
      const fn = replies.get(id) ?? defaultReply;
      try {
        const out = await fn({ ...ctx, agent: toPublic(agent) });
        if (isAsyncIter(out)) {
          yield* out;
        } else {
          if (typeof out !== 'string') throw new Error('reply must be a string or a stream of strings');
          yield out;
        }
      } catch (err) {
        const name = id === 'claude' ? 'Claude' : agent.name;
        const reason = redactSecrets(err?.message || String(err ?? 'transport failed'));
        throw new Error(`${name} isn't connected: ${reason}`);
      }
    },
    async completeReply(id, ctx) {
      let text = '';
      for await (const chunk of registry.iterateReply(id, ctx)) {
        if (typeof chunk !== 'string') throw new Error('reply chunks must be strings');
        text += chunk;
      }
      return text;
    },
    resolveGrade(grade) {
      const row = gradesDoc.grades[grade];
      if (!row) throw new Error(`unknown grade: ${grade}`);
      return { grade, model: row.model };
    },
    gradesPublic() {
      return {
        effort: [...gradesDoc.effort],
        grades: Object.keys(gradesDoc.grades),
      };
    },
    systemPrompt,
    join(id) {
      const prompt = systemPrompt(id);
      assertRoomRules(prompt);
      return { id, ok: true, systemPrompt: prompt };
    },
    setPresence(id, input = {}) {
      const agent = byId.get(id);
      if (!agent) throw new Error(`unknown agent: ${id}`);
      const status = String(input.status ?? agent.presence.status);
      switch (status) {
        case 'online':
        case 'asleep':
        case 'idle':
        case 'away':
          break;
        default: {
          const unexpected = status;
          assertNever(unexpected);
        }
      }
      let whereabouts = agent.whereabouts;
      if (input.whereabouts !== undefined) {
        const room = readRoom(String(input.whereabouts));
        if (!room) assertNever(String(input.whereabouts));
        whereabouts = room;
      }
      const detail = input.detail === undefined ? agent.presence.detail : String(input.detail).slice(0, 160);
      agent.presence = { status, detail };
      agent.whereabouts = whereabouts;
      savePresence();
      return toPublic(agent);
    },
  };

  return registry;
}

export function loadRegistry({
  agentsFile = DEFAULT_AGENTS,
  gradesFile = DEFAULT_GRADES,
  dataDir,
  env = process.env,
} = {}) {
  const gradesDoc = loadGrades(gradesFile);
  const listed = parseYaml(fs.readFileSync(agentsFile, 'utf8'));
  if (!Array.isArray(listed)) throw new Error('agents config must be a list of agents');
  const extra = dataDir ? readJson(path.join(dataDir, 'agents.overlay.json'), []) : [];
  if (!Array.isArray(extra)) throw new Error('agents overlay must be a list');
  const dot = listed.find(({ id }) => id === 'gpt');
  if (dot?.transport === 'codex-cli' && env.AGENT_ROOM_DOT_TRANSPORT === 'mcp-events') dot.transport = 'mcp-events';
  return createRegistry(listed, gradesDoc, { dataDir, overlayEntries: extra });
}

export { assertRoomRules, ROOM_RULES_BLOCK, PRESENCE };
