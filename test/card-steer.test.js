import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, HOST } from '../src/server.js';
import { STEER_MAX, STEER_NOT_APPROVAL } from '../src/steer/queue.js';
import { installDom } from './helpers.js';

const source = readFileSync(new URL('../src/ui/live-status.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/ui/live-status.css', import.meta.url), 'utf8');
const seat = (id, extra = {}) => ({ id, kind: 'agent', name: id, initials: id.slice(0, 2).toUpperCase(), color: '#6e8eae', ...extra });

// The poll loop keeps the timer it was built with; unref it so this file can exit.
async function loadUi(t) {
  const realTimeout = setTimeout;
  const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms) => realTimeout(fn, ms).unref());
  const ui = await import('../src/ui/live-status.js');
  timer.mock.restore();
  return ui;
}

test('static: the card uses the steer queue as it is, says the banner verbatim, and has no start or stop control', async (t) => {
  const { NOTE_ANNOUNCE_MS, NOTE_TIMEOUT_MS } = await loadUi(t);
  // No client copy of the queue's rules: the banner and the limit come only from GET /api/steer.
  assert.ok(!source.includes(STEER_NOT_APPROVAL), 'no hard-coded banner');
  assert.doesNotMatch(source, /\b280\b|NOTE_MAX|NOTE_BANNER/);
  assert.ok(NOTE_ANNOUNCE_MS >= 1_500);
  assert.ok(NOTE_TIMEOUT_MS > 0 && NOTE_TIMEOUT_MS <= 10_000);
  // The one write: POST /api/steer/<seat> { text }.
  assert.match(source, /steerWrite\(`\/api\/steer\/\$\{encodeURIComponent\(id\)\}`, \{ text: line \}\)/);
  assert.match(source, /method: 'POST',\s*headers: \{ 'content-type': 'application\/json' \}/);
  assert.match(source, /fetch\('\/api\/steer', \{ signal/);
  // Only these routes are written to, and text reaches the page only through textContent.
  const routes = [...source.matchAll(/['`](\/api\/[^'`?$]*)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(routes)].sort(), ['/api/agent-live-status', '/api/seat-status', '/api/steer', '/api/steer/'].sort());
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  // The card says what it can do (leave a note), nothing more.
  for (const word of ['Start', 'Stop', 'Pause', 'Resume', 'Wake', 'Approve', 'Run']) {
    assert.doesNotMatch(source, new RegExp(`button\\('${word}|element\\('button', '${word}`), word);
  }
  for (const part of ['agent-card-note-open', 'agent-card-note-send', 'agent-card-note-cancel']) {
    assert.match(css, new RegExp(`\\.${part},?[^{]*\\{[^}]*min-height: 28px;`), part);
  }
  // Withdraw and Retry stay on the Steer desk: the card's one write is Send.
  assert.doesNotMatch(source, /\/withdraw|\/retry|agent-card-note-act\b/);
  assert.doesNotMatch(css, /agent-card-note-act\b/);
  assert.match(css, /\.agent-card-note-text:focus-visible \{[^}]*outline: 2px solid/);
  assert.doesNotMatch(css.slice(css.indexOf('Steer note from the card')), /animation|transition|#6f6e78/);
});

test('steerWrite: sent only with the room\'s note back; an error is Not sent with its reason; no answer is unsure', async (t) => {
  const { steerWrite } = await loadUi(t);
  const seen = [];
  const reply = (make) => async (url, options) => { seen.push([url, options]); return make(); };
  const view = { banner: STEER_NOT_APPROVAL, max: STEER_MAX, seats: [] };
  const sent = await steerWrite('/api/steer/claude', { text: 'hi' }, reply(() => Response.json({ note: { id: 'steer-1', state: 'queued' }, ...view }, { status: 201 })));
  assert.deepEqual(sent, { outcome: 'sent', note: { id: 'steer-1', state: 'queued' } }, 'only the note: the reply\'s queue view is not used');
  const [url, options] = seen[0];
  assert.equal(url, '/api/steer/claude');
  assert.equal(options.method, 'POST');
  assert.deepEqual(options.headers, { 'content-type': 'application/json' });
  assert.equal(options.body, '{"text":"hi"}');
  assert.ok(options.signal instanceof AbortSignal);

  // Only the queue's own pre-save refusals are a definite Not sent.
  for (const [status, error] of [[400, 'A steer note needs a line.'], [400, 'A steer note is one line.'],
    [400, `A steer note is limited to ${STEER_MAX} characters.`], [404, 'No such seat.']]) {
    assert.deepEqual(await steerWrite('/x', {}, reply(() => Response.json({ error }, { status }))), { outcome: 'refused', reason: error });
  }
  // Anything else may have come after the note was saved, so it is unknown, never Not sent.
  for (const make of [
    () => new Response('<html>bad gateway', { status: 502 }),
    () => Response.json({ error: 'steer store is unreadable' }, { status: 500 }),
    () => Response.json({ error: 'Something new.' }, { status: 400 }),
    () => Response.json({ error: 'A steer note needs a line.' }, { status: 409 }),
    () => new Response('{"error": ', { status: 400 }),
  ]) assert.deepEqual(await steerWrite('/x', {}, reply(make)), { outcome: 'unsure' });
  assert.deepEqual(await steerWrite('/x', {}, async () => { throw new DOMException('timed out', 'TimeoutError'); }), { outcome: 'unsure' });
  assert.deepEqual(await steerWrite('/x', {}, async () => { throw new TypeError('fetch failed'); }), { outcome: 'unsure' });
  assert.deepEqual(await steerWrite('/x', {}, reply(() => new Response('not json', { status: 201 }))), { outcome: 'unsure' },
    'a 2xx without the note is not claimed as sent');
});

test('noteWords: each queue state in plain words, and a seat that is away only queues', async (t) => {
  const { noteWords } = await loadUi(t);
  assert.deepEqual(noteWords({ state: 'queued' }, 'Claude Hub'), { icon: '◷', words: 'Waiting for Claude Hub' });
  assert.deepEqual(noteWords({ state: 'queued' }, 'Claude Hub', true),
    { icon: '◷', words: 'In the queue until Claude Hub is back · not seen yet' });
  assert.deepEqual(noteWords({ state: 'picked-up', pickedUpAt: '2026-12-05T22:05:00Z', stepId: 'step-12' }, 'x'),
    { icon: '✓', words: 'Picked up 14:05 PT · step-12' });
  assert.deepEqual(noteWords({ state: 'picked-up', pickedUpAt: 'not a time' }, 'x'), { icon: '✓', words: 'Picked up' });
  assert.deepEqual(noteWords({ state: 'withdrawn' }, 'x'), { icon: '⊘', words: 'Withdrawn' });
  assert.deepEqual(noteWords({ state: 'failed', failureReason: 'The room could not save the pickup.' }, 'x'),
    { icon: '!', words: 'Not sent · The room could not save the pickup.' });
});

test('the card posts exactly the queue\'s body to the real room, which queues one note', async (t) => {
  const { steerWrite } = await loadUi(t);
  const dir = mkdtempSync(join(tmpdir(), 'card-steer-room-'));
  const server = createServer({ dataDir: dir, boardClient: { async getJson() { throw new Error('no Board here'); } } });
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });
  await once(server.listen(0, HOST), 'listening');
  const base = `http://${HOST}:${server.address().port}`;
  const local = (url, options) => fetch(base + url, options);
  const sent = await steerWrite('/api/steer/claude', { text: 'Use compact.' }, local);
  assert.equal(sent.outcome, 'sent');
  assert.deepEqual([sent.note.agent, sent.note.text, sent.note.state], ['claude', 'Use compact.', 'queued']);
  const refused = await steerWrite('/api/steer/claude', { text: 'x'.repeat(STEER_MAX + 1) }, local);
  assert.deepEqual(refused, { outcome: 'refused', reason: `A steer note is limited to ${STEER_MAX} characters.` }, 'the real room\'s refusal is recognized');
  const notes = (await (await fetch(`${base}/api/steer`)).json()).seats.find((row) => row.id === 'claude').notes;
  assert.deepEqual(notes.map((note) => [note.text, note.state]), [['Use compact.', 'queued']]);
  const read = await (await fetch(`${base}/api/steer`)).json();
  assert.deepEqual([read.banner, read.max], [STEER_NOT_APPROVAL, STEER_MAX], 'the rules the card shows come from this read');
});

// Fake DOM: the card's own handlers, with fetch answered by the test.
async function fakeCard(t, agent = seat('claude', { name: 'Claude Hub' }), state = 'working') {
  installDom(t);
  const posts = [];
  let answer = () => Response.json({ error: 'not set' }, { status: 500 });
  let read = () => Response.json(roomView([]));
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (options.method !== 'POST') return read(url);
    posts.push([url, JSON.parse(options.body)]);
    return answer(url, options);
  });
  const { drawCard } = await loadUi(t);
  const card = drawCard(agent, { state, line: '', active: '', error: '', board: null });
  const part = (cls) => card.querySelector(`.${cls}`);
  const submit = () => part('agent-card-composer').onsubmit({ preventDefault() {} });
  return { card, part, posts, submit, answer: (fn) => { answer = fn; }, read: (fn) => { read = fn; } };
}

const settle = () => delay(5);
// Rows are oldest-first (a new note is appended, so the rows already shown never move).
const lastIn = (card, cls) => card.querySelectorAll(`.${cls}`).at(-1) ?? null;
const queued = (text, id = 'steer-1') => ({ id, agent: 'claude', text, state: 'queued', queuedAt: '2026-12-05T17:00:00Z' });
const roomView = (notes) => ({ banner: STEER_NOT_APPROVAL, max: STEER_MAX, seats: [{ id: 'claude', name: 'Claude Hub', notes }] });

// Runs first among the fake-DOM tests: the module has no queue view yet.
test('fake DOM: nothing can be typed or sent until the queue gives its own banner and limit', async (t) => {
  const { part, posts, submit, read } = await fakeCard(t);
  const open = part('agent-card-note-open');
  assert.equal(open.getAttribute('aria-disabled'), 'true');
  assert.equal(part('agent-card-note-text').disabled, true);
  assert.equal(part('agent-card-note-banner').textContent, '');
  assert.equal(part('agent-card-note-count').textContent, '');
  assert.equal(part('agent-card-notes-empty').textContent, 'Reading notes…');
  part('agent-card-note-text').value = 'Too early.';
  submit();
  await settle();
  assert.equal(posts.length, 0, 'no POST without the queue\'s rules');
  read(() => Response.json({ error: 'steer store is unreadable' }, { status: 500 }));
  await open.onclick();
  assert.equal(part('agent-card-composer').hidden, true, 'still closed: the queue did not answer');
  assert.equal(part('agent-card-notes-empty').textContent, 'The steer queue did not answer. Notes can be left once it does.');
  read(() => Response.json({ ...roomView([]), banner: 'Custom banner from the queue.', max: 120 }));
  part('agent-card-note-text').value = '';
  await open.onclick();
  assert.equal(part('agent-card-composer').hidden, false);
  assert.equal(open.getAttribute('aria-disabled'), null);
  assert.equal(part('agent-card-note-text').disabled, false);
  assert.equal(part('agent-card-note-banner').textContent, 'Custom banner from the queue.');
  assert.equal(part('agent-card-note-text').maxLength, 120);
  assert.equal(part('agent-card-note-count').textContent, '0 / 120');
  assert.equal(part('agent-card-notes-empty').textContent, 'No notes for Claude Hub yet.');
});

test('fake DOM: a read that started before a write answered never replaces that write\'s view', async (t) => {
  const { card, part, posts, submit, answer, read } = await fakeCard(t);
  await part('agent-card-note-open').onclick();
  let releaseRead;
  read(() => new Promise((resolve) => { releaseRead = () => resolve(Response.json(roomView([]))); }));
  let releasePost;
  answer(() => new Promise((resolve) => { releasePost = () => resolve(Response.json({ note: queued('Keep me.', 'steer-9'), ...roomView([queued('Keep me.', 'steer-9')]) }, { status: 201 })); }));
  part('agent-card-note-text').value = 'Keep me.';
  submit();
  await settle();
  // The card's own poll read starts while the send is pending, and answers after it, with the old view.
  const { readSteer } = await loadUi(t);
  const older = readSteer();
  releasePost();
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(lastIn(card, 'agent-card-note')?.dataset.id, 'steer-9');
  releaseRead();
  await older;
  assert.equal(lastIn(card, 'agent-card-note')?.dataset.id, 'steer-9', 'the older read is ignored');
  // A read that starts after the write answered is newer, so it is shown.
  read(() => Response.json(roomView([{ ...queued('Keep me.', 'steer-9'), state: 'picked-up', pickedUpAt: '2026-12-05T22:05:00Z' }])));
  await readSteer();
  assert.equal(lastIn(card, 'agent-card-note')?.getAttribute('data-state'), 'picked-up');
});

test('fake DOM: open, one POST for a double submit, the note on the card, and the composer closed', async (t) => {
  const { card, part, posts, submit, answer } = await fakeCard(t);
  const open = part('agent-card-note-open');
  assert.equal(open.textContent, '✎Leave a note');
  assert.equal(open.getAttribute('aria-expanded'), 'false');
  assert.equal(part('agent-card-composer').hidden, true);
  assert.equal(part('agent-card-note-label').getAttribute('for'), part('agent-card-note-text').id);
  await open.onclick();
  assert.equal(part('agent-card-composer').hidden, false);
  assert.equal(open.getAttribute('aria-expanded'), 'true');

  let release;
  answer(() => new Promise((resolve) => { release = () => resolve(Response.json({ note: queued('Use compact.'), ...roomView([queued('Use compact.')]) }, { status: 201 })); }));
  part('agent-card-note-text').value = 'Use\ncompact.';
  submit();
  submit();
  await settle();
  assert.equal(part('agent-card-note-send').textContent, 'Sending…');
  assert.equal(part('agent-card-note-send').getAttribute('aria-disabled'), 'true');
  assert.equal(part('agent-card-note-text').readOnly, true);
  release();
  await settle();
  assert.deepEqual(posts, [['/api/steer/claude', { text: 'Use compact.' }]], 'one POST, one line, only on Send');
  assert.equal(part('agent-card-composer').hidden, true);
  assert.equal(part('agent-card-note-text').value, '');
  const row = lastIn(card, 'agent-card-note');
  assert.equal(row.getAttribute('data-state'), 'queued');
  assert.equal(lastIn(card, 'agent-card-note-status').textContent, '◷ Waiting for Claude Hub');
  assert.equal(lastIn(card, 'agent-card-note-said').textContent, 'Use compact.');
});

test('fake DOM: a recognized refusal says Not sent with the reason and keeps the draft editable for Send', async (t) => {
  const { card, part, posts, submit, answer } = await fakeCard(t);
  await part('agent-card-note-open').onclick();
  part('agent-card-note-text').value = 'Check the phone first.';
  answer(() => Response.json({ error: 'No such seat.' }, { status: 404 }));
  submit();
  await settle();
  assert.equal(part('agent-card-note-result').textContent, 'Not sent · No such seat.');
  assert.equal(part('agent-card-note-result').getAttribute('data-kind'), 'refused');
  assert.equal(part('agent-card-note-text').value, 'Check the phone first.');
  assert.equal(part('agent-card-note-text').readOnly, false, 'editable');
  assert.deepEqual([part('agent-card-note-send').textContent, part('agent-card-note-send').getAttribute('aria-disabled')], ['Send', null]);
  assert.equal(part('agent-card-note-cancel').textContent, 'Cancel');
  part('agent-card-note-text').value = 'Check the phone first, then 1280.';
  answer(() => Response.json({ note: queued('Check the phone first, then 1280.', 'steer-r1') }, { status: 201 }));
  submit();
  await settle();
  assert.deepEqual(posts.map(([, body]) => body.text), ['Check the phone first.', 'Check the phone first, then 1280.']);
  assert.equal(part('agent-card-note-result').hidden, true);
  assert.equal(lastIn(card, 'agent-card-note-status').textContent, '◷ Waiting for Claude Hub');
});

test('fake DOM: an unknown outcome locks the draft; a queue read with the same words never confirms it', async (t) => {
  const { card, part, posts, submit, answer, read } = await fakeCard(t);
  await part('agent-card-note-open').onclick();
  submit();
  await settle();
  assert.equal(posts.length, 0);
  assert.equal(part('agent-card-note-result').textContent, 'Write the note first.');
  part('agent-card-note-text').value = 'Hold the merge.';
  answer(() => { throw new DOMException('signal timed out', 'TimeoutError'); });
  submit();
  await settle();
  const locked = () => [part('agent-card-note-result').textContent, part('agent-card-note-result').getAttribute('data-kind'),
    part('agent-card-note-text').value, part('agent-card-note-text').readOnly, part('agent-card-note-send').getAttribute('aria-disabled'),
    part('agent-card-note-cancel').textContent];
  const want = ['Not sure it arrived: check the Steer desk before sending again. Sending again can create a duplicate note.', 'unsure', 'Hold the merge.', true, 'true', 'Discard draft'];
  assert.deepEqual(locked(), want);
  assert.equal(part('agent-card-note-desk').textContent, 'Steer desk');
  // Send, Ctrl+Enter and a refusal-shaped answer cannot reach the room: no second copy, no downgrade.
  answer(() => Response.json({ error: 'No such seat.' }, { status: 404 }));
  submit();
  part('agent-card-composer').onkeydown({ key: 'Enter', ctrlKey: true, target: part('agent-card-note-text'), preventDefault() {} });
  await settle();
  assert.equal(posts.length, 1);
  assert.deepEqual(locked(), want);
  // A read shows a note with the same words (it could be another client's): the row shows, the draft stays locked.
  read(() => Response.json(roomView([queued('Hold the merge.', 'steer-u1')])));
  const { readSteer } = await loadUi(t);
  await readSteer();
  assert.equal(lastIn(card, 'agent-card-note').dataset.id, 'steer-u1');
  assert.deepEqual(locked(), want, 'only Discard draft unlocks it');
  part('agent-card-note-cancel').onclick();
  assert.equal(part('agent-card-note-send').getAttribute('aria-disabled'), null);
});

test('fake DOM: Discard draft clears an unknown outcome; a 5xx is unknown, not Not sent', async (t) => {
  const { part, posts, submit, answer } = await fakeCard(t);
  await part('agent-card-note-open').onclick();
  part('agent-card-note-text').value = 'Maybe saved.';
  answer(() => Response.json({ error: 'steer store is unreadable' }, { status: 500 }));
  submit();
  await settle();
  assert.equal(part('agent-card-note-result').getAttribute('data-kind'), 'unsure');
  part('agent-card-note-cancel').onclick();
  assert.deepEqual([part('agent-card-note-text').value, part('agent-card-note-text').readOnly, part('agent-card-note-result').hidden,
    part('agent-card-note-send').getAttribute('aria-disabled'), part('agent-card-note-cancel').textContent], ['', false, true, null, 'Cancel']);
  assert.equal(part('agent-card-composer').hidden, false, 'discarding keeps the composer open for a new note');
  assert.equal(posts.length, 1);
});

test('fake DOM: an away seat says the note waits in the queue; note rows are read-only text', async (t) => {
  const { card, part, submit, answer } = await fakeCard(t, seat('claude', { name: 'Claude Hub' }), 'unreachable');
  await part('agent-card-note-open').onclick();
  assert.match(part('agent-card-note-hint').textContent, /cannot reach Claude Hub right now\. The note waits in the queue until Claude Hub is back; nothing shows it was seen\. To withdraw or resend a note, use the Steer desk\./);
  const xss = '<img src=x onerror="globalThis.pwned=1">';
  part('agent-card-note-text').value = xss;
  answer(() => Response.json({ note: queued(xss, 'steer-x1'), ...roomView([queued(xss, 'steer-x1')]) }, { status: 201 }));
  submit();
  await settle();
  assert.equal(lastIn(card, 'agent-card-note-status').textContent, '◷ In the queue until Claude Hub is back · not seen yet');
  assert.equal(lastIn(card, 'agent-card-note-said').textContent, xss, 'shown as text');
  assert.equal(card.querySelectorAll('img').length, 0);
  assert.equal(card.querySelector('.agent-card-notes').querySelectorAll('button').length, 0, 'no Withdraw or Retry on the card');
});

test('fake DOM: guests get no note button (the queue only takes seats)', async (t) => {
  const { part } = await fakeCard(t, seat('visitor', { kind: 'guest', name: 'Visitor' }), 'unknown');
  assert.equal(part('agent-card-steer').hidden, true);
});

// --- Chrome (skipped without CHROME): the real page, real focus and keys, fake answers through DevTools. ---
const chrome = process.env.CHROME;
const skip = chrome ? false : 'set CHROME to run the card steer check';

async function rigFor(t, notes) {
  const steer = await import('../scripts/card-steer.mjs');
  const rig = await steer.startRig({ notes });
  t.after(() => rig.stop());
  return { ...steer, rig, js: (expr) => rig.tab.eval(expr) };
}

async function until(read, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await read()) return;
    await delay(50);
  }
  assert.fail('timed out');
}

test('Chrome: focus moves in and back, Escape and Cancel close, Ctrl+Enter sends once, at both sizes', { skip, timeout: 120_000 }, async (t) => {
  const { rig, js, SIZES, openRoom, card, type, key } = await rigFor(t);
  for (const size of SIZES) {
    await openRoom(rig, size);
    const before = rig.posts.length;
    const box = await js(`(() => { const b = ${card('.agent-card-note-open')}.getBoundingClientRect(); return [b.width >= 24, b.height >= 24]; })()`);
    assert.deepEqual(box, [true, true]);
    await js(`${card('.agent-card-note-open')}.click()`);
    assert.equal(await js(`document.activeElement === ${card('.agent-card-note-text')}`), true, 'focus moves into the textarea');
    await key(rig, 'Escape');
    assert.equal(await js(`${card('.agent-card-composer')}.hidden && document.activeElement === ${card('.agent-card-note-open')}`), true);
    await js(`${card('.agent-card-note-open')}.click()`);
    await js(`${card('.agent-card-note-cancel')}.click()`);
    assert.equal(await js(`${card('.agent-card-composer')}.hidden && document.activeElement === ${card('.agent-card-note-open')}`), true);
    await js(`${card('.agent-card-note-open')}.click()`);
    await type(rig, 'Use the compact layout.');
    assert.equal(await js(`${card('.agent-card-note-count')}.textContent`), '23 / 280');
    const layout = await js(`(() => { const b = ${card('.agent-card-composer')}.getBoundingClientRect(); return [document.documentElement.scrollWidth <= innerWidth, b.left >= 0 && b.right <= innerWidth]; })()`);
    assert.deepEqual(layout, [true, true], `${size}: no sideways scroll, composer inside`);
    rig.post = 'ok';
    await key(rig, 'Enter', 2); // Ctrl
    await until(() => js(`${card('.agent-card-composer')}.hidden`));
    assert.equal(rig.posts.length, before + 1);
    assert.deepEqual(JSON.parse(rig.posts.at(-1).body), { text: 'Use the compact layout.' });
    assert.match(rig.posts.at(-1).url, /\/api\/steer\/claude$/);
    assert.equal(await js(`document.activeElement === ${card('.agent-card-note-open')}`), true, 'focus back on the button after Send');
    assert.equal(await js(`${card('.agent-card-note:last-child .agent-card-note-status')}.textContent`), '◷ Waiting for Claude Hub');
  }
});

test('Chrome: a refusal keeps the draft for Send; a hung request locks it; double clicks send once; text only', { skip, timeout: 120_000 }, async (t) => {
  const xss = '<img src=x onerror="window.pwned=1">';
  const at = new Date().toISOString();
  const { rig, js, openRoom, card, type } = await rigFor(t, [{ id: 'steer-1', agent: 'claude', text: xss, state: 'queued', queuedAt: at }]);
  await openRoom(rig, [1280, 900]);
  await until(() => js(`${card('.agent-card-note:last-child .agent-card-note-said')}?.textContent === ${JSON.stringify(xss)}`));
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Check the phone first.');
  const send = `${card('.agent-card-note-send')}.click()`;
  rig.post = 'reject';
  await js(`${send}; ${send}`);
  await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'refused'`));
  assert.equal(rig.posts.length, 1, 'one POST for two clicks');
  assert.deepEqual(await js(`[${card('.agent-card-note-result')}.textContent, ${card('.agent-card-note-text')}.value, ${card('.agent-card-note-text')}.readOnly, ${card('.agent-card-note-send')}.getAttribute('aria-disabled')]`),
    ['Not sent · A steer note is limited to 280 characters.', 'Check the phone first.', false, null]);
  rig.post = 'hang';
  await js(`${send}; ${send}; ${send}`);
  await until(() => js(`${card('.agent-card-note-send')}.textContent === 'Sending…'`));
  assert.equal(await js(`${card('.agent-card-note-send')}.getAttribute('aria-disabled')`), 'true');
  await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`), 20_000);
  for (const id of rig.held.splice(0)) await rig.tab.send('Fetch.failRequest', { requestId: id, errorReason: 'Aborted' }).catch(() => {});
  assert.equal(rig.posts.length, 2, 'a hung request is not sent again on its own');
  assert.equal(await js(`${card('.agent-card-note-result')}.textContent`), 'Not sure it arrived: check the Steer desk before sending again. Sending again can create a duplicate note.');
  assert.equal(await js(`${card('.agent-card-note-text')}.value`), 'Check the phone first.');
  rig.post = 'ok';
  await js(`${send}; ${send}`);
  await delay(200);
  assert.equal(rig.posts.length, 2, 'Send stays off for a draft whose outcome is unknown');
  // Discard draft, then a new note goes out.
  await js(`${card('.agent-card-note-cancel')}.click()`);
  assert.equal(await js(`document.activeElement === ${card('.agent-card-note-text')}`), true);
  await rig.tab.send('Input.insertText', { text: 'A fresh note.' });
  await js(send);
  await until(() => js(`${card('.agent-card-composer')}.hidden`));
  assert.equal(await js(`${card('.agent-card-note:last-child .agent-card-note-status')}.textContent`), '◷ Waiting for Claude Hub');
  assert.equal(await js(`${card('.agent-card-note[data-id="steer-1"] .agent-card-note-said')}.textContent`), xss);
  assert.equal(await js(`${card('.agent-card-notes')}.querySelectorAll('button').length`), 0);
  assert.deepEqual(await js(`[${card()}.querySelectorAll('img').length, window.pwned === undefined]`), [0, true]);
});

test('Chrome: an Unreachable seat keeps the button and says the note waits; painted contrast >= 4.5 at four hours', { skip, timeout: 180_000 }, async (t) => {
  const { rig, js, SIZES, openRoom, card, measure, reach } = await rigFor(t);
  rig.board = 'down';
  for (const size of SIZES) {
    for (const hour of [9, 14, 17.5, 22]) {
      await openRoom(rig, size, hour);
      await reach(rig, 'unreachable-seat');
      assert.match(await js(`${card('.agent-card-note-hint')}.textContent`), /waits in the queue until Claude Hub is back; nothing shows it was seen/);
      assert.match(await js(`${card('.agent-card-note:last-child .agent-card-note-status')}.textContent`), /In the queue until Claude Hub is back · not seen yet/);
      const seen = await measure(rig);
      assert.equal(seen.sideways, false);
      assert.equal(seen.composerInside, true);
      for (const [part, ratio] of Object.entries(seen.contrast)) assert.ok(ratio >= 4.5, `${size} ${hour}h ${part} ${ratio}`);
      assert.ok(Object.keys(seen.contrast).length >= 8, Object.keys(seen.contrast).join());
    }
  }
});

test('fake DOM: outcomes are spoken in a role=status region, at most once per 1.5 s', async (t) => {
  await delay(3_100); // an earlier test's last line may still be waiting out its own window
  const { card, part, submit, answer } = await fakeCard(t);
  const section = document.createElement('section');
  section.append(card);
  await part('agent-card-note-open').onclick();
  part('agent-card-note-text').value = 'One.';
  answer(() => Response.json({ error: 'A steer note is one line.' }, { status: 400 }));
  submit();
  await delay(50);
  const region = section.querySelector('.agent-card-note-announce');
  assert.equal(region.getAttribute('role'), 'status');
  assert.equal(region.textContent, 'Note for Claude Hub: Not sent · A steer note is one line.');
  answer(() => Response.json({ error: 'No such seat.' }, { status: 404 }));
  submit();
  await delay(50);
  submit();
  await delay(50);
  assert.equal(region.textContent, 'Note for Claude Hub: Not sent · A steer note is one line.', 'quiet inside the window');
  await delay(1_500);
  assert.equal(region.textContent, 'Note for Claude Hub: Not sent · No such seat. Note for Claude Hub: Not sent · No such seat.', 'then one update with both');
});

// --- Round 2 (review of 81d0ce4): one Chrome case per finding. ---
const viewFrom = async (rig) => (await fetch(`${rig.base}/api/steer`)).json();
const gpt = (part = '') => `document.querySelector('#live-status-awareness > li[data-agent="gpt"] ${part}')`;

test('Chrome: a queue GET that started while a send was pending cannot erase the confirmed note (P1)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type, release } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Keep this note.');
  rig.post = 'hang';
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(async () => rig.held.length === 1);
  const before = await viewFrom(rig); // the queue as it was before the write
  rig.read = 'hold';
  await js(`import('/ui/live-status.js').then((ui) => { ui.readSteer(); })`); // the card's own poll read
  await until(async () => rig.reads.length === 1);
  await release(rig, rig.held.shift()); // the room queues the note and answers
  await until(() => js(`${card('.agent-card-note[data-state="queued"]')}?.textContent.includes('Keep this note.')`));
  await release(rig, rig.reads.shift(), 200, before); // the older read lands last, without the note
  await delay(300);
  assert.equal(await js(`${card('.agent-card-note[data-state="queued"]')}?.textContent.includes('Keep this note.')`), true, 'still shown');
  const after = await viewFrom(rig);
  assert.equal(after.seats.find((row) => row.id === 'claude').notes.at(-1).text, 'Keep this note.', 'and the room has it');
});

