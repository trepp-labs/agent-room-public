// After Queue note, the steer row says only what the room knows about the save:
//   saved (2xx with a parsed body)          Queued for <seat>, then Delivered / Not delivered / no longer listed
//   refused (a pre-save refusal)            Not sent, the reason, the line kept and locked
//   unknown (anything else)                 Not sure it arrived, the line kept and locked
// One send at a time per seat; no resend, no Withdraw on the desk. A locked line (compared trimmed, as the room
// saves it) stays locked until a note with that line shows in the queue, or Warren discards it. A new note with that
// line that a poll showed while the send was out settles the send as In the queue, even if it then times out.
// The Chrome half runs against a fake steer server and is skipped without CHROME.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ANNOUNCE_GAP_MS, REFUSED_BEFORE_SAVE, SEND_TIMEOUT_MS, laterNote, refusedBeforeSave, sendLine, steerLine } from '../src/ui/steer.js';
import { STEER_MAX, steerText } from '../src/steer/queue.js';
import { CHROME_FLAGS, clickButton, launchChrome, pressEnter, startFake, until, viewport } from '../scripts/steer-clarity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('only the refusals the route makes before it saves count as Not sent', () => {
  const queue = source('src/steer/queue.js');
  const http = source('src/steer/http.js');
  assert.match(queue, /function add\(agent, text\) \{\n {4}requireSeat\(agent\);\n {4}const line = steerText\(text\);\n {4}const state = load\(\);/);
  for (const words of ['A steer note needs a line.', 'A steer note is one line.', 'No such seat.']) assert.ok(queue.includes(`'${words}'`), words);
  assert.ok(queue.includes('`A steer note is limited to ${STEER_MAX} characters.`'));
  assert.ok(http.includes("send(res, 415, { error: 'content-type must be application/json' })"));
  assert.match(http, /const note = action \? queue\[action\]\(agent, id\) : queue\.add\(agent, body\?\.text\);\n\s+send\(res, action \? 200 : 201, \{ note, \.\.\.view\(\) \}\);/,
    'the route saves, then builds the view: a failure there follows a save');
  assert.equal(REFUSED_BEFORE_SAVE.length, 5);
  assert.equal(refusedBeforeSave(400, `A steer note is limited to ${STEER_MAX} characters.`), true);
  assert.equal(refusedBeforeSave(404, 'No such seat.'), true);
  assert.equal(refusedBeforeSave(415, 'content-type must be application/json'), true);
  for (const [status, error] of [[400, 'store is unreadable'], [500, 'steer store is unreadable'], [500, 'No such seat.'], [403, 'forbidden'], [502, undefined]]) {
    assert.equal(refusedBeforeSave(status, error), false, `${status} ${error}`);
  }
});

