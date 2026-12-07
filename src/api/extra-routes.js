import { readExtraFactories } from '../extra-modules.js';

const factories = await readExtraFactories(new URL('./extra/', import.meta.url));

export function loadExtraRoutes(ctx) {
  return factories.map((factory) => factory(ctx)).filter((route) => route !== null);
}
