// The first screen after the tableau. The hour, the brief placement, and one seat's tell
// are already in the HTML. Nothing here fetches, wakes a seat, or arms a timer.

import { clockLabel, litRoom, pacificClock, phaseLabel, phaseOf } from './house-hours.js';

const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => ESCAPE[character]);
}

function tellMarkup(seat) {
  if (!seat?.name || !seat.tell) return '';
  return `<p id="house-tell" class="house-tell" data-seat="grok" data-hook="seat-tell"><b>How ${escapeHtml(seat.name)} answers:</b> ${escapeHtml(seat.tell)}</p>`;
}

function surface(place) {
  switch (place) {
    case 'table':
    case 'night-desk':
      return place;
    default: {
      const unexpected = place;
      throw new Error(`unexpected brief place: ${unexpected}`);
    }
  }
}

function paintHeader(html, { phase, label, datetime, clockText }) {
  return html
    .replace(
      /<section id="house" class="house"(?: data-phase="[^"]*")?/,
      () => `<section id="house" class="house" data-phase="${phase}"`,
    )
    .replace(
      /<time id="house-clock"[^>]*>[^<]*<\/time>/,
      () => `<time id="house-clock" datetime="${datetime}">${clockText}</time>`,
    )
    .replace(
      /<p id="house-phase"[^>]*>[^<]*<\/p>/,
      () => `<p id="house-phase" aria-live="polite">${label}</p>`,
    );
}

function roomSpans(html) {
  const re = /<section\b[^>]*\bdata-room="([^"]+)"[^>]*>/g;
  const opens = [];
  let match = re.exec(html);
  while (match) {
    opens.push({ room: match[1], start: match.index, openEnd: re.lastIndex });
    match = re.exec(html);
  }
  return opens.map((open, index) => {
    const close = html.indexOf('</section>', open.openEnd);
    if (close < 0) throw new Error(`unclosed room ${open.room}`);
    const next = opens[index + 1]?.start ?? Infinity;
    if (close > next) throw new Error(`room ${open.room} wraps another room`);
    return { ...open, end: close + '</section>'.length };
  });
}

function paintRoom(section, room, lit) {
  const on = room === lit;
  let next = section.replace(/ data-lit="(?:true|false)"/, '');
  next = next.replace(`data-room="${room}"`, `data-room="${room}" data-lit="${on}"`);
  next = on
    ? next.replace('<p class="house-lit" hidden>Lit</p>', '<p class="house-lit">Lit</p>')
    : next.replace('<p class="house-lit">Lit</p>', '<p class="house-lit" hidden>Lit</p>');
  if (room === 'night-desk') {
    const lamp = on ? 'Lamp on' : 'Lamp out';
    next = next.replace(
      /<p id="night-desk-lamp"[^>]*>[^<]*<\/p>/,
      `<p id="night-desk-lamp" class="house-lamp" role="status">${lamp}</p>`,
    );
  }
  return next;
}

function paintRooms(html, lit) {
  let out = html;
  for (const room of roomSpans(out).reverse()) {
    const section = out.slice(room.start, room.end);
    out = out.slice(0, room.start) + paintRoom(section, room.room, lit) + out.slice(room.end);
  }
  return out;
}

function briefCaption(place) {
  switch (place) {
    case 'table':
      return 'The brief is on the table.';
    case 'night-desk':
      return 'The brief is on the night desk.';
    default: {
      const unexpected = place;
      throw new Error(`unexpected brief place: ${unexpected}`);
    }
  }
}

function placeBrief(html, place) {
  const tag = '<morning-brief></morning-brief>';
  if (html.split(tag).length !== 2) throw new Error('morning brief missing');
  let out = html.replace(tag, '');
  const slot = place === 'night-desk' ? 'night-desk-papers' : 'table-papers';
  const open = `<div id="${slot}" class="house-papers">`;
  if (!out.includes(open)) throw new Error(`missing papers: ${slot}`);
  out = out.replace(open, `${open}${tag}`);
  return out.replace(
    /<p id="house-brief-place"[^>]*>[^<]*<\/p>/,
    `<p id="house-brief-place" class="hint">${briefCaption(place)}</p>`,
  );
}

// briefPlace, when the house already has one, wins over the hour. A fresh house omits it,
// and the brief lies on the table by day or the night desk from last light through night.
// null is a press that saved no place: the clock still lights a room, and the paper stays put.
export function stampMorning(html, { now = new Date(), briefPlace, seat } = {}) {
  const clock = pacificClock(now);
  const phase = phaseOf(clock.hour, clock.minute);
  const lit = litRoom(phase);
  const datetime = `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`;
  let out = paintHeader(html, { phase, label: phaseLabel(phase), datetime, clockText: clockLabel(now) });
  out = paintRooms(out, lit);
  if (briefPlace !== null) out = placeBrief(out, surface(briefPlace ?? lit));
  return out.replace('<!--HOUSE_TELL-->', () => tellMarkup(seat));
}