test('a note only moves forward: the later stamp wins, then the further state', () => {
  const queued = { id: 'n', agent: 'gpt', state: 'queued', queuedAt: '2026-12-05T10:00:00Z' };
  const delivered = { ...queued, state: 'picked-up', pickedUpAt: '2026-12-05T10:00:05Z' };
  const withdrawn = { ...queued, state: 'withdrawn', withdrawnAt: '2026-12-05T10:00:03Z' };
  const failed = { ...queued, state: 'failed', failedAt: '2026-12-05T10:00:05Z' };
  const requeued = { id: 'n', agent: 'gpt', state: 'queued', queuedAt: '2026-12-05T10:00:09Z' };
  for (const [a, b, want] of [[delivered, queued, 'picked-up'], [queued, delivered, 'picked-up'], [withdrawn, queued, 'withdrawn'],
    [queued, withdrawn, 'withdrawn'], [failed, requeued, 'queued'], [requeued, failed, 'queued'], [undefined, queued, 'queued']]) {
    assert.equal(laterNote(a, b).state, want, `${a?.state} vs ${b?.state}`);
  }
  assert.equal(laterNote(queued, { ...queued, state: 'picked-up' }).state, 'picked-up', 'a tie goes to the further state');
  const js = source('src/ui/steer.js');
  assert.equal(js.match(/laterNote\(furthest\.get/g).length, 3, 'one merge place: view notes, added acks and incoming acks');
});

test('the desk compares a line the way the room trims it', () => {
  for (const text of ['Use compact', '  Use compact', 'Use compact   ', '\tUse compact  ']) {
    assert.equal(steerLine(text), steerText(text), JSON.stringify(text));
  }
});

test('copy and code: no Withdraw, no resend, one pending flag, text only', () => {
  const states = ['sending', 'queued', 'seen', 'delivered', 'withdrawn', 'undelivered', 'gone', 'failed', 'unsure', 'discarded'];
  for (const state of states) {
    const [icon, word] = sendLine(state, 'ChatGPT Dot', 'No such seat.');
    assert.ok(icon.trim() && word.trim(), state);
    assert.ok(`${word} · ${sendLine(state, 'ChatGPT Dot')[2]}`.length <= 92, `${state} fits two lines`);
  }
  assert.deepEqual(sendLine('gone', 'Dot').slice(1), ['No longer in the recent list', 'The room shows the last three finished notes per seat.']);
  assert.doesNotMatch(sendLine('gone', 'Dot').join(' '), /Queued/);
  const js = source('src/ui/steer.js');
  assert.doesNotMatch(js, /'Withdraw'|\/withdraw/, 'no Withdraw on the desk');
  assert.doesNotMatch(js, /Retry anyway|resending|Sending again/);
  assert.match(js, /if \(state\.pending \|\| !line \|\| state\.locked\.has\(line\)\) return;\n {4}state\.pending = true;/, 'the flag is checked and set before any await');
  assert.equal(js.match(/state\.pending = false;/g).length, 1, 'cleared in one place: when that request settles');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.ok(SEND_TIMEOUT_MS < 8000);
  assert.ok(ANNOUNCE_GAP_MS >= 1500);
});

test('styles: tokens only in the new block, fixed height, no motion; Chrome stays off the keychain', () => {
  const css = source('src/ui/steer.css');
  assert.doesNotMatch(css, /animation|transition|@keyframes/);
  const block = css.slice(css.indexOf('/* What the last Queue note did.'));
  assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b/i, 'no colour literals in the status-line block');
  assert.match(block, /\.steer-sent \{[^}]*height: 2\.8em;/);
  assert.match(block, /\.steer-sent-text \{[^}]*-webkit-line-clamp: 2/);
  for (const flag of ['--use-mock-keychain', '--password-store=basic', '--remote-debugging-address=127.0.0.1']) assert.ok(CHROME_FLAGS.includes(flag), flag);
});

const CHROME = process.env.CHROME;

