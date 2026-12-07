import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHROME_FLAGS, REQUIRED_VIEWS, SEAT_CLIS, VIEWS, WINDOW_MS, classifyControl, didSomething, familyOf, findChrome, findingsTable, isWorkHash,
  mergeFindings, ownerFor, parseArgs, fakeKokoro, openRoom, parseOwned, pickNext, readAloudVerdict, requestPolicy, run, seatOnPath,
  settledProblems, silentWave, stubMirror, stubResponse, transitionProblems, INFRA_NET, firstEffectMs, reportMarkdown,
} from '../scripts/qa-sweep.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isCurrentInbox } from '../src/ui/now-strip.js';
import { fixWaveSizes } from '../src/ui/while-away-speech.js';

const origin = 'http://127.0.0.1:4500';
const quiet = { muts: new Set(), gets: new Set() };

test('destructive controls are skipped by label or data attribute, never clicked', () => {
  for (const name of ['Delete', 'Delete thread', 'Withdraw card', 'Remove from shelf', 'Forget this', 'Kill run']) {
    assert.equal(classifyControl({ tag: 'button', name }).action, 'skip-destructive', name);
  }
  for (const attr of ['data-destructive', 'data-danger', 'data-qa-skip']) {
    assert.equal(classifyControl({ tag: 'button', name: 'Go', attrs: { [attr]: '' } }).action, 'skip-destructive', attr);
  }
  assert.equal(classifyControl({ tag: 'button', name: 'Go', attrs: { 'data-destructive': 'false' } }).action, 'click');
  // Words that only contain a destructive word are not destructive.
  assert.equal(classifyControl({ tag: 'button', name: 'Removal notes' }).action, 'click');
  assert.equal(classifyControl({ tag: 'button', name: 'Send' }).action, 'click', 'Send is clicked; its request is stubbed');
});

test('controls are classified by kind; disabled ones wait; another port here is clicked, another host only listed', () => {
  assert.deepEqual(classifyControl({ tag: 'button', name: 'Open' }), { kind: 'button', action: 'click', reason: '' });
  assert.equal(classifyControl({ tag: 'summary', name: 'More' }).kind, 'summary');
  assert.equal(classifyControl({ tag: 'input', type: 'checkbox', name: 'Auto read' }).kind, 'checkbox');
  assert.equal(classifyControl({ tag: 'div', role: 'button', name: 'Seat' }).kind, 'role-button');
  assert.equal(classifyControl({ tag: 'button', name: 'Open', disabled: true }).action, 'skip-disabled');
  assert.equal(classifyControl({ tag: 'a', href: '#/inbox', name: 'Inbox', pageOrigin: origin }).action, 'click');
  assert.equal(classifyControl({ tag: 'a', href: '/slate', name: 'Slate', pageOrigin: origin }).action, 'click');
  // A shelf page on another loopback port is clicked: the sweep records where it opens and blocks the load.
  const other = classifyControl({ tag: 'a', href: 'http://127.0.0.1:4310/', name: 'Dashboard', pageOrigin: origin });
  assert.equal(other.action, 'click');
  assert.match(other.reason, /opens http:\/\/127\.0\.0\.1:4310/);
  assert.equal(classifyControl({ tag: 'a', href: 'http://localhost:9/', name: 'x', pageOrigin: origin }).action, 'click');
  assert.equal(classifyControl({ tag: 'a', href: 'https://example.com/', name: 'x', pageOrigin: origin }).action, 'check-link');
  assert.equal(classifyControl({ tag: 'a', href: '/export.json', name: 'Export', attrs: { download: '' }, pageOrigin: origin }).action, 'check-link');
});

test('a handlerless click reads dead even with background noise the detector already knows', () => {
  const ambient = { muts: new Set(['#house-clock~']), gets: new Set(['/api/now']) };
  const verdict = didSomething({
    mutations: ['#house-clock~', 'button@data-qa-pick'],
    requests: [{ method: 'GET', path: '/api/now' }, { method: 'GET', path: '/api/house/while-away' }],
    ariaChanged: [], focusMoved: false,
  }, ambient);
  assert.deepEqual(verdict, { alive: false, signals: [] });
});