test('Chrome: a send that completes never pulls focus from another card\'s composer (P2)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type, release } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'From Claude Hub.');
  rig.post = 'hang';
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(async () => rig.held.length === 1);
  await js(`${gpt('.agent-card-note-open')}.click()`);
  await js(`${gpt('.agent-card-note-text')}.focus()`);
  await rig.tab.send('Input.insertText', { text: 'For ChatGPT Dot' });
  await release(rig, rig.held.shift());
  await until(() => js(`${card('.agent-card-composer')}.hidden`));
  assert.equal(await js(`document.activeElement === ${gpt('.agent-card-note-text')}`), true, 'focus stays where Warren is typing');
  assert.equal(await js(`${gpt('.agent-card-note-text')}.value`), 'For ChatGPT Dot');
  assert.equal(await js(`${card('.agent-card-note-text')}.value`), '');
  // Cancel and Escape still return focus to the button: there it was inside the closing composer.
  await js(`${gpt('.agent-card-note-cancel')}.focus(); ${gpt('.agent-card-note-cancel')}.click()`);
  assert.equal(await js(`document.activeElement === ${gpt('.agent-card-note-open')}`), true);
});

test('Chrome: the first queue read moves nothing on the card at 390 and 1280 (P2)', { skip, timeout: 60_000 }, async (t) => {
  const at = new Date().toISOString();
  const { rig, js, openRoom, card, release } = await rigFor(t, [
    { id: 'steer-1', agent: 'claude', text: 'A note saved before the page opened.', state: 'queued', queuedAt: at },
  ]);
  const geometry = `(() => { const c = ${card()}; const b = c.querySelector('.live-status-body').getBoundingClientRect(); return [Math.round(c.getBoundingClientRect().height), Math.round(b.top - c.getBoundingClientRect().top)]; })()`;
  for (const size of [[390, 844], [1280, 900]]) {
    rig.read = 'hold';
    rig.reads.length = 0;
    await openRoom(rig, size);
    await until(async () => rig.reads.length >= 1);
    assert.equal(await js(`${card('.agent-card-notes-empty')}.textContent`), 'Reading notes…');
    const first = await js(geometry);
    rig.read = 'ok';
    for (const id of rig.reads.splice(0)) await release(rig, id);
    await until(() => js(`${card('.agent-card-note[data-id="steer-1"]')} !== null`));
    assert.deepEqual(await js(geometry), first, `${size}: same card height and Board block place`);
    assert.equal(await js(`${card('.agent-card-composer')}.hidden`), true);
  }
});

