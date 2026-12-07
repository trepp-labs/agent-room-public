import { canDispatchShortcut } from '../../keys.js';

const CARD = '.acp-work-card';
const OVERLAYS = '[role="dialog"], [aria-modal="true"], [popover]:popover-open, .acp-stop-confirm:not([hidden])';

export function workOverlayOpen(doc) {
  return Boolean(doc.querySelector('dialog[open]')) || [...doc.querySelectorAll(OVERLAYS)].some((surface) => (
    typeof surface.checkVisibility === 'function' ? surface.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      : surface.getClientRects().length > 0 && doc.defaultView.getComputedStyle(surface).visibility === 'visible'
  ));
}

export const shortcuts = [
  ['j / k', 'Next or previous run or tool'],
  ['Enter', 'Open the focused run or tool'],
  ['o', 'Expand or collapse the focused tool'],
  ['/', 'Focus the filter'],
  ['g g / G', 'Go to the top or bottom'],
  ['Cmd/Ctrl+F', 'Find in output'],
  ['n / N', 'Next or previous match'],
  ['] e / [ e', 'Next or previous error'],
  ['?', 'Show these shortcuts'],
];

export function workKeymap() {
  let prefix = '';
  let until = 0;
  return (event) => {
    const { code, shiftKey, timeStamp } = event;
    const previous = timeStamp <= until ? prefix : '';
    prefix = '';
    if (event.repeat || !canDispatchShortcut(event)) return;

    if (code === 'KeyG' && shiftKey) return 'bottom';
    if (code === 'KeyN') return shiftKey ? 'find-prev' : 'find-next';
    if (code === 'Slash') return shiftKey ? 'help' : 'filter';
    if (shiftKey) return;
    if (code === 'KeyG' && previous === 'KeyG') return 'top';
    if (code === 'KeyE' && previous === 'BracketRight') return 'error-next';
    if (code === 'KeyE' && previous === 'BracketLeft') return 'error-prev';
    if (code === 'KeyG' || code === 'BracketLeft' || code === 'BracketRight') {
      prefix = code;
      until = timeStamp + 850;
      return 'prefix';
    }
    switch (code) {
      case 'KeyJ': return 'next';
      case 'KeyK': return 'prev';
      case 'Enter':
      case 'NumpadEnter': return 'open';
      case 'KeyO': return 'toggle';
    }
  };
}

function focusCard(card) {
  const target = card?.matches('[data-work-run-row]') ? card : card?.querySelector('summary');
  if (!target) return false;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  return true;
}

export function bindWorkKeys(root, mode, showHelp) {
  const keyAction = workKeymap();
  const doc = root.ownerDocument;
  doc.addEventListener('keydown', (event) => {
    const target = event.target;
    if (mode.getMode() !== 'work' || root.hidden || workOverlayOpen(doc)) return;
    if (target !== doc.body && target !== doc.getElementById('main') && !root.contains(target)) return;
    const action = keyAction(event);
    if (!action) return;
    const run = target.closest('[data-work-run]') || root.querySelector(':scope > [data-work-run]');
    const scope = run || root;
    const filterScope = run || root.querySelector('.work-run-list');
    const card = target.closest(CARD);
    const fold = card?.querySelector('details:not(.bare)');
    let handled = true;
    switch (action) {
      case 'prefix': break;
      case 'help': showHelp(); break;
      case 'filter': {
        const input = filterScope?.querySelector('[data-work-run-filter]');
        input?.focus();
        handled = Boolean(input);
        break;
      }
      case 'next':
      case 'prev': {
        const cards = [...scope.querySelectorAll(run ? '[data-work-tool]' : '[data-work-run-row]')]
          .filter((row) => !row.closest('[hidden]'));
        const current = cards.indexOf(card);
        const index = current < 0 ? (action === 'next' ? 0 : cards.length - 1)
          : (current + (action === 'next' ? 1 : -1) + cards.length) % cards.length;
        handled = focusCard(cards[index]);
        break;
      }
      case 'open':
        handled = Boolean(fold && (target === card || (!fold.open && target === fold.querySelector('summary'))));
        if (handled) fold.open = true;
        break;
      case 'toggle':
        handled = Boolean(fold);
        if (fold) {
          const summary = fold.querySelector('summary');
          if (fold.open && target !== summary) summary?.focus({ preventScroll: true });
          fold.open = !fold.open;
        }
        break;
      case 'top':
      case 'bottom': {
        const scroller = scope.querySelector('.acp-scroll');
        if (scroller) scroller.scrollTop = action === 'top' ? 0 : scroller.scrollHeight;
        handled = Boolean(scroller);
        break;
      }
      default: {
        const button = run?.querySelector(`[data-work-${action}]`);
        handled = Boolean(button && !button.disabled && !button.closest('[hidden]'));
        if (handled) button.click();
      }
    }
    if (handled) event.preventDefault();
  });
}
