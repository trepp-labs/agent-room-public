// One toy slip on the table.
// Leaving one sends that seat's move: the seat, the toy, and one open object, then it stops.
// When the move ends, the slip carries one receipt: touched, left, or refused.
// Touched means that seat holds the lease or the inbox line. Left means another seat holds it.
// A card is refused. The receipt does not answer the card, and it is not a yes.
// The move names nobody. Mention-only stays on.
// One slip per seat per Pacific day. A second from that seat the same day is refused.
// A second seat on that same object does not get a slip.
// Nothing here wakes a seat, calls a model, answers a card, or writes the hearth paper or the morning brief.

import fs from 'node:fs';
import path from 'node:path';
import { findMentions } from '../agents/mentions.js';
import { writeAtomic } from '../durable.js';
import { HOUSE_TZ } from '../ui/house-hours.js';
import { toyFor } from '../thread/shared.js';

const FIELDS = ['seat', 'kind', 'id'];
const LABEL_LIMIT = 160;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function pacificDay(now = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: HOUSE_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Pacific day unavailable');
  return day;
}

function oneLine(value) {
  return String(value ?? '').replaceAll('\0', '').replace(/\s+/g, ' ').trim().slice(0, LABEL_LIMIT);
}

function quietLine(value) {
  return oneLine(String(value ?? '').replaceAll('@', ''));
}

function moveText({ name, toy, label, kind, receipt }) {
  const object = quietLine(label) || kind;
  return `${quietLine(name)}. ${quietLine(toy)}. ${object}. ${receipt}. Stopped.`;
}

function knownKind(kind) {
  switch (kind) {
    case 'lease':
    case 'card':
    case 'inbox':
      return kind;
    default:
      return null;
  }
}

function knownReceipt(value) {
  switch (value) {
    case 'touched':
    case 'left':
    case 'refused':
      return value;
    case undefined:
      return undefined;
    default:
      return null;
  }
}

function receiptFor(seatId, object) {
  switch (object.kind) {
    case 'card':
      return 'refused';
    case 'lease':
    case 'inbox':
      return object.holder === seatId ? 'touched' : 'left';
    default: {
      const kind = object.kind;
      throw new Error(`unknown object ${String(kind)}`);
    }
  }
}

function inboxHolder(item, registry) {
  if (item.kind === 'message' && typeof item.id === 'string' && item.id.startsWith('message:')) {
    const id = item.id.slice('message:'.length).split(':')[0];
    if (id && registry.get(id)) return id;
  }
  if (typeof item.agent !== 'string') return '';
  const named = registry.list().filter((agent) => agent.name === item.agent);
  return named.length === 1 ? named[0].id : '';
}

function slipRow(raw) {
  const kind = knownKind(raw?.object?.kind);
  if (!kind || raw.stopped !== true) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) return null;
  if (typeof raw.seat !== 'string' || typeof raw.name !== 'string' || typeof raw.toy !== 'string') return null;
  if (typeof raw.object.id !== 'string' || typeof raw.object.label !== 'string') return null;
  if (!raw.seat || !raw.name || !raw.toy || !raw.object.id || !raw.object.label) return null;
  const receipt = knownReceipt(raw.receipt);
  if (raw.receipt !== undefined && !receipt) return null;
  const row = {
    day: raw.day,
    seat: raw.seat,
    name: raw.name,
    toy: raw.toy,
    object: { kind, id: raw.object.id, label: raw.object.label },
    stopped: true,
  };
  if (raw.sent === undefined && raw.text === undefined) {
    if (receipt) return null;
    return row;
  }
  if (raw.sent !== true || typeof raw.text !== 'string') return null;
  if (!raw.text || raw.text.includes('@') || raw.text.length > 400) return null;
  if (receipt && !raw.text.endsWith(`${receipt}. Stopped.`)) return null;
  row.sent = true;
  row.text = raw.text;
  if (receipt) row.receipt = receipt;
  return row;
}

function readSlips(file) {
  if (!file || !fs.existsSync(file)) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('toy slips are unreadable');
  }
  if (!raw || !Array.isArray(raw.slips)) throw new Error('toy slips are unreadable');
  const slips = raw.slips.map(slipRow);
  if (slips.some((slip) => !slip)) throw new Error('toy slips are unreadable');
  return slips;
}