test('in Chrome: one send at a time, locked lines stay locked, results stay with their draft', { skip: !CHROME && 'set CHROME to run', timeout: 150_000 }, async (t) => {
  const fake = await startFake();
  const browser = await launchChrome(CHROME);
  t.after(async () => { fake.state.release?.(); await browser.stop(); await fake.close(); });
  const { tab } = browser;
  await viewport(tab, [390, 844]);
  const open = async (query) => {
    await tab.send('Page.navigate', { url: `${fake.base}/?${query}` });
    await until(() => tab.eval(`!!document.querySelector('#steer-grok')`), 10_000, 'steer rows');
  };
  await open('timeout=1000&every=400');

  const line = (seat) => tab.eval(`document.querySelector('[data-seat="${seat}"] .steer-sent-text').textContent`);
  const draft = (seat) => tab.eval(`document.getElementById('steer-${seat}').value`);
  const off = (seat) => tab.eval(`document.querySelector('[data-seat="${seat}"] form button').getAttribute('aria-disabled') === 'true'`);
  const focused = () => tab.eval('document.activeElement?.id || document.activeElement?.textContent');
  const type = (seat, text) => tab.eval(`(() => { const box = document.getElementById('steer-${seat}'); box.focus(); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input')); })()`);
  const sees = (seat, pattern, ms = 8000) => until(async () => pattern.test(await line(seat)), ms, `${seat} line ${pattern}`);
  const posts = () => fake.state.posts.length;
  const sentOf = (text) => fake.state.posts.filter((row) => row.text === text).length;
  const send = async (seat, text, mode = 'ok') => { fake.state.mode = mode; await type(seat, text); await pressEnter(tab); };
  const key = (type, autoRepeat = false) => tab.send('Input.dispatchKeyEvent', {
    type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, autoRepeat, text: type === 'keyDown' ? '\r' : undefined,
  });
  const dblclick = async (selector) => {
    const at = await tab.eval(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const clickCount of [1, 2]) {
      await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount });
      await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount });
    }
  };
  const UNSURE = /^\?Not sure it arrived · Queue note is off until the line shows below or you discard it\.$/;
  const card = (seat, text) => tab.eval(`(() => {
    const item = [...document.querySelectorAll('[data-seat="${seat}"] .steer-note')].find((n) => n.querySelector('.steer-note-text').textContent === ${JSON.stringify(text)});
    return item ? { status: item.querySelector('.steer-status').textContent.trim(), button: item.querySelector('button')?.textContent ?? '' } : null;
  })()`);
  const freshRead = async () => { const at = fake.state.gets; await until(async () => fake.state.gets > at, 3000, 'a read answered'); };

  await t.test('working, idle and asleep seats: Queued for the seat, no Withdraw anywhere', async () => {
    for (const [seat, name] of [['claude', 'Claude Hub'], ['gpt', 'ChatGPT Dot'], ['grok', 'TOP DAWG']]) {
      const before = posts();
      await send(seat, `Note for ${name}`);
      await sees(seat, new RegExp(`^◷Queued for ${name} · Read at its next step\\. The room does not wake it\\.$`));
      assert.equal(posts(), before + 1);
      assert.equal(await draft(seat), '');
      assert.equal(await focused(), `steer-${seat}`);
      await until(async () => (await card(seat, `Note for ${name}`)) !== null, 3000, 'the card');
      assert.deepEqual(await card(seat, `Note for ${name}`), { status: `◷ Queued for ${name}`, button: '' });
    }
    assert.equal(await tab.eval(`[...document.querySelectorAll('#steer button')].some((b) => /withdraw/i.test(b.textContent))`), false);
  });

  await t.test('the row line follows its note: Delivered, Withdrawn (from elsewhere), Not delivered', async () => {
    fake.pickUp(fake.state.notes.find((row) => row.agent === 'claude').id);
    await sees('claude', /^✓Delivered to Claude Hub$/);
    fake.withdrawFromElsewhere(fake.state.notes.find((row) => row.agent === 'gpt').id);
    await sees('gpt', /^⊘Withdrawn · ChatGPT Dot will not get it\.$/);
    fake.failPickup(fake.state.notes.find((row) => row.agent === 'grok').id);
    await sees('grok', /^!Not delivered to TOP DAWG · The room could not save the pickup\. Retry it on the note below\.$/);
  });

  await t.test('a pending send turns Queue note off synchronously: two submits in one task, a double click and a held Enter make one POST', async () => {
    fake.state.mode = 'slow';
    const text = 'One send at a time';
    await type('gpt', text);
    const before = posts();
    const sync = await tab.eval(`(() => {
      const form = document.querySelector('[data-seat="gpt"] form');
      const box = document.getElementById('steer-gpt');
      form.requestSubmit();
      const after = [box.readOnly, form.querySelector('button').getAttribute('aria-disabled')];
      form.requestSubmit();
      form.querySelector('button').click();
      return after;
    })()`);
    assert.deepEqual(sync, [true, 'true'], 'read-only and off before the first await');
    await dblclick('[data-seat="gpt"] form button');
    for (let i = 0; i < 4; i++) await key('keyDown', true);
    await key('keyUp');
    await sees('gpt', /Queued for ChatGPT Dot/);
    await sleep(300);
    assert.equal(posts(), before + 1);
    assert.equal(sentOf(text), 1);
    assert.equal(await tab.eval(`document.getElementById('steer-gpt').readOnly`), false);
    for (const [mode, how] of [['ok', 'clicks'], ['ok', 'dblclick'], ['saved-400', 'clicks']]) {
      const quick = `Quick ${mode} ${how}`;
      fake.state.mode = mode;
      await type('gpt', quick);
      if (how === 'dblclick') await dblclick('[data-seat="gpt"] form button');
      else await clickButton(tab, 2, '[data-seat="gpt"] form button');
      await sleep(600);
      assert.equal(sentOf(quick), 1, `${mode} ${how}`);
      assert.equal(fake.saved(quick), 1, `${mode} ${how}`);
    }
    await sees('gpt', /In the queue for ChatGPT Dot/);
    fake.state.mode = 'ok';
  });

  await t.test('saved then 400, then a second click: still one note, locked, then the queue shows it', async () => {
    fake.state.getMode = 'hang';
    const text = 'Saved before the 400';
    await send('claude', text, 'saved-400');
    await sees('claude', UNSURE);
    assert.equal(await off('claude'), true);
    await clickButton(tab, 1, '[data-seat="claude"] form button');
    await pressEnter(tab);
    await sleep(300);
    assert.equal(sentOf(text), 1);
    assert.equal(fake.saved(text), 1);
    fake.state.getMode = 'ok';
    await sees('claude', /^◷In the queue for Claude Hub/);
    assert.equal(await draft('claude'), '');
    assert.equal(await off('claude'), false);
  });

  await t.test('a held Enter after a saved-then-502 answer sends nothing more, nor does a fresh press', async () => {
    fake.state.getMode = 'hang';
    const text = 'Held key line';
    await type('grok', text);
    fake.state.mode = 'saved-502';
    await key('keyDown');
    await sees('grok', UNSURE);
    for (let i = 0; i < 5; i++) { await key('keyDown', true); await sleep(20); }
    await key('keyUp');
    await key('keyDown');
    await key('keyUp');
    await sleep(300);
    assert.equal(sentOf(text), 1);
    assert.equal(fake.saved(text), 1);
    fake.state.getMode = 'ok';
    await sees('grok', /In the queue for TOP DAWG/);
  });

  await t.test('a refused line stays locked against trailing spaces; the result stays with its draft', async () => {
    const held = 'Use the compact layout';
    await send('claude', held, 'refused');
    const NOT_SENT = /^!Not sent · A steer note is limited to 280 characters\. Change it or discard it\.$/;
    await sees('claude', NOT_SENT);
    assert.equal(await off('claude'), true);
    const before = posts();
    for (const variant of [`${held} `, `  ${held}`, `${held}\t`]) {
      await type('claude', variant);
      assert.equal(await off('claude'), true, JSON.stringify(variant));
      await pressEnter(tab);
    }
    await sleep(300);
    assert.equal(posts(), before, 'no trimmed-equal line was sent');
    await type('claude', 'Something else');
    assert.equal(await line('claude'), '', 'a different draft clears the line');
    assert.equal(await off('claude'), false);
    await type('claude', held);
    assert.match(await line('claude'), NOT_SENT, 'the locked line shows its own result again');
  });

  await t.test('a locked line is released when the queue shows a new note with it, even from another client', async () => {
    fake.addFromElsewhere('claude', 'Use the compact layout');
    await sees('claude', /^◷In the queue for Claude Hub/);
    assert.equal(await draft('claude'), '');
    assert.equal(await off('claude'), false);
  });

  for (const mode of ['server-error', 'down', 'hang']) {
    await t.test(`${mode}: Not sure it arrived, locked until Discard`, async () => {
      const text = `Try ${mode}`;
      await send('grok', text, mode);
      await sees('grok', UNSURE);
      assert.equal(await draft('grok'), text);
      assert.equal(await off('grok'), true);
      const before = posts();
      await pressEnter(tab);
      await sleep(200);
      assert.equal(posts(), before);
      await clickButton(tab, 1, '[data-seat="grok"] .steer-discard');
      await sees('grok', /^⊘Line discarded · Nothing more is sent from the box\.$/);
      assert.equal(await draft('grok'), '');
      assert.equal(await focused(), 'steer-grok');
      await type('grok', text);
      assert.equal(await off('grok'), false, 'after Discard the same line may be sent again on purpose');
      await type('grok', '');
    });
  }

  await t.test('an older line’s note that shows up later never changes a newer draft’s result', async () => {
    await freshRead();
    const older = 'Older line, late reply';
    const newer = 'Newer line';
    fake.state.mode = 'late-ack'; // saved now; the reply is held past the desk's 1 s timeout
    fake.state.getMode = 'hang'; // no poll shows the older note while it is out, so it times out unsure
    await type('claude', older);
    await pressEnter(tab);
    assert.equal(await tab.eval(`document.getElementById('steer-claude').readOnly`), true, 'no second draft while one is out');
    await sees('claude', UNSURE, 3000);
    await type('claude', newer);
    assert.equal(await line('claude'), '');
    await send('claude', newer, 'refused');
    const NEWER = /^!Not sent · A steer note is limited to 280 characters\. Change it or discard it\.$/;
    await sees('claude', NEWER);
    fake.state.getMode = 'ok';
    fake.state.release(); // the room answers the request the desk already aborted; only the next read brings its note
    await until(async () => (await card('claude', older)) !== null, 3000, 'the older note listed');
    await sleep(800);
    assert.match(await line('claude'), NEWER, 'the newer draft keeps its own result');
    assert.equal(await draft('claude'), newer);
    await clickButton(tab, 1, '[data-seat="claude"] .steer-discard');
    fake.state.mode = 'ok';
  });

  await t.test('a hung poll does not hold back a send', async () => {
    fake.state.getMode = 'hang';
    await sleep(900);
    const before = posts();
    await send('claude', 'Past the stuck read');
    await sees('claude', /Queued for Claude Hub/, 3000);
    assert.equal(posts(), before + 1);
    fake.state.getMode = 'ok';
  });

  for (const size of [[1280, 900], [390, 844]]) {
    await t.test(`at ${size.join('x')} the longest status lines move nothing`, async () => {
      await viewport(tab, size);
      await send('claude', `Short at ${size[0]}`);
      await sees('claude', /Queued for Claude Hub/);
      await sleep(300);
      const rects = () => tab.eval(`['#steer-claude', '[data-seat="claude"] form button', '#steer-gpt', '[data-seat="gpt"] form button']
        .map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.top + scrollY), Math.round(r.left), Math.round(r.width)]; })`);
      const before = await rects();
      await send('claude', `Long at ${size[0]}`, 'hang'); // unknown, not saved: no new card joins the list
      await sees('claude', UNSURE);
      assert.deepEqual(await rects(), before, 'unsure with Discard');
      await clickButton(tab, 1, '[data-seat="claude"] .steer-discard');
      await send('claude', `Refused at ${size[0]}`, 'refused');
      await sees('claude', /^!Not sent/);
      assert.deepEqual(await rects(), before, 'not sent with Discard');
      assert.equal(await tab.eval('document.documentElement.scrollWidth <= innerWidth'), true);
      await clickButton(tab, 1, '[data-seat="claude"] .steer-discard');
      fake.state.mode = 'ok';
    });
  }

  await t.test('announcements are spaced at least 1.5 s apart', async () => {
    await sleep(ANNOUNCE_GAP_MS + 200);
    const said = await tab.eval('globalThis.said.map((row) => row.at)');
    assert.ok(said.length >= 4, `announced ${said.length} times`);
    for (let i = 1; i < said.length; i++) assert.ok(said[i] - said[i - 1] >= ANNOUNCE_GAP_MS - 20, `gap ${i}: ${said[i] - said[i - 1]} ms`);
  });

  await t.test('a note that leaves the recent list is never shown as Queued, even when its reply comes late', async () => {
    await viewport(tab, [1280, 900]);
    await open('timeout=3000&every=200'); // a fresh desk with room for a reply held past three pickups
    const finish = (seat, text) => fake.pickUp(fake.addFromElsewhere(seat, text).id);
    // Plain: queued, delivered, then three newer finished notes push it out.
    const plain = 'Pushed out later';
    await send('gpt', plain);
    await sees('gpt', /Queued for ChatGPT Dot/);
    fake.pickUp(fake.state.notes.find((row) => row.text === plain).id);
    await sees('gpt', /^✓Delivered to ChatGPT Dot$/);
    for (const n of [1, 2, 3]) finish('gpt', `Newer finished ${n}`);
    await sees('gpt', /^○No longer in the recent list · The room shows the last three finished notes per seat\.$/);
    assert.equal(await card('gpt', plain), null);
    // Late: the reply is held while the note is listed, picked up and pushed out; then it arrives.
    const late = 'Pushed out before its reply';
    fake.state.mode = 'late-ack';
    await type('grok', late);
    await pressEnter(tab);
    await until(async () => (await card('grok', late)) !== null, 2000, 'the late note listed');
    fake.pickUp(fake.state.notes.find((row) => row.text === late).id);
    await until(async () => (await card('grok', late))?.status.startsWith('✓'), 2000, 'delivered card');
    for (const n of [1, 2, 3]) finish('grok', `Grok finished ${n}`);
    await until(async () => (await card('grok', late)) === null, 2000, 'pushed out of the list');
    // Watch every DOM change from here: the card must never come back and the row must never say Queued, even briefly.
    await tab.eval(`(() => {
      const row = document.querySelector('[data-seat="grok"]');
      globalThis.revived = [];
      new MutationObserver(() => {
        const back = [...row.querySelectorAll('.steer-note-text')].some((n) => n.textContent === ${JSON.stringify(late)});
        const words = row.querySelector('.steer-sent-text').textContent;
        if (back || /Queued/.test(words)) globalThis.revived.push(back ? 'card' : words);
      }).observe(row, { subtree: true, childList: true, characterData: true });
    })()`);
    fake.state.release();
    await sees('grok', /^○No longer in the recent list/, 3000);
    await sleep(600);
    assert.deepEqual(await tab.eval('globalThis.revived'), [], 'the late reply never brought the card or Queued back');
    assert.equal(await card('grok', late), null);
    fake.state.mode = 'ok';
  });
});

