// The crossing key: the Backquote key, alone, outside anything you type in. Matched by
// event.code so it is the same physical key on every layout and never an Option combo.
import { canDispatchShortcut } from '../../keys.js';

// Anything open that owns the keyboard: dialogs (the artifact room is role=dialog without aria-modal),
// sheets, the palette (a dialog), menus and popups, and ACP's stop confirmation.
export const BLOCKING = [
  'dialog[open]', '[aria-modal="true"]', '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]',
  '[aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]', '.acp-stop-confirm', '.acp-chip-list',
].join(', ');

// The entrance keeps aria-modal while CSS hides it (display or visibility), so only a modal you can see blocks.
const shown = (el) => {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true });
  return typeof el.getClientRects === 'function' ? el.getClientRects().length > 0 : true;
};

export function isCrossingKey(event, doc = globalThis.document) {
  if (event.code !== 'Backquote' || event.repeat || event.shiftKey) return false;
  const modal = [...(doc?.querySelectorAll?.(BLOCKING) ?? [])].some(shown);
  return canDispatchShortcut(event, { blockedByDialog: modal });
}
