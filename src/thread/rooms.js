import { findMentions } from '../agents/mentions.js';

// Four standing threads. They are chats. They are not the shared thread,
// and they are not Porch, Table, Hearth, or Night desk.
export const ROOMS = [
  { id: 'room-daily', room: 'daily', title: 'Daily' },
  { id: 'room-build', room: 'build', title: 'Build' },
  { id: 'room-debate', room: 'debate', title: 'Debate' },
  { id: 'room-dot-architect', room: 'dot-architect', title: 'Dot and Architect', seats: ['gpt', 'architect'] },
];

const ALL = /@all(?=$|[^\w-])/i;

export function ensureRooms(chats) {
  const added = [];
  for (const spec of ROOMS) {
    if (chats.some((chat) => chat.id === spec.id || chat.room === spec.room)) continue;
    const chat = {
      id: spec.id,
      room: spec.room,
      agent: null,
      mentionOnly: true,
      project: { kind: 'thread', name: spec.title },
      unread: 0,
      createdAt: new Date().toISOString(),
      messages: [],
    };
    if (spec.seats) chat.seats = [...spec.seats];
    chats.push(chat);
    added.push(chat);
  }
  return added;
}

export function roomSeats(chat, rosterIds) {
  return Array.isArray(chat.seats) ? [...chat.seats] : [...rosterIds];
}

// Mention-only, and only inside this thread's seats.
// @all means those seats. A name from outside a closed thread is refused.
// TOP DAWG's deal stays on the shared thread. It does not run here.
export function roomSpeakers(text, agents, seats) {
  const seated = agents.filter((agent) => seats.includes(agent.id));
  if (ALL.test(String(text ?? ''))) return seated.map((agent) => agent.id);
  const named = findMentions(text, agents);
  const outside = named.filter((id) => !seats.includes(id));
  if (outside.length) {
    throw Object.assign(new Error('this thread holds only Dot and Architect'), { statusCode: 400 });
  }
  return named.filter((id) => seats.includes(id));
}
