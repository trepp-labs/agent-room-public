import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hearthPaperPlaceholder } from '../hearth/paper-placeholder.js';
import { fightKind, winningLine } from './from-fight.js';

// The slate page. Lines are escaped and written as text. Nothing here posts, wakes, or approves.
// The shell lives in public/ so the browser script is not a server module.

const TEMPLATE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public/slate.html'),
  'utf8',
);
const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPE[ch]);
}

function owner(line, registry) {
  if (line.source === 'repository-seed') return 'Repository seed';
  if (line.source === 'retired-repository-seed') return 'Retired repository seed';
  if (line.source === 'local-unverified') return 'Local editor (unverified)';
  return registry.get(line.by)?.name ?? line.by;
}

function seat(line, registry) {
  if (line.kind !== 'claim') return null;
  const agent = registry.get(line.by);
  if (!agent || !/^#[0-9a-fA-F]{6}$/.test(agent.color)) {
    return { name: owner(line, registry), initials: line.by.slice(0, 2).toUpperCase(), color: '#8b8a90', ink: '#ffffff' };
  }
  return {
    name: agent.name,
    initials: agent.appearance.initials,
    color: agent.color,
    ink: agent.appearance.ink,
  };
}

function correctionBeside(line) {
  if (!line.correction) return '';
  return `<div class="beside"><p class="who">Local correction · Local editor (unverified)</p><p class="words">${esc(line.correction.text)}</p></div>`;
}

function correctForm(line) {
  if (line.struck) return '';
  const field = `correct-${esc(line.id)}`;
  return `<form class="correct" action="/api/slate/corrections" method="post">
    <input type="hidden" name="strikes" value="${esc(line.id)}">
    <label for="${field}">Correction</label>
    <input id="${field}" name="text" maxlength="500" required placeholder="Write the whole corrected line" autocomplete="off">
    ${line.kind === 'claim' ? '<button type="button" data-use-claim>Use claim text</button>' : ''}
    <button type="submit">Save local correction</button>
  </form>`;
}

function winningForm(line, winning) {
  if (!winning || line.struck) return '';
  return `<form class="winning" action="/api/slate/from-hearth" method="post">
    <input type="hidden" name="strikes" value="${esc(line.id)}">
    <button type="submit">Write winning line</button>
  </form>`;
}

function renderLine(line, registry, winning) {
  const who = seat(line, registry);
  const badge = who
    ? `<span class="badge" style="background:${esc(who.color)};color:${esc(who.ink)}">${esc(who.initials)}</span>`
    : '';
  return `<article class="line${line.struck ? ' struck' : ''}" data-id="${esc(line.id)}" data-kind="${esc(line.kind)}">
    ${badge}
    <div class="body">
      <p class="who">${esc(who ? who.name : owner(line, registry))}${line.struck ? ' · Corrected locally' : ''}</p>
      <p class="words">${esc(line.text)}</p>
      ${correctionBeside(line)}
      ${correctForm(line)}
      ${winningForm(line, winning)}
    </div>
  </article>`;
}

function renderShelf(lines, registry, winning) {
  if (!lines.length) return '<p class="empty">Nothing here yet.</p>';
  return lines.map((line) => renderLine(line, registry, winning)).join('\n');
}

function addForm(action, id, label, button) {
  return `<form class="add" action="${action}" method="post">
    <label for="${id}">${label}</label>
    <input id="${id}" name="text" maxlength="500" required placeholder="One short line" autocomplete="off">
    <button type="submit">${button}</button>
  </form>`;
}

function shown(value) {
  if (value === null || value === undefined || value === '') return 'None yet';
  if (value === false) return 'No';
  if (value === true) return 'Yes';
  return String(value);
}

function paperRow(label, value) {
  return `<div><dt>${label}</dt><dd>${esc(shown(value))}</dd></div>`;
}

function placeholderBlock(paper) {
  const source = paper?.standIn === hearthPaperPlaceholder.standIn ? paper : hearthPaperPlaceholder;
  return `<section id="hearth-paper-placeholder" data-stand-in="${esc(source.standIn)}">
    <h2>Hearth paper</h2>
    <p class="dim">Placeholder for the hearth paper. The hearth-paper worker replaces this stand-in. A finished fight's winning line is written on an old line as a correction, and the old line stays.</p>
    <dl>
      ${paperRow('Stand-in', source.standIn)}
      ${paperRow('Replaces', source.replaces)}
      ${paperRow('Idea', source.idea)}
      ${paperRow('Winning line', source.winning)}
      ${paperRow('Split', source.split)}
      ${paperRow('Stopped', source.stopped)}
      ${paperRow('Passes', source.passes)}
    </dl>
  </section>`;
}

function paperBlock(paper) {
  const kind = fightKind(paper);
  switch (kind) {
    case 'placeholder':
    case 'absent':
      return placeholderBlock(paper);
    case 'winning':
      return `<section id="hearth-paper">
        <h2>Hearth paper</h2>
        <p class="who">Finished fight · winning line</p>
        <p class="words">${esc(winningLine(paper))}</p>
        <p class="dim">Write this line onto an old line below. The old line stays.</p>
      </section>`;
    case 'split':
      return `<section id="hearth-paper">
        <h2>Hearth paper</h2>
        <p class="who">Finished fight · split</p>
        <p class="words">${esc(paper.split.trim())}</p>
        <p class="dim">A split has no winning line to write.</p>
      </section>`;
    case 'third-pass':
      return `<section id="hearth-paper">
        <h2>Hearth paper</h2>
        <p class="dim">A third pass has nowhere to go.</p>
      </section>`;
    case 'unfinished':
      return `<section id="hearth-paper">
        <h2>Hearth paper</h2>
        <p class="dim">The fight has no winning line.</p>
      </section>`;
    default: {
      const unexpected = kind;
      throw new Error(`unexpected value: ${unexpected}`);
    }
  }
}

function shelvesHtml(shelves, registry, paper) {
  const winning = winningLine(paper);
  return `<section class="strip" id="shelf-taste" aria-labelledby="taste-title">
    <h2 id="taste-title">Taste</h2>
    <p class="dim">How the work should feel. This strip is not a fact about the room.</p>
    ${renderShelf(shelves.taste, registry, winning)}
    ${addForm('/api/slate/taste', 'add-taste', 'Taste line', 'Add taste')}
  </section>
  <section id="shelf-memory" aria-labelledby="memory-title">
    <h2 id="memory-title">Memory</h2>
    ${renderShelf(shelves.memory, registry, winning)}
    ${addForm('/api/slate/memory', 'add-memory', 'Memory line', 'Add memory')}
  </section>
  <section id="shelf-claims" aria-labelledby="claims-title">
    <h2 id="claims-title">Claims</h2>
    <p class="dim">A sentence filed under a seat name. You can reuse its text in a local correction.</p>
    ${renderShelf(shelves.claims, registry, winning)}
  </section>
  <section id="shelf-corrections" aria-labelledby="corrections-title">
    <h2 id="corrections-title">Corrections</h2>
    ${renderShelf(shelves.corrections, registry, winning)}
  </section>`;
}

export function renderSlatePage(shelves, registry, error = '', paper = null) {
  return TEMPLATE
    .replace('<!--ERROR-->', () => esc(error))
    .replace('<!--PAPER-->', () => paperBlock(paper))
    .replace('<!--SHELVES-->', () => shelves ? shelvesHtml(shelves, registry, paper) : '');
}
