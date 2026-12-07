// When the door swing finishes, one short line is posted in the room.
// The address stays. The doorway functions are called, not rewritten.

import { DOOR_MS, bindDoorway } from './doorway.js';
import { postHouseLine } from './house-voice.js';

export const DOOR_SHUT = 'The door is shut.';

export function roomTranscript(doc) {
  return doc.getElementById?.('house-transcript')
    ?? doc.getElementById?.('log')
    ?? null;
}

export function postDoorShut(doc) {
  return postHouseLine(DOOR_SHUT, roomTranscript(doc));
}

export function doorSwingOptions(doc, { onEnter, now, setTimer = setTimeout } = {}) {
  return {
    onEnter,
    now,
    setTimer: (finish, ms = DOOR_MS) => setTimer(() => {
      finish();
      postDoorShut(doc);
    }, ms),
  };
}

export function bindDoorShut(doc, options) {
  return bindDoorway(doc, doorSwingOptions(doc, options));
}
