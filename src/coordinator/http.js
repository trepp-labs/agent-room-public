import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from './errors.js';
import { waitForAnswer } from './decision-cards.js';
import { requireSlateLoopback } from '../slate/http.js';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public/coordinator.html');

function send(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      if (body === null) return; // past the limit: drain the rest unbuffered
      body += chunk;
      if (body.length > 1e6) {
        body = null;
        reject(new HttpError(400, 'body too large'));
      }
    });
    req.on('end', () => {
      if (body === null) return;
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function taskId(pathname) {
  const match = pathname.match(/^\/api\/coordinator\/tasks\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function taskAction(pathname) {
  const match = pathname.match(/^\/api\/coordinator\/tasks\/([^/]+)\/(claim|renew|heartbeat|release|complete|fail|cancel|block|slip|progress|review|accept)$/);
  return match ? { id: decodeURIComponent(match[1]), action: match[2] } : null;
}

function cardId(pathname) {
  const match = pathname.match(/^\/api\/coordinator\/cards\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function cardAnswer(pathname) {
  const match = pathname.match(/^\/api\/coordinator\/cards\/([^/]+)\/answer$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function cardWait(pathname) {
  const match = pathname.match(/^\/api\/coordinator\/cards\/([^/]+)\/wait$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export async function handle(coord, req, res, { onStep } = {}) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const { pathname } = url;
  try {
    if (req.method === 'GET' && pathname === '/coordinator') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      fs.createReadStream(PAGE).pipe(res);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/coordinator/events') {
      coord.stream(req, res);
      return;
    }
    const waitId = cardWait(pathname);
    if (req.method === 'GET' && waitId) {
      const result = await waitForAnswer(coord, waitId, url.searchParams.get('timeoutMs'), res);
      if (result) send(res, 200, result);
      return;
    }
    if (req.method === 'POST' && taskAction(pathname)?.action === 'slip') requireSlateLoopback(req);
    const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req);
    if (pathname === '/api/coordinator/grades' && req.method !== 'GET') {
      throw new HttpError(405, 'agents cannot change grade bindings');
    }
    const result = dispatch(coord, req.method, pathname, url, body, onStep);
    send(res, result.status, result.body);
  } catch (err) {
    if (res.headersSent) return;
    const status = err.status ?? 500;
    send(res, status, { error: err.message || 'error', ...err.fields });
  }
}

// The step already committed, so a broken steer store leaves the notes queued instead of failing the claim.
function stepNotes(onStep, agent, stepId) {
  if (typeof agent !== 'string') return [];
  try {
    return onStep(agent, stepId).map(({ id, text, stepId: step }) => ({ id, text, stepId: step }));
  } catch {
    console.error('Could not hand over steer notes');
    return [];
  }
}

function dispatch(coord, method, pathname, url, body, onStep) {
  if (method === 'GET' && pathname === '/api/coordinator/state') return { status: 200, body: coord.snapshot() };
  if (method === 'GET' && pathname === '/api/coordinator/room') return { status: 200, body: coord.room() };
  if (method === 'POST' && pathname === '/api/coordinator/room/everyone-responds') return { status: 200, body: coord.setEveryone(body) };
  if (method === 'POST' && pathname === '/api/coordinator/room/join') return { status: 200, body: coord.join(body) };
  if (method === 'POST' && pathname === '/api/coordinator/kill') return { status: 200, body: coord.setKilled(body) };
  if (method === 'GET' && pathname === '/api/coordinator/gates') return { status: 200, body: coord.gates() };
  if (method === 'GET' && pathname === '/api/coordinator/grades') return { status: 200, body: coord.gradesView() };
  if (method === 'POST' && pathname === '/api/coordinator/route') return { status: 200, body: coord.route(body) };
  if (method === 'GET' && pathname === '/api/coordinator/budget') return { status: 200, body: coord.budget() };
  if (method === 'POST' && pathname === '/api/coordinator/budget') return { status: 200, body: coord.setBudget(body) };
  if (method === 'POST' && pathname === '/api/coordinator/budget/summary') return { status: 201, body: coord.addSummary(body) };
  if (method === 'GET' && pathname === '/api/coordinator/claims') return { status: 200, body: coord.listClaims() };
  if (method === 'GET' && pathname === '/api/coordinator/tasks') {
    return { status: 200, body: coord.listTasks({ status: url.searchParams.get('status') || undefined, agent: url.searchParams.get('agent') || undefined }) };
  }
  if (method === 'POST' && pathname === '/api/coordinator/tasks') return { status: 201, body: coord.createTask(body) };
  const action = taskAction(pathname);
  if (action && method === 'POST') {
    const run = {
      claim: () => coord.claim(action.id, body),
      renew: () => coord.renew(action.id, body),
      heartbeat: () => coord.renew(action.id, body),
      release: () => coord.release(action.id, body),
      complete: () => coord.complete(action.id, body),
      review: () => coord.review(action.id, body),
      accept: () => coord.accept(action.id, body),
      fail: () => coord.fail(action.id, body),
      cancel: () => coord.cancel(action.id, body),
      block: () => coord.block(action.id, body),
      slip: () => coord.slip(action.id, body),
      progress: () => coord.progress(action.id, body),
    }[action.action];
    const result = run();
    // A claim or a progress report is a seat's step: its steer notes ride this reply. Nothing else picks them up.
    if (onStep && (action.action === 'claim' || action.action === 'progress')) {
      const steer = stepNotes(onStep, result.task?.claim?.agent, `${action.id}@${action.action}:${coord.seq}`);
      if (steer.length) return { status: 200, body: { ...result, steer } };
    }
    return { status: 200, body: result };
  }
  const id = taskId(pathname);
  if (id && method === 'GET') return { status: 200, body: coord.getTask(id) };
  if (method === 'GET' && pathname === '/api/coordinator/cards') return { status: 200, body: coord.listCards() };
  if (method === 'POST' && pathname === '/api/coordinator/cards') return { status: 201, body: coord.openCard(body) };
  const answer = cardAnswer(pathname);
  if (answer && method === 'POST') return { status: 200, body: coord.answerCard(answer, body) };
  const card = cardId(pathname);
  if (card && method === 'GET') return { status: 200, body: coord.getCard(card) };
  throw new HttpError(404, 'not found');
}