test('Chrome: no note can be typed until the queue answers, and its banner and limit are the ones shown (P2)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, release } = await rigFor(t);
  rig.read = 'hold';
  await openRoom(rig, [1280, 900]);
  await until(async () => rig.reads.length >= 1);
  const gated = `[${card('.agent-card-note-open')}.getAttribute('aria-disabled'), ${card('.agent-card-note-text')}.disabled, ${card('.agent-card-note-banner')}.textContent, ${card('.agent-card-note-count')}.textContent]`;
  assert.deepEqual(await js(gated), ['true', true, '', '']);
  for (const id of rig.reads.splice(0)) await release(rig, id, 500, { error: 'steer store is unreadable' });
  await until(() => js(`${card('.agent-card-notes-empty')}.textContent === 'The steer queue did not answer. Notes can be left once it does.'`));
  assert.deepEqual(await js(gated), ['true', true, '', '']);
  await js(`${card('.agent-card-note-open')}.click()`); // asks the queue again
  await until(async () => rig.reads.length >= 1);
  assert.equal(await js(`${card('.agent-card-composer')}.hidden`), true);
  const custom = { ...(await viewFrom(rig)), banner: 'Custom banner from the queue.', max: 120 };
  for (const id of rig.reads.splice(0)) await release(rig, id, 200, custom);
  await until(() => js(`!${card('.agent-card-composer')}.hidden`));
  assert.deepEqual(await js(`[${card('.agent-card-note-banner')}.textContent, ${card('.agent-card-note-text')}.maxLength, ${card('.agent-card-note-count')}.textContent, document.activeElement === ${card('.agent-card-note-text')}]`),
    ['Custom banner from the queue.', 120, '0 / 120', true]);
  assert.equal(rig.posts.length, 0);
});

