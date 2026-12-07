import mounts from '../boot.js';
import { createBus } from './bus.js';
import { createMode } from './mode.js';
import { createSettings } from './settings.js';
import { regions } from './regions.js';

const bus = createBus();
const mode = createMode(bus);
const settings = createSettings(bus);
const ctx = Object.freeze({ bus, mode, settings, regions });
window.__agentRoomWave = ctx;

window.addEventListener('hashchange', ({ oldURL, newURL }) => {
  const hash = (url) => new URL(url).hash || '#/';
  bus.emit('room:navigate', { from: hash(oldURL), to: hash(newURL) });
});

const warned = new Set();
function warn(dir, error) {
  if (warned.has(dir)) return;
  warned.add(dir);
  console.warn(`Wave UI could not load ${dir}`, error);
}

for (const { dir, css } of mounts) {
  if (!css) continue;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = css;
  link.addEventListener('error', () => warn(dir, new Error(`stylesheet failed: ${css}`)), { once: true });
  document.head.append(link);
}

for (const { dir, load } of mounts) {
  if (!load) continue;
  void (async () => {
    try {
      const { default: mount } = await load();
      if (typeof mount === 'function') await mount(ctx);
    } catch (error) {
      warn(dir, error);
    }
  })();
}
