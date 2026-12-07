// Lane C3-E1: the Shelf, the chat archive, the artifact room and the while-away paper each say,
// in plain words, that they are loading, that they are empty, or what failed, with a Retry that works.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROFILE_EMPTY, bindArtifactRoom } from '../src/ui/artifact-room.js';
import { ARCHIVE_EMPTY, renderArchived } from '../src/ui/chat-archive.js';
import { QUIET_ROWS, paintShelf, quietReason, startShelf } from '../src/ui/shelf.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const LEAKY = "ENOENT: no such file or directory, open '/Users/room/data/shelf.json'\n    at Object.openSync (node:fs:573:18)";
const LEAKS = /\/Users\/|ENOENT|\bat \S+:\d+|Unexpected|JSON|TypeError|SyntaxError|Failed to fetch/;

// installDom plus focus: every element can take focus, and document.activeElement follows it.
function dom(t) {
  const made = installDom(t);
  const make = document.createElement;
  const focusable = (el) => {
    el.focus = () => { document.activeElement = el; };
    el.contains = (node) => {
      for (let at = node; at; at = at.parentNode) if (at === el) return true;
      return false;
    };
    return el;
  };
  document.createElement = (tag) => focusable(make(tag));
  const add = (tag, id, parent) => focusable(made.add(tag, id, parent));
  return { ...made, add };
}

function shelfDom(t) {
  const d = dom(t);
  const section = d.add('section', 'shelf');
  const list = d.add('ul', 'shelf-rows', section);
  list.setAttribute('data-collapsed', '');
  list.setAttribute('tabindex', '0');
  const toggle = d.add('button', 'shelf-toggle', section);
  const empty = d.add('p', 'shelf-empty', section);
  const err = d.add('p', 'shelf-err', section);
  const add = d.add('details', 'shelf-add', section);
  d.add('form', 'shelf-form', add);
  return { section, list, toggle, empty, err, add };
}

test('a failed read is said in the room\'s words, never the server\'s', () => {
  assert.equal(quietReason(new Error('the room server is not answering')), 'the room server is not answering');
  assert.equal(quietReason(new Error('the room server sent an unreadable answer')), 'the room server sent an unreadable answer');
  for (const raw of [LEAKY, 'Unexpected end of JSON input', 'Failed to fetch', "Cannot read properties of undefined (reading 'tz')", '', undefined]) {
    assert.equal(quietReason(raw === undefined ? undefined : new Error(raw)), 'the room server could not answer');
  }
});

test('the Shelf says it is loading, says what failed, and Retry brings the rows and focus', async (t) => {
  const { section, list, err } = shelfDom(t);
  const answers = [];
  const api = () => new Promise((resolve, reject) => answers.push({ resolve, reject }));
  const started = startShelf({ api, root: section, origin: 'http://127.0.0.1:4310' });
  const state = section.querySelector('#shelf-state');
  assert.ok(state, 'the status line is placed with the rows');
  assert.equal(state.nextElementSibling, list, 'it sits where the rows land');
  assert.equal(state.getAttribute('role'), 'status');
  assert.equal(state.getAttribute('data-quiet'), 'loading');
  assert.equal(state.getAttribute('aria-busy'), 'true');
  assert.equal(state.hidden, false);
  assert.equal(state.querySelector('.quiet-words').textContent, 'Loading the shelf…');
  assert.equal(state.querySelectorAll('.quiet-bone').length, 2, 'two placeholder pages hold the row height');

  answers.shift().reject(new Error(LEAKY));
  await started;
  assert.equal(state.getAttribute('data-quiet'), 'failed');
  assert.equal(state.textContent, 'The shelf did not load: the room server could not answer.Retry');
  assert.doesNotMatch(state.textContent, LEAKS);
  assert.equal(err.textContent, '', 'the form error line stays for the form');
  const retry = state.querySelector('.quiet-retry');
  assert.equal(retry.nodeName, 'BUTTON');
  assert.equal(retry.getAttribute('type') ?? retry.type, 'button');

  retry.focus();
  retry.onclick();
  assert.equal(state.getAttribute('data-quiet'), 'loading');
  assert.equal(document.activeElement, state, 'focus waits on the status line, not <body>');
  answers.shift().resolve({ products: [{ id: 'room', name: 'Agent Room', pitch: 'A front door.' }], archived: [] });
  await flush();
  assert.equal(state.hidden, true);
  assert.equal(list.children.length, 1);
  assert.equal(document.activeElement, list, 'focus lands on the new row of pages');

  // A second failure puts focus back on Retry.
  section.querySelector('#shelf-state').hidden = false;
  const again = startShelf({ api, root: section, origin: 'http://127.0.0.1:4310' });
  answers.shift().reject(new Error('the room server is not answering'));
  await again;
  state.querySelector('.quiet-retry').onclick();
  answers.shift().reject(new Error('the room server is not answering'));
  await flush();
  assert.equal(document.activeElement, state.querySelector('.quiet-retry'));
  assert.equal(state.querySelector('.quiet-words').textContent, 'The shelf did not load: the room server is not answering.');
});

