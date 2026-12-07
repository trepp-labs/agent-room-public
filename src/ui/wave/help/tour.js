// The optional three-step tour. Skip on every step, Esc skips, Replay from Help or from Settings (bus 'tour:start').
// Everything persists through W0 settings (no lane-owned storage): finishing sets the core key tourDone; Skip and
// Esc set tourDismissedAt; the moment it starts on its own sets this lane's tourOfferedAt (settings.define), so it
// never starts on its own a second time, even if the tab closes mid-tour.

export const IDLE_MS = 4000;

// tourOfferedAt: null, or the epoch ms when the tour started on its own. One check function for every define call:
// W0 refuses a second definition with a different check.
const isStamp = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
export function defineTourSettings(settings) {
  settings.define('tourOfferedAt', null, isStamp);
}

export const STEPS = Object.freeze([
  Object.freeze({
    id: 'room', title: 'The room',
    body: 'The seats live here. Open one to see what it is working on and the evidence behind it.',
    targets: ['[data-region="stage"]', '#view-home', '#tableau'],
  }),
  Object.freeze({
    id: 'work', title: 'Work and the crossing',
    body: 'Threads, the ACP workspace and the steer desk are where work happens. Press ` (backtick) to cross between the room and work when you are not typing.',
    targets: ['#view-thread', '#view-acp', '#room-threads', '#threads', '#steer'],
  }),
  Object.freeze({
    id: 'help', title: 'Help',
    body: 'This button shows your next move, other options and a map of the page. Press ? to open it when you are not typing.',
    targets: ['.wave-help-btn'],
  }),
]);

// Should the tour start on its own right now? Every condition is a fact the caller measured.
export function shouldAutoStart({ tourDone, tourDismissedAt, tourOfferedAt = null, startedThisPage, mode, tableauOpen, editableFocus, dialogOpen, hidden, interacted }) {
  return !tourDone && tourDismissedAt === null && tourOfferedAt === null && !startedThisPage && mode === 'place'
    && !tableauOpen && !editableFocus && !dialogOpen && !hidden && interacted;
}

// How the tour ended, written to settings. 'done' on the last step, 'skip' for Skip or Esc,
// 'offered' when it starts on its own.
export function record(outcome, settings, now = Date.now()) {
  const at = Math.max(0, Math.floor(now));
  if (outcome === 'done') settings.set('tourDone', true);
  else if (outcome === 'skip') settings.set('tourDismissedAt', at);
  else if (outcome === 'offered') settings.set('tourOfferedAt', at);
}

function visible(el) {
  if (!el || el.closest('[hidden]')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 8 && r.height > 8;
}

export function createTour({ doc, win, settings, reducedMotion, isEditable, onOpen, onClose }) {
  const dialog = doc.createElement('dialog');
  dialog.className = 'wave-tour';
  dialog.setAttribute('aria-labelledby', 'wave-tour-title');
  dialog.setAttribute('aria-describedby', 'wave-tour-body');
  const spot = doc.createElement('div');
  spot.className = 'wave-tour-spot';
  spot.setAttribute('aria-hidden', 'true');
  const card = doc.createElement('section');
  card.className = 'wave-tour-card';
  const step = doc.createElement('p');
  step.className = 'wave-tour-step';
  const title = doc.createElement('h2');
  title.id = 'wave-tour-title';
  const body = doc.createElement('p');
  body.id = 'wave-tour-body';
  const row = doc.createElement('div');
  row.className = 'wave-tour-actions';
  const button = (label, name, cls) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.dataset.tour = name;
    if (cls) b.className = cls;
    return b;
  };
  const skip = button('Skip tour', 'skip', 'wave-help-quiet-btn');
  const back = button('Back', 'back', 'wave-help-quiet-btn');
  const next = button('Next', 'next', 'wave-help-primary');
  row.append(skip, back, next);
  card.append(step, title, body, row);
  dialog.append(spot, card);
  doc.body.append(dialog);

  let index = 0;
  let opener = null;
  let startedThisPage = false;

  let target = null;

  // Draw the spotlight on the target's current box and keep the card off it.
  function spotlight() {
    if (!target || !visible(target)) {
      spot.hidden = true;
      card.dataset.at = 'bottom';
      return;
    }
    const r = target.getBoundingClientRect();
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    const left = Math.max(4, r.left - 6);
    const top = Math.max(4, r.top - 6);
    Object.assign(spot.style, {
      left: `${left}px`, top: `${top}px`,
      width: `${Math.max(0, Math.min(vw - 4, r.right + 6) - left)}px`, height: `${Math.max(0, Math.min(vh - 4, r.bottom + 6) - top)}px`,
    });
    spot.hidden = false;
    // Top half target -> card at the bottom, and the reverse.
    card.dataset.at = (r.top + r.bottom) / 2 > vh / 2 ? 'top' : 'bottom';
  }

  // Targets move with scrolling, and the Help button re-places itself in a task queued by the same scroll.
  // Re-measure on the event and once more after that task, never on an animation-frame loop.
  function follow() {
    if (!dialog.open) return;
    spotlight();
    win.setTimeout(() => { if (dialog.open) spotlight(); }, 0);
  }

  function paint() {
    const s = STEPS[index];
    step.textContent = `Step ${index + 1} of ${STEPS.length}`;
    title.textContent = s.title;
    body.textContent = s.body;
    back.hidden = index === 0;
    next.textContent = index === STEPS.length - 1 ? 'Done' : 'Next';
    target = s.targets.map((sel) => doc.querySelector(sel)).find(visible) ?? null;
    // A fixed target (the Help button) is always on screen; only scroll for targets in the page.
    if (target && win.getComputedStyle(target).position !== 'fixed') {
      target.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }
    // The spotlight jumps to its new box and fades in (opacity only).
    spot.classList.remove('is-moving');
    void spot.offsetWidth;
    spot.classList.add('is-moving');
    follow();
    next.focus();
  }

  function end(outcome) {
    if (!dialog.open) return;
    record(outcome, settings);
    dialog.close();
    const back = opener;
    opener = null;
    if (back?.isConnected && !back.closest('[hidden], [inert]')) back.focus({ preventScroll: true });
    onClose?.(outcome);
  }

  skip.addEventListener('click', () => end('skip'));
  back.addEventListener('click', () => { if (index > 0) { index -= 1; paint(); } });
  next.addEventListener('click', () => {
    if (index === STEPS.length - 1) end('done');
    else { index += 1; paint(); }
  });
  // Esc on a modal dialog fires cancel; treat it as Skip and restore focus ourselves.
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); end('skip'); });
  win.addEventListener('resize', follow);
  win.addEventListener('scroll', follow, { passive: true, capture: true });
  win.addEventListener('scrollend', follow, { capture: true });

  function start({ auto = false } = {}) {
    if (dialog.open) return false;
    if (auto) {
      startedThisPage = true;
      record('offered', settings);
    }
    const active = doc.activeElement;
    opener = active && active !== doc.body && !isEditable(active) ? active : doc.querySelector('.wave-help-btn');
    index = 0;
    onOpen?.();
    dialog.showModal();
    paint();
    return true;
  }

  return {
    start,
    isOpen: () => dialog.open,
    startedThisPage: () => startedThisPage,
    close: () => end('skip'),
    element: dialog,
  };
}