test('every kind of real effect reads alive', () => {
  const cases = [
    [{ hrefChanged: true }, /url/],
    [{ navigated: 'http://127.0.0.1/x' }, /navigated/],
    [{ histDelta: 1 }, /history/],
    [{ toggles: 1 }, /toggle/],
    [{ ariaChanged: ['aria-expanded'] }, /state aria-expanded/],
    [{ focusMoved: true }, /focus/],
    [{ opens: 1, openUrl: '/x' }, /window.open \/x/],
    [{ newTarget: 'about:blank' }, /new-tab/],
    [{ jsDialog: 'Sure?' }, /js-dialog/],
    [{ clip: 1 }, /clipboard/],
    [{ audio: 1 }, /audio/],
    [{ speech: 1 }, /speech/],
    [{ downloads: 1 }, /download/],
    [{ scrolled: true }, /scroll/],
    [{ requests: [{ method: 'POST', path: '/api/shelf' }] }, /request POST \/api\/shelf/],
    [{ requests: [{ method: 'GET', path: '/api/agents/claude' }] }, /read \/api\/agents\/claude/],
    [{ mutations: ['#log+', '#log>article@class'] }, /dom #log\+/],
  ];
  for (const [obs, signal] of cases) {
    const v = didSomething(obs, quiet);
    assert.equal(v.alive, true, JSON.stringify(obs));
    assert.match(v.signals.join(' '), signal);
  }
});

test('repeated controls collapse into one family per section; the picker keeps closing controls for last', () => {
  assert.equal(familyOf('sidebar', 'nav#threads>button.thread:nth-of-type(3)'), familyOf('sidebar', 'nav#threads>button.thread:nth-of-type(12)'));
  assert.notEqual(familyOf('sidebar', 'nav#threads>button.thread'), familyOf('shelf', 'nav#threads>button.thread'));
  const seen = new Set(['a']);
  const list = [
    { key: 'a', name: 'Seen' },
    { key: 'b', name: 'Close' },
    { key: 'c', name: 'Archive' },
    { key: 'd', name: 'Inside', inTop: true },
  ];
  assert.equal(pickNext(list, seen).key, 'd');
  assert.equal(pickNext(list.slice(0, 3), seen).key, 'c');
  assert.equal(pickNext(list.slice(0, 2), seen).key, 'b');
  assert.equal(pickNext([{ key: 'a', name: 'x' }], seen), null);
});

test('only scratch-data writes reach the room; anything that could wake a seat is stubbed', () => {
  assert.equal(requestPolicy('GET', '/api/chats'), 'pass');
  assert.equal(requestPolicy('POST', '/api/shelf'), 'pass');
  assert.equal(requestPolicy('POST', '/api/chats'), 'pass');
  assert.equal(requestPolicy('POST', '/api/chats/abc/archive'), 'pass');
  assert.equal(requestPolicy('POST', '/api/voice/speak'), 'pass');
  for (const [m, p] of [['POST', '/api/chats/abc/stream'], ['POST', '/api/acp/sessions'], ['POST', '/api/steer/claude'],
    ['POST', '/api/coordinator/kill'], ['POST', '/api/agents'], ['DELETE', '/api/chats/abc'], ['DELETE', '/api/shelf/1'], ['PUT', '/api/house/paper']]) {
    assert.equal(requestPolicy(m, p), 'stub', `${m} ${p}`);
  }
  const sse = stubResponse('POST', '/api/chats/a/stream', 'text/event-stream');
  assert.equal(sse.type, 'text/event-stream');
  assert.equal(JSON.parse(sse.body.replace(/^data: /, '')).type, 'error');
  assert.equal(JSON.parse(stubResponse('POST', '/api/acp/sessions').body).qaStub, true);
  // An inbox action is answered with the current inbox, because the page renders that response.
  assert.equal(stubMirror('/api/inbox/act'), '/api/inbox');
  assert.equal(stubMirror('/api/steer/claude'), null);
});

test('transition flags: CLS over 0.05, input-adjacent shift, long tasks and dropped frames', () => {
  assert.deepEqual(transitionProblems({ shifts: [{ value: 0.01, input: false }], longTasks: [], frameGaps: [20] }), []);
  assert.match(transitionProblems({ shifts: [{ value: 0.04, input: false }, { value: 0.02, input: false }] })[0].problem, /CLS\) 0\.060/);
  const input = transitionProblems({ shifts: [{ value: 0.2, input: true }] });
  assert.equal(input[0].severity, 'error');
  assert.match(input[0].problem, /right after the click/);
  const slow = transitionProblems({ shifts: [], longTasks: [120, 40], frameGaps: [80, 30, 200] });
  assert.deepEqual(slow.map((p) => p.severity), ['warn', 'warn']);
  assert.match(slow[0].problem, /120 ms/);
  assert.match(slow[1].problem, /2 gap\(s\).*worst 200 ms/);
});