test('an empty Shelf says what it is for, and a runaway one is cut with a count', async (t) => {
  const { section, list, empty, add } = shelfDom(t);
  await startShelf({ api: async () => ({ products: [], archived: [] }), root: section, origin: 'http://127.0.0.1:4310' });
  assert.equal(empty.hidden, false);
  assert.equal(empty.getAttribute('role'), 'status');
  assert.equal(section.querySelector('#shelf-state').hidden, true);
  assert.notEqual(add.open, true, 'Add a page stays closed, so the page does not jump');

  const products = Array.from({ length: QUIET_ROWS + 250 }, (_, i) => ({ id: `p${i}`, name: `Page ${i}`, pitch: 'x' }));
  paintShelf(section, products, products);
  assert.equal(list.children.length, QUIET_ROWS + 1, 'the cut rows, then Show more');
  const state = section.querySelector('#shelf-state');
  assert.equal(state.getAttribute('data-quiet'), 'note');
  assert.equal(state.textContent, `Showing ${QUIET_ROWS} of 450 pages.`);

  // Every saved page stays reachable: Show more paints the next batch and focuses its first row.
  const more = () => list.children.at(-1).querySelector('.quiet-more');
  assert.equal(more().textContent, `Show ${QUIET_ROWS} more`);
  more().onclick();
  assert.equal(list.children.length, 2 * QUIET_ROWS + 1);
  assert.equal(document.activeElement, list.children[QUIET_ROWS]);
  assert.equal(document.activeElement.querySelector('strong').textContent, `Page ${QUIET_ROWS}`);
  assert.equal(state.textContent, `Showing ${2 * QUIET_ROWS} of 450 pages.`);
  assert.equal(more().textContent, 'Show 50 more');
  more().onclick();
  assert.equal(list.children.length, 450, 'the last page is on screen');
  assert.equal(list.querySelector('.quiet-more'), null);
  assert.equal(state.hidden, true);

  await startShelf({ api: async () => ({ nope: true }), root: section, origin: 'http://127.0.0.1:4310' });
  assert.equal(state.querySelector('.quiet-words').textContent, 'The shelf did not load: the room server sent an unreadable answer.');
});

function archiveFetch(t, answers) {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    asked.push({ url, method: opts?.method });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  return asked;
}

