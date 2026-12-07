// The hearth paper. Three lines: the idea, the outcome or the split, and the word stopped.
// A fight that already ended is written here. A third pass has nowhere to go.
// The paper names nobody. Nothing here mentions a seat, wakes one, or calls a model.

const LIMIT = 160;
export const STOPPED_WORD = 'stopped';

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function line(value) {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  const text = value.trim().slice(0, LIMIT);
  return text.includes('@') ? '' : text;
}

export function emptyPaper() {
  return { idea: '', outcome: '', split: '', stopped: false, word: STOPPED_WORD, passes: 0 };
}

export function normalizePaper(raw) {
  const paper = emptyPaper();
  paper.idea = line(raw?.idea);
  paper.outcome = line(raw?.outcome);
  paper.split = line(raw?.split);
  if (!paper.idea || (paper.outcome && paper.split)) paper.split = '';
  if (!paper.idea) paper.outcome = '';
  paper.passes = paper.outcome || paper.split ? 2 : paper.idea ? 1 : 0;
  paper.stopped = raw?.stopped === true;
  paper.word = STOPPED_WORD;
  return paper;
}

function clean(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw fail(400, 'A line on the paper must be a string.');
  const text = value.trim();
  if (!text) throw fail(400, 'A line on the paper is empty.');
  if (text.length > LIMIT) throw fail(400, 'A line on the paper is limited to 160 characters.');
  if (text.includes('@')) throw fail(400, 'The paper does not mention anyone.');
  return text;
}

export function recordPass(paper, body) {
  const current = normalizePaper(paper);
  if (current.stopped) throw fail(409, 'The paper has stopped.');
  if (current.passes >= 2) throw fail(409, 'A third pass has nowhere to go.');
  const pass = body?.pass;
  switch (pass) {
    case 'idea':
      if (current.passes !== 0) throw fail(409, 'The idea is already on the paper.');
      return normalizePaper({ ...current, idea: clean(body?.text) });
    case 'outcome':
    case 'split':
      if (current.passes === 0) throw fail(409, 'The idea comes first.');
      return normalizePaper({ ...current, [pass]: clean(body?.text) });
    default:
      throw fail(400, 'A pass is the idea, the outcome, or the split.');
  }
}

export function stopPaper(paper) {
  const current = normalizePaper(paper);
  if (current.stopped) throw fail(409, 'The paper has stopped.');
  return normalizePaper({ ...current, stopped: true });
}
