import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';
import { readFinishedFight } from '../hearth/paper-placeholder.js';
import { openInbox } from '../inbox/inbox.js';
import { collect as collectBlocked } from '../inbox/sources/blocked.js';
import { winningLine } from '../slate/from-fight.js';
import { requireSlateLoopback } from '../slate/http.js';
import { grokQueueId } from '../transports/hub.js';
import { normalizePaper } from './paper.js';
import { createStandingRules } from './standing-rules.js';
import { classifySeats } from './stuck.js';
import { awayGap, buildAwayPaper, cleanAwayText } from './while-away.js';

function localInputs({ dataDir, coord, registry, mentions, standingRules, now }) {
  // Coordinator list reads can expire leases. Take the fields needed for the paper without a sweep.
  const tasks = Object.values(coord.state.tasks).map(({ id, title, status, updatedAt, claim, slip, blockedOn }) => ({
    id, title: cleanAwayText(title), status, updatedAt, blockedOn,
    claim: claim && { agent: claim.agent, leasedUntil: new Date(claim.leasedUntil).toISOString() },
    slip: slip && { ...slip, reason: cleanAwayText(slip.reason) },
  }));
  const agents = registry.list().map((agent) => ({ ...agent, name: cleanAwayText(agent.name) }));
  const deliveries = openInbox(dataDir);
  const seats = classifySeats({
    tasks, agents, now,
    deliveries: agents.flatMap(({ id }) => [id, grokQueueId(id)].flatMap((queue) => deliveries.pending(queue))
      .map(({ enqueuedAt }) => ({ agent: id, at: enqueuedAt }))),
    mentions: agents.flatMap(({ id }) => mentions.list(id).items.map(({ at, ackedAt }) => ({ agent: id, at, ackedAt }))),
  });
  const cards = coord.listCards();
  const waiting = [
    ...collectBlocked({ coord: { state: { tasks } }, registry }),
    ...cards.filter(({ status, addressedTo }) => status === 'open' && addressedTo === 'warren')
      .map(({ prompt, createdAt }) => ({ text: prompt, at: createdAt })),
  ];
  const ruleChanges = Object.entries(standingRules.read().rules).flatMap(([rule, current]) =>
    [...current.history, current].map(({ text, at }) => ({ text: `Rule ${rule} changed to ${text}`, at })));
  const saved = readJson(path.join(dataDir, 'house.json'), null)?.paper;
  const paper = saved && normalizePaper({ ...saved, outcome: cleanAwayText(saved.outcome) });
  const outcome = winningLine(paper ? { ...paper, winning: paper.outcome } : readFinishedFight({ dataDir }));
  if (outcome) ruleChanges.push({ text: `The hearth decided: ${outcome}`, at: saved?.stoppedAt });
  for (const { status, prompt, answer, answeredAt } of cards) {
    if (status === 'answered') ruleChanges.push({ text: `Decision card: ${answer} — ${prompt}`, at: answeredAt });
  }
  return { tasks, waiting, seats, ruleChanges };
}

export function stampAwayPaper(html) {
  return html
    .replace('</head>', '<link rel="stylesheet" href="/ui/while-away.css">\n</head>')
    .replace('</body>', '<script type="module" src="/ui/while-away.js"></script>\n</body>');
}

export function createAwayPaper({ dataDir, coord, registry, mentions, now = Date.now }) {
  const file = path.join(dataDir, 'while-away.json');
  const standingRules = createStandingRules({ dataDir });
  const save = (lastSeenAt, dismissedGapStart) => writeAtomic(file, JSON.stringify({ lastSeenAt, dismissedGapStart }));

  return function handle(req, res, url, send) {
    const dismiss = url.pathname === '/api/house/while-away/dismiss';
    if (!dismiss && url.pathname !== '/api/house/while-away') return false;
    try {
      requireSlateLoopback(req);
      const site = req.headers['sec-fetch-site'];
      if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${req.socket.localPort}` ||
          (site && site !== 'same-origin' && site !== 'none')) throw new Error('not local');
    } catch {
      send(res, 403, { error: 'The away paper is local to 127.0.0.1.' });
      return true;
    }
    const method = dismiss ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('allow', method);
      send(res, 405, { error: 'method not allowed' });
      return true;
    }
    // A browser from another origin cannot send this header without a successful preflight.
    const active = req.headers['x-room-activity'] === '1';
    if (dismiss && !active) {
      send(res, 403, { error: 'Dismiss from the room.' });
      return true;
    }
    try {
      const { lastSeenAt, dismissedGapStart } = readJson(file, { lastSeenAt: null, dismissedGapStart: null });
      const time = now();
      const gap = awayGap(lastSeenAt, time) !== null && lastSeenAt !== dismissedGapStart;
      if (dismiss) {
        const since = url.searchParams.get('since');
        if (since && since === dismissedGapStart) send(res, 200, { ok: true });
        else if (!gap || since !== lastSeenAt) send(res, 409, { error: 'This away paper is no longer current.' });
        else {
          save(new Date(time).toISOString(), since);
          send(res, 200, { ok: true });
        }
      } else if (gap) {
        const inputs = localInputs({ dataDir, coord, registry, mentions, standingRules, now: time });
        send(res, 200, buildAwayPaper({ ...inputs, lastSeenAt, now: time }));
      } else {
        if (active && (lastSeenAt === null || time > Date.parse(lastSeenAt))) {
          save(new Date(time).toISOString(), dismissedGapStart);
        }
        send(res, 200, null);
      }
    } catch {
      send(res, 500, { error: 'The away paper is unavailable.' });
    }
    return true;
  };
}