test('the chat archive always says what it holds: loading, failed with Retry, empty, or cut', async (t) => {
  const d = dom(t);
  const host = d.add('div', 'archived-chats');
  const answers = [];
  const asked = archiveFetch(t, answers);

  answers.push(new Response(LEAKY, { status: 500 }));
  const first = renderArchived(host);
  assert.equal(host.querySelector('.f3-toggle').textContent, 'Archived (loading)');
  assert.equal(host.querySelector('#archived-state').getAttribute('data-quiet'), 'loading');
  await first;
  const toggle = host.querySelector('.f3-toggle');
  assert.equal(toggle.textContent, 'Archived (did not load)');
  assert.doesNotMatch(host.textContent, LEAKS);

  // Opening shows what is there at once and starts no read.
  toggle.onclick();
  assert.equal(host.querySelector('#archived-list').hidden, false);
  assert.equal(asked.length, 1, 'opening starts no second read');
  const state = host.querySelector('#archived-state');
  assert.equal(state.getAttribute('role'), 'status');
  assert.equal(state.querySelector('.quiet-words').textContent, 'Archived chats did not load: the room server could not answer.');

  answers.push(new Response('{"chats": [', { status: 200 }));
  state.querySelector('.quiet-retry').onclick();
  await flush();
  const after = host.querySelector('#archived-state');
  assert.equal(after.querySelector('.quiet-words').textContent, 'Archived chats did not load: the room server sent an unreadable answer.');
  assert.equal(document.activeElement, after.querySelector('.quiet-retry'), 'a failed Retry keeps focus on Retry');

  // A refresh that fails again keeps focus on the same control, not the toggle.
  answers.push(new TypeError('Failed to fetch'));
  await renderArchived(host);
  assert.equal(document.activeElement, host.querySelector('.quiet-retry'));
  assert.equal(host.querySelector('.quiet-words').textContent, 'Archived chats did not load: the room server is not answering.');

  answers.push(Response.json([]));
  host.querySelector('.quiet-retry').onclick();
  await flush();
  const empty = host.querySelector('.hint');
  assert.equal(empty.textContent, ARCHIVE_EMPTY);
  assert.equal(empty.getAttribute('role'), 'status');
  assert.equal(document.activeElement, empty, 'focus lands on the answer');
  assert.equal(host.querySelector('.f3-toggle').textContent, 'Archived (0)');

  const many = Array.from({ length: QUIET_ROWS + 1 }, (_, i) => ({ id: `c${i}`, agent: 'claude', count: 1, project: { name: `Chat ${i}` } }));
  answers.push(Response.json(many));
  await renderArchived(host);
  assert.equal(host.querySelectorAll('.f3-archived').length, QUIET_ROWS);
  assert.equal(host.querySelector('#archived-state').textContent, `Showing ${QUIET_ROWS} of 201 archived chats.`);
  assert.equal(host.querySelector('.f3-toggle').textContent, 'Archived (201)');
  // The 201st chat is one press away, and focus lands on it.
  host.querySelector('.quiet-more').onclick();
  assert.equal(host.querySelectorAll('.f3-archived').length, 201);
  assert.equal(host.querySelector('.quiet-more'), null);
  assert.equal(document.activeElement.querySelector('strong').textContent, 'Chat 200');
  assert.equal(host.querySelector('#archived-state').hidden, true);
  assert.ok(asked.every((call) => call.url === '/api/chats?archived=1' && call.method === 'GET'));
  host.querySelector('.f3-toggle').onclick(); // leave the module's open flag closed
});

test('archive reads are one at a time: callers share the read in flight, and one more read follows', async (t) => {
  const d = dom(t);
  const host = d.add('div', 'archived-chats');
  const held = [];
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve, reject) => held.push({ resolve, reject })));
  const first = renderArchived(host);
  const second = renderArchived(host);
  const third = renderArchived(host);
  host.querySelector('.f3-toggle').onclick();
  assert.equal(held.length, 1, 'one read in flight');
  assert.equal(host.querySelector('#archived-list').hidden, false, 'opening shows the held state at once');
  held[0].reject(new TypeError('Failed to fetch'));
  await flush();
  assert.equal(held.length, 2, 'the refreshes asked for meanwhile become one more read');
  assert.doesNotMatch(host.textContent, /did not load/, 'the out-of-date failure is dropped unpainted');
  held[1].resolve(Response.json([{ id: 'fresh', agent: 'claude', count: 2, project: { name: 'Fresh chat' } }]));
  await Promise.all([first, second, third]);
  assert.equal(host.querySelector('a').textContent.startsWith('Fresh chat'), true);
  assert.doesNotMatch(host.textContent, /did not load/);
  assert.equal(held.length, 2);
  host.querySelector('.f3-toggle').onclick();
});

