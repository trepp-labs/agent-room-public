import fs from 'node:fs';
import path from 'node:path';

// The house watcher is one report on the line the house already has.
// It names what landed and what is still open in this room, and nothing else.
// It does not read the Board, another folder, or a model. It does not write,
// start a job, or arm a timer.

const SCOPE = 'The watcher is watching this project only.';
const LINE_CAP = 5;

const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => ESCAPE[character]);
}

function listed(value) {
  if (!value || typeof value !== 'object') return [];
  return Array.isArray(value) ? value : Object.values(value);
}

function clip(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || text.includes('?')) return '';
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function at(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : -Infinity;
}

function take(items, seen, item) {
  if (!item.label || seen.has(item.key)) return;
  seen.add(item.key);
  items.push(item);
}

function phrase(items, empty) {
  items.sort((a, b) => b.at - a.at);
  if (!items.length) return empty;
  const shown = items.slice(0, LINE_CAP).map((item) => item.label);
  const extra = items.length - shown.length;
  if (extra > 0) shown.push(`+${extra} more`);
  return shown.join(' · ');
}

function taskPlace(status) {
  switch (status) {
    case 'done':
      return 'landed';
    case 'waiting':
    case 'ready':
    case 'claimed':
    case 'review':
    case 'blocked':
      return 'open';
    case 'failed':
    case 'canceled':
    case 'stopped':
      return null;
    default:
      return null;
  }
}

function cardPlace(status) {
  switch (status) {
    case 'answered':
      return 'landed';
    case 'open':
      return 'open';
    default:
      return null;
  }
}

export function watchReport({ tasks = [], cards = [] } = {}) {
  const seen = new Set();
  const landed = [];
  const open = [];
  for (const task of tasks) {
    const label = clip(task?.title);
    const place = taskPlace(task?.status);
    if (!label || !place) continue;
    const item = { label, at: at(task.updatedAt), key: `task:${task.id ?? label}` };
    if (place === 'landed') take(landed, seen, item);
    if (place === 'open') take(open, seen, item);
  }
  for (const card of cards) {
    const label = clip(card?.prompt);
    const place = cardPlace(card?.status);
    if (!label || !place) continue;
    const when = place === 'landed' ? card.answeredAt : card.createdAt;
    const item = { label, at: at(when), key: `card:${card.id ?? label}` };
    if (place === 'landed') take(landed, seen, item);
    if (place === 'open') take(open, seen, item);
  }
  return {
    landed: phrase(landed, 'Nothing landed'),
    open: phrase(open, 'Nothing open'),
  };
}

export function watcherText(report = watchReport()) {
  const text = `${SCOPE} Landed: ${report.landed}. Still open: ${report.open}.`;
  if (text.includes('?')) throw new Error('watcher asks a question');
  return text;
}

export function readWatchReport(dataDir) {
  if (!dataDir) return watchReport();
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'coordinator.json'), 'utf8'));
  } catch {
    saved = null;
  }
  return watchReport({ tasks: listed(saved?.tasks), cards: listed(saved?.cards) });
}

const SLOT = /<p id="house-watcher" class="house-watcher">[^<]*<\/p>/;

export function stampWatcher(html, report = watchReport()) {
  if (!SLOT.test(html)) throw new Error('house watcher missing');
  const text = watcherText(report);
  return html.replace(SLOT, () => `<p id="house-watcher" class="house-watcher">${escapeHtml(text)}</p>`);
}
