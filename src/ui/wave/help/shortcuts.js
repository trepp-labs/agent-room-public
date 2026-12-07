// The shortcut sheet in Help. Each line says where the key works, as its owner decides it:
// nav/index.js (Room, Option+H, Esc), crossing/keys.js (backtick), layout/index.js (sections), help (?, 1-6).
export const SHORTCUTS = Object.freeze([
  Object.freeze({ keys: ['?'], what: 'Open Help', where: 'not while typing, on the entrance or with a dialog open; on ACP in work, ? opens Work shortcuts instead' }),
  Object.freeze({ keys: ['Option', 'H'], what: 'Back to the room, like the Room button (Alt+H off a Mac)', where: 'not on the entrance, in a text field, or while a dialog or menu is open (it keeps the key)' }),
  Object.freeze({ keys: ['Esc'], what: 'Back to the room from a work page', where: 'in a text field the first Esc only leaves it; a list, an open dialog or menu, or the entrance keeps Esc' }),
  Object.freeze({ keys: ['`'], what: 'Cross between the room and work', where: 'not while typing, on the entrance or with a dialog, menu or popup open; off when the crossing key is off in Settings' }),
  Object.freeze({ keys: ['Enter'], what: 'Inspect the focused seat', where: 'on a seat in the room' }),
  Object.freeze({ keys: ['g', '1–9'], what: 'Jump to a section', where: 'on the room page (Home) in front, no dialog open, section keys on' }),
  Object.freeze({ keys: ['Shift', 'C'], what: 'Collapse or expand every section', where: 'on the room page (Home) in front, no dialog open, section keys on' }),
  Object.freeze({ keys: ['1–6'], what: 'Jump to a map zone', where: 'while Help is open' }),
]);