test('in Chrome: a note a poll showed while the send was out settles that send, before or after its timeout', { skip: !CHROME && 'set CHROME to run', timeout: 60_000 }, async (t) => {
  const fake = await startFake();
  const browser = await launchChrome(CHROME);
  t.after(async () => { await browser.stop(); await fake.close(); });
  const { tab } = browser;
  await viewport(tab, [1280, 900]);
  await tab.send('Page.navigate', { url: `${fake.base}/?timeout=3000&every=300` });
  await until(() => tab.eval(`!!document.querySelector('#steer-gpt')`), 10_000, 'steer rows');
  const line = () => tab.eval(`document.querySelector('[data-seat="gpt"] .steer-sent-text').textContent`);
  const draft = () => tab.eval(`document.getElementById('steer-gpt').value`);
  const off = () => tab.eval(`document.querySelector('[data-seat="gpt"] form button').getAttribute('aria-disabled') === 'true'`);
  const discardShown = () => tab.eval(`!document.querySelector('[data-seat="gpt"] .steer-discard').hidden`);
  const listed = (text) => tab.eval(`[...document.querySelectorAll('[data-seat="gpt"] .steer-note-text')].some((n) => n.textContent === ${JSON.stringify(text)})`);
  const sees = (pattern, ms) => until(async () => pattern.test(await line()), ms, `gpt line ${pattern}`);
  const send = async (text) => {
    fake.state.mode = 'hang-saved'; // the room saves the line, and its reply never comes
    await tab.eval(`(() => { const box = document.getElementById('steer-gpt'); box.focus(); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input')); })()`);
    await pressEnter(tab);
  };
  const SEEN = /^◷In the queue for ChatGPT Dot · A note with this line is queued\. Read at its next step\.$/;
  const UNSURE = /^\?Not sure it arrived · Queue note is off until the line shows below or you discard it\.$/;

  await t.test('a poll shows it before the timeout and none after: In the queue, nothing locked, no Discard', async () => {
    const at = fake.state.gets;
    await until(async () => fake.state.gets > at, 3000, 'reads answering');
    const text = 'Saved while the reply stalls';
    await send(text);
    await until(() => listed(text), 2500, 'a poll shows the card while the send is out');
    fake.state.getMode = 'hang'; // no read answers from here on, before or after the timeout
    const gets = fake.state.gets;
    assert.match(await line(), /^…Sending to ChatGPT Dot$/, 'the send is still out');
    await sees(SEEN, 5000);
    assert.equal(await draft(), '');
    assert.equal(await off(), false);
    assert.equal(await discardShown(), false, 'no Discard: the line is not held');
    assert.equal(fake.state.gets, gets, 'no later read settled it');
    await sleep(400);
    assert.match(await line(), SEEN);
    assert.equal(fake.saved(text), 1);
    fake.state.getMode = 'ok';
    fake.pickUp(fake.state.notes.find((row) => row.text === text).id);
    await sees(/^✓Delivered to ChatGPT Dot$/, 3000);
  });

  await t.test('no poll until the send has timed out, then one shows it: Not sure, then In the queue', async () => {
    fake.state.getMode = 'hang';
    await sleep(3200); // a read already out times out unanswered
    const text = 'Saved, seen only after the timeout';
    await send(text);
    await sees(UNSURE, 5000);
    assert.equal(await draft(), text);
    assert.equal(await off(), true);
    assert.equal(await discardShown(), true);
    fake.state.getMode = 'ok';
    await sees(SEEN, 5000);
    assert.equal(await draft(), '');
    assert.equal(await off(), false);
    assert.equal(await discardShown(), false);
    assert.equal(fake.saved(text), 1);
  });

  // A note with the same line that the room queued and delivered before this send is history, not evidence for it,
  // even when the desk first sees it while the send is out (or only after it timed out).
  const freshDesk = async () => { // reads every 1.5 s, so the desk can send before it reads again
    const at = fake.state.gets;
    await tab.send('Page.navigate', { url: `${fake.base}/?timeout=3000&every=1500` });
    await until(async () => fake.state.gets > at, 5000, 'the first read on the fresh desk');
  };
  const sendUnsaved = async (text) => {
    fake.addFromElsewhere('gpt', text);
    fake.pickUp(fake.state.notes.at(-1).id); // queued and delivered before this send begins
    await sleep(30);
    fake.state.mode = 'hang'; // this send saves nothing and never answers
    await tab.eval(`(() => { const box = document.getElementById('steer-gpt'); box.focus(); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input')); })()`);
    await pressEnter(tab);
  };
  const stillHeld = async (text) => {
    assert.match(await line(), UNSURE);
    assert.equal(await draft(), text);
    assert.equal(await off(), true);
    assert.equal(await discardShown(), true, 'Discard stays: nothing shows this send arrived');
  };

  await t.test('an identical note delivered before the send, first seen while it is out: Not sure, draft kept', async () => {
    await freshDesk();
    const text = 'Check the next step (delivered before)';
    await sendUnsaved(text);
    await until(() => listed(text), 2900, 'a poll shows the older receipt while the send is out');
    assert.match(await line(), /^…Sending to ChatGPT Dot$/, 'the send is still out');
    await sees(UNSURE, 5000);
    await stillHeld(text);
    const at = fake.state.gets;
    await until(async () => fake.state.gets >= at + 2, 6000, 'two more reads after the timeout');
    await stillHeld(text);
    assert.equal(fake.saved(text), 1, 'only the older note');
  });

  await t.test('an identical note delivered before the send, first seen after it timed out: Not sure, draft kept', async () => {
    await freshDesk();
    fake.state.getMode = 'hang'; // the desk sees nothing until the send has timed out
    const text = 'Check the next step (seen after the timeout)';
    await sendUnsaved(text);
    await sees(UNSURE, 5000);
    fake.state.getMode = 'ok';
    await until(() => listed(text), 8000, 'a read shows the older receipt');
    const at = fake.state.gets;
    await until(async () => fake.state.gets >= at + 1, 4000, 'one more read');
    await stillHeld(text);
    assert.equal(fake.saved(text), 1, 'only the older note');
    fake.state.mode = 'ok';
  });
});
