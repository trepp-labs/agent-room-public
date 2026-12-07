// The house keeps Pacific hours. Morning is bright, afternoon warm, evening dim, night dark.
export const HOUSE_TZ = 'America/Los_Angeles';

const PHASES = ['morning', 'afternoon', 'evening', 'night'];

// One formatter per zone: building one costs far more than using it.
const hourFormats = new Map();

export function hourInZone(now = Date.now(), tz = HOUSE_TZ) {
  let format = hourFormats.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' });
    hourFormats.set(tz, format);
  }
  const hour = format.formatToParts(now).find((part) => part.type === 'hour');
  const value = Number(hour?.value);
  if (!Number.isInteger(value)) throw new Error('no hour');
  return value % 24; // some engines report midnight as 24
}

// 6:00–11:59 morning, 12:00–16:59 afternoon, 17:00–20:59 evening, 21:00–5:59 night.
export function housePhase(now = Date.now(), tz = HOUSE_TZ) {
  const hour = hourInZone(now, tz);
  if (hour >= 6 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 21) return 'evening';
  return 'night';
}

export function houseLight(phase) {
  switch (phase) {
    case 'morning': return 'bright';
    case 'afternoon': return 'warm';
    case 'evening': return 'dim';
    case 'night': return 'dark';
    default: {
      const unexpected = phase;
      throw new Error(`unknown house phase ${unexpected}`);
    }
  }
}

export function houseLightName(phase) {
  const light = houseLight(phase);
  const label = phase.charAt(0).toUpperCase() + phase.slice(1);
  return `${label} · ${light}`;
}

export function applyHouseLight(root, now = Date.now(), tz = HOUSE_TZ) {
  const phase = housePhase(now, tz);
  if (!PHASES.includes(phase)) throw new Error(`unknown house phase ${phase}`);
  root.dataset.house = phase;
  root.dataset.light = houseLight(phase);
  return phase;
}

export function startHouseLight(root, label, now = () => Date.now()) {
  const paint = () => {
    const phase = applyHouseLight(root, now());
    if (!label) return phase;
    const text = houseLightName(phase);
    if (label.textContent !== text) label.textContent = text;
    return phase;
  };
  paint();
  const timer = setInterval(paint, 30_000);
  const doc = root.ownerDocument;
  doc?.addEventListener('visibilitychange', paint);
  return () => {
    clearInterval(timer);
    doc?.removeEventListener('visibilitychange', paint);
  };
}
