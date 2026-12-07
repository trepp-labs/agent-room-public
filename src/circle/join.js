// Joining the circle is a recorded action. A thread address is not the join.
// The current circle is the live shared thread. The join writes that it joined.
// Nothing here posts, mentions, or wakes a seat.

import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../durable.js';
import { JOINED_LINE } from '../ui/circle-join.js';

const ID = /^[\w-]{1,80}$/;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function emptyJoin() {
  return { joined: false, circleId: null, at: null };
}

export function normalizeJoin(raw) {
  const circleId = typeof raw?.circleId === 'string' && ID.test(raw.circleId) ? raw.circleId : null;
  const at = typeof raw?.at === 'string' && Number.isFinite(Date.parse(raw.at)) ? raw.at : null;
  if (raw?.joined !== true || !circleId || !at) return emptyJoin();
  return { joined: true, circleId, at };
}

export function recordJoin(previous, circleId, at) {
  if (typeof circleId !== 'string' || !ID.test(circleId)) throw fail(409, 'There is no circle to join.');
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) throw fail(500, 'join has no time');
  const prior = normalizeJoin(previous);
  if (prior.joined && prior.circleId === circleId) return { joined: true, circleId, at: prior.at };
  return { joined: true, circleId, at };
}

export function circleView(record, currentId) {
  const prior = normalizeJoin(record);
  const current = typeof currentId === 'string' && ID.test(currentId) ? currentId : null;
  const joined = Boolean(prior.joined && current && prior.circleId === current);
  return {
    joined,
    circleId: current,
    at: joined ? prior.at : null,
    line: joined ? JOINED_LINE : '',
  };
}

function assertAction(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Joining a circle takes no address.');
  if (Object.keys(body).length > 0) throw fail(400, 'Joining a circle takes no address.');
}

function readJoin(file) {
  if (!fs.existsSync(file)) return emptyJoin();
  try {
    return normalizeJoin(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return emptyJoin();
  }
}

export function createCircleJoin({ dataDir, readJson, currentCircle, ensureCircle }) {
  const file = path.join(dataDir, 'circle.json');
  let state = readJoin(file);

  function save(next) {
    writeAtomic(file, `${JSON.stringify(next)}\n`);
    state = next;
  }

  function view() {
    return circleView(state, currentCircle()?.id ?? null);
  }

  function join(at) {
    const circle = currentCircle() ?? ensureCircle();
    const next = recordJoin(state, circle?.id, at);
    save(next);
    return circleView(next, circle.id);
  }

  function send(res, code, data) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function handle(req, res, url) {
    const { pathname } = url;
    if (pathname === '/api/circle' && req.method === 'GET') {
      send(res, 200, view());
      return true;
    }
    if (pathname === '/api/circle/join' && req.method === 'POST') {
      assertAction(await readJson(req));
      send(res, 200, join(new Date().toISOString()));
      return true;
    }
    if (pathname === '/api/circle' || pathname === '/api/circle/join') {
      res.setHeader('allow', pathname === '/api/circle' ? 'GET' : 'POST');
      send(res, 405, { error: 'method not allowed' });
      return true;
    }
    return false;
  }

  return { handle, view, file };
}