test('read aloud is judged per scenario: Kokoro up needs played WAV it made; Kokoro down needs 503 and the same line in Web Speech', () => {
  const line = 'Here is the short answer, then the detail.';
  const up = { kokoroUp: true, askedAudio: true, expectText: line, status: 200, type: 'audio/wav', played: true, kokoroLines: [line] };
  const down = { kokoroUp: false, askedAudio: true, expectText: line, status: 503, speechLines: [line] };
  assert.equal(readAloudVerdict(up).ok, true);
  assert.equal(readAloudVerdict(down).ok, true);
  // Up: audio is required, it must come from Kokoro, the page must play it, and it must have asked for it.
  assert.match(readAloudVerdict({ ...up, played: false }).problem, /never played it/);
  assert.match(readAloudVerdict({ ...up, played: false, playFailed: true }).problem, /browser refused/);
  // A start whose clock never moved (a suspended audio context) is silent, not played.
  assert.match(readAloudVerdict({ ...up, played: false, silent: true }).problem, /clock never moved/);
  assert.match(readAloudVerdict({ ...up, kokoroLines: ['Something else.'] }).problem, /Kokoro never got/);
  assert.match(readAloudVerdict({ ...up, askedAudio: false }).problem, /never asked for audio/);
  assert.equal(readAloudVerdict({ ...up, status: 503, type: '', played: false, speechLines: [line] }).ok, false, 'a fallback is not enough while Kokoro is up');
  // Down: only a 503 with the requested line in Web Speech passes.
  assert.match(readAloudVerdict({ ...down, status: 200, type: 'audio/wav', played: true }).problem, /audio that did not come from Kokoro/);
  assert.match(readAloudVerdict({ ...down, status: 204, speechLines: [line] }).problem, /answered 204, not 503/);
  assert.match(readAloudVerdict({ ...down, speechLines: ['Unrelated words.'] }).problem, /Web Speech said "Unrelated words."/);
  assert.match(readAloudVerdict({ ...down, speechLines: [] }).problem, /did not fall back to Web Speech.*silent no-op/);
  // The old contract: the desktop CLI read the line and the page got an empty 204.
  const cli = readAloudVerdict({ ...up, askedAudio: false, status: 204, type: '', played: false, kokoroLines: [], cliLines: [`af_heart\t${line}`] });
  assert.match(cli.problem, /^the room ran the read-aloud CLI.*never asked for audio.*answered 204.*silent no-op/);
  assert.match(readAloudVerdict({ ...up, cliLines: ['x'] }).problem, /read-aloud CLI/);
  assert.match(readAloudVerdict({ ...up, status: 422, type: '', played: false, uiText: 'Could not read the line aloud.' }).problem, /only said "Could not read/);
  // Timing: a missing POST and a missing answer are different findings.
  assert.match(readAloudVerdict({ ...up, timeout: 'request', status: null }).problem, /no POST/);
  assert.match(readAloudVerdict({ ...up, timeout: 'response', status: null }).problem, /within 20 s/);
});

test('the stand-in Kokoro answers POST /tts with a WAV the room accepts, logs the text, and can go down', async () => {
  const wave = silentWave(100);
  assert.equal(wave.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wave.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wave.readUInt32LE(4), wave.length - 8);
  assert.equal(wave.readUInt32LE(40), wave.length - 44);
  assert.equal(wave.readUInt16LE(20), 1, 'PCM');
  const kokoro = await fakeKokoro();
  try {
    assert.match(kokoro.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await fetch(`${kokoro.url}/tts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hello there.', voice: 'af_heart' }) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/wav');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
    assert.deepEqual(kokoro.lines, [{ text: 'Hello there.', voice: 'af_heart' }]);
    await kokoro.down();
    await assert.rejects(fetch(`${kokoro.url}/tts`, { method: 'POST', body: '{}' }));
    await kokoro.up();
    assert.equal((await fetch(`${kokoro.url}/tts`, { method: 'POST', body: '{}' })).status, 200);
  } finally { await kokoro.close(); }
});

test('sweep fix: a streamed Kokoro WAV gets its real sizes before the paper plays it', () => {
  const bytes = new Uint8Array(silentWave(10)).buffer;
  const view = new DataView(bytes);
  view.setUint32(4, 0xffffffff, true);
  view.setUint32(40, 0xffffffff, true);
  fixWaveSizes(bytes);
  assert.equal(view.getUint32(4, true), bytes.byteLength - 8);
  assert.equal(view.getUint32(40, true), bytes.byteLength - 44);
  // A complete WAV is left alone.
  const whole = new Uint8Array(silentWave(10)).buffer;
  const before = Buffer.from(whole).toString('hex');
  assert.equal(Buffer.from(fixWaveSizes(whole)).toString('hex'), before);
});

test('owners come from open PR file lists; tables escape pipes and merge repeats', () => {
  const owned = parseOwned('248 src/ui/chat-archive.js\n118 src/api/lane12-voice.js\n252 src/ui/wave/nav/index.js\n\n');
  assert.equal(ownerFor('src/ui/chat-archive.js', owned), '#248');
  assert.equal(ownerFor('src/ui/wave/', owned), '#252');
  assert.equal(ownerFor('src/ui/steer.js', owned), 'unowned');
  assert.equal(ownerFor(null, owned), 'unowned');
  const merged = mergeFindings([
    { severity: 'warn', control: 'B', view: 'home', size: '390x844', problem: 'p' },
    { severity: 'error', control: 'A|x', view: 'home', size: '1280x900', problem: 'dead' },
    { severity: 'error', control: 'A|x', view: 'thread', size: '390x844', problem: 'dead' },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].view, 'home, thread');
  assert.equal(merged[0].size, '1280x900, 390x844');
  const table = findingsTable(merged);
  assert.match(table, /A\\\|x/);
  assert.equal(table.split('\n').length, 4);
});

test('every required surface is a view with its own setup; the deadline is 1 s', () => {
  assert.equal(WINDOW_MS, 1000);
  for (const name of REQUIRED_VIEWS) assert.ok(VIEWS[name], name);
  for (const name of ['artifact', 'archive', 'shelf-archive', 'settings']) {
    assert.equal(VIEWS[name].surface, true, name);
    assert.equal(typeof VIEWS[name].setup, 'function', name);
    assert.notEqual(VIEWS[name].scope, 'body', name);
  }
  assert.equal(parseArgs([]).maxClicks, 400);
});

test('after quick moves the page must settle consistent: mode matches the address, the right view shows, no veil', () => {
  assert.equal(isWorkHash('#/acp'), true);
  assert.equal(isWorkHash('#/threads/smoke-a'), true);
  assert.equal(isWorkHash('#/inbox'), true);
  for (const hash of ['', '#/', '#/agents/claude', '#/acpx']) assert.equal(isWorkHash(hash), false, hash);
  const good = { hash: '#/acp', mode: 'work', work: true, home: false, artifact: false, veil: false };
  assert.deepEqual(settledProblems(good), []);
  assert.deepEqual(settledProblems({ hash: '#/', mode: 'place', work: false, home: true, artifact: true, veil: false }), []);
  assert.match(settledProblems({ ...good, mode: 'place' }).join(), /mode place does not match the address #\/acp/);
  assert.match(settledProblems({ ...good, artifact: true }).join(), /Artifact Room is still open in Work/);
  assert.match(settledProblems({ ...good, work: false }).join(), /no Work view/);
  assert.match(settledProblems({ ...good, veil: true }).join(), /veil stayed on/);
  assert.match(settledProblems({ hash: '#/', mode: 'place', work: true, home: false, artifact: false }).join(), /home does not show/);
});

test('Chrome always gets the keychain-safe flags and stays on loopback', () => {
  assert.ok(CHROME_FLAGS.includes('--use-mock-keychain'));
  assert.ok(CHROME_FLAGS.includes('--password-store=basic'));
  assert.ok(CHROME_FLAGS.includes('--headless=new'));
  // Normal autoplay policy: sound needs a real click's user activation.
  assert.ok(!CHROME_FLAGS.some((f) => f.startsWith('--autoplay-policy')));
  assert.ok(CHROME_FLAGS.some((f) => f.startsWith('--host-resolver-rules=') && f.includes('EXCLUDE 127.0.0.1')));
  assert.equal(findChrome({ CHROME_PATH: '/x/chrome' }), '/x/chrome');
  // The scratch room refuses to start when any seat CLI resolves on its PATH.
  assert.ok(SEAT_CLIS.includes('claude') && SEAT_CLIS.includes('codex'));
  assert.equal(seatOnPath('/a:/b', (f) => f === '/b/codex'), '/b/codex');
  assert.equal(seatOnPath('/a:/b', () => false), null);
  assert.equal(findChrome({}, () => false), null);
  const opts = parseArgs(['--label', 'main', '--sizes', '390x844', '--views', 'home,thread']);
  assert.deepEqual(opts.sizes, [{ width: 390, height: 844, mobile: true }]);
  assert.deepEqual(opts.views, ['home', 'thread']);
  assert.throws(() => parseArgs(['--nope']), /unknown flag/);
});

test('sweep fix: the Honest Now inbox link knows when it is the page you are on', () => {
  assert.equal(isCurrentInbox('#/inbox'), true);
  for (const hash of ['', '#/', '#/inbox/x', '#/threads/inbox']) assert.equal(isCurrentInbox(hash), false, hash);
});

test('the sweep tells its own Chrome running short from a room failure, times effects in the page, and reports checks it could not run', () => {
  for (const e of ['net::ERR_INSUFFICIENT_RESOURCES', 'net::ERR_OUT_OF_MEMORY']) assert.ok(INFRA_NET.test(e), e);
  for (const e of ['net::ERR_CONNECTION_REFUSED', 'net::ERR_FAILED', 'net::ERR_BLOCKED_BY_CLIENT']) assert.ok(!INFRA_NET.test(e), e);
  // 950 ms after the input event is inside the line, whatever the polling saw; ambient changes do not count.
  const obs = { inputT: 1000, mutationAt: { 'div#clock@title': 1100, 'button@aria-pressed': 1950, 'p+': 2100 } };
  assert.equal(firstEffectMs(obs, { muts: new Set(['div#clock@title']) }), 950);
  assert.equal(firstEffectMs({ ...obs, inputT: null }), null);
  assert.equal(firstEffectMs({ inputT: 5, mutationAt: { 'x@data-qa-field': 9 } }), null);
  const md = reportMarkdown({ label: 'x', root: '/r', coverage: [], findings: [], errors: 0, stubbed: [], load: { start: [1], end: [1], cpus: 8 }, ms: 1,
    transitions: [{ view: 'transitions', size: '1280x900', via: 'Backquote checks', notRun: 'no crossing in this build (W1-crossing)', problems: [] }] });
  assert.match(md, /\| Backquote checks \| 1280x900 \| no crossing in this build \(W1-crossing\) \|/);
});

const chrome = findChrome();
test('the sweep runs end to end on the entrance in headless Chrome', { skip: chrome ? false : 'no Chrome on this machine', timeout: 120000 }, async () => {
  const result = await run(parseArgs(['--label', 'test', '--views', 'entrance', '--sizes', '1280x900']), () => {});
  assert.equal(result.coverage.length, 1);
  const enter = result.coverage[0].log.find((entry) => /enter/i.test(entry.name));
  assert.ok(enter, `Enter was clicked: ${JSON.stringify(result.coverage[0].log)}`);
  assert.ok(enter.signals.length > 0, 'Enter did something');
  // Both canaries behaved: the handlerless one read dead, the wired one alive through a trusted click.
  assert.ok(!result.findings.some((f) => /detector unreliable/.test(f.problem)), JSON.stringify(result.findings));
  // Enter works. On a machine busier than its CPU count a late first effect is the machine, not Enter.
  const busy = result.load.start[0] > result.load.cpus;
  const enterErrors = result.findings.filter((f) => f.severity === 'error' && f.control === 'Enter' && !(busy && /^too slow/.test(f.problem)));
  assert.deepEqual(enterErrors, [], JSON.stringify(result.findings));
});

// The review's fixture: three look-alike buttons where the third is dead, a control that answers after
// 1.65 s, and a link to another loopback port. Every one is clicked; the dead one and the late one fail.
const FIXTURE_PAGE = `<!doctype html><html class="tableau-open"><meta charset="utf-8"><body><main id="tableau">
  <button id="tableau-enter" type="button" onclick="this.setAttribute('aria-pressed', 'true')">Enter</button>
  <div id="cards">
    <button type="button" onclick="this.setAttribute('aria-pressed', 'true')">Card one</button>
    <button type="button" onclick="this.setAttribute('aria-pressed', 'true')">Card two</button>
    <button type="button">Card three does nothing</button>
  </div>
  <button type="button" onclick="setTimeout(() => this.setAttribute('aria-pressed', 'true'), 1650)">Late control</button>
  <a href="http://127.0.0.1:9/page">Shelf page</a>
  <div id="rows"><button type="button" onclick="this.parentNode.append(this.cloneNode(true))">Add row</button></div>
</main></body></html>`;
// The fixture room starts once and then refuses, so the second view's room never comes up: the findings
// from the first view and the report must survive that.
test('the sweep clicks every look-alike control, fails a dead one and one slower than 1 s, clicks a link to another local port, ends on controls it grows itself, and keeps its findings when a later room will not start', { skip: findChrome() ? false : 'no Chrome on this machine', timeout: 240000 }, async () => {
  const root = fs.mkdtempSync(path.join(process.env.QA_TMP || os.tmpdir(), 'fixture-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(root, 'src', 'server.js'), `const page = ${JSON.stringify(FIXTURE_PAGE)};
const started = require('node:path').join(__dirname, '..', 'started');
if (require('node:fs').existsSync(started)) process.exit(1);
require('node:fs').writeFileSync(started, '');
require('node:http').createServer((req, res) => {
  if (req.url !== '/') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'text/html' }).end(page);
}).listen(Number(process.env.PORT), '127.0.0.1');
`);
    const result = await run(parseArgs(['--label', 'fixture', '--root', root, '--views', 'entrance,home', '--sizes', '1280x900']), () => {});
    const cov = result.coverage[0];
    assert.equal(cov.view, 'entrance');
    const clicked = cov.log.map((x) => x.name);
    for (const name of ['Enter', 'Card one', 'Card two', 'Card three does nothing', 'Late control', 'Shelf page', 'Add row']) assert.ok(clicked.includes(name), `${name} was clicked: ${clicked}`);
    assert.deepEqual(cov.left, []);
    // Add row makes another Add row: one copy the sweep made is clicked too (a new row's handler may never
    // have been bound), the rest are listed as grown, and the view still ends.
    assert.equal(clicked.filter((name) => name === 'Add row').length, 2);
    // (The first Add row is re-keyed once a sibling appears, so it can be listed too; it was already clicked.)
    assert.ok(cov.grown.length > 0 && cov.grown.every((x) => x.name === 'Add row'), JSON.stringify(cov.grown));
    const errors = result.findings.filter((f) => f.severity === 'error');
    assert.ok(errors.some((f) => f.control === 'Card three does nothing' && /dead control/.test(f.problem)), JSON.stringify(errors));
    assert.ok(errors.some((f) => f.control === 'Late control' && /too slow: first visible effect after \d+ ms; the limit is 1000 ms/.test(f.problem)), JSON.stringify(errors));
    assert.ok(!errors.some((f) => /Card (one|two)|Shelf page/.test(f.control)), JSON.stringify(errors));
    assert.equal(result.ok, false);
    const shelf = cov.log.find((x) => x.name === 'Shelf page');
    assert.ok(shelf.signals.length > 0, 'the other-port link did something (its load was recorded and blocked)');
    // The second room never started: that is reported, and the entrance findings above are still here.
    assert.ok(errors.some((f) => f.view === 'home' && /the room exited \(1\) before it answered/.test(f.problem)), JSON.stringify(errors));
    assert.ok(errors.some((f) => f.view === 'home' && /required surface home was never swept/.test(f.problem)), JSON.stringify(errors));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Review v3's fixture: two controls that arrive 2.5 s after load, a link whose click makes the sweep reload
// the view (so they are gone again for 2.5 s), a Load more that appends a row whose Open has no handler, and
// controls that answer at 950 ms and 1,050 ms. None may drop out of the count.
const LATE_PAGE = `<!doctype html><html class="tableau-open"><meta charset="utf-8"><body><main id="tableau">
  <button id="tableau-enter" type="button" onclick="this.setAttribute('aria-pressed', 'true')">Enter</button>
  <ul id="rows"><li><button type="button" onclick="this.setAttribute('aria-pressed', 'true')">Open</button></li></ul>
  <button type="button" onclick="const li = document.createElement('li'); li.innerHTML = '<button type=button>Open</button>'; document.getElementById('rows').append(li); this.setAttribute('aria-pressed', 'true')">Load more</button>
  <button type="button" onclick="setTimeout(() => this.setAttribute('aria-pressed', 'true'), 950)">At 950</button>
  <button type="button" onclick="setTimeout(() => this.setAttribute('aria-pressed', 'true'), 1050)">At 1050</button>
  <a href="http://127.0.0.1:9/page">Shelf page</a>
  <div id="late"></div>
</main>
<script>setTimeout(() => { document.getElementById('late').innerHTML = '<button type=button onclick="this.setAttribute(\\'aria-pressed\\', \\'true\\')">Arrives late ok</button><button type=button>Arrives late dead</button>'; }, 2500);</script>
</body></html>`;
test('the sweep waits for controls that a reload takes away, clicks one copy of a grown row, and times the 1 s line in the page', { skip: findChrome() ? false : 'no Chrome on this machine', timeout: 240000 }, async () => {
  const root = fs.mkdtempSync(path.join(process.env.QA_TMP || os.tmpdir(), 'fixture-late-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(root, 'src', 'server.js'), `const page = ${JSON.stringify(LATE_PAGE)};
require('node:http').createServer((req, res) => {
  if (req.url !== '/') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'text/html' }).end(page);
}).listen(Number(process.env.PORT), '127.0.0.1');
`);
    const result = await run(parseArgs(['--label', 'fixture-late', '--root', root, '--views', 'entrance', '--sizes', '1280x900']), () => {});
    const cov = result.coverage[0];
    const clicked = cov.log.map((x) => x.name);
    for (const name of ['Arrives late ok', 'Arrives late dead', 'Load more', 'At 950', 'At 1050', 'Shelf page']) assert.ok(clicked.includes(name), `${name} was clicked: ${clicked}`);
    assert.ok(cov.restores >= 1, 'the Shelf page click made the sweep reload the view');
    assert.deepEqual(cov.left, []);
    const errors = result.findings.filter((f) => f.severity === 'error');
    assert.ok(errors.some((f) => f.control === 'Arrives late dead' && /dead control/.test(f.problem)), JSON.stringify(errors));
    // The row Load more added has an Open with no handler: one grown copy is clicked, and it is dead.
    assert.ok(errors.some((f) => f.control === 'Open' && /dead control/.test(f.problem)), JSON.stringify(errors));
    assert.ok(errors.some((f) => f.control === 'At 1050' && /too slow/.test(f.problem)), JSON.stringify(errors));
    // Timed in the page from the click's own input event, 950 ms is inside the line (unless the machine is busier than its CPUs).
    if (result.load.start[0] <= result.load.cpus) assert.ok(!errors.some((f) => f.control === 'At 950'), JSON.stringify(errors));
    assert.ok(!errors.some((f) => f.control === 'Arrives late ok'), JSON.stringify(errors));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Review v3: a burst of net::ERR_INSUFFICIENT_RESOURCES from the sweep's own Chrome was reported as room
// findings. A page that floods Chrome with held requests makes the same failure on demand.
const FLOOD_PAGE = `<!doctype html><html class="tableau-open"><meta charset="utf-8"><body><main id="tableau">
  <button id="tableau-enter" type="button" onclick="this.setAttribute('aria-pressed', 'true')">Enter</button>
  <button type="button" onclick="for (let i = 0; i < 4000; i++) fetch('/hang?' + i).catch(() => {}); this.setAttribute('aria-pressed', 'true')">Flood</button>
</main></body></html>`;
test('when the sweep\'s own Chrome runs out of resources, the view is swept again in a fresh tab and nothing is blamed on the room', { skip: findChrome() ? false : 'no Chrome on this machine', timeout: 240000 }, async () => {
  const root = fs.mkdtempSync(path.join(process.env.QA_TMP || os.tmpdir(), 'fixture-flood-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(root, 'src', 'server.js'), `const page = ${JSON.stringify(FLOOD_PAGE)};
const held = [];
require('node:http').createServer((req, res) => {
  if (req.url.startsWith('/hang')) { held.push(res); return; }
  if (req.url !== '/') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'text/html' }).end(page);
}).listen(Number(process.env.PORT), '127.0.0.1');
`);
    const lines = [];
    const result = await run(parseArgs(['--label', 'fixture-flood', '--root', root, '--views', 'entrance', '--sizes', '1280x900']), (l) => lines.push(l));
    assert.ok(result.infra.some((x) => x.error === 'net::ERR_INSUFFICIENT_RESOURCES' && x.count > 0), JSON.stringify(result.infra));
    assert.ok(lines.some((l) => /sweeping the view again in a fresh tab/.test(l)), lines.join('\n'));
    assert.ok(!result.findings.some((f) => /ERR_INSUFFICIENT_RESOURCES/.test(f.problem) && f.owner !== 'W1-QA'), JSON.stringify(result.findings));
    // Flood floods every time, so the second sweep is marked invalid: one W1-QA finding, nothing for the room.
    assert.deepEqual(result.findings.map((f) => f.owner), ['W1-QA'], JSON.stringify(result.findings));
    assert.match(result.findings[0].problem, /^run invalid for this view/);
    assert.equal(result.coverage.length, 1);
    assert.ok(result.coverage[0].invalid);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Real-browser regressions for the bugs this lane fixed. Each opens a seeded scratch room in headless Chrome.
const inRoom = (name, fn, extra = {}) => test(name, { skip: chrome ? false : 'no Chrome on this machine', timeout: 120000 }, async () => {
  const room = await openRoom(extra);
  try { await fn(room); } finally { await room.close(); }
});

inRoom('regression: on the inbox, the Honest Now inbox link is marked current and a click takes focus to the inbox heading', async (room) => {
  await room.goto('/#/inbox', `(() => { const e = document.querySelector('#view-room-inbox'); return !!e && e.checkVisibility(); })()`);
  const link = '#now-strip [data-now-part="inbox"]';
  await room.waitFor(`document.querySelector('${link}')?.checkVisibility()`);
  assert.equal(await room.eval(`document.querySelector('${link}').getAttribute('aria-current')`), 'page');
  await room.click(link);
  await room.waitFor(`document.activeElement?.id === 'room-inbox-title'`);
  assert.equal(await room.eval('location.hash'), '#/inbox');
  // Anywhere else the link is an ordinary link again.
  await room.eval('location.hash = "#/"');
  await room.waitFor(`!document.querySelector('${link}').hasAttribute('aria-current')`);
});

const paperReady = `(() => { const e = document.querySelector('.away-paper-read'); return !!e && e.checkVisibility(); })()`;
const enterHome = async (room) => {
  await room.goto('/', `document.readyState === 'complete' && !!globalThis.__qa`);
  await room.waitFor(`(() => { const e = document.querySelector('#tableau-enter'); return !e || !e.checkVisibility() || (e.click(), true); })()`);
  await room.waitFor(paperReady, 15000);
};

const paperIdle = `document.querySelector('.away-paper-read')?.textContent === 'Read it to me'`;
const paperLines = async (room) => room.eval(`fetch('/api/house/while-away').then((r) => r.json()).then((j) => j.readAloud)`);

inRoom('regression: Read it to me asks for Kokoro audio and plays every line, with no autoplay override', async (room) => {
  await enterHome(room);
  const text = await paperLines(room);
  await room.click('.away-paper-read');
  await room.waitFor('globalThis.__qa.playing > 0');
  await room.waitFor(paperIdle, 20000);
  assert.equal(await room.eval(`document.querySelector('.away-paper-status')?.textContent.trim() ?? ''`), '');
  assert.equal(await room.eval('globalThis.__qa.playFailed'), 0);
  assert.equal(await room.eval('globalThis.__qa.speech.length'), 0, 'no Web Speech while Kokoro answers');
  const sent = room.speakCalls.map((c) => JSON.parse(c.body));
  assert.ok(sent.length > 1, 'the whole paper, not one line');
  assert.equal(sent[0].agent, 'grok');
  assert.ok(text.startsWith(sent[0].text), `${sent[0].text} opens the paper`);
  for (const c of room.speakCalls) assert.match(c.headers.accept, /audio\/wav/);
  assert.deepEqual(room.stubbed, [], 'nothing else wrote');
}, { onSpeak: () => ({ status: 200, type: 'audio/wav', body: silentWave(150) }) });

inRoom('regression: Read it to me falls back to Web Speech, line by line, when the room answers 503', async (room) => {
  await enterHome(room);
  await room.click('.away-paper-read');
  await room.waitFor(paperIdle, 20000);
  const spoken = await room.eval('globalThis.__qa.speech');
  assert.deepEqual(spoken, room.speakCalls.map((c) => JSON.parse(c.body).text), 'each line the room could not voice is spoken by the browser');
  assert.ok(spoken.length > 1);
  assert.equal(await room.eval(`document.querySelector('.away-paper-status')?.textContent.trim() ?? ''`), '');
}, { onSpeak: () => ({ status: 503, body: JSON.stringify({ error: 'Local speech is unavailable.', fallback: true }) }) });

inRoom('regression: a sound started on a suspended audio context counts as silent, never as played', async (room) => {
  await room.goto('/', `document.readyState === 'complete' && !!globalThis.__qa`);
  const before = await room.eval('({ playing: __qa.playing, silent: __qa.silent })');
  // No click, so no user activation: under Chrome's normal autoplay policy the context stays suspended.
  const state = await room.eval(`(() => { const c = new AudioContext(); const s = c.createBufferSource();
    s.buffer = c.createBuffer(1, 24000, 24000); s.connect(c.destination); s.start(); return c.state; })()`);
  assert.equal(state, 'suspended');
  await room.waitFor(`__qa.silent > ${before.silent}`);
  assert.equal(await room.eval('__qa.playing'), before.playing, 'a start whose clock never moved is not playback');
});

const workMode = `document.documentElement.dataset.roomMode === 'work'`;
inRoom('regression: Read it to me stops when the room crosses into Work, and plays nothing there', async (room) => {
  await enterHome(room);
  await room.click('.away-paper-read');
  await room.waitFor('globalThis.__qa.playing > 0', 10000);
  assert.equal(await room.eval(`document.querySelector('.away-paper-read').textContent`), 'Stop');
  // A real click on the Honest Now inbox link: the move into Work.
  const link = '#now-strip [data-now-part="inbox"]';
  await room.waitFor(`document.querySelector('${link}')?.checkVisibility()`);
  await room.click(link);
  await room.waitFor(workMode);
  await room.waitFor(`__qa.stops > 0 && ${paperIdle}`, 2000);
  const calls = room.speakCalls.length;
  const starts = await room.eval('__qa.starts.length');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(room.speakCalls.length, calls, 'no further line was asked for in Work');
  assert.equal(await room.eval('__qa.starts.length'), starts, 'no further sound started in Work');
  // A click on the paper while in Work reads nothing.
  if (await room.eval(paperReady)) {
    await room.click('.away-paper-read');
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(room.speakCalls.length, calls);
    assert.equal(await room.eval('__qa.starts.length'), starts);
    assert.equal(await room.eval(paperIdle), true);
  }
}, { onSpeak: () => ({ status: 200, type: 'audio/wav', body: silentWave(3000) }) });

inRoom('regression: a Ctrl, Cmd, Shift or Alt click on the current inbox link is left to the browser', async (room) => {
  await room.goto('/#/inbox', `(() => { const e = document.querySelector('#view-room-inbox'); return !!e && e.checkVisibility(); })()`);
  const link = '#now-strip [data-now-part="inbox"]';
  await room.waitFor(`document.querySelector('${link}')?.checkVisibility()`);
  await room.eval(`(() => { globalThis.__prevented = []; addEventListener('click', (e) => { __prevented.push(e.defaultPrevented); e.preventDefault(); }); })()`);
  // Ctrl, Meta, Shift, Alt. The test's own window listener stops the browser opening a tab afterwards.
  for (const modifiers of [2, 4, 8, 1]) await room.click(link, { modifiers });
  assert.deepEqual(await room.eval('__prevented'), [false, false, false, false]);
  assert.notEqual(await room.eval('document.activeElement?.id'), 'room-inbox-title');
  await room.click(link);
  assert.deepEqual(await room.eval('__prevented'), [false, false, false, false, true], 'a plain click is still taken to the heading');
});
