// One local notice. The file holds a single line and nothing else.
// Saving it does not post, mention, wake, spend, or push over the network.
// With AGENT_ROOM_OS_NOTICE=1 on macOS, a kept line may also show as a local OS notice (os-notice.js).

import fs from 'node:fs';
import path from 'node:path';
import { requireLocal } from '../api/chat-archive.js';
import { writeAtomic } from '../durable.js';
import { NOTICE_LIMIT } from '../ui/local-notice.js';
import { showOsNotice } from './os-notice.js';
import { redactSecrets } from '../transports/redact.js';

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function oneLine(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw fail(400, 'Notice must be one line.');
  const text = value.trim();
  if (/[\r\n]/.test(text)) throw fail(400, 'Notice must be one line.');
  if (text.length > NOTICE_LIMIT) throw fail(400, `Notice is limited to ${NOTICE_LIMIT} characters.`);
  return text;
}

function readLine(file) {
  if (!fs.existsSync(file)) return '';
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw fail(500, 'notice is unreadable');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.line !== 'string') {
    throw fail(500, 'notice is unreadable');
  }
  const text = raw.line.replaceAll('\0', '').trim();
  if (/[\r\n]/.test(text)) throw fail(500, 'notice is unreadable');
  return text;
}

export function createNotice({ dataDir, readJson, osNotice = {} }) {
  const file = path.join(dataDir, 'notice.json');

  function view() {
    return { line: readLine(file) };
  }

  function setLine(value) {
    // The line is saved to notice.json and shown by the OS, so a secret in it is redacted before either.
    const line = redactSecrets(oneLine(value));
    writeAtomic(file, `${JSON.stringify({ line })}\n`);
    showOsNotice(line, osNotice); // fire and forget; it resolves, never rejects
    return { line };
  }

  function send(res, code, data) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function handle(req, res, url) {
    if (url.pathname !== '/api/notice') return false;
    const port = req.socket.localPort;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
      throw fail(403, 'host not allowed');
    }
    requireLocal(req);
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
      throw fail(403, 'cross-origin request refused');
    }
    if (req.method === 'GET') {
      send(res, 200, view());
      return true;
    }
    if (req.method === 'PUT') {
      if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
        throw fail(415, 'content-type must be application/json');
      }
      const body = await readJson(req);
      send(res, 200, setLine(body?.line));
      return true;
    }
    res.setHeader('allow', 'GET, PUT');
    send(res, 405, { error: 'method not allowed' });
    return true;
  }

  return { handle, file };
}
