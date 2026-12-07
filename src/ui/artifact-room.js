// An artifact opens in the room. The click does not leave this page.

import { isLocalPage, localPageUrl, paintQuiet, quietReason } from './shelf.js';

const FRAME_SANDBOX = 'allow-forms allow-same-origin allow-scripts';
const AGENT = /#\/agents\/([a-z][a-z0-9-]*)/;
// Same shape as the app router's seat route; anything else gets no profile link.
const SEAT_ID = /^[a-z][a-z0-9-]{0,63}$/;
const FOCUS_WAIT_MS = 10_000;
// A profile line is a sentence or two; a runaway answer is cut, not painted whole.
const LINE_CHARS = 600;
export const PROFILE_EMPTY = 'No profile notes for this seat yet. Open profile to see the whole seat.';

function text(value) {
  return typeof value === 'string' ? value.slice(0, LINE_CHARS * 4).replace(/\s+/g, ' ').trim() : '';
}

function clip(value) {
  return value.length > LINE_CHARS ? `${value.slice(0, LINE_CHARS - 1)}…` : value;
}

// The room's one status line: loading, failed with Retry, or gone once the answer is painted.
function roomState(doc, frame, opts) {
  const body = frame?.querySelector('.artifact-room-body');
  if (!body) return null;
  let node = body.querySelector('#artifact-room-state');
  if (!node) {
    node = doc.createElement('div');
    node.id = 'artifact-room-state';
    body.insertBefore(node, body.querySelector('.artifact-room-profile'));
  }
  return paintQuiet(node, opts);
}

function agentOf(node) {
  const href = node.getAttribute?.('href') || '';
  return href.match(AGENT)?.[1]
    || node.getAttribute?.('data-office')
    || node.getAttribute?.('data-agent')
    || node.getAttribute?.('data-id')
    || '';
}

function pageOf(node) {
  const href = node.getAttribute?.('href') || '';
  if (!href || href.startsWith('#') || !isLocalPage(href)) return '';
  return localPageUrl(href);
}

function labelOf(node) {
  const title = text(node.getAttribute?.('title'));
  const named = text(node.closest?.('.shelf-row')?.querySelector?.('strong')?.textContent)
    || text(node.querySelector?.('strong')?.textContent)
    || text(node.querySelector?.('.office-name')?.textContent)
    // A roster row's name, not its whole row of text, so the title does not shrink when the profile lands.
    || (node.matches?.('.agent-row') ? text(node.querySelector?.('b')?.textContent) : '');
  const raw = title || named || text(node.textContent);
  return (raw || 'Opened the artifact.').slice(0, 80);
}

export function artifactFrom(node) {
  if (!node || node.getAttribute?.('data-door') !== 'artifact') return null;
  return {
    id: agentOf(node),
    page: pageOf(node),
    title: labelOf(node),
    word: text(node.querySelector?.('.office-word')?.textContent),
  };
}

function artifactNode(event) {
  const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
  const node = target?.closest?.('[data-door]');
  if (!node || node.getAttribute('data-door') !== 'artifact') return null;
  return node;
}

function paragraph(doc, value) {
  const node = doc.createElement('p');
  node.textContent = value;
  return node;
}

// The router draws the profile after the hash moves; put focus on its heading once it is there.
function focusProfileHeading(doc, already) {
  const view = doc.getElementById?.('profile');
  if (!view) return;
  const stale = already ? null : view.querySelector('.identity')?.querySelector('h2');
  const take = () => {
    const heading = view.querySelector('.identity')?.querySelector('h2');
    if (!heading || heading === stale) return false;
    heading.setAttribute('tabindex', '-1');
    heading.focus?.();
    return true;
  };
  if (already) { take(); return; }
  const Watch = doc.defaultView?.MutationObserver;
  if (!Watch) return;
  const watch = new Watch(() => { if (take()) watch.disconnect(); });
  watch.observe(view, { childList: true, subtree: true });
  doc.defaultView.setTimeout?.(() => watch.disconnect(), FOCUS_WAIT_MS);
}

function profileLink(doc, frame, id) {
  const href = `#/agents/${encodeURIComponent(id)}`;
  const link = doc.createElement('a');
  link.className = 'artifact-room-profile';
  link.setAttribute('href', href);
  link.textContent = 'Open profile';
  // No preventDefault: the real link moves the hash and the app router opens the full profile.
  link.onclick = () => {
    const already = Boolean(doc.URL) && link.href === doc.URL;
    frame.hidden = true;
    frame.setAttribute('hidden', '');
    // Empty the room after the click: a link taken out of the page mid-click does not navigate.
    const tidy = () => { if (frame.hidden && frame.dataset.artifact === id) closeArtifact(doc); };
    if (doc.defaultView?.setTimeout) doc.defaultView.setTimeout(tidy, 0); else tidy();
    focusProfileHeading(doc, already);
  };
  return link;
}