test('an archive answer with a row that cannot be drawn says so, with Retry, instead of hanging on Loading', async (t) => {
  const d = dom(t);
  const host = d.add('div', 'archived-chats');
  const answers = [Response.json([null]), Response.json([{ id: 'x' }]), Response.json([{ id: 'ok', agent: 'claude', count: 1, project: { name: 'Fine' } }])];
  archiveFetch(t, answers);
  for (const _ of [0, 1]) {
    await renderArchived(host);
    const state = host.querySelector('#archived-state');
    assert.equal(state.getAttribute('data-quiet'), 'failed');
    assert.equal(state.querySelector('.quiet-words').textContent, 'Archived chats did not load: the room server sent an unreadable answer.');
    assert.ok(state.querySelector('.quiet-retry'));
  }
  await renderArchived(host);
  assert.equal(host.querySelector('a').textContent.startsWith('Fine'), true);
});

function seatClick(d, id) {
  const seat = d.add('button');
  seat.setAttribute('data-door', 'artifact');
  seat.setAttribute('data-agent', id);
  seat.textContent = 'Seat';
  return { target: seat, preventDefault() {}, stopImmediatePropagation() {} };
}

test('the artifact room says it is reading the profile, what failed, and Retry repaints it', async (t) => {
  const d = dom(t);
  const answers = [];
  const room = bindArtifactRoom(document, { api: () => new Promise((resolve, reject) => answers.push({ resolve, reject })) });
  room.onClick(seatClick(d, 'scout'));
  const frame = document.getElementById('artifact-room');
  const state = frame.querySelector('#artifact-room-state');
  assert.equal(state.getAttribute('role'), 'status');
  assert.equal(state.getAttribute('data-quiet'), 'loading');
  assert.equal(state.querySelector('.quiet-words').textContent, 'Loading the profile…');
  assert.equal(state.nextElementSibling.className, 'artifact-room-profile', 'it holds the place of the lines it waits for');

  answers.shift().reject(new Error(LEAKY));
  await flush();
  assert.equal(state.getAttribute('data-quiet'), 'failed');
  assert.equal(state.querySelector('.quiet-words').textContent, 'The profile did not load: the room server could not answer.');
  assert.ok(frame.querySelector('.artifact-room-profile'), 'Open profile still works');

  state.querySelector('.quiet-retry').onclick();
  assert.equal(document.activeElement, state);
  answers.shift().resolve({ name: 'Scout', role: 'r'.repeat(5000), tell: 'Two real leads.' });
  await flush();
  const body = frame.querySelector('.artifact-room-body');
  assert.equal(frame.querySelector('#artifact-room-state'), null, 'the line goes once the answer is painted');
  assert.equal(body.querySelector('p').textContent.length, 600, 'a runaway line is cut');
  assert.equal(document.activeElement, body, 'focus lands on the new content');

  room.onClick(seatClick(d, 'quiet'));
  answers.shift().resolve({});
  await flush();
  const empty = frame.querySelector('#artifact-room-state');
  assert.equal(empty.textContent, PROFILE_EMPTY);
  assert.equal(empty.getAttribute('role'), 'status', 'the empty line is announced');
  assert.equal(empty.getAttribute('data-quiet'), 'empty');
});

test('a profile read from a closed visit never paints over the reopened one', async (t) => {
  const d = dom(t);
  const answers = [];
  const room = bindArtifactRoom(document, { api: () => new Promise((resolve, reject) => answers.push({ resolve, reject })) });
  room.onClick(seatClick(d, 'scout'));
  document.getElementById('artifact-room-close').onclick();
  room.onClick(seatClick(d, 'scout'));
  assert.equal(answers.length, 2);
  answers[1].resolve({ name: 'Scout', role: 'The options', tell: 'Two real leads.' });
  await flush();
  answers[0].reject(new Error('the room server is not answering'));
  await flush();
  const frame = document.getElementById('artifact-room');
  assert.equal(frame.querySelector('p').textContent, 'The options');
  assert.equal(frame.querySelector('#artifact-room-state'), null, 'no late failure line');

  // A late answer after the room is closed paints nothing either.
  room.onClick(seatClick(d, 'scout'));
  document.getElementById('artifact-room-close').onclick();
  answers[2].resolve({ name: 'Scout', role: 'Stale' });
  await flush();
  assert.equal(frame.querySelector('p'), null);
});

