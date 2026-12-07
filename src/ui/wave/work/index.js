import { bindWorkKeys, shortcuts } from './keys.js';

export default function mount({ mode, bus }) {
  const root = document.getElementById('view-acp');
  if (!root) return;

  const dialog = document.createElement('dialog');
  dialog.className = 'work-shortcuts';
  dialog.setAttribute('aria-labelledby', 'work-shortcuts-title');
  const title = document.createElement('h2');
  title.id = 'work-shortcuts-title';
  title.textContent = 'Work shortcuts';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'work-control';
  close.textContent = 'Close';
  close.addEventListener('click', () => dialog.close());
  const header = document.createElement('header');
  header.append(title, close);
  const list = document.createElement('dl');
  for (const [key, label] of shortcuts) {
    const term = document.createElement('dt');
    const kbd = document.createElement('kbd');
    kbd.textContent = key;
    term.append(kbd);
    const description = document.createElement('dd');
    description.textContent = label;
    list.append(term, description);
  }
  dialog.append(header, list);
  document.body.append(dialog);

  const showHelp = () => { if (!dialog.open) dialog.showModal(); };
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'work-control work-key-button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-keyshortcuts', 'Shift+/');
  button.textContent = 'Shortcuts';
  button.addEventListener('click', showHelp);

  const placeButton = () => root.querySelector('.acp-flow-row')?.append(button);
  new MutationObserver(placeButton).observe(root, { childList: true });
  placeButton();
  bindWorkKeys(root, mode, showHelp);
  bus.on('mode:change', () => { if (dialog.open && mode.getMode() !== 'work') dialog.close(); });
  bus.on('room:navigate', (detail) => { if (!detail?.via && dialog.open) dialog.close(); });
}
