// A hidden tab polls nothing. When it shows again, every widget that came due refreshes at once.
const pageHidden = () => globalThis.document?.hidden === true;
const onPageVisibility = (change) => globalThis.document?.addEventListener?.('visibilitychange', change);

export function createPollLoop({
  now = () => performance.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  hidden = pageHidden,
  onVisibility = onPageVisibility,
} = {}) {
  const jobs = new Set();
  let startedAt;
  let timer;
  let wakeAt = Infinity;

  function schedule() {
    let next = Infinity;
    if (!hidden()) for (const job of jobs) if (!job.running) next = Math.min(next, job.due);
    if (next === wakeAt) return;
    clearTimer(timer);
    timer = undefined;
    wakeAt = next;
    if (next < Infinity) timer = setTimer(tick, Math.max(0, next - now()));
  }

  function start(job) {
    job.running = true;
    Promise.resolve().then(job.refresh).catch((error) => {
      console.error('Widget refresh failed', error);
    }).finally(() => {
      job.running = false;
      schedule();
    });
  }

  function tick() {
    timer = undefined;
    wakeAt = Infinity;
    if (hidden()) return;
    const at = now();
    for (const job of jobs) {
      if (job.running || at < job.due) continue;
      const elapsed = Math.floor((at - startedAt) / job.interval);
      job.due = startedAt + (elapsed + 1) * job.interval;
      start(job);
    }
    schedule();
  }

  // Hiding drops the timer; showing sets it again, at once for anything overdue.
  onVisibility(schedule);

  return function register(refresh, interval) {
    const at = now();
    if (!jobs.size) startedAt = at;
    const elapsed = Math.floor((at - startedAt) / interval);
    const job = { refresh, interval, due: startedAt + (elapsed + 1) * interval, running: false };
    jobs.add(job);
    start(job);
    schedule();
    return () => {
      jobs.delete(job);
      schedule();
    };
  };
}

export const registerPoll = createPollLoop();
