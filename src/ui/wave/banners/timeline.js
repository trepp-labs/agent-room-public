import { pacificDateKey } from '../../evening-visit.js';
import { hourInZone } from '../../house-light.js';
import { button, closeOnEscape, element } from './toast.js';

const TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit',
});
const DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', weekday: 'long', month: 'long', day: 'numeric',
});
const STATUS = { done: 'Done', open: 'Open', failed: 'Failed', waiting: 'Waiting on Warren', unknown: 'Unknown' };
const BEATS = [
  ['morning', '7 am', 'Morning brief'], ['toy', 'Before noon', 'Toy slip'],
  ['hearth', 'Afternoon', 'Hearth paper'], ['evening', 'Evening', 'Scene visit'], ['night', 'Night', 'House goes dark'],
];
const eventOrder = (a, b) => (Date.parse(b.at) || -Infinity) - (Date.parse(a.at) || -Infinity)
  || (a.id < b.id ? -1 : Number(a.id > b.id));
const timeLabel = (at) => Number.isFinite(Date.parse(at)) ? TIME.format(new Date(at)) : 'Time unknown';

export function timelineData(server, events, now = new Date(), scene) {
  const date = pacificDateKey(now);
  const data = server?.date === date ? server : null;
  const isToday = ({ at }) => Number.isFinite(Date.parse(at)) && Date.parse(at) <= +now &&
    pacificDateKey(new Date(at)) === date;
  const moments = events.filter((event) => event.at === null ? event.day === date : isToday(event));
  const activity = events.flatMap((event) => Object.entries(event.interactions ?? {}).map(([kind, action]) =>
    ({ ...action, id: `${kind}:${event.key}`, kind, title: event.title }))).filter(isToday);
  const briefEnd = scene?.snapshot?.brief?.window?.end;
  const merged = new Set(moments.map(({ sourceId }) => sourceId).filter(Boolean));
  const localBeat = {
    morning: moments.find(({ kind }) => kind === 'morning'),
    toy: moments.find(({ kind }) => kind === 'toy'),
    hearth: moments.find(({ kind, hearth }) => kind === 'fight' && hearth),
    evening: events.map((event) => ({ at: event.eveningAt, title: event.title })).find(isToday),
    night: moments.find(({ kind }) => kind === 'night'),
  };
  const onTheDay = new Set(Object.values(localBeat).map((event) => event?.key));
  const marks = [
    ...moments.filter(({ key }) => !onTheDay.has(key)).map((event) =>
      ({ ...event, id: event.key, status: event.layers.timeline.status, moment: event })),
    ...activity.map(({ id, kind, at, title }) => ({ id, at, title: kind === 'replay' ? 'Scene replay opened' : 'Moment image opened',
      detail: title, status: 'done' })),
    ...(data?.events ?? []).filter(({ id }) => !merged.has(id)),
  ].sort(eventOrder);

  return {
    date, marks,
    beats: BEATS.map(([id, slot, title]) => {
      const serverBeat = data?.beats.find((row) => row.id === id);
      const evidence = localBeat[id];
      const detail = serverBeat?.detail || evidence?.detail || (id === 'evening' ? evidence?.title : '');
      const label = id === 'toy' ? detail?.replace(/(^| \/ )Dot(?= ·)/g, '$1ChatGPT Dot') : detail;
      if (evidence) return { ...serverBeat, id, slot, title, status: 'done', at: evidence.at,
        detail: label, moment: evidence.layers ? evidence : undefined };
      if (id === 'morning' && isToday({ at: briefEnd })) return { id, slot, title, status: 'done', at: briefEnd,
        detail: scene.snapshot.brief.board?.live === true ? '' : 'Board coverage unknown.' };
      if (id === 'night' && scene?.phase === 'night' && hourInZone(now) >= 18) {
        return { id, slot, title, status: 'done' };
      }
      return serverBeat ? { ...serverBeat, detail: label } : { id, slot, title, status: 'unknown' };
    }),
    sources: { ...data?.sources, board: scene?.snapshot?.sources?.board?.state === 'ok' &&
      (Array.isArray(scene.snapshot.events) || Array.isArray(scene.snapshot.merges)) },
  };
}

