// Overlay owners decide whether another dialog blocks their shortcut.
export function canDispatchShortcut(event, { blockedByDialog = false, allowModifiers = false, allowTyping = false } = {}) {
  if (blockedByDialog || event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
  if (!allowModifiers && (event.metaKey || event.ctrlKey || event.altKey)) return false;
  const target = event.composedPath?.()[0] ?? event.target;
  return allowTyping || !(target?.isContentEditable || target?.closest?.('input, textarea, select, [role="textbox"]'));
}

export function inboxKey(key, repeat = false) {
  if (key === 'j' || key === 'ArrowDown') return 'next';
  if (key === 'k' || key === 'ArrowUp') return 'previous';
  if (repeat) return null;
  if (key === 'o' || key === 'Enter') return 'open';
  if (key === 'e') return 'done';
  if (key === 'u') return 'undo';
  if (key === '?') return 'help';
  return null;
}

export function decisionChoice(key, options) {
  return key.length === 1 && /^[1-9]$/.test(key) ? options[Number(key) - 1] : undefined;
}

export function inboxShortcut(event, { inboxOpen, blockedByDialog, focus, item }) {
  if (!inboxOpen || !canDispatchShortcut(event, { blockedByDialog })) return null;
  if (focus !== 'list' && ['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return null;

  const action = inboxKey(event.key, event.repeat);
  if ((action === 'open' || action === 'done') && !item) return null;
  if (action) return { action };

  const card = item?.card;
  if (event.repeat || (focus !== 'list' && focus !== 'detail')
      || card?.status !== 'open' || card.addressedTo !== 'warren') return null;
  const choice = decisionChoice(event.key, card.options);
  return choice === undefined ? null : { action: 'answer', choice };
}