function listObjects({ coord, roomInbox, registry }) {
  const objects = [];
  for (const task of coord.listTasks({ status: 'claimed' })) {
    if (!task.claim) continue;
    const label = oneLine(task.title);
    if (!label) continue;
    const holder = typeof task.claim.agent === 'string' ? task.claim.agent : '';
    objects.push({ kind: 'lease', id: task.id, label, holder });
  }
  for (const card of coord.listCards()) {
    if (card.status !== 'open') continue;
    const label = oneLine(card.prompt);
    if (!label) continue;
    objects.push({ kind: 'card', id: card.id, label });
  }
  for (const item of roomInbox.list().items) {
    switch (item.kind) {
      case 'message':
      case 'delivery': {
        const label = oneLine(item.text);
        if (label) objects.push({ kind: 'inbox', id: item.id, label, holder: inboxHolder(item, registry) });
        break;
      }
      case 'decision':
        break;
      default:
        break;
    }
  }
  return objects;
}

function published(item) {
  return { kind: item.kind, id: item.id, label: item.label };
}

function seatsOf(registry) {
  return registry.list().flatMap((agent) => {
    const toy = toyFor(agent.id);
    if (!toy) return [];
    return [{ id: agent.id, name: agent.name, toy }];
  });
}

function sameObject(slip, object) {
  return slip.object.kind === object.kind && slip.object.id === object.id;
}

export function createToySlip({
  dataDir,
  registry,
  coord,
  roomInbox,
  readJson,
  now = () => new Date(),
} = {}) {
  const file = dataDir ? path.join(dataDir, 'toy-slips.json') : null;
  let slips = readSlips(file);

  function save() {
    if (!file) return;
    writeAtomic(file, `${JSON.stringify({ slips }, null, 2)}\n`);
  }

  function today() {
    const day = pacificDay(now());
    return { day, rows: slips.filter((slip) => slip.day === day) };
  }

  function view() {
    const { day, rows } = today();
    return {
      day,
      slips: rows,
      seats: seatsOf(registry),
      objects: listObjects({ coord, roomInbox, registry }).map(published),
    };
  }

  function leave(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw fail(400, 'Slip must name a seat and one object.');
    }
    const extra = Object.keys(body).filter((key) => !FIELDS.includes(key));
    if (extra.length || !FIELDS.every((key) => Object.hasOwn(body, key))) {
      throw fail(400, 'Slip must name a seat and one object.');
    }
    if (typeof body.seat !== 'string' || typeof body.id !== 'string') {
      throw fail(400, 'Slip must name a seat and one object.');
    }
    const kind = knownKind(body.kind);
    if (!kind) throw fail(400, 'Object must be a lease, a card, or an inbox line.');
    const seat = body.seat.trim();
    const id = body.id.trim();
    if (!seat || !id || seat.length > 80 || id.length > 200) {
      throw fail(400, 'Slip must name a seat and one object.');
    }
    const agent = registry.get(seat);
    if (!agent) throw fail(404, 'No such seat.');
    const toy = toyFor(agent.id);
    if (!toy) throw fail(409, 'That seat has no toy.');
    const object = listObjects({ coord, roomInbox, registry }).find((item) => item.kind === kind && item.id === id);
    if (!object) throw fail(404, 'That object is not open in the room.');
    const { day, rows } = today();
    if (rows.some((slip) => slip.seat === agent.id)) throw fail(409, 'This seat already left a slip today.');
    if (rows.some((slip) => sameObject(slip, object))) {
      throw fail(409, 'That object already has a slip. Both stay stopped.');
    }
    const receipt = receiptFor(agent.id, object);
    const text = moveText({ name: agent.name, toy, label: object.label, kind: object.kind, receipt });
    if (text.includes('@') || findMentions(text, registry.list()).length) {
      throw fail(400, 'A slip cannot mention a seat.');
    }
    const slip = {
      day,
      seat: agent.id,
      name: agent.name,
      toy,
      object: { kind: object.kind, id: object.id, label: object.label },
      receipt,
      stopped: true,
      sent: true,
      text,
    };
    slips = [...slips, slip];
    save();
    return { slip, slips: today().rows };
  }

  function send(res, code, data) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function handle(req, res, url) {
    if (url.pathname !== '/api/toy-slip') return false;
    if (req.method === 'GET') {
      send(res, 200, view());
      return true;
    }
    if (req.method === 'POST') {
      send(res, 201, leave(await readJson(req)));
      return true;
    }
    res.setHeader('allow', 'GET, POST');
    send(res, 405, { error: 'method not allowed' });
    return true;
  }

  return { handle, view, leave };
}