// --- Round 3 (review of 6ab70b0): the card's one write is Send; one record per note; a read is
// applied only if no Send overlapped it. One Chrome case per finding. ---
const notesOf = async (rig, seat) => (await viewFrom(rig)).seats.find((row) => row.id === seat).notes;

test('Chrome: two Send answers delivered in reverse order keep both confirmed notes (P1)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, releaseLate } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  rig.post = 'late'; // the room takes each POST; its answer waits
  for (const [who, text] of [[card, 'First, to Claude Hub.'], [gpt, 'Second, to ChatGPT Dot.']]) {
    await js(`${who('.agent-card-note-open')}.click()`);
    await js(`${who('.agent-card-note-text')}.focus()`);
    await rig.tab.send('Input.insertText', { text });
    await js(`${who('.agent-card-note-send')}.click()`);
  }
  await until(async () => rig.late.length === 2);
  const [first, second] = rig.late.splice(0);
  await releaseLate(rig, second); // the newer answer lands first
  await until(() => js(`${gpt('.agent-card-note:last-child .agent-card-note-said')}?.textContent === 'Second, to ChatGPT Dot.'`));
  await releaseLate(rig, first); // the older answer, with the older queue in its body, lands last
  await until(() => js(`${card('.agent-card-note:last-child .agent-card-note-said')}?.textContent === 'First, to Claude Hub.'`));
  await delay(200);
  assert.equal(await js(`${gpt('.agent-card-note:last-child .agent-card-note-said')}?.textContent`), 'Second, to ChatGPT Dot.', 'not rolled back');
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`); // a guarded read reconciles
  assert.deepEqual(await js(`[${card('.agent-card-note:last-child .agent-card-note-said')}?.textContent, ${gpt('.agent-card-note:last-child .agent-card-note-said')}?.textContent]`),
    ['First, to Claude Hub.', 'Second, to ChatGPT Dot.']);
  assert.equal((await notesOf(rig, 'gpt')).at(-1).text, 'Second, to ChatGPT Dot.');
});

test('Chrome: a Send answer that lands after a newer state never rolls the note back (P1)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type, releaseLate } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Pick me up.');
  rig.post = 'late';
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(async () => rig.late.length === 1);
  // The seat picks the note up while the answer to the Send is still on its way.
  const file = join(rig.dir, 'steer.json');
  const store = JSON.parse(readFileSync(file, 'utf8'));
  const mine = store.notes.find((note) => note.text === 'Pick me up.');
  Object.assign(mine, { state: 'picked-up', pickedUpAt: new Date().toISOString(), stepId: 'step-7' });
  writeFileSync(file, JSON.stringify(store));
  // A read that runs while the Send is pending is dropped, not half-applied.
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`);
  assert.equal(await js(`${card(`.agent-card-note[data-id="${mine.id}"]`)}`), null);
  await releaseLate(rig, rig.late.shift());
  await until(() => js(`${card(`.agent-card-note[data-id="${mine.id}"]`)}?.dataset.state === 'queued'`));
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`);
  assert.equal(await js(`${card(`.agent-card-note[data-id="${mine.id}"]`)}?.dataset.state`), 'picked-up');
  assert.match(await js(`${card(`.agent-card-note[data-id="${mine.id}"] .agent-card-note-status`)}.textContent`), /Picked up .* · step-7/);
});

test('Chrome: an uncertain Send keeps its warning, draft and locked Send while other notes and cards change (P1)', { skip, timeout: 60_000 }, async (t) => {
  const at = new Date().toISOString();
  const { rig, js, openRoom, card, type } = await rigFor(t, [{ id: 'steer-1', agent: 'claude', text: 'An older note.', state: 'queued', queuedAt: at }]);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Maybe it landed.');
  rig.post = 'hang';
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`), 20_000);
  for (const id of rig.held.splice(0)) await rig.tab.send('Fetch.failRequest', { requestId: id, errorReason: 'Aborted' }).catch(() => {});
  const composer = `[${card('.agent-card-note-result')}.textContent, ${card('.agent-card-note-send')}.getAttribute('aria-disabled'), ${card('.agent-card-note-text')}.value, ${card('.agent-card-note-cancel')}.textContent]`;
  const warned = ['Not sure it arrived: check the Steer desk before sending again. Sending again can create a duplicate note.', 'true', 'Maybe it landed.', 'Discard draft'];
  assert.deepEqual(await js(composer), warned);
  // Another card sends, and the queue changes under this card (the older note is picked up).
  rig.post = 'ok';
  await js(`${gpt('.agent-card-note-open')}.click()`);
  await js(`${gpt('.agent-card-note-text')}.focus()`);
  await rig.tab.send('Input.insertText', { text: 'Elsewhere.' });
  await js(`${gpt('.agent-card-note-send')}.click()`);
  await until(() => js(`${gpt('.agent-card-composer')}.hidden`));
  const file = join(rig.dir, 'steer.json');
  const store = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(store.notes.find((note) => note.id === 'steer-1'), { state: 'picked-up', pickedUpAt: new Date().toISOString() });
  writeFileSync(file, JSON.stringify(store));
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`);
  await until(() => js(`${card('.agent-card-note[data-id="steer-1"]')}?.dataset.state === 'picked-up'`));
  assert.deepEqual(await js(composer), warned, 'only this card\'s own Send changes its warning');
  assert.equal(await js(`${card('.agent-card-notes')}.querySelectorAll('button').length`), 0, 'no row actions, so no row focus to lose');
});

// Round 4: a real click, then the room answers 850 ms later. Layout shifts in the Awareness panel
// that no recent input explains must sum to zero, and the card keeps its height.
async function lateAnswerShift(t, finish) {
  const { rig, js, openRoom, card, type, release, releaseLate } = await rigFor(t);
  await openRoom(rig, [390, 844]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Answered late.');
  await js(`window.__shift = 0; new PerformanceObserver((list) => { for (const entry of list.getEntries()) {
    if (!entry.hadRecentInput && entry.sources.some((source) => source.node && document.getElementById('live-status-awareness').closest('section').contains(source.node))) { window.__shift += entry.value; (window.__src ??= []).push(...entry.sources.map((x) => [x.node?.className || x.node?.nodeName, x.previousRect.y, x.currentRect.y, x.previousRect.height, x.currentRect.height])); }
  } }).observe({ type: 'layout-shift' })`);
  const box = await js(`(() => { const b = ${card('.agent-card-note-send')}.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
  rig.post = finish === 'sent' ? 'late' : 'hang';
  for (const type of ['mousePressed', 'mouseReleased']) {
    await rig.tab.send('Input.dispatchMouseEvent', { type, x: box[0], y: box[1], button: 'left', clickCount: 1 });
  }
  await until(async () => rig.late.length + rig.held.length === 1);
  const height = `Math.round(${card()}.getBoundingClientRect().height)`;
  const before = await js(height);
  await delay(850);
  if (finish === 'sent') await releaseLate(rig, rig.late.shift());
  else await release(rig, rig.held.shift(), 409, { error: 'Conflict.' });
  await until(() => js(finish === 'sent' ? `${card('.agent-card-composer')}.hidden` : `${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
  await delay(300);
  assert.equal(await js(height), before, `${finish}: the card keeps its height`);
  assert.equal(await js('window.__shift'), 0, `${finish}: no layout shift without input ${JSON.stringify(await js('window.__src'))}`);
  return { rig, js, card };
}

test('Chrome: a Send answered 850 ms late closes the composer without moving anything at 390 (P2)', { skip, timeout: 60_000 }, async (t) => {
  const { js, card } = await lateAnswerShift(t, 'sent');
  // The space is given back on Warren's next action.
  await js(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  assert.deepEqual(await js(`['data-hold-form', 'data-hold-result'].map((name) => ${card('.agent-card-steer')}.hasAttribute(name))`), [false, false]);
});

test('Chrome: a 409 answered 850 ms late moves nothing at 390 and reads as unknown, not Not sent (P2)', { skip, timeout: 60_000 }, async (t) => {
  const { js, card } = await lateAnswerShift(t, '409');
  assert.equal(await js(`${card('.agent-card-note-result')}.textContent`), 'Not sure it arrived: check the Steer desk before sending again. Sending again can create a duplicate note.');
});

test('Chrome: after an unknown outcome no second copy can be sent, the queue never confirms it, and the queue holds exactly one (P1)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type, release, key } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Only once.');
  rig.post = 'late'; // the room saves it; the answer is replaced by a 500
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(async () => rig.late.length === 1);
  rig.read = 'hold'; // keep the follow-up read back for a moment
  await release(rig, rig.late.shift(), 500, { error: 'steer store is unreadable' });
  await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
  // Send, Ctrl+Enter and a server that would now answer 500: nothing goes out.
  rig.post = 'down';
  await js(`${card('.agent-card-note-send')}.click(); ${card('.agent-card-note-send')}.click()`);
  await js(`${card('.agent-card-note-text')}.focus()`);
  await key(rig, 'Enter', 2);
  await delay(200);
  assert.equal(rig.posts.length, 1);
  assert.equal(await js(`${card('.agent-card-note-result')}.dataset.kind`), 'unsure', 'never downgraded to Not sent');
  // The read shows the saved note; the card still does not count it as its own.
  rig.read = 'ok';
  for (const id of rig.reads.splice(0)) await release(rig, id);
  await until(() => js(`${card('.agent-card-note:last-child .agent-card-note-said')}?.textContent === 'Only once.'`));
  assert.deepEqual(await js(`[${card('.agent-card-note-result')}.dataset.kind, ${card('.agent-card-note-text')}.value, ${card('.agent-card-note-send')}.getAttribute('aria-disabled'), ${card('.agent-card-note-cancel')}.textContent]`),
    ['unsure', 'Only once.', 'true', 'Discard draft']);
  assert.equal((await notesOf(rig, 'claude')).filter((note) => note.text === 'Only once.').length, 1);
});

test('Chrome: the Steer desk link in the warning takes Warren to the desk on the same page', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Check the desk.');
  rig.post = 'down';
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
  const hash = await js('location.hash');
  await js(`${card('.agent-card-note-desk')}.click()`);
  await until(() => js(`(() => { const b = document.getElementById('steer').getBoundingClientRect(); return b.top < innerHeight && b.bottom > 0; })()`));
  assert.equal(await js('location.hash'), hash, 'no new route');
});

test('Chrome: a malformed 200 first read says the queue did not answer (nit)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, release } = await rigFor(t);
  rig.read = 'hold';
  await openRoom(rig, [1280, 900]);
  await until(async () => rig.reads.length >= 1);
  for (const id of rig.reads.splice(0)) await release(rig, id, 200, '{"seats": [ not json');
  await until(() => js(`${card('.agent-card-notes-empty')}.textContent === 'The steer queue did not answer. Notes can be left once it does.'`));
  assert.equal(await js(`${card('.agent-card-note-open')}.getAttribute('aria-disabled')`), 'true');
});

// --- Round 5 (review of bc3c00a): the queue never confirms an unknown Send; Escape then a late
// success moves nothing; focus never falls to the page; the warning link is a 24px target. ---

test('Chrome: another client\'s identical note after a 500 leaves the draft locked with its warning (P1)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Same words.');
  rig.post = 'down'; // a 500: the card cannot know if the room saved it (here it did not)
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
  // Another client leaves the same words for the same seat, straight to the room.
  const other = await fetch(`${rig.base}/api/steer/claude`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Same words.' }) });
  assert.equal(other.status, 201);
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`);
  await until(() => js(`${card('.agent-card-note:last-child .agent-card-note-said')}?.textContent === 'Same words.'`));
  assert.deepEqual(await js(`[${card('.agent-card-composer')}.hidden, ${card('.agent-card-note-result')}.textContent, ${card('.agent-card-note-text')}.value, ${card('.agent-card-note-text')}.readOnly, ${card('.agent-card-note-send')}.getAttribute('aria-disabled'), ${card('.agent-card-note-cancel')}.textContent]`),
    [false, 'Not sure it arrived: check the Steer desk before sending again. Sending again can create a duplicate note.', 'Same words.', true, 'true', 'Discard draft']);
  assert.equal(rig.posts.length, 1, 'the card sent once');
  // Only Discard draft unlocks it.
  await js(`${card('.agent-card-note-cancel')}.click()`);
  assert.deepEqual(await js(`[${card('.agent-card-note-text')}.value, ${card('.agent-card-note-send')}.getAttribute('aria-disabled')]`), ['', null]);
});

for (const width of [299, 390]) {
  test(`Chrome: Escape during a pending Send, then a success 850 ms later, moves nothing at ${width} px (P2)`, { skip, timeout: 60_000 }, async (t) => {
    const { rig, js, openRoom, card, type, key, releaseLate } = await rigFor(t);
    await openRoom(rig, [width, 844]);
    await js(`${card('.agent-card-note-open')}.click()`);
    await type(rig, 'Closed before the answer.');
    await js(`window.__shift = 0; new PerformanceObserver((list) => { for (const entry of list.getEntries()) {
      if (!entry.hadRecentInput && entry.sources.some((source) => source.node && document.getElementById('live-status-awareness').closest('section').contains(source.node))) window.__shift += entry.value;
    } }).observe({ type: 'layout-shift' })`);
    rig.post = 'late';
    await key(rig, 'Enter', 2); // a real Ctrl+Enter
    await until(async () => rig.late.length === 1);
    await key(rig, 'Escape'); // Warren closes the composer while the Send is pending
    await until(() => js(`${card('.agent-card-composer')}.hidden`));
    await delay(600); // past the input window
    const height = `Math.round(${card()}.getBoundingClientRect().height)`;
    const before = await js(height);
    await delay(250);
    await releaseLate(rig, rig.late.shift());
    await until(() => js(`${card('.agent-card-note:last-child .agent-card-note-said')}?.textContent === 'Closed before the answer.'`));
    await delay(300);
    assert.equal(await js(height), before, 'same card height');
    assert.equal(await js('window.__shift'), 0, 'no layout shift without input');
    assert.deepEqual(await js(`[${card('.agent-card-composer')}.hidden, ${card('.agent-card-steer')}.hasAttribute('data-hold-form'), ${card('.agent-card-steer')}.hasAttribute('data-hold-result')]`),
      [true, false, true], 'the outcome line is held; the closed composer is not reopened');
  });
}

test('Chrome: the Steer desk link is a 24px target, and focus never falls to the page when the warning goes (P2)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type } = await rigFor(t);
  for (const size of [[1280, 900], [390, 844]]) {
    await openRoom(rig, size);
    await js(`${card('.agent-card-note-open')}.click()`);
    await type(rig, 'Check the link.');
    rig.post = 'down';
    await js(`${card('.agent-card-note-send')}.click()`);
    await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
    const box = await js(`(() => { const b = ${card('.agent-card-note-desk')}.getBoundingClientRect(); const r = ${card('.agent-card-note-result')}.getBoundingClientRect(); return [b.width >= 24, b.height >= 24, b.top >= r.top - 0.5, b.bottom <= r.bottom + 0.5]; })()`);
    assert.deepEqual(box, [true, true, true, true], `${size}: 24px and not clipped`);
    // The warning goes while its link has focus: focus lands on a control on the card.
    await js(`${card('.agent-card-note-desk')}.focus()`);
    await js(`${card('.agent-card-note-cancel')}.click()`);
    assert.equal(await js(`document.activeElement !== document.body && ${card()}.contains(document.activeElement)`), true);
    // Same, with the composer closed first and the link focused when the line is removed.
    await js(`${card('.agent-card-note-text')}.value = 'Again.'`);
    await js(`${card('.agent-card-note-send')}.click()`);
    await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
    await js(`${card('.agent-card-note-open')}.click()`); // close the composer
    await js(`${card('.agent-card-note-desk')}.focus()`);
    await js(`import('/ui/live-status.js').then(() => { const c = ${card()}; c.querySelector('.agent-card-note-open').click(); c.querySelector('.agent-card-note-cancel').click(); })`);
    assert.equal(await js(`document.activeElement !== document.body && ${card()}.contains(document.activeElement)`), true);
  }
});

