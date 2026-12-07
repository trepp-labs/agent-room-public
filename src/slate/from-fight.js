import { gateFlags } from '../coordinator/decision-cards.js';
import { HEARTH_PAPER_STAND_IN } from '../hearth/paper-placeholder.js';
import { LOCAL_EDITOR, SlateError, TEXT_MAX } from './store.js';

// The winning line of a finished fight, written as a slate correction.
// The old line stays. This module does not mention, post, or wake.

const GRANTS = new Set(['spend', 'contact', 'share']);

function assertNever(value) {
  throw new Error(`unexpected value: ${value}`);
}

function blank(value) {
  return typeof value !== 'string' || !value.trim();
}

export function fightKind(paper) {
  if (!paper || typeof paper !== 'object' || Array.isArray(paper)) return 'absent';
  if (paper.standIn === HEARTH_PAPER_STAND_IN) return 'placeholder';
  if (paper.passes === 3) return 'third-pass';
  const winning = !blank(paper.winning);
  const split = !blank(paper.split);
  const stopped = paper.stopped === true;
  const passes = paper.passes === 1 || paper.passes === 2;
  if (stopped && passes && winning && !split) return 'winning';
  if (stopped && passes && split && !winning) return 'split';
  return 'unfinished';
}

export function refuseReason(paper) {
  const kind = fightKind(paper);
  switch (kind) {
    case 'winning':
      return null;
    case 'placeholder':
      return 'The hearth paper is still a placeholder. It has no winning line.';
    case 'absent':
      return 'The hearth paper has no finished fight.';
    case 'split':
      return 'A split has no winning line.';
    case 'third-pass':
      return 'A third pass has nowhere to go.';
    case 'unfinished':
      return 'The fight has no winning line.';
    default: {
      const unexpected = kind;
      return assertNever(unexpected);
    }
  }
}

export function winningLine(paper) {
  if (fightKind(paper) !== 'winning') return null;
  return paper.winning.trim().replace(/\s+/g, ' ');
}

export function hasGrantKeywords(text) {
  return gateFlags(text).some((flag) => GRANTS.has(flag));
}

export function writeWinningLine({ paper, slate, strikes }) {
  const reason = refuseReason(paper);
  if (reason) throw new SlateError(409, reason);
  const text = winningLine(paper);
  if (text.length > TEXT_MAX) throw new SlateError(400, 'text is too long');
  if (hasGrantKeywords(text)) {
    throw new SlateError(400, 'a winning line with spend, contact, or share keywords is refused. A slate line does not grant the gate.');
  }
  if (typeof strikes !== 'string' || !strikes.trim()) {
    throw new SlateError(400, 'correction needs one existing line');
  }
  return slate.add({ kind: 'correction', text, by: LOCAL_EDITOR, strikes });
}
