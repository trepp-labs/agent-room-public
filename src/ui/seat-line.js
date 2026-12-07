// A tap on a seat posts one short line from that seat into the room.
// The address stays where it is. The door stays shut. Nobody is mentioned.

const LINE_LIMIT = 160;

const LINES = {
  grok: 'One or two names, why them, then he stops.',
  claude: 'The line that will be wrong by tomorrow, and where it was said.',
  gpt: 'A thing he put on disk, then what it proved.',
  architect: 'A napkin: a few lines, and one wall the shape leans on.',
  scout: 'Two real leads, then the near-miss and why it tempts.',
  steward: "A stamp: holds, or doesn't, and the line that failed.",
  eggbot: 'The specimen: one fact, the likely cause, and the test that would embarrass the theory.',
};

const BY_NAME = new Map([
  ['TOP DAWG', 'grok'],
  ['Claude Hub', 'claude'],
  ['ChatGPT Dot', 'gpt'],
  ['Architect', 'architect'],
  ['Scout', 'scout'],
  ['Floor Steward', 'steward'],
  ['dr eggbot', 'eggbot'],
]);

const SEAT_SELECTORS = ['.tableau-seat', '.house-seat', '.glance-seat', '.agent-row'];

export function oneSeatLine(value) {
  if (typeof value !== 'string') return '';
  const text = value
    .replaceAll('\0', ' ')
    .replace(/@[\w-]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, LINE_LIMIT);
}

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function readAttr(node, name) {
  return node?.getAttribute?.(name) || node?.dataset?.[name] || '';
}

function nameOf(seat) {
  const named = seat.querySelector?.('.tableau-name')
    || seat.querySelector?.('b')
    || seat.querySelector?.('strong');
  if (named?.textContent) return clean(named.textContent);
  const bits = [];
  for (const node of seat.childNodes ?? []) {
    if (node.nodeType === 3) bits.push(node.textContent);
    else if (node.classList && !node.classList.contains('mini') && !node.classList.contains('tell')) {
      bits.push(node.textContent);
    }
  }
  return clean(bits.join(' ')).split('·')[0].trim();
}

export function seatFrom(target) {
  const start = target?.nodeType === 1 ? target : (target?.parentElement ?? target?.parentNode);
  if (!start?.closest) return null;
  const seat = SEAT_SELECTORS.map((selector) => start.closest(selector)).find(Boolean);
  if (!seat) return null;
  const name = nameOf(seat);
  const id = readAttr(seat, 'data-seat') || readAttr(seat, 'data-id') || readAttr(seat, 'data-agent') || BY_NAME.get(name) || '';
  if (!id && !name) return null;
  return {
    id,
    name,
    tell: clean(seat.querySelector?.('.tell')?.textContent),
    node: seat,
  };
}

export function shortSeatLine(seat) {
  const shown = oneSeatLine(seat?.tell);
  if (shown) return shown;
  const id = seat?.id || BY_NAME.get(clean(seat?.name));
  const known = oneSeatLine(id ? LINES[id] : '');
  if (known) return known;
  return oneSeatLine(seat?.name);
}

function wouldLeave(seat) {
  if (seat.getAttribute?.('data-door')) return true;
  const href = seat.getAttribute?.('href') || '';
  if (href.startsWith('#')) return true;
  return seat.nodeName === 'A' || seat.nodeName === 'BUTTON';
}

// The open thread is the room. Otherwise the line stays on the house, in the room panel.
export function roomTranscript(doc) {
  const thread = doc.getElementById?.('view-thread');
  const log = doc.getElementById?.('log') ?? null;
  const room = doc.getElementById?.('panel-room') ?? null;
  const open = thread && thread.hidden !== true && !thread.hasAttribute?.('hidden');
  if (open && log) return log;
  return room || log;
}

export function postSeatLine(seat, transcript) {
  const text = shortSeatLine(seat);
  if (!text || typeof transcript?.append !== 'function') return null;
  const doc = transcript.ownerDocument ?? globalThis.document;
  if (typeof doc?.createElement !== 'function') return null;
  const article = doc.createElement('article');
  article.className = 'msg agent seat-line';
  if (seat.id) article.dataset.seat = seat.id;
  article.dataset.speaker = seat.name || seat.id;
  const who = doc.createElement('b');
  who.textContent = seat.name || seat.id;
  const paragraph = doc.createElement('p');
  paragraph.textContent = text;
  article.append(who, paragraph);
  transcript.append(article);
  return article;
}

export function bindSeatLine(doc, { transcript } = {}) {
  const log = () => {
    if (typeof transcript === 'function') return transcript();
    if (transcript) return transcript;
    return roomTranscript(doc);
  };
  const onClick = (event) => {
    const seat = seatFrom(event?.target);
    if (!seat) return false;
    const line = shortSeatLine(seat);
    if (!line) return false;
    if (wouldLeave(seat.node)) {
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
    }
    const article = postSeatLine(seat, log());
    return Boolean(article);
  };
  doc.addEventListener?.('click', onClick, true);
  return { onClick };
}
