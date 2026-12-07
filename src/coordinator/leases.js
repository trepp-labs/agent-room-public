export function createLeases(sweep, timers = globalThis) {
  const timer = timers.setInterval(sweep, 250);
  timer.unref();
  return { close: () => timers.clearInterval(timer) };
}
