import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpError, rejectUnknown, agentId, requiredText } from './errors.js';
import { ROOM_RULES_BLOCK, VISUALS_NOTE } from '../agents/room-rules.js';
import { openStore } from './store.js';
import { createLeases } from './leases.js';
import { claimStale } from './stale-claim.js';
import { handoffOf } from './handoff.js';
import { claimDue, claimResult, expireClaim, publicClaim } from './lane10-expiring-claims.js';
import { BANNER, DECK_URL, GATE_KINDS, gateFlags } from './decision-cards.js';
import { redactSecrets } from '../transports/redact.js';
import { oneLine, refuseHeld, STEP_MAX, UNBLOCK_MAX } from './slip-hold.js';

const DEFAULT_TTL = 5 * 60 * 1000;
const MAX_TTL = 60 * 60 * 1000;
const MIN_TTL = 10;
const CARD_GATE = 'a card cannot grant a gate';
const CLOSED = { spend: false, contact: false, share: false };

const iso = (ms) => new Date(ms).toISOString();
const FOLDER_LIMIT = 1024;

// A lease may name a folder. The room checks that the directory is there.
// It does not read the directory, launch it, or schedule anything that would.
function folderPointer(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'folder must be a path');
  const raw = value.replaceAll('\0', '').trim();
  if (!raw || raw.length > FOLDER_LIMIT) throw new HttpError(400, 'folder must be a path');
  const folder = path.resolve(raw);
  let stat;
  try {
    stat = fs.statSync(folder, { throwIfNoEntry: false });
  } catch {
    throw new HttpError(400, 'not a folder');
  }
  if (!stat?.isDirectory()) throw new HttpError(400, 'not a folder');
  return folder;
}