function paintBody(doc, frame, artifact, profile) {
  const body = frame.querySelector('.artifact-room-body');
  if (!body) return;
  body.replaceChildren();
  if (artifact.page) {
    const view = doc.createElement('iframe');
    view.className = 'artifact-room-page';
    view.setAttribute('title', artifact.title);
    view.setAttribute('sandbox', FRAME_SANDBOX);
    view.setAttribute('referrerpolicy', 'no-referrer');
    view.setAttribute('src', artifact.page);
    // The status sits over the frame until the page paints, so the frame never moves.
    const state = roomState(doc, frame, { state: 'loading', text: 'Opening the page…' });
    view.onload = () => { if (state) state.hidden = true; };
    body.append(view);
    return;
  }
  const name = text(profile?.name);
  if (name) {
    const title = frame.querySelector('#artifact-room-title');
    if (title) title.textContent = name.slice(0, 80);
  }
  const role = clip(text(profile?.role) || artifact.word);
  const tell = clip(text(profile?.tell));
  if (role) body.append(paragraph(doc, role));
  if (tell) body.append(paragraph(doc, tell));
  if (profile && !role && !tell) roomState(doc, frame, { state: 'empty', text: PROFILE_EMPTY });
  if (SEAT_ID.test(artifact.id)) body.append(profileLink(doc, frame, artifact.id));
}

// Each read is stamped on the open room. Closing, reopening or a newer read changes the stamp,
// so an older answer that lands late is dropped instead of painting over a newer one.
let reads = 0;

// Reads the seat's profile into an open room. Retry reads again; focus follows the answer.
function loadProfile(doc, api, artifact, retried = false) {
  const opened = doc.getElementById?.('artifact-room');
  if (!opened || opened.hidden || opened.dataset.artifact !== artifact.id) return Promise.resolve();
  const mine = String(++reads);
  opened.dataset.read = mine;
  const current = () => {
    const frame = doc.getElementById?.('artifact-room');
    return frame && !frame.hidden && frame.dataset.read === mine ? frame : null;
  };
  const state = roomState(doc, opened, { state: 'loading', text: 'Loading the profile…', bones: 1 });
  if (retried) state?.focus?.();
  let pending;
  try {
    pending = Promise.resolve(api(`/api/agents/${encodeURIComponent(artifact.id)}`));
  } catch (error) {
    pending = Promise.reject(error);
  }
  return pending.then((profile) => {
    const frame = current();
    if (!frame) return;
    paintBody(doc, frame, artifact, profile && typeof profile === 'object' ? profile : {});
    if (!retried) return;
    const body = frame.querySelector('.artifact-room-body');
    body?.setAttribute('tabindex', '-1');
    body?.focus?.();
  }, (error) => {
    const frame = current();
    if (!frame) return;
    const failed = roomState(doc, frame, {
      state: 'failed',
      text: `The profile did not load: ${quietReason(error)}.`,
      retry: () => loadProfile(doc, api, artifact, true),
    });
    if (retried) failed?.querySelector('.quiet-retry')?.focus?.();
  });
}

export function closeArtifact(doc) {
  const frame = doc.getElementById?.('artifact-room');
  if (!frame) return;
  frame.querySelector('.artifact-room-body')?.replaceChildren();
  frame.hidden = true;
  frame.setAttribute('hidden', '');
  frame.removeAttribute('data-artifact');
  delete frame.dataset.read;
}

export function openArtifact(doc, artifact, profile) {
  const root = doc.body ?? doc.documentElement;
  if (!root || !artifact) return null;
  let frame = doc.getElementById?.('artifact-room');
  if (!frame) {
    frame = doc.createElement('section');
    frame.id = 'artifact-room';
    frame.className = 'artifact-room';
    frame.setAttribute('role', 'dialog');
    frame.setAttribute('aria-labelledby', 'artifact-room-title');
    const head = doc.createElement('header');
    const title = doc.createElement('h2');
    title.id = 'artifact-room-title';
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'ghost';
    close.id = 'artifact-room-close';
    close.textContent = 'Close';
    close.onclick = (event) => {
      event?.preventDefault?.();
      closeArtifact(doc);
    };
    const body = doc.createElement('div');
    body.className = 'artifact-room-body';
    head.append(title, close);
    frame.append(head, body);
    root.append(frame);
  }
  const title = frame.querySelector('#artifact-room-title');
  if (title) title.textContent = artifact.title;
  frame.dataset.artifact = artifact.id || (artifact.page ? 'page' : 'open');
  delete frame.dataset.read; // a new visit: answers to the last one are dropped
  frame.hidden = false;
  frame.removeAttribute('hidden');
  paintBody(doc, frame, artifact, profile);
  frame.querySelector('#artifact-room-close')?.focus?.();
  return frame;
}

export function bindArtifactRoom(doc, { api } = {}) {
  const onClick = (event) => {
    const node = artifactNode(event);
    if (!node) return false;
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
    const artifact = artifactFrom(node);
    const frame = openArtifact(doc, artifact);
    if (api && artifact?.id && !artifact.page) loadProfile(doc, api, artifact);
    return Boolean(frame);
  };
  const onKey = (event) => {
    if (event.key !== 'Escape') return false;
    const frame = doc.getElementById?.('artifact-room');
    if (!frame || frame.hidden) return false;
    event.preventDefault?.();
    closeArtifact(doc);
    return true;
  };
  doc.addEventListener?.('click', onClick, true);
  doc.addEventListener?.('keydown', onKey);
  return { onClick, onKey };
}
