// The labs flag (contract C4). Prototypes for new areas stay hidden unless labs is on.
// labs is a saved setting (default false); ?labs=1 turns it on for this page only, without saving.
// Each prototype is src/ui/wave/labs/<id>.js + <id>.css. Add its id to LAB_IDS: the file is imported only
// while labs is on, and calls registerLab({ id, name, mount }). mount(ctx) may return a teardown function,
// called when labs turns off. The lane links /ui/wave/labs/<id>.css only while the lab is mounted.
export const LAB_IDS = Object.freeze([
]);
const ID = /^[a-z][a-z0-9-]{0,40}$/;
export const isBool = (value) => typeof value === 'boolean';

const labs = new Map();
const running = new Map();
let state = { ctx: null, doc: null, saved: false, page: false };

export const labsOn = () => Boolean(state.ctx) && (state.saved || state.page);
export const labsFromUrl = (search = '') => new URLSearchParams(search).get('labs') === '1';
export const listLabs = () => [...labs.values()].map(({ id, name }) => ({ id, name, mounted: running.has(id) }));

function start(lab) {
  if (running.has(lab.id) || !labsOn()) return;
  const link = state.doc?.createElement('link');
  if (link) {
    link.rel = 'stylesheet';
    link.href = `/ui/wave/labs/${lab.id}.css`;
    link.dataset.lab = lab.id;
    state.doc.head.append(link);
  }
  try {
    const stop = lab.mount(state.ctx);
    running.set(lab.id, () => {
      link?.remove();
      if (typeof stop === 'function') stop();
    });
  } catch (error) {
    link?.remove();
    console.warn(`Lab ${lab.id} could not mount`, error);
  }
}

function sync() {
  if (labsOn()) for (const lab of labs.values()) start(lab);
  else for (const [id, stop] of running) {
    running.delete(id);
    try { stop(); } catch { /* a lab that fails to clean up stays gone */ }
  }
}

export function registerLab({ id, name, mount } = {}) {
  if (typeof id !== 'string' || !ID.test(id)) throw new TypeError(`invalid lab id: ${id}`);
  if (typeof name !== 'string' || !name.trim() || typeof mount !== 'function') throw new TypeError(`lab ${id} needs a name and a mount`);
  const known = labs.get(id);
  if (known && known.mount !== mount) throw new TypeError(`lab already registered: ${id}`);
  if (!known) labs.set(id, Object.freeze({ id, name, mount }));
  start(labs.get(id));
}

export default function mount(ctx, { page = globalThis.window, ids = LAB_IDS, load = (id) => import(`./${id}.js`) } = {}) {
  const { settings, bus } = ctx;
  state = { ctx, doc: page?.document ?? null, saved: settings.define('labs', false, isBool), page: labsFromUrl(page?.location?.search) };
  let loaded = false;
  function refresh() {
    sync();
    if (!labsOn() || loaded) return;
    loaded = true;
    for (const id of ids) load(id).catch((error) => console.warn(`Lab ${id} could not load`, error));
  }
  const off = bus.on('settings:change', ({ key, value }) => {
    if (key !== 'labs') return;
    state = { ...state, saved: value };
    refresh();
  });
  refresh();
  return () => {
    off();
    state = { ...state, ctx: null };
    sync();
  };
}
