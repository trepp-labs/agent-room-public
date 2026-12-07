// Wave lane "seat": acting on agents from the room. A figure (or any portrait or card) emits
// 'agent:focus' { seat, rect?, el? } and the seat sheet opens beside it. The sheet reads only the
// scene lane's 'scene:update' snapshots and never polls the scene itself; with no snapshot yet it
// asks once with 'scene:refresh'. It moves between places only by emitting 'room:navigate'
// { from, to, via } for the crossing lane to perform, and closes on any room navigation.

import { createSeatSheet } from './sheet.js';

// The figures contract (TOP DAWG ruling): an ES module, not a window global. Loaded with import()
// so the sheet still mounts, with initials, when the figures lane is absent or fails to load.
export const FIGURES_URL = '/ui/wave/figures/figures.js';
export const BOOT_URL = '/ui/wave/boot.js';

// Asks for figures.js only when the boot list mounts the figures lane, so a room without it logs no
// 404. boot.js is the module core already loaded; importing it again makes no request.
export async function loadFiguresIfMounted(importer = (url) => import(url)) {
  const boot = await importer(BOOT_URL);
  const lanes = Array.isArray(boot?.default) ? boot.default : [];
  if (!lanes.some((lane) => lane?.dir === 'figures')) return null;
  return importer(FIGURES_URL);
}

// Portraits for registry seats only; any other seat keeps the sheet's own initials disc, whose
// ink is chosen for contrast against the snapshot colour.
export function figurePortraits(load = () => loadFiguresIfMounted()) {
  let kit = null;
  const portrait = (id) => {
    if (!kit || !kit.ids.has(id)) return null;
    return kit.portrait(id, { size: 48 });
  };
  const ready = Promise.resolve()
    .then(load)
    .then((mod) => {
      if (typeof mod?.portrait !== 'function' || !Array.isArray(mod?.seats)) return false;
      kit = { portrait: mod.portrait, ids: new Set(mod.seats.map((seat) => seat?.id).filter(Boolean)) };
      return true;
    })
    .catch(() => false);
  return { portrait, ready };
}

function initial(ctx) {
  try {
    const store = ctx.scene ?? globalThis.window?.__agentRoomWave?.scene;
    const latest = store?.latest?.();
    if (!latest || typeof latest !== 'object') return null;
    return Array.isArray(latest.seats) ? { snapshot: latest } : latest;
  } catch {
    return null;
  }
}

export default function mount(ctx, { loadFigures } = {}) {
  const bus = ctx?.bus;
  if (!bus || typeof document === 'undefined' || document.getElementById('seat-sheet')) return undefined;
  const figures = figurePortraits(loadFigures);
  const sheet = createSeatSheet({
    portrait: figures.portrait,
    refresh: () => bus.emit('scene:refresh'),
    navigate: (detail) => bus.emit('room:navigate', detail),
  });
  figures.ready.then((ok) => { if (ok) sheet.repaint(); });
  const first = initial(ctx);
  if (first) sheet.scene(first);
  bus.on('scene:update', (detail) => sheet.scene(detail));
  bus.on('agent:focus', (detail) => sheet.open(detail?.seat, detail ?? {}));
  // Closes on a committed move only (core's hashchange event carries no `via`). A request, its own
  // included, dismisses nothing until the crossing handles it (the sheet closes itself then).
  bus.on('room:navigate', (detail) => { if (!detail?.via) sheet.navigate(); });
  bus.on('mode:change', (detail) => sheet.mode(detail?.to));
  return undefined;
}
