// Next moves for the help corner. Pure: no DOM, no fetch. Every move traces to one input record.
// Source A is the scene snapshot (docs/room-scene.md on the scene lane). Source B, used until the scene
// store exists, ranks GET /api/inbox and GET /api/steer locally in the same order the scene uses.

export const CLEAR = 'You’re clear. Nothing needs you right now.';
export const TITLE_MAX = 60;
export const WHY_MAX = 280;

const clip = (text, max) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

// Only room hashes and plain web links become anchors. Anything else is dropped.
export function safeHref(href) {
  if (typeof href !== 'string') return null;
  if (/^#\/[\w\-./%]*$/.test(href)) return href;
  try {
    const url = new URL(href);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

function target(region, { href, action, seatId } = {}) {
  const t = { region: typeof region === 'string' && region ? region : null };
  const link = safeHref(href);
  if (link) t.href = link;
  else if (typeof action === 'string' && action) t.action = action;
  if (typeof seatId === 'string' && seatId) t.seatId = seatId;
  return t;
}

// Scene snapshot -> { state, moves, notes }. state: 'moves' | 'clear' | 'unknown'.
// `error` is set when the scene's latest read failed and `snapshot` is its last accepted one.
// Only the move with id 'quiet' means quiet. Other moves without a control (action 'none', such as
// 'board:connect') are still moves: they show their guidance with no button.
export function fromScene(snapshot, { error = null } = {}) {
  const list = Array.isArray(snapshot?.nextMoves) ? snapshot.nextMoves : null;
  if (!list) return { state: 'unknown', moves: [], notes: [error ? 'Could not read the room.' : 'The room snapshot has no next moves.'] };
  const moves = [];
  const seen = new Set();
  let quiet = false;
  for (const move of list) {
    if (!move || typeof move.id !== 'string' || seen.has(move.id)) continue;
    if (move.id === 'quiet') { quiet = true; continue; }
    const title = clip(move.title, TITLE_MAX);
    if (!title || !move.target || typeof move.target !== 'object') continue;
    const t = target(move.target.region, move.target);
    if (!t.region && !t.href) continue;
    seen.add(move.id);
    moves.push({ id: move.id, title, why: clip(move.why, WHY_MAX), target: t, source: clip(move.source ?? 'scene', 40) });
  }
  const notes = [];
  if (error) {
    const at = Date.parse(snapshot.generatedAt);
    const when = Number.isFinite(at) ? new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' }) : 'an unknown time';
    notes.push(`The latest room read failed. Showing the reading from ${when}.`);
  }
  const board = snapshot.sources?.board?.state ?? null;
  if (board === 'stale') notes.push('Board: last good reading.');
  else if (board !== 'ok') notes.push('Board: Unknown.');
  if (moves.length) return { state: 'moves', moves, notes };
  // Clear needs the explicit quiet move, a current read and a healthy Board reading.
  if (quiet && !error && board === 'ok') return { state: 'clear', moves, notes };
  return { state: 'unknown', moves, notes: notes.length ? notes : ['The room snapshot listed no readable moves.'] };
}

// The scene ranks Board asks and decisions but not failed steer notes, and a local read can see an ask the
// scene has not caught yet. Merge the two so a scene reading never hides real local work.
// Order: asks (scene, then local ones it lacks), the scene's other moves, then local steer failures.
export function merge(scene, local) {
  if (!scene) return local;
  if (!local) return scene.state === 'moves' ? scene : null; // wait for the local read before any quiet claim
  const sceneIds = new Set(scene.moves.map((m) => m.id));
  const missing = local.moves.filter((m) => !sceneIds.has(`ask:${m.id}`) && !sceneIds.has(m.id));
  const asks = scene.moves.filter((m) => m.id.startsWith('ask:'));
  const rest = scene.moves.filter((m) => !m.id.startsWith('ask:'));
  const localAsks = missing.filter((m) => m.source === 'inbox' && m.id !== 'source:board-ask' && /^(decision|board-ask):/.test(m.id));
  const localSteer = missing.filter((m) => m.source === 'steer');
  const moves = [...asks, ...localAsks, ...rest, ...localSteer];
  const notes = [...scene.notes, ...local.notes.filter((n) => n.startsWith('Could not read'))];
  if (moves.length) return { state: 'moves', moves, notes };
  return { state: scene.state === 'clear' && local.state === 'clear' ? 'clear' : 'unknown', moves, notes };
}

const KIND_LABEL = {
  'board-ask': 'Board asks', blocked: 'blocked slips', stuck: 'stuck tasks', mismatch: 'mismatch flags',
  unproven: 'proof checks', 'stale-stamp': 'stale stamps', delivery: 'deliveries', message: 'room messages',
  decision: 'decision cards', parked: 'parked items',
};

// Same order as the scene: Warren's open asks, evidenced blockers, stale words or claims, then a Board problem.
// `message` and `delivery` rows are Warren's own words queued for a seat, so they are never a move here.
// Unread seat replies need the scene's thread join; the local ranker reports them as not checked.
const TIER = { ask: 0, blocker: 1, stale: 2, source: 3 };

function inboxTier(item) {
  // Board asks arrive with waiting: false from their producer, so kind decides, not the flag alone.
  if (item.kind === 'decision' || item.kind === 'board-ask') return TIER.ask;
  if (item.kind === 'blocked' || item.kind === 'stuck') return TIER.blocker;
  if (item.kind === 'stale-stamp' || item.kind === 'mismatch' || item.kind === 'unproven') return TIER.stale;
  if (item.waiting === true && item.kind !== 'message' && item.kind !== 'delivery' && item.kind !== 'parked') return TIER.ask;
  return null;
}

function inboxTitle(item, name) {
  const who = name || 'a seat';
  const Who = name || 'A seat';
  switch (item.kind) {
    case 'decision': return `Answer ${who}’s decision`;
    case 'board-ask': return 'Open a Board ask in the Deck';
    case 'blocked': return `Unblock ${Who}`;
    case 'stuck': return `Check ${who}’s stuck task`;
    case 'stale-stamp': return `Review ${who}’s stale stamp`;
    case 'mismatch': return `Check ${who}’s mismatch flag`;
    case 'unproven': return `Ask ${Who} for proof`;
    default: return `Review ${who}’s inbox item`;
  }
}

function inboxTarget(item) {
  if (item.kind === 'board-ask' && safeHref(item.link)) return target('inbox', { href: item.link });
  return target('inbox', { href: '#/inbox' });
}

const time = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
};

// inbox: GET /api/inbox body or null; steer: GET /api/steer body or null; *Error: true when that read failed.
// Returns { state: 'moves' | 'clear' | 'unknown', moves, notes }. 'clear' only when every read succeeded.
export function rankLocal({ inbox = null, steer = null, inboxError = false, steerError = false } = {}) {
  const names = new Map();
  for (const seat of Array.isArray(steer?.seats) ? steer.seats : []) {
    if (typeof seat?.id === 'string') names.set(seat.id, clip(seat.name || seat.id, 24));
  }
  const nameOf = (id) => (typeof id === 'string' && id ? names.get(id) ?? clip(id, 24) : '');
  const candidates = [];
  const seen = new Set();
  const unread = [];

  if (inboxError || !inbox || typeof inbox !== 'object') unread.push('the inbox');
  else {
    const parked = new Set((Array.isArray(inbox.parked) ? inbox.parked : []).map((item) => item?.id));
    const open = [...(Array.isArray(inbox.items) ? inbox.items : []), ...(Array.isArray(inbox.queued) ? inbox.queued : [])];
    for (const item of open) {
      if (!item || typeof item.id !== 'string' || seen.has(item.id) || parked.has(item.id)) continue;
      const tier = inboxTier(item);
      if (tier === null) continue;
      seen.add(item.id);
      candidates.push({ tier, at: time(item.at), move: {
        id: item.id, title: clip(inboxTitle(item, nameOf(item.agent)), TITLE_MAX), why: clip(item.text, WHY_MAX),
        target: inboxTarget(item), source: 'inbox',
      } });
    }
    const sources = inbox.sources && typeof inbox.sources === 'object' ? inbox.sources : {};
    for (const [kind, health] of Object.entries(sources)) {
      if (health !== 'error') continue;
      unread.push(KIND_LABEL[kind] ?? kind);
      if (kind === 'board-ask') {
        candidates.push({ tier: TIER.source, at: 0, move: {
          id: 'source:board-ask', title: 'Check the Board connection',
          why: 'The inbox could not read Board asks, so Board work may be missing here.',
          target: target('inbox', { href: '#/inbox' }), source: 'inbox',
        } });
      }
    }
  }

  if (steerError || !steer || typeof steer !== 'object') unread.push('the steer desk');
  else {
    for (const seat of Array.isArray(steer.seats) ? steer.seats : []) {
      for (const note of Array.isArray(seat?.notes) ? seat.notes : []) {
        if (note?.state !== 'failed' || typeof note.id !== 'string' || typeof seat.id !== 'string') continue;
        const id = `steer:${seat.id}:${note.id}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const reason = typeof note.failureReason === 'string' && note.failureReason.trim() ? note.failureReason : null;
        candidates.push({ tier: TIER.blocker, at: time(note.failedAt ?? note.queuedAt), move: {
          id, title: clip(`Retry the steer note for ${nameOf(seat.id)}`, TITLE_MAX),
          why: clip(reason ? `${reason} Note: ${note.text}` : note.text, WHY_MAX),
          target: { ...target('steer', { action: 'open-steer', seatId: seat.id }), noteId: note.id }, source: 'steer',
        } });
      }
    }
  }

  candidates.sort((a, b) => a.tier - b.tier || a.at - b.at || a.move.id.localeCompare(b.move.id));
  const moves = candidates.map((c) => c.move);
  const notes = [];
  if (unread.length) notes.push(`Could not read ${unread.join(', ')}.`);
  notes.push('Not checked here: CI and unread seat replies (Unknown).');
  if (moves.length) return { state: 'moves', moves, notes };
  return { state: unread.length ? 'unknown' : 'clear', moves, notes };
}

// Keep the selected move by id across updates; fall back to the first.
export function pick(moves, selectedId) {
  const i = moves.findIndex((move) => move.id === selectedId);
  return i < 0 ? 0 : i;
}

export const nextIndex = (index, count) => (count > 0 ? (index + 1) % count : 0);

export function counter(index, count) {
  return count > 0 ? `${index + 1} of ${count}` : '';
}

// The visible label of a move's one control, or null when the move has none.
export function actionLabel(t, regionName) {
  if (!t) return null;
  if (t.href) {
    if (t.href.startsWith('#/threads/')) return 'Open the thread';
    if (t.href === '#/inbox') return 'Open the inbox';
    if (t.href.startsWith('#/agents/')) return 'Open the seat';
    if (t.href.startsWith('#/acp')) return 'Open the ACP workspace';
    if (t.href.startsWith('#/')) return regionName ? `Go to ${regionName}` : 'Go there';
    return 'Open in a new tab';
  }
  if (t.action === 'none') return null;
  if (t.action === 'open-steer') return 'Open the steer desk';
  return regionName ? `Go to ${regionName}` : null;
}
