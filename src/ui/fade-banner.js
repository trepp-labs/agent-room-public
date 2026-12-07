// A line that fades on its own. No button, no click. It sits beside the thing it names.
// It is not written into that thing.

export const SHELF_LANDED = 'Shelf landed.';
export const FIGHT_STOPPED = 'Fight stopped.';
export const FADE_MS = 4200;

export function seatStopped(name) {
  const text = typeof name === 'string' ? name.trim() : '';
  return text ? `${text} stopped.` : '';
}

export function noticeForSeat(row, name) {
  if (!row || row.role !== 'agent' || row.streaming || !row.meta?.toy) return '';
  if (row.meta.toy === 'deal') return FIGHT_STOPPED;
  return seatStopped(name);
}

export function placeFadeBanner(anchor, text, { kind, setTimer = setTimeout, ms = FADE_MS } = {}) {
  if (!anchor?.parentNode || typeof text !== 'string' || !text) return null;
  const doc = anchor.ownerDocument ?? globalThis.document;
  const banner = doc.createElement('p');
  banner.className = 'fade-banner';
  banner.setAttribute('role', 'status');
  if (kind) banner.setAttribute('data-banner', kind);
  banner.textContent = text;
  anchor.parentNode.insertBefore(banner, anchor);
  setTimer(() => banner.remove(), ms);
  return banner;
}