class Element {
  constructor() { this.hidden = false; this.disabled = false; this.textContent = ''; this.children = []; this.found = new Map(); }
  setAttribute() {}
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  after() {}
  focus() { globalThis.document.activeElement = this; }
  contains() { return false; }
  querySelector(selector) {
    if (!this.found.has(selector)) this.found.set(selector, new Element());
    return this.found.get(selector);
  }
}

// while-away.js runs on import; each import gets its own copy through a query string.
const REAL = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
async function loadPaper(t, tag, answer) {
  const main = new Element();
  main.focus = () => { globalThis.document.activeElement = main; };
  let paper;
  t.after(() => Object.assign(globalThis, REAL)); // the same real globals however many papers one test loads
  const posts = [];
  globalThis.document = {
    hidden: false,
    body: new Element(),
    activeElement: null,
    getElementById: (id) => (id === 'main' ? main : null),
    createElement: () => { const el = new Element(); paper ??= el; return el; },
    addEventListener() {},
  };
  globalThis.window = { addEventListener() {} };
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') { posts.push(url); return new Response(null, { status: 204 }); }
    return answer();
  };
  await import(`../src/ui/while-away.js?${tag}`);
  return { paper, posts, q: (s) => paper.querySelector(s) };
}

test('the while-away paper only ever shows a real report: empty, failed or odd answers paint nothing', async (t) => {
  for (const [tag, answer] of [
    ['null', () => Response.json(null)],
    ['500', () => new Response(LEAKY, { status: 500 })],
    ['offline', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['malformed', () => new Response('{"since": ', { status: 200 })],
    ['null-part', () => Response.json({ since: '2026-12-05T08:00:00.000Z', sections: [null] })],
    ['bad-lines', () => Response.json({ since: '2026-12-05T08:00:00.000Z', sections: [{ label: 'Done', lines: [{}] }] })],
    ['no-parts', () => Response.json({ since: '2026-12-05T08:00:00.000Z' })],
  ]) {
    const { paper, q } = await loadPaper(t, `quiet-${tag}`, answer);
    await flush();
    assert.equal(paper.hidden, true, `${tag}: nothing sits over the page or the composer`);
    assert.equal(q('.away-paper-sections').children.length, 0, tag);
    assert.equal(q('[role="status"]').textContent, '', `${tag}: no error text`);
  }
});

test('a runaway while-away paper is cut to a few parts and lines, and Show more reaches the rest', async (t) => {
  const report = {
    since: '2026-12-05T08:00:00.000Z',
    readAloud: 'While you were away.',
    sections: Array.from({ length: 40 }, (_, i) => ({ label: `Part ${i}`, lines: Array.from({ length: 30 }, (_, j) => `Line ${j} ${'z'.repeat(900)}`) })),
  };
  const { paper, q } = await loadPaper(t, 'huge', () => Response.json(report));
  await flush();
  assert.equal(paper.hidden, false);
  const parts = () => q('.away-paper-sections').children;
  assert.equal(parts().length, 6);
  const items = parts()[0].children[1].children;
  assert.equal(items.length, 9);
  assert.equal(items.at(-1).textContent, 'And 22 more.');
  assert.ok(items[0].textContent.length <= 300);
  const more = q('.away-paper-more');
  assert.equal(more.hidden, false);
  for (let press = 0; press < 6 && !more.hidden; press += 1) more.onclick();
  assert.equal(more.hidden, true, 'everything is reachable');
  assert.equal(parts().length, 40);
  assert.equal(parts()[39].children[1].children.length, 30);
  assert.equal(globalThis.document.activeElement, q('#away-paper-title'));
});

test('quiet copy is calm and the styles keep the rules', () => {
  const sources = ['src/ui/shelf.js', 'src/ui/chat-archive.js', 'src/ui/artifact-room.js', 'src/ui/while-away.js'].map(read);
  const copy = sources.join('\n').match(/'(?:Loading|Opening|Checking|Nothing|Could not|No profile|Showing)[^'\n]*'|`(?:The shelf|Archived chats|The profile|Could not|That did not)[^`\n]*`/g);
  assert.ok(copy.length >= 10, 'found the quiet copy');
  for (const line of copy.map((text) => text.replace(/\$\{[^}]*\}/g, ''))) {
    assert.doesNotMatch(line, /!/, `no exclamation marks: ${line}`);
    assert.doesNotMatch(line, /\byou (did|broke|failed)\b|\berror\b/i, `never blames: ${line}`);
  }
  // Quiet text is set with textContent; the only innerHTML is the paper's fixed template.
  for (const [i, source] of sources.entries()) assert.equal((source.match(/innerHTML/g) ?? []).length, i === 3 ? 1 : 0);
  assert.doesNotMatch(read('src/ui/while-away.js'), /innerHTML = `[^`]*\$\{/);

  const shelf = read('src/ui/shelf.css');
  const retry = shelf.match(/\.quiet-more\s*\{([^}]*)\}/)[1];
  assert.ok(Number(retry.match(/min-block-size:\s*(\d+)px/)[1]) >= 24);
  assert.match(retry, /color:\s*#f4f1ea/);
  assert.match(shelf.match(/\.quiet-state\s*\{([^}]*)\}/)[1], /color:\s*#c8c6d0/);
  // The skeleton breathes only when motion is welcome, and nothing shimmers.
  const motion = shelf.indexOf('@media (prefers-reduced-motion: no-preference)');
  assert.ok(motion > 0);
  for (const at of [...shelf.matchAll(/animation:/g)].map((m) => m.index)) assert.ok(at > motion);
  assert.doesNotMatch(shelf, /shimmer|linear-gradient/);
  for (const file of ['src/ui/shelf.css', 'src/ui/chat-archive.css', 'src/ui/artifact-room.css', 'src/ui/while-away.css']) {
    assert.doesNotMatch(read(file), /#6f6e78/i, file);
  }
  const archive = read('src/ui/chat-archive.css');
  assert.match(archive.match(/\.f3-btn\s*\{([^}]*)\}/)[1], /min-height:\s*24px/);
  assert.doesNotMatch(archive.match(/\.f3-toggle\s*\{([^}]*)\}/)[1], /var\(--faint\)/);
});

