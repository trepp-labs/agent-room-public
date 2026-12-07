import * as boardAsk from './board-ask.js';
import * as blocked from './blocked.js';
import * as mismatch from './mismatch.js';
import * as stuck from './stuck.js';
import * as unproven from './unproven.js';
import * as parked from './parked.js';
import * as staleStamp from './stale-stamp.js';

// Every one-inbox source. Lanes fill in their own file and leave this list alone.
export const SOURCES = Object.freeze(
  [boardAsk, blocked, stuck, mismatch, unproven, parked, staleStamp].filter((source) => source.enabled !== false),
);
