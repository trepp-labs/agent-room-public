// STAND-IN for the hearth paper. The hearth-paper worker replaces this module.
// Slate calls readFinishedFight({ dataDir }) and nothing else in this file.
//
// A finished fight the slate can write is:
//   { idea: string, winning: string, split: null, stopped: true, passes: 1 | 2 }
// A stopped split, with no winning line, is:
//   { idea: string, winning: null, split: string, stopped: true, passes: 1 | 2 }
// Return null when the paper is empty.
//
// Delete `standIn` when the real paper lands. While that field is
// "hearth-paper-placeholder", the slate refuses to write.

export const HEARTH_PAPER_STAND_IN = 'hearth-paper-placeholder';

export const hearthPaperPlaceholder = Object.freeze({
  standIn: HEARTH_PAPER_STAND_IN,
  replaces: 'the hearth paper',
  idea: null,
  winning: null,
  split: null,
  stopped: false,
  passes: null,
});

export function readFinishedFight(_context = {}) {
  return hearthPaperPlaceholder;
}
