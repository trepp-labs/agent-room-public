import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';
import { compareAnswers } from '../ui/side-by-side-core.js';

// Side by side: one task sent to several seats at once, answers kept next to each other, and
// Warren's pick. This file keeps the record (side-by-side.json, newest last, capped). The route
// in src/api/extra/side-by-side.js runs the seats. A pick is a local mark only: it never
// approves, spends, posts or contacts anyone (SPEC.md §8: a card never grants a gate).

export const KEEP_RUNS = 40;
export const ANSWER_MAX = 32 * 1024;
const LANE_STATES = new Set(['waiting', 'running', 'done', 'failed', 'stopped']);

function cap(text) {
  const value = String(text ?? '');
  return value.length > ANSWER_MAX ? `${value.slice(0, ANSWER_MAX)}\n[truncated]` : value;
}

export function snippet(text, max = 48) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export function openSideBySide({ dataDir, now = () => Date.now(), keep = KEEP_RUNS, isActive = () => false } = {}) {
  const file = path.join(dataDir, 'side-by-side.json');
  const state = readJson(file, { version: 1, runs: [] });
  if (!Array.isArray(state.runs)) state.runs = [];
  const iso = () => new Date(now()).toISOString();

  function save() {
    if (state.runs.length > keep) state.runs.splice(0, state.runs.length - keep);
    writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
  }

  // A run the room was still answering when it stopped can't finish now. Say so instead of
  // leaving a spinner forever. A late reply that lands in the lane's chat still shows on read.
  let healed = false;
  for (const run of state.runs) {
    if (run.finishedAt || isActive(run.id)) continue;
    for (const lane of run.lanes) {
      if (lane.status === 'waiting' || lane.status === 'running') {
        lane.status = 'failed';
        lane.error = 'The room restarted before this answer came back.';
      }
    }
    run.finishedAt = run.finishedAt ?? run.createdAt;
    healed = true;
  }
  if (healed) save();

  const find = (id) => state.runs.find((run) => run.id === id);

  return {
    file,
    create({ text, lanes }) {
      const run = {
        id: randomUUID(),
        text,
        createdAt: iso(),
        finishedAt: null,
        lanes: lanes.map((lane) => ({
          seat: lane.seat, name: lane.name, color: lane.color ?? null, chatId: lane.chatId ?? null,
          askId: lane.askId ?? null, status: 'waiting', text: '', ms: null, error: null, startedAt: null,
        })),
        pick: null,
      };
      state.runs.push(run);
      save();
      return run;
    },
    get: find,
    list() {
      return state.runs.slice().reverse();
    },
    lane(runId, seat, change) {
      const run = find(runId);
      const lane = run?.lanes.find((row) => row.seat === seat);
      if (!lane) return null;
      Object.assign(lane, change);
      if (!LANE_STATES.has(lane.status)) throw new Error(`unknown lane status: ${lane.status}`);
      if ('text' in change) lane.text = cap(change.text);
      save();
      return lane;
    },
    finish(runId) {
      const run = find(runId);
      if (!run) return null;
      run.finishedAt = iso();
      save();
      return run;
    },
    pick(runId, seat) {
      const run = find(runId);
      if (!run) return null;
      run.pick = seat ? { seat, at: iso() } : null;
      save();
      return run;
    },
    save,
  };
}

// The text a lane shows: the newest agent reply to the task in its chat, so a reply that arrives
// late (a hub ask answered later) still shows up. Replies after Warren's next message in that chat
// belong to the follow-up, not to this run. With no chat or no reply, what the run recorded.
export function laneText(lane, chat) {
  const messages = chat?.messages ?? [];
  const start = messages.findIndex((message) => message.id === lane.askId);
  if (start < 0) return lane.text;
  let latest;
  for (const message of messages.slice(start + 1)) {
    if (message.role === 'user') break;
    if (message.role === 'agent' && typeof message.text === 'string' && message.text) latest = message;
  }
  return latest ? cap(latest.text) : lane.text;
}

export function presentRun(run, chats = []) {
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const lanes = run.lanes.map((lane) => {
    const chat = byId.get(lane.chatId);
    const text = laneText(lane, chat);
    // A failed lane whose chat later got a real reply is done after all.
    const late = text && text !== lane.text && (lane.status === 'failed' || lane.status === 'stopped');
    return { ...lane, text, status: late ? 'done' : lane.status, ...(late && { error: null, late: true }) };
  });
  const summary = compareAnswers(lanes.filter((lane) => lane.status === 'done').map((lane) => ({ seat: lane.seat, name: lane.name, text: lane.text })));
  return { ...run, lanes, summary };
}

export function briefRun(run) {
  return {
    id: run.id,
    title: snippet(run.text, 72),
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    seats: run.lanes.map((lane) => ({ seat: lane.seat, name: lane.name, status: lane.status, ms: lane.ms })),
    pick: run.pick,
  };
}