// Real browser: the audit script drives each view through held, empty, failed and out-of-order answers.
const chrome = { skip: process.env.CHROME ? false : 'set CHROME to a headless Chrome binary', timeout: 900_000 };
const audit = () => import('../scripts/quiet-states.mjs');

test('in Chrome, every view says its state, leaks nothing, holds still, and Retry keeps focus in the view', chrome, async () => {
  const { run } = await audit();
  const results = await run({ views: ['shelf', 'archive', 'artifacts', 'paper'], modes: ['slow', 'empty', '500', 'offline', 'malformed'], sizes: ['desktop', 'phone'], hours: [22] });
  for (const r of results) {
    const where = `${r.view} ${r.mode} ${r.size}`;
    assert.equal(r.error, undefined, where);
    assert.equal(r.leak, false, where);
    assert.equal(r.screen.sideways, false, `${where}: no sideways scroll`);
    if (r.contrast?.ratio) assert.ok(r.contrast.ratio >= 4.5, `${where}: contrast ${r.contrast.ratio}`);
    if (r.view === 'paper') {
      // The paper only shows a real report; every quiet answer leaves it hidden.
      if (r.mode !== 'slow') assert.equal(r.screen.present, false, `${where}: nothing painted`);
      continue;
    }
    // Loading to loaded, empty or failed: the view keeps its height.
    assert.ok(Math.abs(r.shift) <= 4, `${where}: shift ${r.shift}`);
    if (r.mode === 'slow') {
      assert.ok(r.screen.status.some((s) => /^(Loading|Opening)/.test(s)), `${where}: says it is loading`);
      if (r.view === 'archive') assert.equal(r.screen.text.includes('Loading archived chats'), true, `${where}: the open list is sampled while held`);
    } else {
      assert.ok(r.held.status.some((s) => /^(Loading|Opening)/.test(s)), `${where}: said it was loading first`);
    }
    if (r.mode !== 'slow' && r.mode !== 'empty') {
      assert.ok(r.screen.status.some((s) => /did not load/.test(s)), `${where}: says what failed`);
      assert.ok(r.screen.retry && r.screen.retry.h >= 24 && r.screen.retry.w >= 24, `${where}: Retry is at least 24px`);
      assert.equal(r.retried?.focusInView, true, `${where}: focus stays in the view after Retry`);
    }
  }
  const calm = await run({ views: ['shelf', 'archive'], modes: ['slow'], sizes: ['desktop'], hours: [22], reducedMotion: true });
  for (const r of calm) assert.equal(r.screen.shimmer, false, `${r.view}: reduced motion, the skeleton holds still`);
});

