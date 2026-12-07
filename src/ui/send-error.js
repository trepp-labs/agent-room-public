// A failed send is said once. When a seat's transport fails, the room stores the reason as that
// seat's reply (meta.error, e.g. "Claude isn't connected: ...") and also ends the stream with the
// same text. The reply row stays in the thread and explains it, so the red line above the
// composer stays empty for that case. Failures no reply explains still show the red line.
// The reply row and the stream error arrive on different connections, in either order.

const STORED = 500; // the room keeps the first 500 characters of the reason (noteFailure)

const key = (text) => String(text ?? '').trim().slice(0, STORED);

export function createSendError(line) {
  const told = new Set();
  const paint = (text) => {
    line.textContent = text;
    line.hidden = !text;
  };
  return {
    // Every row the thread paints passes through here.
    row(row) {
      if (row?.role !== 'agent' || !row.meta?.error || typeof row.text !== 'string') return;
      const said = key(row.text);
      if (!said) return;
      told.add(said);
      if (told.size > 32) told.delete(told.values().next().value);
      if (key(line.textContent) === said) paint('');
    },
    // The stream's error, or '' when a new send starts (that also forgets older replies).
    show(message) {
      const text = String(message ?? '');
      if (!text) told.clear();
      paint(text && told.has(key(text)) ? '' : text);
    },
  };
}
