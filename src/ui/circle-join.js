// The house control joins the current circle and shows the line.
// It does not open a thread address.

export const JOINED_LINE = 'Joined the circle.';

const initialJoins = new WeakMap();

export function takeInitialCircleJoin(root, api) {
  const box = root.querySelector?.('#house-circle');
  const initial = initialJoins.get(box);
  initialJoins.delete(box);
  if (initial?.api === api) return initial;
}

export function paintCircleJoin(root, circle) {
  const box = root.querySelector?.('#house-circle');
  const button = root.querySelector?.('#join-circle');
  const status = root.querySelector?.('#circle-status');
  const joined = circle?.joined === true;
  if (box) box.setAttribute('data-joined', joined ? 'true' : 'false');
  if (button) button.setAttribute('aria-pressed', joined ? 'true' : 'false');
  if (status) status.textContent = joined ? JOINED_LINE : '';
}

// The control talks only to /api/circle. A missing control does nothing.
export function startCircleJoin({ api, root = globalThis.document } = {}) {
  const button = root.querySelector?.('#join-circle');
  if (!button || !api) return Promise.resolve();
  const box = root.querySelector('#house-circle');
  const status = root.querySelector('#circle-status');
  let busy = false;
  let writes = 0;

  button.onclick = async () => {
    if (busy) return;
    busy = true;
    initialJoins.delete(box);
    writes += 1;
    const landed = writes;
    try {
      const saved = await api('/api/circle/join', { method: 'POST', body: {} });
      if (landed === writes) paintCircleJoin(root, saved);
    } catch (error) {
      if (landed === writes && status) status.textContent = error.message;
    } finally {
      busy = false;
    }
  };

  const seen = writes;
  initialJoins.delete(box);
  return api('/api/circle').then((circle) => {
    if (seen !== writes) return;
    paintCircleJoin(root, circle);
    // App boot awaits the join paint before binding presence. Only its first read can reuse this result.
    if (box) initialJoins.set(box, { api, circle });
  });
}
