// S3: proof on done. Pure reads over a task record: what, if anything, backs a "done".
// Only the text the task already carries counts (the complete/accept `result`). Nothing here writes.

export const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// A PR needs PR or merge context: a pull URL, "pull/214", "PR 214", "PR #214" or "merged #214".
// A bare "#3" (step #1, item #3 of 5) is not a PR.
const PR = /\bpull\/(\d+)\b|\bPR\s*#?(\d{1,7})\b|\bmerged?\s+(?:PR\s*)?#(\d{1,7})\b/i;
// 7-40 hex with at least one digit and one letter, so plain words and plain numbers do not count.
// A hex group joined to another by '-' is part of a UUID, not a commit.
const SHA = /(?<![0-9a-f]-)\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b(?!-[0-9a-f])/;
const PASSED = /\btests?:?\s+(\d+)\s+pass(?:ed|ing|es)?\b|\b(\d+)\s+tests?\s+pass(?:ed|ing|es)?\b/gi;
const FAILED = /\b(\d+)\s+(?:tests?\s+)?fail(?:ed|ing|ures?|s)?\b|\bfail(?:ed|ures?|s)?:?\s+(\d+)\b/gi;
const LINK = /https?:\/\/[^\s<>"'`)\]]+/gi;
const PLACEHOLDER_HOST = /^(?:localhost|127\.0\.0\.1)$|(?:^|\.)example\.(?:com|org)$|\.invalid$/i;

const NONE = Object.freeze({ proven: false, kind: 'none', evidence: null });

// A passing count above zero, and no non-zero failure count anywhere in the same text.
function passedCount(text) {
  if ([...text.matchAll(FAILED)].some((m) => Number(m[1] ?? m[2]) > 0)) return 0;
  return Math.max(0, ...[...text.matchAll(PASSED)].map((m) => Number(m[1] ?? m[2])));
}

// A real public http(s) URL that points at something: a dotted host that is not a placeholder,
// and a path or query beyond the bare host.
function realLink(text) {
  for (const [raw] of text.matchAll(LINK)) {
    const candidate = raw.replace(/[.,;:!?]+$/, '');
    let url;
    try { url = new URL(candidate); } catch { continue; }
    if (!url.hostname.includes('.') || PLACEHOLDER_HOST.test(url.hostname)) continue;
    if (url.pathname.length > 1 || url.search) return candidate;
  }
  return null;
}

export function proofOf(task) {
  const text = typeof task?.result === 'string' ? task.result : '';
  let match = PR.exec(text);
  if (match) return { proven: true, kind: 'pr', evidence: `PR #${match[1] ?? match[2] ?? match[3]}` };
  if ((match = SHA.exec(text))) return { proven: true, kind: 'commit', evidence: match[0] };
  const passed = passedCount(text);
  if (passed > 0) return { proven: true, kind: 'test-output', evidence: `tests ${passed} pass` };
  const link = realLink(text);
  if (link) return { proven: true, kind: 'link', evidence: link };
  return { ...NONE };
}

// Done tasks finished in the last 7 days with nothing behind them. updatedAt is the done time:
// a done task takes no further changes.
export function unproven(tasks, now = Date.now()) {
  return (Array.isArray(tasks) ? tasks : []).filter((task) => {
    if (task?.status !== 'done') return false;
    const at = Date.parse(task.updatedAt);
    return Number.isFinite(at) && now - at <= WINDOW_MS && proofOf(task).kind === 'none';
  });
}
