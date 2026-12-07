import { setWidgetState } from './widget-state.js';
import { registerPoll } from './poll-loop.js';

const asks = document.getElementById('lane5-asks');
const count = asks.querySelector('strong');
const summary = document.getElementById('lane5-summary');
const health = document.getElementById('lane5-health');
let expiryTimer;

function setLink(link, url) {
  if (link.getAttribute('href') === (url ?? null)) return;
  if (url) link.href = url;
  else link.removeAttribute('href');
}

function render(data) {
  clearTimeout(expiryTimer);
  const openAsks = data?.openAsks;
  const remaining = data?.expiresAt - Date.now();
  const hasCount = remaining > 0 && Number.isInteger(openAsks);
  if (hasCount) expiryTimer = setTimeout(() => render(data), remaining);
  const label = hasCount ? `Open asks · ${openAsks}` : 'Open asks · unknown';
  const detail = hasCount ? data.topAsk || '' : '';
  if (count.textContent !== label) count.textContent = label;
  if (summary.textContent !== detail) summary.textContent = detail;
  if (summary.hidden !== !detail) summary.hidden = !detail;
  if (asks.title !== detail) asks.title = detail;
  setLink(asks, data?.asksUrl);

  const state = hasCount ? data.health : 'unknown';
  const healthLabel = `Board · ${state}`;
  if (health.textContent !== healthLabel) health.textContent = healthLabel;
  if (health.dataset.health !== state) health.dataset.health = state;
  setLink(health, data?.healthUrl);
  if (health.hidden) health.hidden = false;
  setWidgetState(asks.parentElement, hasCount
    ? { state: openAsks ? 'ok' : 'empty', message: openAsks ? '' : 'No open asks', updatedAt: data.updatedAt }
    : { state: 'error', message: 'Ask count unknown', updatedAt: data?.updatedAt });
}

async function refresh() {
  let data;
  try {
    const response = await fetch('/api/asks-health', { signal: AbortSignal.timeout(5_000) });
    if (response.ok) data = await response.json();
  } catch { /* Render the same unavailable state if the room connection fails. */ }
  render(data);
}

registerPoll(refresh, 30_000);
