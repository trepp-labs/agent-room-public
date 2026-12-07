import path from 'node:path';
import { createSeatStatus, NOTE_MAX, STATES } from '../../house/seat-status.js';

// A seat says in one line what it is doing. The row is stored and handed back; nothing else happens.

// Off for now: test/mcp-server.test.js pins the exact tool list, and an existing test changes only
// with Warren's yes. To turn it on, set this to true and add 'room_status' to that list.
export const enabled = false;

export function roomStatusTool({ lane, slate, ToolError }) {
  // shortcut: extra tools get no dataDir, so this uses the slate's, which sits in it; pass dataDir in the tool ctx if they ever part.
  const status = slate?.file && createSeatStatus({
    dataDir: path.dirname(slate.file),
    isSeat: (id) => Boolean(lane?.registry?.get(id)),
  });
  return {
    name: 'room_status',
    title: 'Say what you are doing',
    description: `Record one line on what you are doing now; the room shows it under your name. state is one of ${STATES.join(', ')}; `
      + `note is plain text up to ${NOTE_MAX} characters. You can only report for yourself. `
      + 'This wakes no seat, calls no model and posts nowhere. It is not an approval.',
    inputSchema: {
      type: 'object',
      properties: {
        seat: { type: 'string', description: 'Your own seat id. Optional; defaults to you.' },
        state: { type: 'string', enum: STATES },
        note: { type: 'string' },
      },
      required: ['state'],
      additionalProperties: false,
    },
    handler({ seat, state, note }, agent) {
      if (!status) throw new ToolError('seat status is not available');
      if (seat !== undefined && seat !== agent) throw new ToolError('a seat reports only its own status');
      try {
        const row = status.record({ seat: agent, state, note });
        return { text: `Status recorded: ${row.state}${row.note ? ` · ${row.note}` : ''}. Nobody was woken.`, out: { status: row } };
      } catch (err) {
        if (err.statusCode) throw new ToolError(err.message);
        throw err;
      }
    },
  };
}

export default function seatStatus(ctx) {
  return enabled ? [roomStatusTool(ctx)] : [];
}
