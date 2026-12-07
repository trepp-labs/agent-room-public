import path from 'node:path';
import { HttpError, rejectUnknown } from '../coordinator/errors.js';
import { requireLoopback } from '../loopback.js';
import { readFinishedFight as readPlaceholder } from '../hearth/paper-placeholder.js';
import { writeWinningLine } from './from-fight.js';
import { renderSlatePage } from './page.js';
import { LOCAL_EDITOR, SlateError } from './store.js';

export function requireSlateLoopback(req) {
  requireLoopback(req, { checkOriginOnRead: true });
}

function send(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8e6) req.destroy();
      if (size > 1e6) {
        reject(new HttpError(413, 'body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readBody(req) {
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'content-type must be application/json');
  }
  const raw = await readRaw(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function present(shelves, registry) {
  const withSeat = (line) => {
    if (line.kind !== 'claim') return line;
    const agent = registry.get(line.by);
    const seat = agent
      ? { name: agent.name, initials: agent.appearance.initials, color: agent.color }
      : { name: line.by, initials: line.by.slice(0, 2).toUpperCase(), color: '#8b8a90' };
    return { ...line, seat };
  };
  return {
    taste: shelves.taste.map(withSeat),
    memory: shelves.memory.map(withSeat),
    claims: shelves.claims.map(withSeat),
    corrections: shelves.corrections.map(withSeat),
  };
}

function html(res, status, shelves, registry, error = '', paper = null) {
  const page = renderSlatePage(shelves, registry, error, paper);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(page);
}

export function createSlateHttp({ slate, registry, readFinishedFight = readPlaceholder }) {
  const paperNow = () => readFinishedFight({ dataDir: path.dirname(slate.file) });
  async function handle(req, res) {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    try {
      requireSlateLoopback(req);
      if (req.method === 'GET' && pathname === '/slate') {
        html(res, 200, slate.shelves(), registry, '', paperNow());
        return true;
      }
      if (req.method === 'GET' && pathname === '/api/slate') {
        send(res, 200, { ...present(slate.shelves(), registry), hearthPaper: paperNow() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/slate/from-hearth') {
        const body = await readBody(req);
        rejectUnknown(body, ['strikes']);
        const line = writeWinningLine({ paper: paperNow(), slate, strikes: body.strikes });
        send(res, 201, { line });
        return true;
      }
      if (req.method === 'POST' && (pathname === '/api/slate/memory' || pathname === '/api/slate/taste')) {
        const body = await readBody(req);
        rejectUnknown(body, ['text']);
        const kind = pathname.endsWith('/taste') ? 'taste' : 'memory';
        const line = slate.add({ kind, text: body.text, by: LOCAL_EDITOR });
        send(res, 201, { line });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/slate/corrections') {
        const body = await readBody(req);
        rejectUnknown(body, ['text', 'strikes']);
        const line = slate.add({ kind: 'correction', text: body.text, by: LOCAL_EDITOR, strikes: body.strikes });
        send(res, 201, { line });
        return true;
      }
      if (pathname === '/slate' || pathname === '/api/slate' || pathname.startsWith('/api/slate/')) {
        send(res, 404, { error: 'not found' });
        return true;
      }
      return false;
    } catch (err) {
      if (res.headersSent) return true;
      const status = err.status || 500;
      if (pathname === '/slate' && err instanceof SlateError) {
        html(res, status, null, registry, err.message);
        return true;
      }
      send(res, status, { error: err.message || 'error' });
      return true;
    }
  }

  return { handle };
}
