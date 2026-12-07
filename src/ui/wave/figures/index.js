// The figure kit's wave mount. The API lives in figures.js: lanes import it directly,
//   import { figure, portrait, seats } from '/ui/wave/figures/figures.js';
// which works whenever they load (the module is cached; the sprite goes in on first use).
// The bus has no replay, so 'figures:ready' only reaches lanes already listening.

import { ensureSprite, figure, portrait, seats, PRESENCE, setActive } from './figures.js';

export * from './figures.js';

export default function mount(ctx) {
  ensureSprite(document);
  ctx.bus.emit('figures:ready', { figure, portrait, seats, presence: PRESENCE, setActive });
}
