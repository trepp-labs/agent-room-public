// The sky is a word. The flood line stays until the reading drops it. Neither is a button.

const SKY = new Set(['cloud', 'sun', 'fog']);

export function paintWeather(root, weather) {
  const sky = root.querySelector?.('#house-weather');
  const flood = root.querySelector?.('#house-flood');
  const name = SKY.has(weather?.sky) ? weather.sky : '';
  if (name) root.setAttribute?.('data-sky', name);
  else root.removeAttribute?.('data-sky');
  if (sky) {
    sky.hidden = !name;
    sky.textContent = name ? weather.word : '';
    if (name) sky.setAttribute('data-sky', name);
    else sky.removeAttribute?.('data-sky');
  }
  if (flood) {
    const line = typeof weather?.flood === 'string' ? weather.flood : '';
    flood.hidden = !line;
    flood.textContent = line;
  }
}

export function startWeather({ api, root = globalThis.document, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const house = root.getElementById?.('house') ?? root.querySelector?.('#house');
  if (!house || !api) return;
  let timer;
  let stopped = false;
  const tick = async () => {
    try {
      paintWeather(house, await api('/api/weather'));
    } catch {
      // Keep the last sky. A missed read is not a clear day.
    }
  };
  const arm = () => {
    if (stopped) return;
    clearTimer(timer);
    timer = setTimer(() => { void tick().then(arm); }, 60_000);
  };
  root.defaultView?.addEventListener?.('pagehide', () => {
    stopped = true;
    clearTimer(timer);
  });
  void tick();
  arm();
}
