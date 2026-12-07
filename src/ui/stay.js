// Menu mode keeps the house. An artifact or a circle opens in the scene
// already on screen. The hash can move. The page does not.

import { adeOf, atMenu, entryFrom } from './doorway.js';

function hashOf(value) {
  return value || '#/';
}

export function stayKind(from, to, scene) {
  const left = hashOf(from);
  const right = hashOf(to);
  const next = adeOf(right);
  if (scene && next) return next;
  if (left === right) return '';
  return entryFrom(left, right)?.kind ?? '';
}

export function nextScene(kind, view, hash) {
  if (kind === 'artifact' || kind === 'circle') return true;
  return view === 'home' || atMenu(hash);
}

export function placeStay(doc, kind) {
  const root = doc.documentElement || doc.body;
  if (!root?.classList) return false;
  const home = doc.getElementById?.('view-home');
  const agent = doc.getElementById?.('view-agent');
  const thread = doc.getElementById?.('view-thread');
  if (kind !== 'artifact' && kind !== 'circle') {
    root.classList.remove('is-held');
    root.removeAttribute?.('data-held');
    return false;
  }
  root.classList.add('is-held');
  root.setAttribute('data-held', kind);
  if (home) home.hidden = false;
  if (agent) agent.hidden = kind !== 'artifact';
  if (thread) thread.hidden = kind !== 'circle';
  const inbox = doc.getElementById?.('view-room-inbox');
  const acp = doc.getElementById?.('view-acp');
  if (inbox) inbox.hidden = true;
  if (acp) acp.hidden = true;
  return true;
}