test('in Chrome, an older read that fails late never paints over a newer one', chrome, async () => {
  const { run } = await audit();
  for (const r of await run({ views: ['archive', 'artifacts'], modes: ['race'], sizes: ['desktop'], hours: [22] })) {
    assert.equal(r.error, undefined, r.view);
    assert.doesNotMatch(r.screen.text, /did not load/, `${r.view}: the stale failure is dropped`);
    assert.match(r.screen.text, r.view === 'archive' ? /Last week/ : /Builds, reviews/, `${r.view}: the newer answer stays`);
  }
});

test('in Chrome, all 201 archived chats in the real server are reachable', chrome, async () => {
  const { run } = await audit();
  const probe = `(async () => {
    const rows = () => document.querySelectorAll('#archived-chats .f3-archived').length;
    const before = rows();
    document.querySelector('#archived-chats .quiet-more')?.click();
    await new Promise((r) => setTimeout(r, 200));
    const a = document.activeElement;
    return { before, after: rows(), more: Boolean(document.querySelector('#archived-chats .quiet-more')), focus: a?.querySelector?.('strong')?.textContent ?? null };
  })()`;
  const [r] = await run({ views: ['archive'], modes: ['pass'], sizes: ['desktop'], hours: [22], archived: 201, probe });
  assert.equal(r.error, undefined);
  assert.match(r.screen.text, /Showing 200 of 201 archived chats/);
  assert.deepEqual(r.probe, { before: 200, after: 201, more: false, focus: 'Archived 200' });
});

// After each quiet answer, open a thread and hit-test Send and the text box where a finger would land.
const COMPOSER = `(async () => {
  try { document.getElementById('phone-sidebar')?.hidePopover?.(); } catch {}
  document.getElementById('artifact-room-close')?.click();
  location.hash = '#/threads/live';
  await new Promise((r) => setTimeout(r, 1500));
  const composer = document.getElementById('composer');
  composer.scrollIntoView({ block: 'end' });
  await new Promise((r) => setTimeout(r, 300));
  const hit = (el) => { const b = el.getBoundingClientRect(); const h = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return el === h || el.contains(h); };
  return { send: hit(document.getElementById('send')), input: hit(composer.querySelector('textarea')) };
})()`;

test('in Chrome, no quiet state covers Send or the text box on a thread, at 390x844 and 568x320', chrome, async () => {
  const { run } = await audit();
  const results = await run({ views: ['shelf', 'archive', 'artifacts', 'paper'], modes: ['empty', '500', 'malformed', 'null', 'badsections'], sizes: ['phone', 'landscape'], hours: [22], probe: COMPOSER });
  for (const r of results) {
    const where = `${r.view} ${r.mode} ${r.size}`;
    assert.equal(r.error, undefined, where);
    assert.deepEqual(r.probe, { send: true, input: true }, where);
  }
});

test('the audit launches Chrome loopback-only and without touching the macOS keychain', () => {
  const launch = read('scripts/quiet-states.mjs').match(/spawn\(chrome, \[([^\]]*)\]/)[1];
  for (const flag of ['--remote-debugging-address=127.0.0.1', '--use-mock-keychain', '--password-store=basic']) assert.ok(launch.includes(`'${flag}'`), flag);
});
