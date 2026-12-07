import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Coordinator } from './coordinator.js';
import { handle } from './http.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function createCoordinator({ dataDir = path.join(ROOT, 'data'), registry, now, leaseTimers } = {}) {
  const coord = new Coordinator({ dataDir, registry, now, leaseTimers });
  let onStep = null;
  return {
    handle: (req, res) => handle(coord, req, res, { onStep }),
    // The steer queue's onStepBoundary: called after an HTTP claim or progress, its notes go back in that reply.
    setStepHook: (fn) => { onStep = fn; },
    listCards: () => coord.listCards(),
    close: () => coord.close(),
    coord,
  };
}
