// The first-minute practice run: at most six steps and 60 s, done with your own hands. Pure: no DOM, no clock of
// its own. tour.js draws it; index.js feeds it signals ('start', 'seat', 'section', 'room') and the time.
// From the entrance it opens on an offer; replayed from Help (or Settings) it starts on the first move.

export const PRACTICE_MS = 60_000;
export const MAX_STEPS = 6;

// How the Room shortcuts behave, exactly as nav/index.js's homeKeyAction decides. Never "from anywhere".
export const ROOM_KEYS = 'Click Room at the top, or press Option+H (Alt+H). Esc also goes back from a work page '
  + '(threads, ACP, Steer). In a text field the first Esc only leaves the field and Option+H types there; in a list, '
  + 'Esc stays with the list. Neither key acts on the entrance itself or while a dialog or menu is open: that keeps '
  + 'its keys until you close it.';

export const PRACTICE = Object.freeze([
  Object.freeze({
    id: 'offer', title: 'New here? Practice for a minute', until: 'start', entranceOnly: true,
    body: 'Three moves, about a minute: inspect a seat here, fold a section inside, come back. Help (?) replays it.',
  }),
  Object.freeze({
    id: 'seat', title: 'Inspect a seat', until: 'seat', where: 'entrance',
    body: 'Click a seat’s name plate, or use the arrow keys and Enter. A sheet shows what it is doing and why; Close it when you are done.',
    targets: ['.ws-plates', '[data-region="entrance"]', '#view-home'],
  }),
  Object.freeze({
    id: 'section', title: 'Fold a section', until: 'section', where: 'inside',
    body: 'Go in, then click a section heading in the middle column to collapse it. Click it again to open it.',
    targets: ['.layout-head', '#view-home'],
  }),
  Object.freeze({
    id: 'room', title: 'Go back to the room', until: 'room', body: ROOM_KEYS,
    targets: ['#wave-home'],
  }),
]);

// where: the page a step is done on. The card offers a way there ('Open the room' / 'Go in') when you are elsewhere.
// The steps for one run: the offer only when it starts on the entrance.
export const stepsFor = ({ fromEntrance = false } = {}) => PRACTICE.filter((s) => fromEntrance || !s.entranceOnly);

// Offer it on its own only on the open entrance, on a first visit, once. Every condition is a fact the caller measured.
export function shouldOffer({ tourDone, tourDismissedAt, tourOfferedAt = null, startedThisPage, mode, tableauOpen, hidden }) {
  return !tourDone && tourDismissedAt === null && tourOfferedAt === null && !startedThisPage
    && mode === 'place' && Boolean(tableauOpen) && !hidden;
}

// One run. signal(name, t) advances when the current step waits for that signal; next(t) moves on without it.
// Every call returns { index, step, total, outcome }; outcome stays null until the run ends: 'done' (last step
// passed), 'skip' (Skip, Esc, Not now) or 'timeout' (60 s after the start: nothing advances after that).
export function createPractice({ fromEntrance = false, now }) {
  const steps = stepsFor({ fromEntrance });
  let index = 0;
  let outcome = null;
  const state = () => ({ index, step: steps[index], total: steps.length, outcome });
  const live = (t) => {
    if (outcome === null && t - now >= PRACTICE_MS) outcome = 'timeout';
    return outcome === null;
  };
  const advance = () => { if (index === steps.length - 1) outcome = 'done'; else index += 1; };
  return {
    steps,
    state,
    signal(name, t) { if (live(t) && steps[index].until === name) advance(); return state(); },
    next(t) { if (live(t)) advance(); return state(); },
    back(t) { if (live(t) && index > 0 && !steps[index - 1].entranceOnly) index -= 1; return state(); },
    tick(t) { live(t); return state(); },
  };
}

// The last step counts only a real way back: a Room, Esc or Option+H request (nav's 'room:navigate' via) that
// arrives at the open entrance. A move into work (the Work switch, backtick) never counts. Call arrived() when the
// entrance may have opened (a class change); it returns true once, for the request that got there.
export const ROOM_VIA = Object.freeze(['button', 'escape', 'option-h']);
export function returnWatcher({ bus, entranceOpen }) {
  let asked = false;
  const arrived = () => {
    if (!asked || !entranceOpen()) return false;
    asked = false;
    return true;
  };
  const off = bus.on('room:navigate', (detail) => {
    if (!detail?.via) return; // core's after-the-fact notice, not a request
    asked = detail.to === 'entrance' && ROOM_VIA.includes(detail.via);
  });
  return { arrived, off };
}
