export const WORK_SELECTOR = '#view-thread, #view-acp, #view-room-inbox, [data-room-view="work"]';
const WORK = WORK_SELECTOR;

export function createMode(bus, doc = document) {
  const root = doc.documentElement;
  let current = 'place';
  let detected;
  root.dataset.roomMode = current;

  function setMode(next, { reason = 'explicit' } = {}) {
    if (next !== 'place' && next !== 'work') throw new TypeError('unknown room mode');
    const from = current;
    current = next;
    root.dataset.roomMode = next;
    if (from !== next) bus.emit('mode:change', { from, to: next, reason });
  }

  function sync(focus = doc.activeElement) {
    const entrance = root.classList.contains('tableau-open');
    const steer = focus?.closest('#steer');
    const work = entrance ? null : (steer && !steer.closest('[hidden]') ? steer :
      [...doc.querySelectorAll(WORK)].find((area) => !area.closest('[hidden]')));
    const view = entrance ? root : work || null;
    if (view === detected) return;
    detected = view;
    setMode(work ? 'work' : 'place', { reason: 'view' });
  }

  const observer = new doc.defaultView.MutationObserver(() => sync());
  observer.observe(root, { attributes: true, attributeFilter: ['class'] });
  observer.observe(doc.body, {
    attributes: true, attributeFilter: ['hidden', 'data-room-view'], childList: true, subtree: true,
  });
  doc.addEventListener('focusin', (event) => sync(event.target));
  // Window blur can leave focus inside Steer even when relatedTarget is null.
  doc.addEventListener('focusout', () => setTimeout(sync));
  sync();
  return { getMode: () => current, setMode };
}