function row(entry, replay, scheduled) {
  const li = element('li', 'wave-today-row');
  const time = timeLabel(entry.at);
  const timing = element('span', 'wave-today-time', scheduled ? entry.slot : time);
  if (scheduled && entry.at && time.toLowerCase().replace(':00', '') !== entry.slot) {
    timing.append(element('small', '', time));
  }
  const copy = element('div', 'wave-today-copy');
  copy.append(element('strong', '', entry.title));
  if (entry.detail) copy.append(element('p', '', entry.detail));
  const status = element('span', 'wave-today-status', STATUS[entry.status] ?? STATUS.unknown);
  status.dataset.status = entry.status;
  li.append(timing, copy, status);
  if (entry.moment) {
    const watch = button('Watch the moment', () => replay(entry.moment), 'wave-banner-button wave-today-watch');
    watch.dataset.eventId = entry.id;
    watch.setAttribute('aria-label', `Watch the moment: ${entry.title}`);
    li.append(watch);
  }
  return li;
}

export function mountTimeline({ replay, readEvents, placeSignal, fetchToday = fetch }) {
  const dialog = element('dialog', 'wave-today');
  dialog.setAttribute('aria-labelledby', 'wave-today-title');
  dialog.dataset.region = 'today';
  const title = element('h2', '', 'Today');
  title.id = 'wave-today-title';
  const day = element('p', 'wave-today-date');
  const heading = element('div');
  heading.append(title, day);
  const close = button('Close', () => dialog.close());
  close.autofocus = true;
  const header = element('header', 'wave-banner-dialog-head');
  header.append(heading, close);
  const body = element('div', 'wave-today-body');
  const beats = element('ol', 'wave-today-list');
  const marks = element('ol', 'wave-today-list');
  const activityTitle = element('h3', '', 'Room events');
  const source = element('p', 'wave-today-sources');
  body.append(beats, activityTitle, marks, source);
  dialog.append(header, body);
  document.body.append(dialog);
  closeOnEscape(dialog);

  let seq = 0;
  let data;
  let brief;
  let last;
  function paint() {
    if (!dialog.open) return;
    const { events, scene } = readEvents();
    const now = new Date();
    const view = timelineData(data, events, now, {
      ...scene, snapshot: { ...scene?.snapshot, brief: scene?.snapshot?.brief ?? brief },
    });
    day.textContent = `${DATE.format(now)} · Pacific time`;
    const key = JSON.stringify(view);
    if (last === key) return;
    last = key;
    const focus = document.activeElement;
    const eventId = dialog.contains(focus) ? focus.dataset.eventId : undefined;
    const activeList = beats.contains(focus) ? beats : marks;
    beats.replaceChildren(...view.beats.map((item) => row(item, replay, true)));
    marks.replaceChildren(...view.marks.map((item) => row(item, replay, false)));
    const missing = [['inbox', 'Inbox'], ['tasks', 'Tasks'], ['cards', 'Decision cards'], ['board', 'Board merges']]
      .filter(([key]) => !view.sources[key]).map(([, label]) => label);
    source.textContent = missing.length ? `Unknown sources · ${missing.join(' · ')}` : view.marks.length ? '' : 'No recorded room events today.';
    if (eventId && document.activeElement === document.body) {
      (activeList.querySelector(`[data-event-id="${CSS.escape(eventId)}"]`) ?? close).focus();
    }
  }

  async function open() {
    if (dialog.open) return;
    dialog.showModal();
    const mine = ++seq;
    paint();
    try {
      const response = await fetchToday('/api/today', { signal: AbortSignal.timeout(2700) });
      if (!response.ok) throw new Error('Today unavailable');
      const next = await response.json();
      if (mine !== seq || !dialog.open) return;
      data = next;
      paint();
      // Standalone Wave lanes can use the existing loopback brief until the shared cache is wired.
      const place = placeSignal();
      if (place && next.beats?.find((item) => item.id === 'morning')?.status === 'unknown' &&
          !readEvents().scene?.snapshot?.brief) {
        const response = await fetchToday('/api/morning-brief?view=card', {
          signal: AbortSignal.any([place, AbortSignal.timeout(2700)]),
        });
        const current = response.ok ? await response.json() : null;
        if (mine === seq && dialog.open) brief = current;
      }
    } catch {
      if (mine === seq && dialog.open && data?.date !== pacificDateKey()) data = null;
    }
    if (mine === seq) paint();
  }

  dialog.addEventListener('close', () => { if (!dialog.open) seq++; });
  return { open, paint };
}
