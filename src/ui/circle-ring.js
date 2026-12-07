// After a circle join, the seat that just arrived gets a thin ring.
// The ring fades in over a second and stays. A seat already in the circle
// is left as it was. Nothing here writes the address.

export const RING_MS = 1000;

const ID = /^[\w-]{1,80}$/;

export function circleIds(ids) {
  const out = [];
  const seen = new Set();
  for (const id of ids ?? []) {
    if (typeof id !== 'string' || !ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function arrivedIds(before, after) {
  const seen = new Set(circleIds(before));
  return circleIds(after).filter((id) => !seen.has(id));
}

export function ringJoinedSeat(node, mode = 'in') {
  if (!node?.setAttribute) return false;
  const id = node.getAttribute?.('data-id');
  if (typeof id !== 'string' || !ID.test(id)) return false;
  if (mode !== 'in' && mode !== 'held') return false;
  if (node.getAttribute('data-ring') !== mode) node.setAttribute('data-ring', mode);
  if (mode === 'in' && node.style?.setProperty && !node.style.getPropertyValue?.('--ring-ms')) {
    node.style.setProperty('--ring-ms', `${RING_MS}ms`);
  }
  return true;
}

function seatNodes(strip) {
  if (!strip?.querySelectorAll) return [];
  const nodes = [];
  const seen = new Set();
  for (const node of strip.querySelectorAll('.circle-seat')) {
    const id = node.getAttribute?.('data-id');
    if (typeof id !== 'string' || !ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    nodes.push(node);
  }
  return nodes;
}

function clearRing(node) {
  node.removeAttribute?.('data-ring');
}

// Watches the join and the presence strip. A seat that was not there when the
// circle became joined gets the ring. The first paint of a circle that was
// already joined does not.
export function bindCircleRing(doc) {
  const root = doc.body ?? doc.documentElement ?? doc;
  const box = root.querySelector?.('#house-circle') ?? null;
  let joined = box?.getAttribute?.('data-joined') === 'true';
  let seen = new Set();
  let settled = false;
  let waiting = false;
  const rung = new Set();

  const stripOf = () => root.querySelector?.('#circle-presence')
    ?? doc.getElementById?.('circle-presence')
    ?? null;

  const note = () => {
    const now = box?.getAttribute?.('data-joined') === 'true';
    const nodes = seatNodes(stripOf());
    const next = nodes.map((node) => node.getAttribute('data-id'));
    const byId = new Map(nodes.map((node) => [node.getAttribute('data-id'), node]));
    const became = now && !joined;
    joined = now;

    const mark = (ids, fresh) => {
      const ring = [];
      for (const id of ids) {
        const node = byId.get(id);
        if (!node) continue;
        if (fresh) {
          ringJoinedSeat(node, 'in');
          rung.add(id);
          ring.push(id);
        } else if (rung.has(id) && node.getAttribute('data-ring') !== 'in') {
          ringJoinedSeat(node, 'held');
        }
      }
      return ring;
    };

    if (!now) {
      waiting = false;
      settled = false;
      seen = new Set();
      rung.clear();
      for (const node of nodes) clearRing(node);
      return { ring: [] };
    }

    if (became) {
      const ring = mark(arrivedIds([...seen], next), true);
      seen = new Set(next);
      waiting = next.length === 0;
      settled = next.length > 0;
      return { ring };
    }

    if (waiting) {
      const ring = mark(arrivedIds([...seen], next), true);
      seen = new Set(next);
      if (next.length > 0) {
        waiting = false;
        settled = true;
      }
      return { ring };
    }

    if (!settled) {
      seen = new Set(next);
      if (next.length > 0) settled = true;
      return { ring: [] };
    }

    const fresh = arrivedIds([...seen], next);
    const ring = mark(fresh, true);
    mark(next.filter((id) => !fresh.includes(id)), false);
    seen = new Set(next);
    return { ring };
  };

  const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof Observer === 'function') {
    try {
      const observer = new Observer(() => { note(); });
      if (box) observer.observe(box, { attributes: true, attributeFilter: ['data-joined'] });
      if (root) observer.observe(root, { childList: true, subtree: true });
    } catch {
      // A stand-in document has no observer. note() still rings the seat.
    }
  }

  note();
  return { note };
}
