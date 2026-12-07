import { LAYER, popImage, SCENE_MS } from '../../banner-layers.js';
import { pacificDateKey, paintEveningVisit, visitLine, VISIT_SEEN } from '../../evening-visit.js';
import { seatStopped } from '../../fade-banner.js';
import { hourInZone } from '../../house-light.js';
import { mountReplay, replayFrames } from './scene.js';
import { mountTimeline } from './timeline.js';
import { button, element, paintToast } from './toast.js';

const KINDS = new Map([
  ['shelf', ['Shelf landed.', 'done', '#f0c579']],
  ['seat', ['A seat stopped.', 'done', '#9de2c3']],
  ['fight', ['Fight stopped.', 'done', '#ccb9ef']],
  ['merge', ['PR merged.', 'done', '#9de2c3']],
  ['ask', ['Ask waiting.', 'waiting', '#f0c579']],
  ['failure', ['Run failed.', 'failed', '#ff9b9e']],
  ['morning', ['Morning brief ready.', 'done', '#f0c579']],
  ['toy', ['Toy slip stopped.', 'done', '#f0c579']],
  ['night', ['The house went dark.', 'done', '#a8bded']],
  ['artifact', ['Artifact opened.', 'done', '#ccb9ef']],
  ['answer', ['Ask answered.', 'done', '#9de2c3']],
  ['correction', ['Correction landed.', 'done', '#ccb9ef']],
  ['check', ['Check failed.', 'failed', '#ff9b9e']],
  ['stall', ['Pull request stalled.', 'open', '#f0c579']],
]);
const STORAGE_KEY = 'agentRoom.bannerMoments.v2';
const LEGACY_STORAGE_KEY = 'agentRoom.bannerMoments.v1';
const LEGACY = '.fade-banner[data-banner], .fight-stopped, .banner-flash, article.msg.error';
// The room's own banner layers. This lane draws its own in their place, so each one it sees land
// is marked claimed and the CSS hides only those.
const LEGACY_LAYERS = '.fade-banner, .fight-stopped, .banner-flash, .banner-pop, .banner-scene, .banner-mark';
const claim = (node) => { node.dataset.waveBannersClaimed = ''; };
const HEX = /^#[0-9a-f]{6}$/i;
const LOCAL_PORTRAIT = /^\/ui\/wave\/figures\/[a-z0-9.-]+\.(?:svg|png|webp)$/;
const FAILED_RUN = new Set(['failed', 'error']);
const SCENE_FRESH_MS = 10 * 60_000;
const SCENE_KINDS = {
  merge: ['merge', 'merged'], dot_stopped: ['seat', 'stopped'], hearth_pass: ['fight', 'stopped'],
  ask_opened: ['ask', 'open', 'answered'], run_failed: ['failure', 'failed'],
  slip_receipt: ['toy', 'touched', 'left', 'refused'], ask_answered: ['answer', 'answered'],
  correction: ['correction', 'landed'], check_failed: ['check', 'failed', 'fixed', 'unconfirmed'], pr_stalled: ['stall', 'stalled'],
};
const QUIET_EVENTS = new Set(['answer', 'correction', 'check', 'stall']);
const ACTIONS = ['image', 'replay'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE_KEY = /^[\w:.#-]{1,280}$/;
const stamp = (value) => Number.isFinite(Date.parse(value));
const clean = (value) => typeof value === 'string'
  ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 200) : '';

export function createEvent(kind, row, { titleOverride, timelineStatus } = {}) {
  const spec = KINDS.get(kind);
  const dayOnly = row?.at === null && DAY.test(row.day) && stamp(row.day);
  if (!spec || !clean(row?.id) || (!dayOnly && !stamp(row.at))) return null;
  const [label, status, color] = spec;
  const name = clean(row.name);
  const title = kind === 'seat' && name ? seatStopped(name) : clean(titleOverride) || label;
  const id = `${kind}:${clean(row.id)}`;
  return {
    kind, id, key: typeof row.key === 'string' && SOURCE_KEY.test(row.key) ? row.key : id, at: row.at,
    ...(dayOnly && { day: row.day }), title, detail: clean(row.detail),
    seat: clean(row.seat), initials: clean(row.initials).slice(0, 4) ||
      name.split(' ').slice(0, 2).map((part) => part[0]).join('').toUpperCase(),
    sourceId: clean(row.sourceId),
    source: clean(row.source),
    color: HEX.test(row.color) ? row.color : color,
    portrait: LOCAL_PORTRAIT.test(row.portrait) ? row.portrait : '',
    hearth: row.hearth === true,
    lines: (Array.isArray(row.lines) ? row.lines : []).map(clean).filter(Boolean).slice(0, 3),
    layers: {
      flash: LAYER.flash,
      pop: { ...LAYER.pop, image: row.image === false ? null : popImage(title) },
      scene: { ...LAYER.scene, duration: SCENE_MS },
      timeline: { ...LAYER.timeline, status: timelineStatus ?? status },
    },
  };
}

export function morningEvent(brief, observedAt) {
  const at = brief?.window?.end;
  if (!stamp(at) || !stamp(observedAt) || Date.parse(at) > Date.parse(observedAt) ||
      pacificDateKey(new Date(at)) !== pacificDateKey(new Date(observedAt))) return null;
  return createEvent('morning', { id: at, at,
    detail: brief.board?.live === true ? brief.lines?.landed : 'Board coverage unknown.' });
}

export function sceneMoments(snapshot) {
  if (!Array.isArray(snapshot?.events)) return [];
  const seats = new Map((Array.isArray(snapshot.seats) ? snapshot.seats : []).filter(Boolean).map((seat) => [seat.id, seat]));
  return snapshot.events.flatMap((row) => {
    const spec = Object.hasOwn(SCENE_KINDS, row?.kind) && SCENE_KINDS[row.kind];
    if (!spec || !spec.slice(1).includes(row.status) || typeof row.id !== 'string' || !SOURCE_KEY.test(row.id) ||
        (row.source === 'board-ledger' && snapshot.sources?.board?.state !== 'ok')) return [];
    const [kind] = spec;
    const seat = seats.get(row.seat);
    const hearth = row.kind === 'hearth_pass';
    const threadId = row.kind === 'dot_stopped' && row.source === 'thread' ? row.id.replace(/^thread:dot_stopped:/, '') : '';
    const decision = /^(?:inbox:ask_opened:decision:|coordinator:ask_answered:)(.+)$/.exec(row.id);
    const pull = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)$/.exec(row.link);
    const ask = kind === 'ask' && Array.isArray(snapshot.nextMoves)
      ? snapshot.nextMoves.find((move) => move?.id === `ask:${row.id.replace(/^inbox:ask_opened:/, '')}`) : null;
    const receipt = kind === 'toy';
    const incident = /^board-health:check_failed:ci-red:([\w./-]+#\d+)(?=:|$)/.exec(row.id);
    const detail = (kind === 'merge' && pull ? `PR #${pull[1]}` : '') ||
      (typeof ask?.why === 'string' ? ask.why.replace(/^Inbox · /, '') : '') ||
      (kind === 'check' ? incident?.[1] ?? 'Check details unknown.' : '') ||
      (receipt ? [seat?.name, row.status].filter(Boolean).join(' · ') : kind === 'failure' ? seat?.name : '');
    const check = kind === 'check' && row.status !== 'failed';
    const moment = createEvent(kind, {
      ...seat, id: hearth ? row.at : receipt ? row.id.replace(/^toy:slip_receipt:/, '') : threadId || row.id,
      key: row.id, at: row.at, day: row.day, name: seat?.name ?? (row.seat === 'gpt' ? 'Dot' : ''),
      seat: row.seat, hearth, detail: clean(row.text) || detail, source: row.source, sourceId: decision ? `card:${decision[1]}` : '',
    }, {
      ...(kind === 'ask' && row.status === 'answered' && { titleOverride: 'Ask resolved.', timelineStatus: 'done' }),
      ...(check && { titleOverride: row.status === 'fixed' ? 'Check recovered.' : 'Check status unknown.',
        timelineStatus: row.status === 'fixed' ? 'done' : 'unknown' }),
    });
    return moment ? [moment] : [];
  });
}

function added(previous, current, emit, qualifies = () => true) {
  if (!Array.isArray(previous) || !Array.isArray(current)) return;
  const keys = new Set(previous.filter((row) => row && qualifies(row)).map((row) => row.id));
  for (const row of current) if (row?.id && qualifies(row) && !keys.has(row.id)) emit(row);
}

export function deriveEvents(previous, snapshot, observedAt) {
  if (!previous || !snapshot || previous.stale || snapshot.stale || !stamp(observedAt)) return [];
  const found = [];
  const afterBaseline = (at) => stamp(previous.generatedAt) && Date.parse(at) > Date.parse(previous.generatedAt);
  const add = (kind, row) => {
    const event = createEvent(kind, { ...row, at: row.at || observedAt });
    if (event && Date.parse(event.at) <= Date.parse(observedAt)) found.push(event);
  };

  // shortcut: Shelf and hearth use local interaction evidence until the scene includes their durable IDs.
  if (Array.isArray(previous.shelf?.products) && Array.isArray(snapshot.shelf?.products)) {
    const archived = Array.isArray(previous.shelf.archived) ? previous.shelf.archived : [];
    const known = [...previous.shelf.products, ...archived];
    added(known, snapshot.shelf.products, (row) => add('shelf', { ...row, detail: row.name }));
  }
  if (Array.isArray(previous.seats) && Array.isArray(snapshot.seats)) {
    const last = new Map(previous.seats.filter(Boolean).map((seat) => [seat.id, seat]));
    for (const seat of snapshot.seats) {
      const before = last.get(seat?.id);
      const oldState = before?.activity;
      if (!oldState || oldState === 'unknown') continue;
      // shortcut: note-bearing done words need the scene's explicit evidence.state.
      const evidence = Array.isArray(seat.evidence) ? seat.evidence : [];
      const stopped = evidence.find((row) => row?.source === 'seat-status' &&
        (row.state === 'done' || row.text === 'done') && afterBaseline(row.at));
      if (['working', 'discussing'].includes(oldState) && seat.activity === 'idle' && stopped) {
        add('seat', { ...seat, id: `${seat.id}:${stopped.at}`, at: stopped.at, seat: seat.id,
          detail: stopped.text === 'done' ? '' : stopped.text });
      }
    }
  }
  const paper = snapshot.paper;
  if (previous.paper?.stopped === false && paper?.stopped === true && stamp(paper.stoppedAt)) {
    add('fight', { id: paper.stoppedAt, at: paper.stoppedAt, detail: paper.outcome || paper.split,
      lines: [paper.idea, paper.outcome || paper.split], hearth: true });
  }
  const hasEvents = Array.isArray(previous.events) && Array.isArray(snapshot.events);
  if (hasEvents) {
    const seen = new Set(sceneMoments(previous).map(({ key }) => key));
    for (const event of sceneMoments(snapshot)) {
      const age = Date.parse(observedAt) - Date.parse(event.at);
      if (seen.has(event.key) || QUIET_EVENTS.has(event.kind) || (event.kind === 'ask' && event.layers.timeline.status !== 'waiting') ||
          !Number.isFinite(age) || age < 0 || age > SCENE_FRESH_MS ||
          (event.source === 'board-ledger' && previous.sources?.board?.state !== 'ok')) continue;
      const sameSeatWord = found.findIndex((row) => row.kind === 'seat' && row.seat === event.seat && row.at === event.at);
      if (event.kind === 'seat' && sameSeatWord >= 0) found.splice(sameSeatWord, 1);
      found.push(event);
    }
  }
  // Older scene snapshots carry some evidence through next moves and seat state.
  if (!hasEvents && (!previous.sources?.board || previous.sources.board.state === 'ok') &&
      (!snapshot.sources?.board || snapshot.sources.board.state === 'ok')) {
    added(previous.merges, snapshot.merges, (row) => add('merge', { ...row, detail: row.title }), (row) => stamp(row.at));
  }
  if (!hasEvents && Array.isArray(previous.asks) && Array.isArray(snapshot.asks)) {
    added(previous.asks, snapshot.asks, (row) => add('ask', { ...row, detail: row.title }), (row) => row.status === 'open');
  } else if (!hasEvents) {
    added(previous.nextMoves, snapshot.nextMoves, (row) => {
      const card = row.id.startsWith('ask:decision:') ? row.id.slice('ask:decision:'.length) : '';
      add('ask', { ...row, sourceId: card ? `card:${card}` : '', detail: row.why?.replace(/^Inbox · /, '') });
    },
      (row) => row.source === 'inbox' && typeof row.id === 'string' && row.id.startsWith('ask:'));
  }
  if (!hasEvents && Array.isArray(previous.runs) && Array.isArray(snapshot.runs)) {
    added(previous.runs, snapshot.runs, (row) => add('failure', { ...row, detail: row.title }), (row) => row.status === 'failed');
  } else if (Array.isArray(previous.seats) && Array.isArray(snapshot.seats)) {
    const before = new Map(previous.seats.filter(Boolean).map((seat) => [seat.id, seat]));
    for (const seat of snapshot.seats) {
      const state = before.get(seat?.id)?.activity;
      const run = seat?.lastRun;
      const priorRun = before.get(seat?.id)?.lastRun;
      if (!hasEvents && run?.id && run.id === priorRun?.id && priorRun.state &&
          !FAILED_RUN.has(priorRun.state) && FAILED_RUN.has(run.state)) {
        add('failure', { ...seat, id: run.id, seat: seat.id, detail: seat.name });
      } else if (state && state !== 'unknown' && state !== 'failed' && seat?.activity === 'failed') {
        const evidence = seat.evidence?.find((row) => row?.source === 'coordinator' && / · failed$/.test(row.text) && afterBaseline(row.at));
        if (evidence) add('failure', { ...seat, id: `${seat.id}:${evidence.at}`, at: evidence.at, seat: seat.id,
          detail: evidence.text, sourceId: seat.group?.kind === 'task' ? seat.group.key : '' });
      }
    }
  }
  const end = snapshot.brief?.window?.end;
  const morning = previous.brief && end !== previous.brief.window?.end && morningEvent(snapshot.brief, observedAt);
  if (morning) found.push(morning);
  return found;
}

export async function notifyNative(event, optedIn, send = fetch) {
  if (optedIn !== true || !KINDS.has(event?.kind) || QUIET_EVENTS.has(event.kind) || event.kind === 'artifact') return;
  const key = event.key || event.id;
  if (typeof key !== 'string' || !SOURCE_KEY.test(key)) return;
  const id = key.startsWith(`${event.kind}:`) ? key : `${event.kind}:${key}`;
  try {
    await send('/api/today/native-notice', { method: 'POST', headers: {
      'content-type': 'application/json', 'x-room-os-notice': '1',
    }, body: JSON.stringify({ id, kind: event.kind }), signal: AbortSignal.timeout(5500) });
  } catch {
    // An expired or unavailable OS notice never holds up the room banner.
  }
}

export function createMomentJournal(storage, now = () => new Date()) {
  // shortcut: browser-local seven-day history, use a room event store for cross-device replay.
  const events = new Map();
  let savedText;
  const hasSourceKey = (event) => event.key && event.key !== event.id;

  function find(event) {
    return events.get(event.key ?? event.id) ?? [...events.values()].find((row) =>
      (row.id === event.id && (!hasSourceKey(row) || !hasSourceKey(event))) ||
      (row.hearth && event.hearth && (!hasSourceKey(row) || !hasSourceKey(event)) &&
        Math.abs(Date.parse(row.at) - Date.parse(event.at)) < 20_000));
  }

  function merge(event) {
    const previous = find(event);
    const key = hasSourceKey(event) ? event.key : previous?.key ?? event.id;
    const interactions = {};
    for (const kind of ACTIONS) {
      const attempts = [previous?.interactions?.[kind], event.interactions?.[kind]]
        .filter((action) => stamp(action?.at)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      if (attempts.length) interactions[kind] = attempts[0];
    }
    const record = { ...previous, ...event, key, interactions,
      at: event.at ?? previous?.at ?? null,
      detail: event.detail || previous?.detail || '',
      lines: event.lines?.length ? event.lines : previous?.lines ?? [],
      source: event.source || previous?.source || '',
      eveningAt: [previous?.eveningAt, event.eveningAt].filter(stamp).sort()[0],
    };
    if (previous && previous.key !== key) events.delete(previous.key);
    events.set(key, record);
    // A date-only receipt can arrive before the local stop signal supplies its time.
    return { record, isNew: !previous || (event.kind === 'toy' && previous.at === null && stamp(event.at)) };
  }

  function refresh() {
    try {
      const raw = storage.getItem(STORAGE_KEY) ?? null;
      if (raw === savedText) return;
      const saved = JSON.parse(raw ?? storage.getItem(LEGACY_STORAGE_KEY));
      savedText = raw;
      const current = +now();
      const legacy = Array.isArray(saved?.events) ? saved.events : [];
      const marks = Array.isArray(saved?.interactions) ? saved.interactions : [];
      const entries = Array.isArray(saved?.records) ? saved.records : legacy.map((event) => {
        const interactions = {};
        let eveningAt;
        for (const kind of ACTIONS) {
          const prefix = `${kind}:${event?.id}:`;
          const matching = marks.filter((row) => row?.kind === kind && typeof row.id === 'string' &&
            row.id.startsWith(prefix) && DAY.test(row.id.slice(prefix.length).split(':')[0]) && stamp(row.at))
            .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
          const [mark] = matching;
          if (mark) interactions[kind] = { at: mark.at, phase: mark.phase };
          if (kind === 'replay') eveningAt = matching.find(({ phase }) => phase === 'evening')?.at;
        }
        return { ...event, interactions, eveningAt };
      });
      for (const record of entries) {
        const at = Date.parse(record?.at ?? record?.day);
        if (typeof record?.id === 'string' && KINDS.has(record.kind) && record.layers?.scene?.duration === SCENE_MS &&
            at >= current - 7 * 86_400_000 && at <= current) merge(record);
      }
    } catch {
      // The open room keeps its history when storage is blocked or corrupt.
    }
  }

  function save() {
    const earliest = +now() - 7 * 86_400_000;
    for (const [key, event] of events) if (Date.parse(event.at ?? event.day) < earliest) events.delete(key);
    // Keep played moments ahead of unplayed history when limiting browser storage.
    if (events.size > 500) {
      const priority = (event) => Number(Object.keys(event.interactions).length > 0);
      const at = (event) => Date.parse(event.at ?? event.day);
      const sorted = [...events.values()].sort((a, b) => priority(b) - priority(a) || at(b) - at(a));
      for (const event of sorted.slice(500)) events.delete(event.key);
    }
    const records = [...events.values()].sort((a, b) => a.key < b.key ? -1 : Number(a.key > b.key));
    const raw = JSON.stringify({ records });
    if (raw === savedText) return;
    try {
      storage.setItem(STORAGE_KEY, raw);
      savedText = raw;
    } catch {
      // The in-memory day is still available.
    }
  }

  refresh();
  if (events.size && savedText === null) save();
  return {
    refresh() {
      refresh();
      if (events.size) save();
    },
    list: () => [...events.values()],
    get: find,
    remember(moments) {
      refresh();
      const added = moments.filter(Boolean).map(merge).filter(({ isNew }) => isNew).map(({ record }) => record);
      if (moments.length) save();
      return added;
    },
    record(event, kind, phase, at) {
      if (!ACTIONS.includes(kind) || !stamp(at)) return false;
      refresh();
      const row = find(event);
      if (!row) return false;
      const firstEvening = kind === 'replay' && phase === 'evening' && !row.eveningAt;
      if (firstEvening) row.eveningAt = at;
      if (row.interactions[kind] && !firstEvening) return false;
      row.interactions[kind] ??= { at, phase };
      save();
      return true;
    },
  };
}

function legacyEvent(node, seats, { mounted, stoppedFromHere }) {
  const now = new Date().toISOString();
  const kind = node.dataset.banner;
  if (node.matches('.banner-flash')) {
    return createEvent('artifact', { id: now, at: now, detail: node.textContent });
  }
  if (kind === 'shelf' && node.textContent === 'Shelf landed.') {
    // The legacy node is placed only after the Add request succeeds.
    return createEvent('shelf', { id: now, at: now });
  }
  if (kind === 'slip') {
    const name = node.textContent.trim().replace(/ stopped\.$/, '');
    const line = [...document.querySelectorAll('#toy-slip [data-slip="seat"]')].find((item) => item.textContent === name);
    const receipt = line?.parentElement?.querySelector('[data-slip="receipt"]')?.textContent;
    if (!receipt) return null;
    const toy = line.parentElement.querySelector('[data-slip="toy"]')?.textContent;
    return createEvent('toy', { id: `${pacificDateKey()}:${line.parentElement.dataset.seat}`, at: now,
      detail: [name, toy, receipt].filter(Boolean).join(' · '), seat: line.parentElement.dataset.seat, name });
  }
  if (node.matches('.fight-stopped')) {
    if (!stoppedFromHere) return null;
    const lines = ['hearth-idea', 'hearth-second'].map((id) => document.getElementById(id)?.textContent);
    return createEvent('fight', { id: now, at: now, hearth: true, lines, detail: lines[1] });
  }
  if (kind !== 'seat' && kind !== 'fight' && !node.matches('article.msg.error')) return null;
  const article = kind ? node.nextElementSibling : node;
  if (!article?.matches('article[data-message-id]')) return null;
  const at = article.querySelector('time')?.dateTime;
  if (!stamp(at) || Date.parse(at) < mounted || Date.parse(now) - Date.parse(at) > 60_000) return null;
  const name = article.querySelector('header b')?.textContent;
  const seat = seats.find((row) => row?.name === name);
  const type = kind || 'failure';
  return createEvent(type, { ...seat, id: article.dataset.messageId, at, name, seat: seat?.id,
    color: seat?.color || article.style.getPropertyValue('--agent').trim() });
}

const isBoolean = (value) => typeof value === 'boolean';

function roomMoment(event) {
  return event?.seat === 'gpt' && event.title === 'Dot stopped.'
    ? { ...event, title: 'ChatGPT Dot stopped.' }
    : event;
}

export function mountOsNoticeSetting(dialog, settings, fetchToday = fetch) {
  let slot = dialog.querySelector('[data-wave-settings-slot]:not([data-wave-settings-slot="banners-fallback"])') ??
    dialog.querySelector('[data-wave-settings-slot="banners-fallback"]');
  if (!slot) {
    const motion = dialog.querySelector('#ws-panel-motion');
    if (!motion) return;
    slot = element('div');
    slot.dataset.waveSettingsSlot = 'banners-fallback';
    motion.append(slot);
  }
  const existing = dialog.querySelector('.wave-banner-native');
  if (existing) {
    if (existing.parentElement !== slot) slot.append(existing);
    return;
  }

  const row = element('div', 'wave-banner-native');
  const label = element('label', 'wave-banner-native-label');
  const toggle = element('input');
  const status = element('p', 'wave-banner-native-status');
  status.id = 'wave-banner-native-status';
  toggle.type = 'checkbox';
  toggle.setAttribute('aria-describedby', status.id);
  label.append(toggle, element('span', '', 'macOS notifications'));
  row.append(label, status);
  slot.append(row);

  let available;
  let loading = false;
  const paint = () => {
    toggle.checked = settings.get('osNotices') === true;
    toggle.disabled = available !== true;
    status.textContent = available === true ? '' : available === false ?
      'Delivery requires OS notices enabled in the local macOS app.' : 'macOS notice availability is unknown.';
  };
  toggle.addEventListener('click', (event) => {
    if (event.isTrusted && !toggle.disabled) settings.set('osNotices', toggle.checked);
    paint();
  });
  settings.subscribe(({ key }) => { if (key === 'osNotices') paint(); });
  paint();

  async function readAvailability() {
    if (!dialog.open || loading || available !== undefined) return;
    loading = true;
    try {
      const response = await fetchToday('/api/today', { signal: AbortSignal.timeout(2500) });
      if (response.ok) available = (await response.json()).nativeNotices === true;
    } catch { /* Settings shows Unknown when the room cannot be reached. */ }
    loading = false;
    paint();
  }
  new MutationObserver(readAvailability).observe(dialog, { attributes: true, attributeFilter: ['open'] });
  void readAvailability();
}

export default function mount({ bus, mode, settings }) {
  settings.define('osNotices', false, isBoolean);
  const journal = createMomentJournal({
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
  });
  const root = document.documentElement;
  const host = element('div', 'wave-banner-host');
  const dock = () => {
    const entrance = root.classList.contains('tableau-open') && document.getElementById('tableau');
    const parent = entrance || document.querySelector('.room-header') || document.body;
    if (host.parentElement !== parent) parent.append(host);
  };
  dock();
  new MutationObserver(() => { dock(); showEveningVisit(); })
    .observe(root, { attributes: true, attributeFilter: ['class'] });
  bus.on('mode:change', dock);
  const mounted = Date.now();
  let snapshot = window.__agentRoomWave?.scene?.latest?.();
  journal.remember(sceneMoments(snapshot));
  let sequence;
  let needsBaseline = document.hidden;
  let stopRequestedAt = -Infinity;
  let phase = root.dataset.house;
  let eveningCovered;
  let figures;
  let placeRequests;
  let figuresChecked = false;
  let pendingDawn = false;
  let dawnRequest;
  const inPlace = () => mode.getMode() === 'place' && !document.hidden &&
    !/^#\/(?:threads\/|acp(?:\/|$)|inbox(?:\/|$))/.test(window.location.hash);
  const getFigures = () => figures;
  bus.on('figures:ready', (kit) => { figures = kit; });

  async function loadFigures(signal) {
    try {
      const res = await fetch('/api/wave/manifest', { signal });
      const { mounts } = await res.json();
      if (signal.aborted) return;
      figuresChecked = true;
      if (!figures && mounts?.some(({ dir, js }) => dir === 'figures' && js)) {
        figures = await import('../figures/index.js');
      }
    } catch { /* Initials still represent the seat when figures are unavailable. */ }
  }
  async function loadDawn() {
    const signal = placeRequests?.signal;
    if (!pendingDawn || !signal || dawnRequest === signal) return;
    if (hourInZone() !== 7) { pendingDawn = false; return; }
    dawnRequest = signal;
    try {
      const res = await fetch('/api/morning-brief?view=card', { signal: AbortSignal.any([signal, AbortSignal.timeout(2700)]) });
      const brief = res.ok ? await res.json() : null;
      if (!signal.aborted && hourInZone() === 7) raise(morningEvent(brief, new Date().toISOString()));
    } catch { /* The clock never marks a brief ready by itself. */ }
    if (dawnRequest === signal) dawnRequest = null;
    if (!signal.aborted) pendingDawn = false;
  }
  function updatePlace() {
    root.toggleAttribute('data-wave-banners-hidden', document.hidden);
    if (!inPlace()) {
      placeRequests?.abort();
      placeRequests = null;
      return;
    }
    if (!placeRequests) {
      placeRequests = new AbortController();
      if (!figures && !figuresChecked) void loadFigures(placeRequests.signal);
    }
    void loadDawn();
    showEveningVisit();
  }

  const focusRoom = () => ['#composer textarea', '.wave-today-entrance', '#main'].map((selector) => document.querySelector(selector))
    .find((node) => node?.checkVisibility({ visibilityProperty: true }))?.focus({ preventScroll: true });
  const replay = mountReplay({ bus, getFigures, focusRoom, inPlace,
    reduced: () => settings.reducedMotion() || !inPlace(), record(event, kind) {
    if (journal.record(event, kind, phase, new Date().toISOString())) timeline.paint();
  } });
  const timeline = mountTimeline({ replay: (event) => replay.play(roomMoment(journal.get(event) ?? event)),
    placeSignal: () => placeRequests?.signal,
    readEvents: () => ({ events: journal.list().map(roomMoment), scene: { phase, snapshot } }),
  });

  function placeEveningVisit(node) {
    const home = document.getElementById('view-home');
    if (home && node.parentElement !== home) home.prepend(node);
  }

  function showEveningVisit() {
    if (!inPlace() || root.dataset.house !== 'evening' ||
        !document.querySelector('#view-home:not([hidden]) #house')?.checkVisibility({ visibilityProperty: true })) return;
    const now = new Date();
    const today = pacificDateKey(now);
    if (eveningCovered === today) return;
    const records = journal.list();
    if (records.some(({ eveningAt }) => stamp(eveningAt) && pacificDateKey(new Date(eveningAt)) === today)) return;
    const current = document.getElementById('evening-visit');
    if (current?.checkVisibility({ visibilityProperty: true })) {
      placeEveningVisit(current);
      eveningCovered = today;
      return;
    }
    const event = records.filter(({ kind, at }) => kind !== 'artifact' && !QUIET_EVENTS.has(kind) &&
      stamp(at) && Date.parse(at) <= +now && pacificDateKey(new Date(at)) === today)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    if (!event) return;
    const line = replayFrames(roomMoment(event)).map((text) => visitLine({ text })).filter(Boolean).join(' · ');
    const visit = paintEveningVisit(document, line, { reduced: settings.reducedMotion() });
    if (!visit) return;
    placeEveningVisit(visit);
    eveningCovered = today;
    root.dataset.eveningVisit = today;
    try { window.localStorage.setItem(VISIT_SEEN, today); } catch { /* The page marker still prevents a duplicate. */ }
    journal.record(event, 'replay', 'evening', now.toISOString());
    timeline.paint();
  }

  function addEntry(container, style = '') {
    if (!container || container.querySelector(':scope > .wave-today-entry')) return;
    const entry = button('Today', () => {
      const palette = container.closest('dialog.palette');
      if (palette?.open) {
        palette.addEventListener('close', timeline.open, { once: true });
        palette.close();
      } else void timeline.open();
    }, `wave-banner-button wave-today-entry ${style}`);
    entry.setAttribute('aria-haspopup', 'dialog');
    container.append(entry);
  }
  function wireEntries() {
    addEntry(document.querySelector('#tableau'), 'wave-today-entrance');
    addEntry(document.querySelector('.palette-box'), 'wave-today-palette');
  }
  wireEntries();
  bus.on('today:open', timeline.open);
  bus.on('mode:change', updatePlace);
  bus.on('room:navigate', updatePlace);

  const queue = paintToast(host, {
    openPop: (event) => replay.pop(roomMoment(journal.get(event) ?? event)),
    getFigures, inPlace,
    reduced: () => settings.reducedMotion() || mode.getMode() === 'work',
    onEscape: focusRoom,
    onShown(event) {
      if (inPlace() && settings.get('sound') && settings.userHasInteracted()) {
        bus.emit('sound:play', { name: 'banner' });
      }
      void notifyNative(event, settings.get('osNotices') === true);
    },
  });

  function raise(event) {
    if (!event) return;
    if (event.kind === 'shelf' && journal.list().some((row) => row.kind === 'shelf' &&
        Boolean(row.detail) !== Boolean(event.detail) &&
        Math.abs(Date.parse(row.at) - Date.parse(event.at)) < 20_000)) return;
    const [added] = journal.remember([event]);
    timeline.paint();
    if (added && added.kind !== 'artifact') queue.push(roomMoment(added));
  }

  bus.on('scene:update', ({ snapshot: next, seq, error } = {}) => {
    const observed = new Date().toISOString();
    if (seq === sequence && Number.isSafeInteger(seq)) return;
    const current = error ? null : next;
    if (current && !needsBaseline && (!Number.isSafeInteger(seq) || sequence === undefined || seq > sequence)) {
      for (const event of deriveEvents(snapshot, next, observed)) raise(event);
    }
    if (current) journal.remember(sceneMoments(current));
    needsBaseline = !current || document.hidden;
    sequence = seq;
    snapshot = current;
    timeline.paint();
    showEveningVisit();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) needsBaseline = true;
    updatePlace();
  });

  const legacy = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1 || node.closest('.wave-banner-host,.wave-today,.wave-banner-replay')) continue;
        if (node.matches('dialog.palette')) addEntry(node.querySelector('.palette-box'), 'wave-today-palette');
        const settingsDialog = node.closest('dialog.wave-settings');
        if (settingsDialog) mountOsNoticeSetting(settingsDialog, settings);
        if (node.id === 'evening-visit') placeEveningVisit(node);
        if (node.matches(LEGACY_LAYERS)) claim(node);
        node.querySelectorAll(LEGACY_LAYERS).forEach(claim);
        if (node.matches(LEGACY)) raise(legacyEvent(node, snapshot?.seats ?? [], {
          mounted, stoppedFromHere: Date.now() - stopRequestedAt < 15_000,
        }));
      }
    }
  });
  legacy.observe(document.body, { childList: true, subtree: true });
  document.querySelectorAll(LEGACY_LAYERS).forEach(claim);
  const settingsDialog = document.querySelector('dialog.wave-settings');
  if (settingsDialog) mountOsNoticeSetting(settingsDialog, settings);
  document.addEventListener('click', (event) => {
    if (event.isTrusted && event.target.closest('#hearth-stop')) stopRequestedAt = Date.now();
  }, true);

  const lighting = new MutationObserver(() => {
    const next = root.dataset.house;
    if (phase && phase !== 'night' && next === 'night' && hourInZone() >= 18) {
      const now = new Date();
      raise(createEvent('night', { id: pacificDateKey(now), at: now.toISOString(), image: false }));
    }
    phase = next;
    timeline.paint();
    showEveningVisit();
  });
  lighting.observe(root, { attributes: true, attributeFilter: ['data-house'] });
  const home = document.getElementById('view-home');
  if (home) new MutationObserver(showEveningVisit).observe(home, { attributes: true, attributeFilter: ['hidden'] });
  const house = document.getElementById('house');
  if (house) {
    let housePhase = house.dataset.phase;
    new MutationObserver(() => {
      const next = house.dataset.phase;
      const now = new Date();
      const dawn = housePhase && housePhase !== 'morning' && next === 'morning' && hourInZone(now) === 7;
      housePhase = next;
      if (!dawn) return;
      pendingDawn = true;
      void loadDawn();
    }).observe(house, { attributes: true, attributeFilter: ['data-phase'] });
  }
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) {
      journal.refresh();
      timeline.paint();
    }
  });
  root.dataset.waveBanners = 'ready';
  updatePlace();
}
