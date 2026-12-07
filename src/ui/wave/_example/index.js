export default function mount({ bus, regions }) {
  const header = document.querySelector('.room-header .top');
  if (!header) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost';
  button.textContent = `Help with ${regions.regionOf(header).name.toLowerCase()}`;
  button.addEventListener('click', () => bus.emit('help:open'));
  header.append(button);
}
