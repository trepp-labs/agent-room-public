// The Shelf store. One JSON file beside chats.json, swapped into place the same way.
// Folder and page are saved as addresses. The store never accesses either one.
// This file never calls the Board or the Deck, and it never opens a card.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireLocal } from '../api/chat-archive.js';
import { writeAtomic } from '../durable.js';
import { redactSecrets } from '../transports/redact.js';
import { SHELF_NAME_LIMIT, SHELF_PITCH_LIMIT, isLocalPage, isShelfColor, localPageUrl } from '../ui/shelf.js';

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function isOneLine(value) {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n\u0000\u2028\u2029]/.test(value);
}

function oneLine(value, label, limit) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!isOneLine(text)) throw fail(400, `${label} must be one line.`);
  if (text.length > limit) throw fail(400, `${label} is limited to ${limit} characters.`);
  return text;
}

function isFolder(value) {
  return isOneLine(value) && path.posix.isAbsolute(value);
}

function readProducts(file) {
  if (!fs.existsSync(file)) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw fail(500, 'shelf is unreadable');
  }
  if (!Array.isArray(raw)) throw fail(500, 'shelf is unreadable');
  return raw;
}

// Keep the row he can see. Drop a non-local page and any other field, including spend or approval.
function kept(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.name !== 'string' || !raw.name.trim()) return null;
  if (typeof raw.pitch !== 'string' || !raw.pitch.trim()) return null;
  return {
    id: raw.id,
    name: raw.name.trim(),
    pitch: raw.pitch.trim(),
    localUrl: isLocalPage(raw.localUrl) ? localPageUrl(raw.localUrl) : null,
    parked: raw.parked === true,
    ...(isShelfColor(raw.color) && { color: raw.color }),
    ...(isFolder(raw.folder) && { folder: raw.folder }),
    ...(isOneLine(raw.steer) && raw.steer.trim().length <= SHELF_PITCH_LIMIT && { steer: raw.steer.trim() }),
    ...(typeof raw.archivedAt === 'string' && raw.archivedAt && { archivedAt: raw.archivedAt }),
  };
}

export function createShelf({ dataDir, readJson }) {
  const file = path.join(dataDir, 'shelf.json');
  function save(rows) {
    try {
      writeAtomic(file, JSON.stringify(rows, null, 2));
    } catch {
      throw fail(503, 'Shelf could not save that change.');
    }
  }

  function view(rows = readProducts(file)) {
    const visible = rows.map(kept).filter(Boolean);
    const archived = visible.filter((row) => row.archivedAt);
    return {
      products: visible.filter((row) => !row.archivedAt),
      ...(archived.length && { archived }),
    };
  }

  function add(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw fail(400, 'A shelf row needs a name and a pitch.');
    }
    const { color, folder, steer, parked = false } = body;
    if (color !== undefined && !isShelfColor(color)) throw fail(400, 'Color must be a #rrggbb hex value.');
    if (folder !== undefined && !isFolder(folder)) {
      throw fail(400, 'Folder must be a one-line absolute path.');
    }
    if (steer !== undefined && !isOneLine(steer)) throw fail(400, 'Steer line must be one line.');
    if (typeof parked !== 'boolean') throw fail(400, 'Parked must be a boolean.');
    const product = {
      id: randomUUID(),
      name: oneLine(body.name, 'Name', SHELF_NAME_LIMIT),
      pitch: oneLine(body.pitch, 'One-line description', SHELF_PITCH_LIMIT),
      localUrl: body.localUrl == null ? null : localPageUrl(body.localUrl),
      parked,
      ...(color !== undefined && { color }),
      ...(folder !== undefined && { folder }),
      // A steer line is free text Warren types for the seat; a secret in it is stored redacted.
      ...(steer !== undefined && { steer: redactSecrets(oneLine(steer, 'Steer line', SHELF_PITCH_LIMIT)).slice(0, SHELF_PITCH_LIMIT) }),
    };
    const rows = [...readProducts(file), product];
    save(rows);
    return { product, ...view(rows) };
  }

  function setArchived(id, archive) {
    const rows = readProducts(file);
    const row = rows.find((item) => item?.id === id && kept(item));
    if (!row) throw fail(404, 'Shelf row not found.');
    if (Boolean(kept(row).archivedAt) !== archive) {
      if (archive) row.archivedAt = new Date().toISOString();
      else delete row.archivedAt;
      save(rows);
    }
    return view(rows);
  }

  function send(res, code, data) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function handle(req, res, url) {
    const list = url.pathname === '/api/shelf';
    const change = url.pathname.match(/^\/api\/shelf\/([\w-]+)\/(archive|restore)$/);
    if (!list && !change) return false;
    const port = req.socket.localPort;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
      throw fail(403, 'host not allowed');
    }
    requireLocal(req);
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
      throw fail(403, 'cross-origin request refused');
    }
    if (list && req.method === 'GET') {
      send(res, 200, view());
      return true;
    }
    if (req.method === 'POST') {
      if ((list || req.headers['content-length'] > 0 || req.headers['transfer-encoding'])
          && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
        throw fail(415, 'content-type must be application/json');
      }
      if (list) send(res, 201, add(await readJson(req)));
      else send(res, 200, setArchived(change[1], change[2] === 'archive'));
      return true;
    }
    res.setHeader('allow', list ? 'GET, POST' : 'POST');
    send(res, 405, { error: 'method not allowed' });
    return true;
  }

  return { handle, file, view };
}
