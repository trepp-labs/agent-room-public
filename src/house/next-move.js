const byId = (a, b) => a.id < b.id ? -1 : Number(a.id > b.id);
const clip = (line, max) => line.length <= max ? line : `${line.slice(0, max - 1).toWellFormed().trimEnd()}…`;

export function rankNextMoves({ asks = [], problems = [], stale = [], unread = [], boardSetup = null } = {}) {
  const moves = [];
  const seen = new Set();
  function add(rows, make) {
    for (const row of [...rows].sort((a, b) => a.at - b.at || byId(a, b))) {
      const move = make(row);
      if (seen.has(move.id)) continue;
      seen.add(move.id);
      moves.push({ ...move, title: clip(move.title.replace(/!/g, '').replace(/\s+/g, ' ').trim(), 60), why: clip(move.why, 160) });
    }
  }
  add(asks, ({ id, text, target }) => ({
    id: `ask:${id}`, title: 'Answer an inbox ask', why: `Inbox · ${text}`, target, source: 'inbox',
  }));
  add(problems, ({ id, name, activity, evidence, target }) => ({
    id: `problem:${id}`, title: activity === 'failed' ? `Check what failed for ${name}` : `See what is blocking ${name}`,
    why: `${evidence.source} · ${evidence.text}`, target, source: evidence.source,
  }));
  add(stale, ({ id, name, evidence, target }) => ({
    id: `stale:${id}`, title: `Check in with ${name}`,
    why: `${evidence.source} · ${evidence.text}`, target, source: evidence.source,
  }));
  add(unread, ({ id, label, target }) => ({
    id: `unread:${id}`, title: `Read ${label}`, why: 'Thread · An unread room thread has a seat reply.',
    target, source: 'thread',
  }));
  if (boardSetup) moves.push({
    id: 'board:connect', title: 'Connect the Board', why: `Board · ${boardSetup.why}`, target: boardSetup.target, source: 'board',
  });
  if (moves.length === 0) moves.push({
    id: 'quiet', title: 'Nothing needs you right now.', why: 'Scene · No current item needs your attention.',
    target: { region: 'awareness', action: 'none' }, source: 'scene',
  });
  return moves;
}
