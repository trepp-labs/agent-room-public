import { isLive } from '../api/chat-archive.js';
import { HOUSE_TZ, houseLight, housePhase } from '../ui/house-light.js';

// A debate is a live chat that opened with the room convention `intent: debate`
// and has not since closed with a note that says done, decided, confirmed, or closed.
const OPENS = /\bintent:\s*debate\b/i;
const NOTE = /\bintent:\s*note\b/i;
const CLOSES = /\b(?:decided|confirmed|closed)\b/i;
const DONE = /\bdone\b/i;
const NOT_DONE = /\bnot\s+done\b/i;

export function messageText(message) {
  return typeof message?.text === 'string' ? message.text : '';
}

export function opensDebate(message) {
  return message?.meta?.intent === 'debate' || OPENS.test(messageText(message));
}

export function closesDebate(message) {
  if (message?.meta?.debate === 'closed') return true;
  const text = messageText(message);
  if (message?.meta?.intent !== 'note' && !NOTE.test(text)) return false;
  if (CLOSES.test(text)) return true;
  return DONE.test(text) && !NOT_DONE.test(text);
}

// The fold is kept per chat and picks up where it stopped: chats only gain lines at the end, so
// the home page and the glance read the new lines, not every line the room ever held.
// A different message list, or a different line where the last read stopped, starts it over.
const folds = new WeakMap();

export function chatDebating(chat) {
  const messages = chat?.messages;
  if (!Array.isArray(messages)) return false;
  let fold = folds.get(chat);
  if (!fold || fold.messages !== messages || messages.length < fold.read
    || (fold.read > 0 && messages[fold.read - 1] !== fold.last)) {
    fold = { messages, read: 0, last: undefined, open: false };
  }
  let { open } = fold;
  for (let index = fold.read; index < messages.length; index++) {
    const message = messages[index];
    if (closesDebate(message)) open = false;
    if (opensDebate(message)) open = true;
  }
  fold.open = open;
  fold.read = messages.length;
  fold.last = messages[messages.length - 1];
  if (typeof chat === 'object') folds.set(chat, fold);
  return open;
}

export function countDebates(chats) {
  if (!Array.isArray(chats)) return 0;
  return chats.filter((chat) => isLive(chat) && chatDebating(chat)).length;
}

function markCount(value) {
  return Number.isSafeInteger(value) && value >= 0
    ? { count: value, known: true }
    : { count: null, known: false };
}

export function projectHouseGlance({
  agents = [], debates = 0, blockers = null, merges = null, now = Date.now(), tz = HOUSE_TZ,
} = {}) {
  const phase = housePhase(now, tz);
  const seats = agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    initials: agent.avatar || agent.initials,
    color: agent.color,
    ink: agent.appearance?.ink ?? null,
    live: agent.presence?.status === 'online',
  }));
  return {
    phase,
    light: houseLight(phase),
    tz,
    seats,
    marks: {
      live: { count: seats.filter((seat) => seat.live).length, known: true },
      debate: markCount(debates),
      blocker: markCount(blockers),
      merged: markCount(merges),
    },
  };
}