// --- Round 6 (review of 1ec861b): "your note" only for notes this card's own Send created. ---
const markPickedUp = (rig, find) => {
  const file = join(rig.dir, 'steer.json');
  const store = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(store.notes.find(find), { state: 'picked-up', pickedUpAt: new Date().toISOString(), stepId: 'step-9' });
  writeFileSync(file, JSON.stringify(store));
};
const region = (card) => `${card()}.closest('section').querySelector('.agent-card-note-announce')?.textContent ?? ''`;

test('Chrome: another client\'s identical note is picked up: the draft stays locked and the announcement is neutral (P1)', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type } = await rigFor(t);
  await openRoom(rig, [1280, 900]);
  await js(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Same words, picked up.');
  rig.post = 'down';
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
  const other = await fetch(`${rig.base}/api/steer/claude`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Same words, picked up.' }) });
  const { note } = await other.json();
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`);
  await until(() => js(`${card(`.agent-card-note[data-id="${note.id}"]`)}?.dataset.state === 'queued'`));
  markPickedUp(rig, (row) => row.id === note.id);
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`);
  await until(() => js(`${card(`.agent-card-note[data-id="${note.id}"]`)}?.dataset.state === 'picked-up'`));
  await until(() => js(`(${region(card)}).includes('A note for Claude Hub was picked up.')`), 5_000);
  assert.doesNotMatch(await js(region(card)), /your note/);
  assert.deepEqual(await js(`[${card('.agent-card-note-result')}.dataset.kind, ${card('.agent-card-note-text')}.value, ${card('.agent-card-note-send')}.getAttribute('aria-disabled'), ${card('.agent-card-note-cancel')}.textContent]`),
    ['unsure', 'Same words, picked up.', 'true', 'Discard draft'], 'still locked');
  // Control: a note this card's own Send created is "your note" when picked up.
  await js(`${card('.agent-card-note-cancel')}.click()`);
  await rig.tab.send('Input.insertText', { text: 'Mine.' });
  rig.post = 'ok';
  await js(`${card('.agent-card-note-send')}.click()`);
  await until(() => js(`${card('.agent-card-note:last-child .agent-card-note-said')}?.textContent === 'Mine.'`));
  markPickedUp(rig, (row) => row.text === 'Mine.');
  await delay(1_600); // past the announcement window
  await js(`import('/ui/live-status.js').then((ui) => ui.readSteer())`);
  await until(() => js(`(${region(card)}).includes('Claude Hub picked up your note.')`), 5_000);
});

test('Chrome: the uncertainty warning says sending again can duplicate the note, and fits its line box at 299 and 390', { skip, timeout: 60_000 }, async (t) => {
  const { rig, js, openRoom, card, type } = await rigFor(t);
  for (const width of [299, 390]) {
    await openRoom(rig, [width, 844]);
    await js(`${card('.agent-card-note-open')}.click()`);
    await type(rig, 'Fit check.');
    rig.post = 'down';
    await js(`${card('.agent-card-note-send')}.click()`);
    await until(() => js(`${card('.agent-card-note-result')}.dataset.kind === 'unsure'`));
    const seen = await js(`(() => { const r = ${card('.agent-card-note-result')}; return [r.textContent, r.scrollHeight <= r.clientHeight, document.documentElement.scrollWidth <= innerWidth]; })()`);
    assert.deepEqual(seen, ['Not sure it arrived: check the Steer desk before sending again. Sending again can create a duplicate note.', true, true], `${width}px`);
    await js(`${card('.agent-card-note-cancel')}.click()`);
  }
});
