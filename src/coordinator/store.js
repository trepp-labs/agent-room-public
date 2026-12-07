import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../durable.js';

const GATES = { spend: false, contact: false, share: false };

export function freshState() {
  return {
    settings: { everyoneResponds: false, killed: false, budgetEnabled: false, caps: {} },
    tasks: {},
    cards: {},
    notes: [],
    summaries: [],
    joined: [],
    // A card can never grant one of these. Nothing in this store sets them true.
    gates: { ...GATES },
  };
}

function hydrate(raw) {
  const base = freshState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    settings: { ...base.settings, ...(raw.settings ?? {}) },
    tasks: raw.tasks && typeof raw.tasks === 'object' ? raw.tasks : {},
    cards: raw.cards && typeof raw.cards === 'object' ? raw.cards : {},
    notes: Array.isArray(raw.notes) ? raw.notes : [],
    summaries: Array.isArray(raw.summaries) ? raw.summaries : [],
    joined: Array.isArray(raw.joined) ? raw.joined : [],
    gates: { ...GATES },
  };
}

export function openStore(dataDir) {
  const file = path.join(dataDir, 'coordinator.json');
  fs.mkdirSync(dataDir, { recursive: true });
  const state = hydrate(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);
  const save = () => {
    state.gates = { ...GATES };
    for (const card of Object.values(state.cards)) card.grantsGate = false;
    const json = JSON.stringify(state, null, 2);
    writeAtomic(file, json);
  };

  // The task check, change and durable write run in one turn of the room server.
  function updateTask(task, change) {
    const next = structuredClone(task);
    change(next);
    state.tasks[task.id] = next;
    try {
      save();
    } catch (err) {
      state.tasks[task.id] = task;
      throw err;
    }
    return next;
  }

  return { file, state, save, updateTask };
}
