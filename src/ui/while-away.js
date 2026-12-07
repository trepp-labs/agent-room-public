import { readAloud } from './while-away-speech.js';

const PATH = '/api/house/while-away';
const headers = { 'x-room-activity': '1' };
// A paper is a few short parts. A runaway answer is cut, and "Show more" paints the next batch.
export const PAPER_SECTIONS = 6;
export const PAPER_LINES = 8;
const LINE_CHARS = 300;

const main = document.getElementById('main');
const paper = document.createElement('article');
paper.className = 'away-paper';
paper.hidden = true;
paper.setAttribute('aria-labelledby', 'away-paper-title');
paper.innerHTML = `
  <header>
    <h2 id="away-paper-title" tabindex="-1">While you were away</h2>
    <span class="away-paper-actions">
      <button type="button" class="away-paper-read" hidden>Read it to me</button>
      <button type="button" class="away-paper-dismiss" aria-label="Dismiss while you were away">Dismiss</button>
    </span>
  </header>
  <div class="away-paper-sections"></div>
  <button type="button" class="away-paper-more" hidden>Show more</button>
  <p class="away-paper-status" role="status"></p>
`;
main.querySelector('#notice').after(paper);

const sections = paper.querySelector('.away-paper-sections');
const read = paper.querySelector('.away-paper-read');
const dismiss = paper.querySelector('.away-paper-dismiss');
const status = paper.querySelector('[role="status"]');
const title = paper.querySelector('#away-paper-title');
const more = paper.querySelector('.away-paper-more');
let since = null;
let checking = false;
let nextCheck = 0;
let spoken = '';
let reading = null;
let shown = null;
let parts = PAPER_SECTIONS;
let lines = PAPER_LINES;

// Reading only starts from the button. A new paper, a dismiss, or a hidden page stops it.
function stopReading() {
  reading?.abort();
  reading = null;
  read.textContent = 'Read it to me';
}

// A paper is null, or parts that each have a label and lines of text. Anything else is not painted.
export function readable(report) {
  if (report === null) return true;
  const text = (value) => typeof value === 'string';
  return typeof report === 'object' && Array.isArray(report.sections)
    && (report.since == null || text(report.since)) && (report.readAloud == null || text(report.readAloud))
    && report.sections.every((part) => part && typeof part === 'object' && text(part.label)
      && Array.isArray(part.lines) && part.lines.every(text));
}

function cut(text) {
  return text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS - 1)}…` : text;
}

function paintParts() {
  sections.replaceChildren(...shown.sections.slice(0, parts).map((part) => {
    const group = document.createElement('section');
    const heading = document.createElement('h3');
    heading.textContent = cut(part.label);
    const list = document.createElement('ul');
    for (const line of part.lines.slice(0, lines)) {
      const item = document.createElement('li');
      item.textContent = cut(line);
      list.append(item);
    }
    if (part.lines.length > lines) {
      const rest = document.createElement('li');
      rest.textContent = `And ${part.lines.length - lines} more.`;
      list.append(rest);
    }
    group.append(heading, list);
    return group;
  }));
  more.hidden = shown.sections.length <= parts && shown.sections.every((part) => part.lines.length <= lines);
}

function show(report) {
  const next = report?.since ?? null;
  if (since === next) return;
  since = next;
  stopReading();
  spoken = report?.readAloud ?? '';
  read.hidden = !spoken;
  shown = report;
  parts = PAPER_SECTIONS;
  lines = PAPER_LINES;
  if (report) {
    paintParts();
  } else {
    if (paper.contains(document.activeElement)) main.focus({ preventScroll: true });
    sections.replaceChildren();
    more.hidden = true;
  }
  status.textContent = '';
  paper.hidden = !report;
}

more.onclick = () => {
  if (!shown) return;
  parts += PAPER_SECTIONS;
  lines += PAPER_LINES;
  paintParts();
  if (more.hidden) title.focus();
};

// The paper only appears with a real report. A check that fails or reads oddly paints nothing,
// so it can never sit over the composer; the next interaction checks again.
async function check() {
  if (document.hidden || checking || dismiss.disabled || performance.now() < nextCheck) return;
  checking = true;
  const previous = since;
  // Coalesce input bursts while still counting interaction in an already-open tab.
  nextCheck = performance.now() + 1000;
  try {
    const response = await fetch(PATH, { headers, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return;
    const report = await response.json();
    if (!readable(report)) return;
    if (!dismiss.disabled && since === previous) show(report);
  } catch {
    // The next interaction retries.
  } finally {
    checking = false;
  }
}

dismiss.onclick = async () => {
  const hadFocus = document.activeElement === dismiss;
  stopReading();
  dismiss.disabled = true;
  status.textContent = '';
  try {
    const response = await fetch(`${PATH}/dismiss?since=${encodeURIComponent(since)}`, {
      method: 'POST', headers, signal: AbortSignal.timeout(5000),
    });
    if (!response.ok && response.status !== 409) throw new Error('dismiss failed');
    show(null);
    if (hadFocus && document.activeElement === document.body) main.focus({ preventScroll: true });
    if (response.status === 409) nextCheck = 0;
  } catch {
    status.textContent = 'Could not dismiss the paper. Try again.';
  } finally {
    dismiss.disabled = false;
  }
  if (hadFocus && !paper.hidden && document.activeElement === document.body) dismiss.focus();
  if (nextCheck === 0) void check();
};

read.onclick = async () => {
  if (reading) return stopReading();
  const controller = new AbortController();
  reading = controller;
  read.textContent = 'Stop';
  status.textContent = '';
  try {
    await readAloud(spoken, controller.signal);
  } catch {
    if (!controller.signal.aborted) status.textContent = 'Could not read the paper aloud.';
  } finally {
    if (reading === controller) stopReading();
  }
};

window.addEventListener('pagehide', stopReading);
document.addEventListener('visibilitychange', () => { if (document.hidden) stopReading(); });
window.addEventListener('pageshow', check);
window.addEventListener('focus', check);
document.addEventListener('visibilitychange', check);
for (const type of ['pointerdown', 'keydown', 'wheel']) {
  document.addEventListener(type, (event) => { if (event.isTrusted) void check(); }, { passive: true });
}
void check();
