let lines;

function paint(line) {
  line.classList.toggle('glance-loading', lines === undefined);
  const text = lines?.get(line.dataset.glanceAgent) ?? '';
  if (line.textContent === text) return;
  line.textContent = text;
  line.title = text;
}

export async function refreshSeatGlance(api) {
  const data = await api('/api/seat-glance').catch(() => null);
  const seats = data?.seats;
  lines = Array.isArray(seats) && seats.every((seat) => typeof seat?.agent === 'string' && typeof seat.line === 'string')
    ? new Map(seats.map(({ agent, line }) => [agent, line])) : null;
  const list = document.getElementById('agent-list');
  if (!list) return;
  for (const line of list.querySelectorAll('.seat-glance')) paint(line);
  let error = list.parentNode.querySelector('.glance-error');
  if (lines === null && !error) {
    error = document.createElement('p');
    error.className = 'glance-error';
    error.setAttribute('role', 'status');
    error.textContent = 'Glance unavailable.';
    list.parentNode.insertBefore(error, list);
  }
  if (error) error.hidden = lines !== null;
}

export function seatGlanceLabel(id) {
  const line = document.createElement('span');
  line.className = 'seat-glance';
  line.dataset.glanceAgent = id;
  paint(line);
  return line;
}
