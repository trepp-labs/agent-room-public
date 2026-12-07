// Menu mode is the house you browse. An artifact or a circle opens through a door
// into the build view. The leaves swing. The view is not swapped in place.

export const DOOR_MS = 780;

export function atMenu(hash) {
  const value = hash || '#/';
  return value === '#' || value === '#/' || value === '#/inbox';
}

export function adeOf(hash) {
  if (/^#\/agents\/[a-z][a-z0-9-]*$/.test(hash || '')) return 'artifact';
  if (/^#\/threads\/[\w-]+$/.test(hash || '')) return 'circle';
  return '';
}

export function entryFrom(from, to) {
  if (!atMenu(from)) return null;
  const kind = adeOf(to);
  if (!kind) return null;
  return {
    kind,
    title: kind === 'circle' ? 'Joined the circle.' : 'Opened the artifact.',
    color: '',
  };
}

export function doorTitle(node, kind) {
  const title = node?.getAttribute?.('title')?.replace(/\s+/g, ' ').trim();
  const named = node?.querySelector?.('strong')?.textContent?.replace(/\s+/g, ' ').trim();
  const raw = title || named || (node?.textContent || '').replace(/\s+/g, ' ').trim();
  if (kind === 'circle' && /^shared thread$/i.test(raw)) return 'Joined the circle.';
  return raw.slice(0, 80);
}

export function playDoor(doc, { kind }) {
  const root = doc.documentElement || doc.body;
  if (!root?.classList) return null;
  root.classList.add('is-doorway');
  root.setAttribute('data-door', kind === 'circle' ? 'circle' : 'artifact');
  let door = doc.getElementById?.('doorway') ?? null;
  if (!door) {
    door = doc.createElement('div');
    door.id = 'doorway';
    door.className = 'doorway';
    door.setAttribute('aria-hidden', 'true');
    const left = doc.createElement('i');
    const right = doc.createElement('i');
    door.append(left, right);
    (doc.body ?? root).append(door);
  }
  door.classList.remove('is-open');
  door.classList.add('is-open');
  return door;
}

export function bindDoorway(doc, { onEnter, now = Date.now, setTimer = setTimeout } = {}) {
  let from = doc.location?.hash || doc.defaultView?.location?.hash || '';
  let playedAt = 0;
  let pending = false;
  const go = (entry) => {
    if (!entry?.kind) return false;
    const at = now();
    if (at - playedAt < DOOR_MS) return false;
    playedAt = at;
    playDoor(doc, entry);
    setTimer(() => {
      doc.getElementById?.('doorway')?.remove();
      const root = doc.documentElement || doc.body;
      root?.classList?.remove('is-doorway');
      root?.removeAttribute?.('data-door');
    }, DOOR_MS);
    onEnter?.(entry);
    return true;
  };
  const onClick = (event) => {
    const node = event.target?.closest?.('[data-door]');
    if (!node) return false;
    const hash = doc.location?.hash || doc.defaultView?.location?.hash || '';
    if (!atMenu(hash)) return false;
    const kind = node.getAttribute('data-door');
    if (kind !== 'artifact' && kind !== 'circle') return false;
    const color = node.style?.getPropertyValue?.('--office') || node.style?.getPropertyValue?.('--agent') || '';
    const opensHere = node.nodeName !== 'A' || !node.getAttribute('target');
    if (opensHere) pending = true;
    return go({ kind, title: doorTitle(node, kind), color });
  };
  const onHash = () => {
    const to = doc.location?.hash || doc.defaultView?.location?.hash || '';
    const skipped = pending;
    pending = false;
    const entry = entryFrom(from, to);
    from = to;
    if (skipped || !entry) return;
    go(entry);
  };
  doc.addEventListener?.('click', onClick, true);
  doc.defaultView?.addEventListener?.('hashchange', onHash);
  return { onClick, onHash };
}
