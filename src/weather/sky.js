// Weather is a reading of pulls and corrections. It does not post, merge, or approve.

export const FLOOD = 'Flash flood. The day is drowning in pulls that will not move.';

const SKY = {
  fail: { sky: 'cloud', word: 'Cloud' },
  merge: { sky: 'sun', word: 'Sun' },
  stall: { sky: 'fog', word: 'Fog' },
};

const FAIL = new Set(['fail', 'failed', 'failure', 'error', 'cancelled', 'canceled', 'timed_out']);

function word(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function outcomeOf(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const mark = word(data.conclusion || data.status || data.checks);
  if (data.failed === true || FAIL.has(mark) || event.kind === 'ci.fail') return 'fail';
  if (event.kind === 'github.pr' && data.merged === true) return 'merge';
  return null;
}

export function skyFromPulls(pulls) {
  const ranked = [];
  for (const [index, pull] of (pulls ?? []).entries()) {
    const sky = SKY[pull?.outcome];
    if (!sky) continue;
    const at = Date.parse(pull.at ?? '');
    ranked.push({ sky, at: Number.isFinite(at) ? at : 0, index });
  }
  if (!ranked.length) return { sky: null, word: null };
  ranked.sort((a, b) => a.at - b.at || a.index - b.index);
  const latest = ranked.at(-1).sky;
  return { sky: latest.sky, word: latest.word };
}

// A bad run is two corrections, then one that strikes a correction, still the latest.
// A later correction that does not strike a correction is the water dropping.
export function floodFromCorrections(corrections) {
  const rows = (corrections ?? []).filter((row) => row && typeof row.id === 'string');
  if (rows.length < 3) return null;
  const ids = new Set(rows.map((row) => row.id));
  const last = rows.at(-1);
  if (!ids.has(last.strikes)) return null;
  return FLOOD;
}

export function weatherFrom({ status, events, corrections } = {}) {
  const pulls = [];
  const seen = typeof status?.updated_at === 'string' ? status.updated_at : '';
  const stuck = status?.now?.stuck;
  if (Array.isArray(stuck)) {
    for (const row of stuck) {
      if (row && typeof row.title === 'string' && row.title.trim()) pulls.push({ outcome: 'stall', at: seen });
    }
  }
  for (const event of events ?? []) {
    const outcome = outcomeOf(event);
    if (outcome) pulls.push({ outcome, at: event.time });
  }
  return { ...skyFromPulls(pulls), flood: floodFromCorrections(corrections) };
}