function tokenOk(held, given) {
  if (typeof held !== 'string' || typeof given !== 'string') return false;
  const a = Buffer.from(held);
  const b = Buffer.from(given);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function ttlOf(value, fallback) {
  const ttl = value == null ? fallback : Number(value);
  if (!Number.isInteger(ttl) || ttl < MIN_TTL || ttl > MAX_TTL) throw new HttpError(400, 'ttlMs out of range');
  return ttl;
}

export class Coordinator {
  constructor({ dataDir, registry, now = () => Date.now(), leaseTimers }) {
    if (!registry?.resolveGrade || !registry?.gradesPublic || !registry?.get) {
      throw new Error('coordinator needs the room registry');
    }
    this.now = now;
    this.registry = registry;
    const store = openStore(dataDir);
    this.state = store.state;
    this.#saveStore = store.save;
    for (const task of Object.values(this.state.tasks)) {
      if (task.status === 'claimed' && task.claim) this.#claimedTaskIds.add(task.id);
    }
    this.#updateTask = (task, change) => {
      const next = store.updateTask(task, change);
      this.#trackClaim(next);
      return next;
    };
    this.events = [];
    this.seq = 0;
    this.subs = new Set();
    this.streams = new Set();
    this.waiters = new Set();
    this.#sweepClaims();
    let sweepFailed = false;
    this.leases = createLeases(() => {
      try {
        this.#sweepClaims();
        sweepFailed = false;
      } catch {
        if (!sweepFailed) console.error('Could not save expired room claims');
        sweepFailed = true;
      }
    }, leaseTimers);
  }

  #claimedTaskIds = new Set();
  #saveStore;
  #updateTask;

  close() {
    this.leases.close();
    for (const res of [...this.streams]) {
      try { res.end(); } catch { /* already gone */ }
    }
    this.streams.clear();
    for (const stop of [...this.waiters]) stop();
    this.subs.clear();
  }

  stream(req, res) {
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    // One preface so the headers leave the socket. Nothing is written again until an event.
    res.write(': open\n\n');
    const last = Number(req.headers['last-event-id'] ?? -1);
    for (const event of this.events) {
      if (event.seq > last) this.#write(res, event);
    }
    const sub = (event) => this.#write(res, event);
    this.subs.add(sub);
    this.streams.add(res);
    const drop = () => {
      this.subs.delete(sub);
      this.streams.delete(res);
    };
    req.on('close', drop);
    res.on('close', drop);
  }

  #write(res, event) {
    if (res.writableEnded) return;
    res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  #emit(event) {
    const full = { seq: ++this.seq, at: iso(this.now()), ...event };
    this.events.push(full);
    if (this.events.length > 500) this.events.shift();
    for (const sub of this.subs) {
      try { sub(full); } catch { /* one listener must not stall the others */ }
    }
  }

  #commit(events, { tasks = [], ...changes }) {
    const previous = { ...this.state };
    const previousTasks = tasks.map(({ id }) => [id, this.state.tasks[id]]);
    Object.assign(this.state, changes);
    for (const task of tasks) this.state.tasks[task.id] = task;
    try {
      this.#saveStore();
    } catch (err) {
      Object.assign(this.state, previous);
      for (const [id, task] of previousTasks) {
        if (task === undefined) delete this.state.tasks[id];
        else this.state.tasks[id] = task;
      }
      throw err;
    }
    for (const task of tasks) this.#trackClaim(task);
    for (const event of events) this.#emit(event);
  }

  #touch(task) {
    task.updatedAt = iso(this.now());
  }

  #pub(task) {
    return {
      id: task.id,
      title: task.title,
      agent: task.agent,
      grade: task.grade,
      effort: task.effort,
      route: publicRoute(task.route),
      needs: task.needs,
      status: task.status,
      handoff: handoffOf(task),
      progress: task.progress,
      result: task.result,
      blockedOn: task.blockedOn,
      ...(task.slip && { slip: { ...task.slip } }),
      claim: task.claim
        ? { ...publicClaim(task.claim), epoch: task.claim.epoch, leasedUntil: iso(task.claim.leasedUntil) }
        : null,
      claimExpiredAt: task.status === 'ready' ? task.claimExpiredAt ?? null : null,
      holder: this.#seatName(task.claim?.agent ?? task.agent),
      folder: typeof task.folder === 'string' ? task.folder : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  }

  #seatName(id) {
    if (typeof id !== 'string' || !id) return null;
    const name = this.registry.get(id)?.name;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  }

  #pubCard(card) {
    return {
      id: card.id,
      kind: card.kind,
      prompt: card.prompt,
      options: card.options,
      addressedTo: card.addressedTo,
      from: card.from ?? null,
      status: card.status,
      answer: card.answer,
      answeredBy: card.answeredBy,
      createdAt: card.createdAt,
      answeredAt: card.answeredAt,
      sittingId: card.sittingId ?? null,
      ...(card.meta && { meta: card.meta }),
      grantsGate: false,
      gates: { ...CLOSED },
      gateFlags: card.gateFlags ?? [],
      banner: card.gateFlags?.length ? BANNER : null,
      deckUrl: card.gateFlags?.length ? DECK_URL : null,
    };
  }

  #task(id) {
    if (!Object.hasOwn(this.state.tasks, id)) throw new HttpError(404, 'no such task');
    return this.state.tasks[id];
  }

  #card(id) {
    const card = this.state.cards[id];
    if (!card) throw new HttpError(404, 'no such card');
    return card;
  }

  #needsMet(task, completedId) {
    return task.needs.every((id) => id === completedId || this.state.tasks[id]?.status === 'done');
  }

  #unmet(task) {
    return task.needs.filter((id) => this.state.tasks[id]?.status !== 'done');
  }

  #expireIfDue(task, now) {
    if (!claimDue(task, now)) return false;
    const next = this.#updateTask(task, (draft) => expireClaim(draft, now));
    this.#emit({ type: 'task.expired', task: this.#pub(next), agent: task.claim.agent });
    return true;
  }

  #trackClaim(task) {
    if (task.status === 'claimed' && task.claim) this.#claimedTaskIds.add(task.id);
    else this.#claimedTaskIds.delete(task.id);
  }

  #sweepClaims() {
    if (this.#claimedTaskIds.size === 0) return;
    const now = this.now();
    let firstError;
    for (const id of this.#claimedTaskIds) {
      try {
        this.#expireIfDue(this.state.tasks[id], now);
      } catch (err) {
        firstError ??= err;
      }
    }
    if (firstError) throw firstError;
  }

  #profile(id) {
    const profile = this.registry.get(id);
    if (!profile) throw new HttpError(400, `unknown agent: ${id}`);
    return profile;
  }

  // Grade comes from registry.resolveGrade. The model stays in this function.
  #bind(grade, effort, agent) {
    const profile = agent == null ? null : this.#profile(agent);
    let resolved;
    try {
      resolved = this.registry.resolveGrade(grade);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    if (!resolved || typeof resolved.model !== 'string' || !resolved.model.trim() || resolved.grade !== grade) {
      throw new HttpError(400, `unknown grade: ${grade}`);
    }
    if (profile && !profile.grades.includes(resolved.grade)) {
      throw new HttpError(400, `agent ${profile.id} does not take grade ${resolved.grade}`);
    }
    const levels = this.registry.gradesPublic().effort;
    if (!levels.includes(effort)) throw new HttpError(400, `unknown effort: ${effort}`);
    return {
      grade: resolved.grade,
      effort,
      binding: { id: `${resolved.grade}.${effort}`, run: effort !== 'off' },
    };
  }

  #room() {
    const everyoneResponds = this.state.settings.everyoneResponds;
    return {
      everyoneResponds,
      mentionGate: !everyoneResponds,
      killed: this.state.settings.killed,
      budgetEnabled: this.state.settings.budgetEnabled,
      rules: ROOM_RULES_BLOCK,
      visuals: VISUALS_NOTE,
      notes: this.state.notes,
      joined: this.state.joined,
    };
  }

  #budgetView({ budgetEnabled, caps } = this.state.settings) {
    if (!budgetEnabled) return { enabled: false, caps: null, summaries: [] };
    return {
      enabled: true,
      caps,
      summaries: this.state.summaries,
    };
  }

  #note(text) {
    const note = { id: randomUUID(), at: iso(this.now()), text };
    return { note, notes: [...this.state.notes.slice(-99), note] };
  }

  snapshot() {
    this.#sweepClaims();
    return {
      room: this.#room(),
      tasks: Object.values(this.state.tasks).map((task) => this.#pub(task)),
      cards: Object.values(this.state.cards).map((card) => this.#pubCard(card)),
      gates: { ...CLOSED },
      budget: this.#budgetView(),
    };
  }

  room() {
    return this.#room();
  }

  gates() {
    return { ...CLOSED };
  }

  gradesView() {
    const pub = this.registry.gradesPublic();
    return { effort: [...pub.effort], grades: [...pub.grades] };
  }

  route(body) {
    rejectUnknown(body, ['agent', 'grade', 'effort']);
    const agent = body.agent == null ? null : agentId(body.agent);
    const resolved = this.#bind(body.grade, body.effort, agent);
    const display = agent ? `${agent} · ${resolved.grade} · ${resolved.effort}` : `${resolved.grade} · ${resolved.effort}`;
    return { agent, grade: resolved.grade, effort: resolved.effort, display, binding: resolved.binding };
  }

  listTasks(filter = {}) {
    this.#sweepClaims();
    return Object.values(this.state.tasks)
      .filter((task) => !filter.status || task.status === filter.status)
      .filter((task) => !filter.agent || task.agent === filter.agent)
      .map((task) => this.#pub(task));
  }

  getTask(id) {
    this.#expireIfDue(this.#task(id), this.now());
    return this.#pub(this.#task(id));
  }

  listClaims() {
    this.#sweepClaims();
    return { claims: Object.values(this.state.tasks)
      .filter((task) => task.status === 'claimed' && task.claim)
      .map((task) => ({ taskId: task.id, ...publicClaim(task.claim) })) };
  }

  createTask(body) {
    rejectUnknown(body, ['title', 'agent', 'grade', 'effort', 'needs', 'folder']);
    // A title is free text that lands in coordinator.json, so a secret in it is stored redacted, like a slip note.
    const title = requiredText(redactSecrets(requiredText(body.title, 'title', 500)), 'title', 500);
    const folder = folderPointer(body.folder);
    const agent = body.agent == null ? null : agentId(body.agent);
    const resolved = this.#bind(body.grade, body.effort, agent);
    const needs = body.needs ?? [];
    if (!Array.isArray(needs) || needs.length > 50 || needs.some((id) => typeof id !== 'string')) {
      throw new HttpError(400, 'needs must be a list of task ids');
    }
    const unique = [...new Set(needs)];
    for (const id of unique) {
      const needed = this.state.tasks[id];
      if (!needed) throw new HttpError(400, `unknown need: ${id}`);
      if (needed.status === 'canceled' || needed.status === 'failed') {
        throw new HttpError(400, `need is ${needed.status}: ${id}`);
      }
    }
    const now = iso(this.now());
    const task = {
      id: randomUUID(),
      title,
      agent,
      grade: resolved.grade,
      effort: resolved.effort,
      route: {
        grade: resolved.grade,
        effort: resolved.effort,
        bindingId: resolved.binding.id,
        run: resolved.binding.run,
      },
      needs: unique,
      status: unique.every((id) => this.state.tasks[id].status === 'done') ? 'ready' : 'waiting',
      claim: null,
      claimEpoch: 0,
      progress: 0,
      result: null,
      blockedOn: null,
      folder,
      createdAt: now,
      updatedAt: now,
    };
    const events = [{ type: 'task.created', task: this.#pub(task) }];
    if (task.status === 'ready') events.push({ type: 'task.ready', task: this.#pub(task) });
    this.#commit(events, { tasks: [task] });
    return this.#pub(task);
  }

  claim(id, body) {
    rejectUnknown(body, ['agent', 'ttlMs', 'step']);
    if (this.state.settings.killed) throw new HttpError(409, 'killed');
    const task = this.#task(id);
    const agent = agentId(body.agent);
    const step = body.step == null ? null : oneLine(body.step, 'step', STEP_MAX);
    const profile = this.#profile(agent);
    if (task.agent && task.agent !== agent) throw new HttpError(403, 'assigned', { agent: task.agent });
    if (!task.agent && !profile.grades.includes(task.grade)) {
      throw new HttpError(403, `agent ${agent} does not take grade ${task.grade}`);
    }
    refuseHeld(this.state.tasks, { agent, taskId: task.id, step });
    let expired;
    const next = this.#updateTask(task, (draft) => {
      const now = this.now();
      if (claimDue(draft, now)) {
        expireClaim(draft, now);
        expired = this.#pub(draft);
      }
      if (draft.status === 'claimed') throw new HttpError(409, 'claimed', { claim: publicClaim(draft.claim) });
      if (draft.status === 'done' || draft.status === 'failed' || draft.status === 'canceled') {
        throw new HttpError(409, `task ${draft.status}`);
      }
      if (draft.status === 'blocked') throw new HttpError(409, 'blocked');
      if (draft.status === 'stopped') throw new HttpError(409, 'killed');
      const waiting = this.#unmet(draft);
      if (waiting.length) throw new HttpError(409, 'needs', { waiting });
      if (!draft.route.run) throw new HttpError(409, 'effort off');
      const ttl = ttlOf(body.ttlMs, DEFAULT_TTL);
      const epoch = (draft.claimEpoch ?? 0) + 1;
      draft.claimEpoch = epoch;
      draft.claim = { agent, epoch, token: randomBytes(32).toString('hex'), ttlMs: ttl, leasedUntil: now + ttl };
      draft.claimExpiredAt = null;
      draft.status = 'claimed';
      draft.updatedAt = iso(now);
    });
    if (expired) this.#emit({ type: 'task.expired', task: expired, agent: task.claim.agent });
    const view = this.#pub(next);
    this.#emit({ type: 'task.claimed', task: view });
    return claimResult(view, next.claim);
  }

  #hold(id, token, now = this.now()) {
    if (this.state.settings.killed) throw new HttpError(409, 'killed');
    const task = this.#task(id);
    if (this.#expireIfDue(task, now) || !task.claim || !tokenOk(task.claim.token, token)) {
      throw new HttpError(409, 'claim lost');
    }
    return task;
  }

  renew(id, body) {
    rejectUnknown(body, ['token', 'ttlMs']);
    const now = this.now();
    const task = this.#hold(id, body.token, now);
    const ttl = ttlOf(body.ttlMs, task.claim.ttlMs);
    const next = this.#updateTask(task, (draft) => {
      draft.claim.ttlMs = ttl;
      draft.claim.leasedUntil = Math.max(task.claim.leasedUntil, now + ttl);
      draft.updatedAt = iso(now);
    });
    const view = this.#pub(next);
    this.#emit({ type: 'task.renewed', task: view });
    return claimResult(view, next.claim);
  }

  release(id, body) {
    rejectUnknown(body, ['token']);
    const task = this.#hold(id, body.token);
    const next = this.#updateTask(task, (draft) => {
      draft.claim = null;
      draft.status = 'ready';
      this.#touch(draft);
    });
    const view = this.#pub(next);
    this.#emit({ type: 'task.released', task: view });
    this.#emit({ type: 'task.ready', task: view });
    return { ok: true, task: view };
  }

  // Warren frees a claim the stuck detector calls stale. The rule is checked again here, so a seat
  // that came back keeps its claim. The epoch moves on, so the old token can no longer renew or complete.
  releaseStale(id, body) {
    rejectUnknown(body, ['by']);
    const by = agentId(body.by, 'by');
    const now = this.now();
    if (this.#expireIfDue(this.#task(id), now)) throw new HttpError(409, 'claim expired');
    const task = this.#task(id);
    if (!claimStale(this.#pub(task), now)) {
      throw new HttpError(409, task.claim ? 'claim is live' : 'not claimed');
    }
    const holder = task.claim.agent;
    const next = this.#updateTask(task, (draft) => {
      draft.claim = null;
      draft.claimEpoch = (draft.claimEpoch ?? 0) + 1;
      draft.status = 'ready';
      this.#touch(draft);
    });
    const view = this.#pub(next);
    this.#emit({ type: 'task.released', task: view, agent: holder, by });
    this.#emit({ type: 'task.ready', task: view });
    return { ok: true, task: view };
  }

  // The holder has finished the run. The lease ends. The work sits in review until someone accepts it.
  review(id, body) {
    rejectUnknown(body, ['token']);
    const held = this.#hold(id, body.token);
    const task = { ...held, claim: null, status: 'review' };
    this.#touch(task);
    const view = this.#pub(task);
    this.#commit([{ type: 'task.review', task: view }], { tasks: [task] });
    return { task: view };
  }

  // Accept is the only step from review to done. A live lease is not required: review already dropped it.
  accept(id, body) {
    rejectUnknown(body, ['result']);
    const current = this.#task(id);
    if (current.status !== 'review') throw new HttpError(409, 'not in review');
    const result = body.result == null ? null : requiredText(body.result, 'result', 2000);
    return this.#commitDone(current, result);
  }

  complete(id, body) {
    rejectUnknown(body, ['token', 'result']);
    const held = this.#hold(id, body.token);
    const result = body.result == null ? null : requiredText(body.result, 'result', 2000);
    return this.#commitDone(held, result);
  }

  #commitDone(current, result) {
    const task = { ...current, claim: null, status: 'done', progress: 100, result };
    this.#touch(task);
    const ready = [];
    for (const other of Object.values(this.state.tasks)) {
      if (other.status !== 'waiting' || !other.needs.includes(task.id)) continue;
      if (!this.#needsMet(other, task.id)) continue;
      const next = { ...other, status: 'ready' };
      this.#touch(next);
      ready.push(next);
    }
    const events = [{ type: 'task.done', task: this.#pub(task) }];
    for (const other of ready) events.push({ type: 'task.ready', task: this.#pub(other) });
    this.#commit(events, { tasks: [task, ...ready] });
    return { task: this.#pub(task), ready: ready.map((other) => other.id) };
  }

  fail(id, body) {
    rejectUnknown(body, ['token', 'reason']);
    const held = this.#hold(id, body.token);
    const result = requiredText(body.reason, 'reason', 2000);
    const task = { ...held, claim: null, status: 'failed', result };
    this.#touch(task);
    this.#commit([{ type: 'task.failed', task: this.#pub(task) }], { tasks: [task] });
    return { task: this.#pub(task) };
  }

  cancel(id, body) {
    rejectUnknown(body, ['reason']);
    const current = this.#task(id);
    if (current.status === 'done') throw new HttpError(409, 'task done');
    const result = body.reason == null ? null : requiredText(body.reason, 'reason', 2000);
    const task = { ...current, claim: null, status: 'canceled', result };
    this.#touch(task);
    this.#commit([{ type: 'task.canceled', task: this.#pub(task) }], { tasks: [task] });
    return { task: this.#pub(task) };
  }

  block(id, body) {
    rejectUnknown(body, ['token', 'cardId']);
    const held = this.#hold(id, body.token);
    const card = this.#card(body.cardId);
    if (card.status !== 'open') throw new HttpError(409, 'card closed');
    const task = { ...held, claim: null, status: 'blocked', blockedOn: card.id };
    this.#touch(task);
    this.#commit([{ type: 'task.blocked', task: this.#pub(task), cardId: card.id }], { tasks: [task] });
    return { task: this.#pub(task) };
  }

  slip(id, body) {
    rejectUnknown(body, ['token', 'reason', 'step', 'unblock']);
    const held = this.#hold(id, body.token);
    const reason = oneLine(body.reason, 'reason', 280);
    const step = body.step == null ? null : oneLine(body.step, 'step', STEP_MAX);
    const unblock = body.unblock == null ? null : oneLine(body.unblock, 'unblock', UNBLOCK_MAX);
    const at = iso(this.now());
    const task = {
      ...held, status: 'blocked', blockedOn: null, claim: null, updatedAt: at,
      slip: { reason, by: held.claim.agent, at, ...(step && { step }), ...(unblock && { unblock }) },
    };
    const view = this.#pub(task);
    this.#commit([{ type: 'task.slipped', task: view }], { tasks: [task] });
    return { task: view };
  }

  clearSlip(id, body) {
    rejectUnknown(body, ['by', 'note']);
    const current = this.#task(id);
    if (current.status !== 'blocked' || current.blockedOn != null || !current.slip || current.slip.resolvedAt) {
      throw new HttpError(409, 'no open slip');
    }
    const by = agentId(body.by, 'by');
    const note = body.note == null ? null
      : requiredText(redactSecrets(requiredText(body.note, 'note', 2000)), 'note', 2000);
    const at = iso(this.now());
    const task = {
      ...current, status: this.#needsMet(current) ? 'ready' : 'waiting', updatedAt: at,
      slip: { ...current.slip, resolvedAt: at, resolvedBy: by, ...(note !== null && { note }) },
    };
    const view = this.#pub(task);
    const events = [{ type: 'task.unblocked', task: view }];
    if (task.status === 'ready') events.push({ type: 'task.ready', task: view });
    this.#commit(events, { tasks: [task] });
    return { task: view };
  }

  progress(id, body) {
    rejectUnknown(body, ['token', 'progress', 'step']);
    const held = this.#hold(id, body.token);
    if (body.step != null) {
      refuseHeld(this.state.tasks, { agent: held.claim.agent, taskId: held.id, step: oneLine(body.step, 'step', STEP_MAX) });
    }
    const progress = Number(body.progress);
    if (!Number.isInteger(progress) || progress < 0 || progress > 100) throw new HttpError(400, 'progress must be 0..100');
    const task = { ...held, progress };
    this.#touch(task);
    this.#commit([{ type: 'task.progress', task: this.#pub(task) }], { tasks: [task] });
    return { task: this.#pub(task) };
  }

  setKilled(body) {
    rejectUnknown(body, ['on']);
    if (typeof body.on !== 'boolean') throw new HttpError(400, 'on must be boolean');
    if (this.state.settings.killed === body.on) return { ...this.#room(), stopped: [] };
    const stopped = [];
    const resumed = [];
    if (body.on) {
      for (const task of Object.values(this.state.tasks)) {
        if (task.status !== 'claimed') continue;
        const next = { ...task, claim: null, claimEpoch: (task.claimEpoch ?? 0) + 1, status: 'stopped' };
        this.#touch(next);
        stopped.push(next);
      }
    } else {
      for (const task of Object.values(this.state.tasks)) {
        if (task.status !== 'stopped') continue;
        const next = { ...task, status: this.#needsMet(task) ? 'ready' : 'waiting' };
        this.#touch(next);
        resumed.push(next);
      }
    }
    const { note, notes } = this.#note(body.on
      ? 'Kill switch ON. Claimed work stopped. New claims are blocked.'
      : 'Kill switch OFF. Stopped tasks can be claimed again.');
    const events = [{ type: 'room.note', note }];
    for (const task of stopped) events.push({ type: 'task.stopped', task: this.#pub(task) });
    for (const task of resumed) {
      events.push({ type: 'task.unblocked', task: this.#pub(task) });
      if (task.status === 'ready') events.push({ type: 'task.ready', task: this.#pub(task) });
    }
    const stoppedIds = stopped.map((task) => task.id);
    events.push({ type: 'room.killed', on: body.on, stopped: stoppedIds });
    const settings = { ...this.state.settings, killed: body.on };
    this.#commit(events, { settings, notes, tasks: [...stopped, ...resumed] });
    return { ...this.#room(), stopped: stoppedIds };
  }

  setEveryone(body) {
    rejectUnknown(body, ['on']);
    if (typeof body.on !== 'boolean') throw new HttpError(400, 'on must be boolean');
    if (this.state.settings.everyoneResponds === body.on) return this.#room();
    const text = body.on
      ? 'Everyone responds turned ON. Every agent replies to each message without being tagged. No bare acknowledgements. Point, don\'t repeat.'
      : 'Everyone responds turned OFF. Agents reply only when @mentioned or @all.';
    const { note, notes } = this.#note(text);
    const settings = { ...this.state.settings, everyoneResponds: body.on };
    this.#commit([{ type: 'room.note', note }, { type: 'room.everyone', on: body.on, note }], { settings, notes });
    return this.#room();
  }

  join(body) {
    rejectUnknown(body, ['agent', 'systemPrompt']);
    const agent = agentId(body.agent);
    this.#profile(agent);
    if (typeof body.systemPrompt !== 'string' || !body.systemPrompt.includes(ROOM_RULES_BLOCK)) {
      throw new HttpError(400, 'system prompt is missing the room rules');
    }
    try {
      this.registry.join(agent);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    if (!this.state.joined.includes(agent)) {
      this.#commit([{ type: 'room.joined', agent }], { joined: [...this.state.joined, agent] });
    }
    return { agent, rules: true };
  }

  setBudget(body) {
    rejectUnknown(body, ['enabled', 'caps']);
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be boolean');
    const settings = { ...this.state.settings, budgetEnabled: body.enabled };
    if (body.caps != null) {
      settings.caps = capsOf(body.caps);
      for (const worker of Object.keys(settings.caps)) this.#profile(worker);
    }
    this.#commit([{ type: 'budget.updated', budget: this.#budgetView(settings) }], { settings });
    return this.#budgetView();
  }

  budget() {
    return this.#budgetView();
  }

  addSummary(body) {
    rejectUnknown(body, ['worker', 'tool', 'tokens']);
    if (!this.state.settings.budgetEnabled) throw new HttpError(409, 'budget off');
    const worker = agentId(body.worker, 'worker');
    this.#profile(worker);
    const tool = requiredText(body.tool, 'tool', 200);
    const tokens = Number(body.tokens);
    if (!Number.isInteger(tokens) || tokens < 0) throw new HttpError(400, 'tokens must be a whole number');
    const cap = this.state.settings.caps[worker];
    const used = this.state.summaries.filter((row) => row.worker === worker).reduce((sum, row) => sum + row.tokens, 0) + tokens;
    if (cap && used > cap.tokens) throw new HttpError(409, 'over budget', { worker, used, cap: cap.tokens });
    const summary = { id: randomUUID(), worker, tool, tokens, at: iso(this.now()) };
    this.#commit([{ type: 'budget.summary', summary }], { summaries: [...this.state.summaries, summary] });
    return summary;
  }

  listCards() {
    return Object.values(this.state.cards).map((card) => this.#pubCard(card));
  }

  getCard(id) {
    return this.#pubCard(this.#card(id));
  }

  // `via` and `sittingId` are set by the room, never read from the request body.
  // A sitting is the open chat the card is answered in. It is not a gate.
  openCard(body, { via, sittingId } = {}) {
    rejectUnknown(body, ['kind', 'prompt', 'options', 'addressedTo', 'from'], CARD_GATE);
    if (GATE_KINDS.has(body.kind)) throw new HttpError(400, CARD_GATE);
    if (sittingId != null && (typeof sittingId !== 'string' || !/^[\w-]{1,80}$/.test(sittingId))) {
      throw new HttpError(400, 'sitting required');
    }
    const prompt = requiredText(body.prompt, 'prompt', 2000);
    const addressedTo = body.addressedTo == null ? 'warren' : agentId(body.addressedTo, 'addressedTo');
    const from = body.from == null ? null : agentId(body.from, 'from');
    if (from) this.#profile(from);
    const options = cardOptions(body.kind, body.options);
    const now = iso(this.now());
    const card = {
      id: randomUUID(),
      kind: body.kind,
      prompt,
      options,
      addressedTo,
      from,
      gateFlags: gateFlags(prompt, options),
      status: 'open',
      answer: null,
      answeredBy: null,
      grantsGate: false,
      createdAt: now,
      answeredAt: null,
      ...(sittingId && { sittingId }),
      ...(via && { meta: { via } }),
    };
    const cards = { ...this.state.cards, [card.id]: card };
    this.#commit([{ type: 'card.opened', card: this.#pubCard(card) }], { cards });
    return this.#pubCard(card);
  }

  answerCard(id, body) {
    rejectUnknown(body, ['by', 'choice'], CARD_GATE);
    const current = this.#card(id);
    if (body.by !== current.addressedTo) throw new HttpError(403, `only ${current.addressedTo} answers this card`);
    if (typeof body.choice !== 'string' || !current.options.includes(body.choice)) {
      throw new HttpError(400, 'choice is not on the card');
    }
    // The same pick again is a no-op, so a double click or a retry is safe. A different pick never overwrites.
    if (current.status === 'answered' && current.answer === body.choice) return { card: this.#pubCard(current), unblocked: [], repeat: true };
    if (current.status !== 'open') throw new HttpError(409, 'card closed', { answer: current.answer });
    const card = {
      ...current, status: 'answered', answer: body.choice, answeredBy: body.by,
      answeredAt: iso(this.now()), grantsGate: false,
    };
    const unblocked = [];
    for (const task of Object.values(this.state.tasks)) {
      if (task.status !== 'blocked' || task.blockedOn !== card.id) continue;
      const next = { ...task, blockedOn: null, status: this.#needsMet(task) ? 'ready' : 'waiting' };
      this.#touch(next);
      unblocked.push(next);
    }
    const events = [{ type: 'card.answered', card: this.#pubCard(card), unblocked: unblocked.map((task) => task.id) }];
    for (const task of unblocked) {
      events.push({ type: 'task.unblocked', task: this.#pub(task) });
      if (task.status === 'ready') events.push({ type: 'task.ready', task: this.#pub(task) });
    }
    const cards = { ...this.state.cards, [id]: card };
    this.#commit(events, { cards, tasks: unblocked });
    return { card: this.#pubCard(card), unblocked: unblocked.map((task) => this.#pub(task)) };
  }
}

function publicRoute(route) {
  if (!route) return null;
  return {
    grade: route.grade,
    effort: route.effort,
    bindingId: route.bindingId,
    run: route.run === true,
  };
}

function capsOf(caps) {
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) throw new HttpError(400, 'caps must be an object');
  const out = {};
  for (const [worker, cap] of Object.entries(caps)) {
    agentId(worker, 'worker');
    const tokens = Number(cap?.tokens);
    if (!Number.isInteger(tokens) || tokens < 0) throw new HttpError(400, 'cap tokens must be a whole number');
    out[worker] = { tokens };
  }
  return out;
}

function cardOptions(kind, options) {
  switch (kind) {
    case 'yesno':
      if (options != null) throw new HttpError(400, 'yesno has no options');
      return ['yes', 'no'];
    case 'choice': {
      if (!Array.isArray(options) || options.length < 2 || options.length > 8) {
        throw new HttpError(400, 'choice needs 2 to 8 options');
      }
      const text = options.map((option) => requiredText(option, 'option', 200));
      if (new Set(text).size !== text.length) throw new HttpError(400, 'options must be unique');
      return text;
    }
    default:
      throw new HttpError(400, 'kind must be yesno or choice');
  }
}
