import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.join(import.meta.dirname, '..');
const script = path.join(root, 'scripts', 'text-qa.mjs');
const qa = await import(script);
const { HOST } = await import('../src/server.js');

// elements[i] = { sel, parent, control, row, header, item, allow, inFocus, excluded, floating }
const el = (parent, extra = {}) => ({ sel: `#e${extra.n ?? ''}`, parent, control: false, row: false, header: false, item: false, allow: null, inFocus: true, excluded: false, floating: false, ...extra });
const line = (rect, vis = rect) => ({ raw: rect, vis });
const text = (id, words, rect, clip = null) => ({ el: id, text: words, lines: [line(rect)], clip });

test('line fragments on one line merge; separate lines stay separate', () => {
  assert.deepEqual(qa.mergeLineRects([[0, 0, 10, 10], [12, 1, 30, 11], [0, 20, 8, 30]]), [[0, 0, 30, 11], [0, 20, 8, 30]]);
});

test('overlap: more than 2px both ways is reported, 2px is not', () => {
  const elements = [el(null), el(0), el(0)];
  const hit = qa.findOverlaps([{ el: 1, text: 'Inbox', rect: [0, 0, 50, 20] }, { el: 2, text: 'Agents', rect: [47, 17, 90, 40] }], elements);
  assert.equal(hit.length, 1);
  assert.deepEqual(hit[0].detail.overlapPx, [3, 3]);
  const touch = qa.findOverlaps([{ el: 1, text: 'Inbox', rect: [0, 0, 50, 20] }, { el: 2, text: 'Agents', rect: [48, 0, 90, 20] }], elements);
  assert.deepEqual(touch, [], 'a 2px kerning touch is not an overlap');
  const tall = qa.findOverlaps([{ el: 1, text: 'a', rect: [0, 0, 50, 20] }, { el: 2, text: 'b', rect: [10, 18, 40, 40] }], elements);
  assert.deepEqual(tall, [], 'stacked lines that share 2px of leading are not an overlap');
});

test('overlap: ancestor and descendant, the same element, and allowlisted art are excluded', () => {
  const elements = [el(null), el(0), el(1), el(0, { allow: 'drawn scene' }), el(3), el(0)];
  const box = (id) => ({ el: id, text: `t${id}`, rect: [0, 0, 40, 20] });
  assert.deepEqual(qa.findOverlaps([box(1), box(2)], elements), [], 'a parent line and its own child');
  assert.deepEqual(qa.findOverlaps([box(1), box(1)], elements), [], 'two lines of one element');
  assert.deepEqual(qa.findOverlaps([box(4), box(5)], elements), [], 'inside an allowlisted subtree');
  assert.equal(qa.findOverlaps([box(2), box(5)], elements).length, 1);
  assert.ok(qa.OVERLAP_ALLOW.every(([sel, why]) => sel && why.length > 10), 'every allowlist entry says why');
  assert.ok(qa.ALIGN_ALLOW.every(([sel, why]) => sel && why.length > 10), 'every align exclusion says why');
});

test('covered: words under a fixed picture are an overlap', () => {
  const texts = [{ el: 1, text: 'Point, do not repeat.', lines: [{ raw: [0, 0, 90, 20], vis: null, coveredBy: 'button.banner-pop', at: [0, 0, 90, 20] }], clip: null }];
  const [hit] = qa.findCovered(texts);
  assert.equal(hit.kind, 'overlap');
  assert.equal(hit.detail.coveredBy, 'button.banner-pop');
  assert.deepEqual(qa.findCovered([text(1, 'fine', [0, 0, 9, 9])]), []);
});

test('duplicate: the same words twice in one control, row or header', () => {
  const elements = [el(null), el(0, { header: true }), el(1), el(1)];
  const found = qa.findDuplicateLabels([text(2, 'Claude Hub', [0, 0, 80, 20]), text(3, ' claude  hub ', [90, 0, 160, 20])], elements);
  assert.equal(found.length, 1);
  assert.equal(found[0].detail.form, 'twice-in-slot');
  assert.equal(found[0].text, 'Claude Hub');
});

test('duplicate: list rows may repeat, short and numeric strings never count, big regions are not slots', () => {
  // header > list > [item > "Restore", item > "Restore"]
  const listed = [el(null, { header: true }), el(0), el(1, { item: true }), el(2), el(1, { item: true }), el(4)];
  assert.deepEqual(qa.findDuplicateLabels([text(3, 'Restore', [0, 0, 9, 9]), text(5, 'Restore', [0, 20, 9, 29])], listed), []);
  // a list item that is not split from a label outside the items still counts
  const mixed = [el(null, { header: true }), el(0, { item: true }), el(1), el(0)];
  assert.equal(qa.findDuplicateLabels([text(2, 'Idea', [0, 0, 9, 9]), text(3, 'Idea', [0, 20, 9, 29])], mixed).length, 1);
  const row = [el(null, { row: true }), el(0), el(0)];
  assert.deepEqual(qa.findDuplicateLabels([text(1, 'x', [0, 0, 9, 9]), text(2, 'x', [20, 0, 29, 9])], row), [], 'one character');
  assert.deepEqual(qa.findDuplicateLabels([text(1, '14:00', [0, 0, 9, 9]), text(2, '14:00', [20, 0, 29, 9])], row), [], 'no letters');
  const filler = text(0, 'x'.repeat(200), [0, 40, 9, 49]);
  assert.deepEqual(qa.findDuplicateLabels([filler, text(1, 'Open', [0, 0, 9, 9]), text(2, 'Open', [20, 0, 29, 9])], row), [], 'a layout region is not a row');
});

test('repeated phrase: "Inbox Inbox" is one phrase said twice; real words are not', () => {
  assert.equal(qa.repeatedPhrase('Inbox Inbox'), 'inbox');
  assert.equal(qa.repeatedPhrase('Agent Room · Agent Room'), 'agent room');
  assert.equal(qa.repeatedPhrase('InboxInbox'), 'inbox');
  for (const fine of ['Agent Room', 'bonbon', '1010', '12 12', 'Open asks', 'ha']) assert.equal(qa.repeatedPhrase(fine), null, fine);
});

test('repeated phrase: only the deepest element, and not when a slot duplicate already covers it', () => {
  const elements = [el(null), el(0), el(1)];
  const texts = [text(2, 'Inbox Inbox', [0, 0, 90, 20])];
  const found = qa.findRepeatedPhrases(texts, elements);
  assert.equal(found.length, 1);
  assert.equal(found[0].els[0], 2);
  assert.deepEqual(qa.findRepeatedPhrases(texts, elements, new Set([2])), []);
  assert.deepEqual(qa.findRepeatedPhrases([text(2, 'Inbox Inbox', [0, 0, 90, 20], null)].map((t) => ({ ...t, lines: [line(t.lines[0].raw, null)] })), elements), [], 'off-screen text');
});

test('clipped: cut text is reported unless ellipsis, a title with the words, or fully hidden', () => {
  const clip = { x: [0, 100], y: null, ellipsis: false, label: null, by: '.cell' };
  const cut = { el: 1, text: 'A long project name', lines: [line([0, 0, 140, 20], [0, 0, 100, 20])], clip };
  const [hit] = qa.findClipped([cut]);
  assert.equal(hit.kind, 'clipped');
  assert.equal(hit.detail.hiddenPx, 40);
  assert.deepEqual(qa.findClipped([{ ...cut, clip: { ...clip, ellipsis: true } }]), [], 'ellipsis');
  assert.deepEqual(qa.findClipped([{ ...cut, clip: { ...clip, label: 'A long project name' } }]), [], 'title carries the words');
  assert.equal(qa.findClipped([{ ...cut, clip: { ...clip, label: 'Project' } }]).length, 1, 'a label without the words does not exempt');
  assert.deepEqual(qa.findClipped([{ ...cut, lines: [line([200, 0, 240, 20], null)] }]), [], 'a closed drawer');
  assert.deepEqual(qa.findClipped([{ ...cut, lines: [line([0, 0, 101, 20], [0, 0, 100, 20])] }]), [], '1px is rounding');
  assert.equal(qa.clippedBy([0, 0, 10, 30], { x: null, y: [0, 24] }), 6);
});

test('misaligned: peers on one visual line share height and baseline; wrapped rows are not compared', () => {
  const c = (n, rect, baseline = null) => ({ el: n, row: 9, rect, baseline, text: `c${n}` });
  const [height] = qa.findMisaligned([c(1, [0, 0, 80, 38]), c(2, [90, 2, 160, 36])], { minHeight: 32 });
  assert.equal(height.detail.metric, 'height');
  assert.deepEqual(qa.findMisaligned([c(1, [0, 0, 80, 38]), c(2, [90, 0, 160, 36])], { minHeight: 32 }), [], '2px is within tolerance');
  const base = qa.findMisaligned([c(1, [0, 0, 80, 36], 24), c(2, [90, 0, 160, 36], 27.5)], { minHeight: 32 });
  assert.deepEqual(base.map((f) => f.detail.metric), ['baseline']);
  assert.deepEqual(qa.findMisaligned([c(1, [0, 0, 80, 36]), c(2, [0, 40, 80, 70])], { minHeight: 20 }), [], 'wrapped onto the next line');
  assert.deepEqual(qa.findMisaligned([{ ...c(1, [0, 0, 80, 36]), row: 1 }, { ...c(2, [90, 0, 160, 30]), row: 2 }], { minHeight: 20 }), [], 'different rows');
});

test('small control: below 32px on desktop, below 44px on touch', () => {
  const button = { el: 1, row: null, rect: [0, 0, 60, 36], baseline: null, text: 'Keep' };
  assert.deepEqual(qa.findMisaligned([button], { minHeight: qa.MIN_HEIGHT.desktop }), []);
  const [small] = qa.findMisaligned([button], { minHeight: qa.MIN_HEIGHT.touch });
  assert.equal(small.kind, 'small-control');
  assert.deepEqual(small.detail, { height: 36, min: 44 });
});

test('scope: a finding counts in the section it touches, and floating layers count for overlaps', () => {
  const elements = [el(null, { inFocus: false }), el(0, { inFocus: true }), el(0, { inFocus: false }), el(0, { inFocus: false, floating: true }), el(0, { inFocus: true, excluded: true })];
  assert.ok(qa.inScope(elements, { kind: 'duplicate', els: [1, 2] }));
  assert.ok(!qa.inScope(elements, { kind: 'duplicate', els: [2, 3] }));
  assert.ok(qa.inScope(elements, { kind: 'overlap', els: [2, 3] }));
  assert.ok(!qa.inScope(elements, { kind: 'clipped', els: [4] }), 'a region another section scans');
});

test('arguments: defaults cover every section and the three viewports; bad flags are refused', () => {
  const opts = qa.parseArgs([], 'stamp');
  assert.deepEqual(opts.sections, [...Object.keys(qa.SECTIONS), ...Object.keys(qa.UNREACHABLE)]);
  // The three defaults, plus 1024x768 because the header sections ask for it (only they run there).
  assert.deepEqual(opts.viewports.map((v) => [v.name, v.mobile]), [['1280x900', false], ['1600x1000', false], ['390x844', true], ['1024x768', false]]);
  assert.equal(opts.viewportsGiven, false);
  assert.equal(opts.hour, 14);
  assert.ok(opts.out.endsWith(path.join('Scratch', 'w1-polish', 'text-qa', 'run-stamp')), 'output stays out of the repo');
  const set = qa.parseArgs(['--out', '/x', '--sections', 'home,palette', '--viewports', '800x600', '--hour', '22', '--port', '4999', '--fail-on', '3']);
  assert.deepEqual([set.out, set.sections, set.viewports[0].name, set.hour, set.port, set.failOn], ['/x', ['home', 'palette'], '800x600', 22, 4999, 3]);
  assert.throws(() => qa.parseArgs(['--sections', 'porch']), /unknown section porch/);
  assert.throws(() => qa.parseArgs(['--viewports', 'wide']), /bad viewport/);
  assert.throws(() => qa.parseArgs(['--hour', '24']), /--hour/);
  assert.throws(() => qa.parseArgs(['--fail-on', '-1']), /bad --fail-on/);
  assert.throws(() => qa.parseArgs(['--out']), /needs a value/);
  assert.throws(() => qa.parseArgs(['--wat']), /unknown flag/);
  assert.ok(qa.UNREACHABLE.settings.includes('no settings'), 'a missing section says why');
});

test('static: Chrome gets the mock keychain and basic password store, and the room binds 127.0.0.1', () => {
  const args = qa.chromeArgs('/tmp/profile');
  for (const flag of ['--headless=new', '--use-mock-keychain', '--password-store=basic', '--user-data-dir=/tmp/profile']) assert.ok(args.includes(flag), flag);
  assert.equal(HOST, '127.0.0.1');
  const source = fs.readFileSync(script, 'utf8');
  assert.match(source, /server\.listen\(opts\.port \?\? 0, HOST,/);
  assert.match(source, /spawn\(chrome, chromeArgs\(profile\)/);
  assert.doesNotMatch(source, /0\.0\.0\.0|listen\([^)]*localhost/);
});

test('placeholder: an empty input whose hint is wider than its content box is clipped', () => {
  const [cut] = qa.findPlaceholderClipped([{ el: 1, text: 'Search projects and threads', rect: [0, 0, 120, 32], textPx: 180.4, roomPx: 104 }]);
  assert.equal(cut.kind, 'clipped');
  assert.deepEqual(cut.detail, { placeholder: true, textPx: 180.4, roomPx: 104 });
  assert.deepEqual(qa.findPlaceholderClipped([{ el: 1, text: 'Search', rect: [0, 0, 120, 32], textPx: 104.6, roomPx: 104 }]), [], '1px is rounding');
});

test('header fit: one row, no child wrapping, the placeholder whole, no sideways scroll', () => {
  assert.equal(qa.lineCount([[0, 0, 50, 18], [60, 1, 90, 19], [0, 20, 40, 38]]), 2);
  assert.equal(qa.lineCount([]), 0);
  const fits = {
    children: [{ sel: '.brand', text: 'Agent Room', rect: [0, 8, 120, 40], lines: [[20, 14, 120, 32]] }, { sel: '#count', text: '7 agents', rect: [130, 14, 200, 34], lines: [[130, 15, 200, 33]] }],
    placeholder: { sel: '#q', text: 'Search projects and threads', rect: [210, 8, 500, 40], textPx: 180, roomPx: 260 },
    scrollWidth: 1280, innerWidth: 1280,
  };
  assert.deepEqual(qa.findHeaderFit(fits), []);
  const broken = {
    children: [
      ...fits.children,
      { sel: '.lane5-asks-health', text: 'Ask count unknown no data yet', rect: [0, 44, 90, 100], lines: [[0, 46, 90, 62], [0, 64, 60, 80], [0, 82, 70, 98]] },
    ],
    placeholder: { ...fits.placeholder, textPx: 190.2, roomPx: 120 },
    scrollWidth: 1300, innerWidth: 1280,
  };
  const problems = qa.findHeaderFit(broken).map((f) => [f.kind, f.selector, f.detail.problem]);
  assert.deepEqual(problems, [
    ['header-fit', '.lane5-asks-health', 'second row'],
    ['header-fit', '.lane5-asks-health', 'wraps'],
    ['header-fit', '#q', 'placeholder cut'],
    ['header-fit', 'html', 'page scrolls sideways'],
  ]);
  assert.equal(qa.findHeaderFit(broken)[1].detail.lines, 3);
  assert.equal(typeof qa.injectHeaderStandIns, 'function');
  assert.deepEqual(qa.SECTIONS.header.viewports, ['1024x768', '1280x900', '1600x1000']);
  assert.match(qa.SECTIONS['header-integrated'].action, /wave-qa-standin/);
});

test('guard: only loopback addresses pass; any other host fails the run, unexpected skips fail --fail-on', () => {
  for (const ok of ['http://127.0.0.1:4310/api', 'ws://127.0.0.1:9222/devtools', 'http://localhost:1/', 'http://[::1]:8/', 'data:text/html,x', 'about:blank']) assert.ok(qa.isLoopback(ok), ok);
  for (const bad of ['https://operator-1.example.net:8447/api/deck', 'http://10.0.0.2/', 'https://fonts.googleapis.com/css']) assert.ok(!qa.isLoopback(bad), bad);
  const report = { total: 3, external: [], unexpectedSkips: 0 };
  assert.equal(qa.exitCode(report), 0);
  assert.equal(qa.exitCode(report, 3), 0);
  assert.equal(qa.exitCode(report, 2), 1);
  assert.equal(qa.exitCode({ ...report, unexpectedSkips: 1 }), 0, 'a reporter without --fail-on');
  assert.equal(qa.exitCode({ ...report, unexpectedSkips: 1 }, 99), 1);
  assert.equal(qa.exitCode({ ...report, external: [{ from: 'server', url: 'https://x.example/' }] }), 1, 'always');
  const built = qa.buildReport({ findings: [], scanned: [], external: [], startedAt: new Date(0), finishedAt: new Date(1000), opts: { hour: 14, viewports: [] },
    skipped: [{ section: 'settings', viewport: '*', reason: 'no view', expected: true }, { section: 'archive', viewport: '390x844', reason: 'not painted' }] });
  assert.equal(built.unexpectedSkips, 1);
  assert.match(qa.reportMarkdown(built), /archive @ 390x844: not painted \(UNEXPECTED\)/);
  assert.match(qa.reportMarkdown(built), /settings @ \*: no view \(expected\)/);
});

const chrome = process.env.CHROME;

test('Chrome: the collector finds planted overlap, duplicate, clipped and misaligned text', { skip: !chrome, timeout: 60_000 }, async () => {
  const { Tab } = await import('../scripts/shots.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'text-qa-plant-'));
  const browser = spawn(chrome, qa.chromeArgs(path.join(dir, 'chrome')), { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    const portFile = path.join(dir, 'chrome', 'DevToolsActivePort');
    for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const pages = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(pages.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false });
    // #under sits beneath a solid fixed plate that takes no pointer events (elementsFromPoint cannot see it).
    const html = `<!doctype html><body style="font:16px/18px sans-serif;margin:0 20px">
      <div style="position:fixed;top:0;left:0;width:400px;height:24px;background:#111;pointer-events:none"></div>
      <main id="m">
        <p id="under" style="margin:0;padding:4px 0">Under the plate</p>
        <div style="position:relative;height:40px"><span>First label</span><span style="position:absolute;left:10px;top:2px">Second label</span></div>
        <input style="width:90px;font:14px sans-serif" placeholder="Search projects and threads">
        <header><h2>Claude Hub</h2><span class="badge">Claude Hub</span></header>
        <p id="cut" style="width:80px;overflow:hidden;white-space:nowrap">A long project name here</p>
        <p style="width:80px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">A long project name here</p>
        <div style="display:flex;align-items:center;gap:8px"><button style="height:40px">Keep</button><button style="height:32px">Drop</button></div>
        <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Claude Hub</span>
        <details><summary style="padding:8px">More</summary><p>Hidden body</p><p>Hidden body</p></details>
      </main>
      <header class="room-header"><div class="top" style="display:flex;flex-wrap:wrap;gap:8px;width:420px">
        <strong>Agent Room</strong><input id="q" style="width:120px;font:14px sans-serif" placeholder="Search projects and threads">
        <span style="width:200px">Open asks</span><p style="margin:0;width:90px">Ask count unknown, no data yet</p>
      </div></header></body>`;
    await tab.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(html)}` });
    for (let i = 0; i < 50 && !(await tab.eval("!!document.getElementById('cut')")); i++) await new Promise((r) => setTimeout(r, 100));
    const data = await tab.eval(`(${qa.collectInPage})(${JSON.stringify({ root: '#m', allow: [], alignAllow: [], exclude: [] })})`);
    const found = qa.detect(data, { minHeight: 32 });
    const kinds = (kind) => found.filter((f) => f.kind === kind);
    assert.deepEqual(kinds('overlap').map((f) => f.text), ['First label | Second label', 'Under the plate'], JSON.stringify(found));
    assert.match(kinds('overlap')[1].detail.coveredBy, /div/, 'the pointer-transparent plate is named');
    assert.deepEqual(kinds('duplicate').map((f) => f.text), ['Claude Hub'], 'the .sr copy and the closed <details> body are not painted');
    assert.deepEqual(kinds('clipped').map((f) => [f.text, !!f.detail.placeholder]), [['A long project name here', false], ['Search projects and threads', true]], 'not the one with an ellipsis');
    assert.deepEqual(kinds('misaligned').map((f) => f.detail.metric), ['height']);
    const fit = qa.findHeaderFit(await tab.eval(`(${qa.collectHeaderFit})()`)).map((f) => [f.selector, f.detail.problem]);
    assert.deepEqual(fit, [['.top > span', 'second row'], ['.top > p', 'second row'], ['.top > p', 'wraps'], ['#q', 'placeholder cut']]);
  } finally {
    tab?.ws.close();
    browser.kill();
    await stopped;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Chrome: one real section at one viewport writes the report and both screenshots', { skip: !chrome, timeout: 90_000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'text-qa-run-'));
  try {
    const report = await qa.run({ ...qa.parseArgs(['--out', out, '--sections', 'steer', '--viewports', '1280x900']) }, chrome);
    assert.deepEqual(report.skipped, []);
    assert.deepEqual(report.external, [], 'nothing left loopback: no live Board or Deck');
    assert.deepEqual(report.scanned.map((s) => [s.section, s.viewport]), [['steer', '1280x900']]);
    assert.ok(report.scanned[0].texts > 10, 'the steer desk had fixture text to read');
    assert.match(report.head, /^[0-9a-f]{40}$|^Unknown$/);
    for (const file of ['report.json', 'report.md', 'steer-1280x900.png', 'steer-1280x900-qa.png']) assert.ok(fs.existsSync(path.join(out, file)), file);
    for (const f of report.findings) {
      assert.ok(['overlap', 'duplicate', 'clipped', 'misaligned', 'small-control'].includes(f.kind));
      assert.ok(f.text.length <= 80 && f.selector && f.rects.length && f.section === 'steer' && f.viewport === '1280x900');
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('Chrome: SIGTERM after Chrome starts stops Chrome by PID, removes the temp dir and exits 143', { skip: !chrome, timeout: 60_000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'text-qa-signal-'));
  const child = spawn(process.execPath, [script, '--out', out, '--sections', 'steer', '--viewports', '1280x900'], {
    env: { ...process.env, CHROME: chrome }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    let said = '';
    const started = await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        said += chunk;
        const m = said.match(/text-qa: Chrome (\d+) started, temp (\S+)/);
        if (m) resolve({ pid: Number(m[1]), dir: m[2] });
      });
      child.once('exit', () => reject(new Error(`exited before Chrome started: ${said}`)));
    });
    assert.ok(fs.existsSync(started.dir));
    child.kill('SIGTERM');
    assert.deepEqual(await exited, { code: 143, signal: null });
    const alive = () => { try { process.kill(started.pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; } };
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(), false, `Chrome ${started.pid} is still running`);
    assert.equal(fs.existsSync(started.dir), false, 'the temp dir is gone');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('text fix: the circle line shows on every play, then leaves after 6 s, whatever the motion setting', async () => {
  const { playScene, SCENE_LINE_MS, SCENE_MS } = await import('../src/ui/banner-layers.js');
  const el = (tag) => {
    const attrs = new Map();
    const node = {
      tag, hidden: false, children: [], textContent: '',
      setAttribute: (k, v) => attrs.set(k, String(v)), getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k), append: (...c) => node.children.push(...c),
      querySelector: (s) => (s === 'p' ? node.children.find((c) => c.tag === 'p') ?? null : null),
    };
    return node;
  };
  const body = el('body');
  const doc = { createElement: el, body, getElementById: (id) => body.children.find((c) => c.id === id) ?? null };
  const timers = [];
  const setTimer = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const scene = playScene(doc, { text: 'Joined the circle.' }, { setTimer });
  const line = scene.querySelector('p');
  assert.equal(line.hidden, false);
  assert.deepEqual(timers.map((t) => t.ms), [SCENE_LINE_MS, SCENE_MS]);
  const [firstLine, firstScene] = timers.map((t) => t.fn);
  playScene(doc, { text: 'Joined the circle.' }, { setTimer });
  firstLine();
  assert.equal(line.hidden, false, 'a stale line timer from the last play does not hide the new line');
  firstScene();
  assert.equal(scene.hidden, false, 'a stale 60 s timer from the last play does not end the replay');
  timers[2].fn();
  assert.equal(line.hidden, true);
  timers[3].fn();
  assert.equal(scene.hidden, true);
});

test('Chrome: the default run checks the header at 1024, 1280 and 1600 with the Work pill and gear stand-ins (regression: cut placeholder, sideways scroll, 1024 skipped)', { skip: !chrome, timeout: 120_000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'text-qa-header-'));
  try {
    // No --viewports: the defaults must schedule the header's own 1024x768.
    const report = await qa.run({ ...qa.parseArgs(['--out', out, '--sections', 'header-integrated']) }, chrome);
    assert.deepEqual(report.scanned.map((s) => s.viewport).sort(), ['1024x768', '1280x900', '1600x1000']);
    assert.deepEqual(report.findings.filter((f) => f.kind === 'header-fit' || (f.kind === 'clipped' && f.detail.placeholder)), []);
    assert.equal(report.scanned.find((s) => s.viewport === '1280x900').headerFit.rows, 1, 'one row at 1280');
    assert.deepEqual(report.consoleErrors, []);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('Chrome: the circle line survives a replay and reduced motion in a real page, in flow in the Honest Now strip, wraps a long title at 390, and the pop covers no control or Awareness on the agent page or Home (regression: stale 60 s timer, zeroed CSS animation, plate over Steer, 950 px chip, pop over Awareness)', { skip: !chrome, timeout: 120_000 }, async () => {
  const { createServer, HOST } = await import('../src/server.js');
  const { loadRegistry } = await import('../src/agents/registry.js');
  const { Tab } = await import('../scripts/shots.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'text-qa-scene-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  const boardClient = { origin: null, async getJson() { throw new Error('Board unavailable in this test'); } };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir, env: {} }), boardClient });
  const profile = path.join(dir, 'chrome');
  const browser = spawn(chrome, qa.chromeArgs(profile), { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const until = async (read, what) => {
    for (let i = 0; i < 300; i += 1) { const v = await read().catch(() => null); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const portFile = path.join(profile, 'DevToolsActivePort');
    await until(async () => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const pages = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(pages.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/?entry=room#/` });
    await until(() => tab.eval("!!document.querySelector('link[href*=\"banner-layers.css\"]')?.sheet"), 'the room');
    // Real timers at 1/100 speed: line 60 ms, scene 1000 ms. The second play starts at 600 ms, after line 1 hid;
    // the stale first scene timer fires at 1000 ms and the live one at 1600 ms, so the check at 1300 ms has 300 ms
    // either side on a loaded host.
    const seen = await tab.eval(`import('/ui/banner-layers.js').then(async ({ playScene }) => {
      const fast = (fn, ms) => setTimeout(fn, ms / 100);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const painted = (el) => !!el && !el.closest('[hidden]') && getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity === '1';
      const scene = playScene(document, { text: 'Joined the circle.' }, { setTimer: fast, ms: 100000 });
      // The line reads in flow, in the header's Honest Now strip; the scene's own plate stays hidden (review v3 #2).
      const line = document.querySelector('#now-strip > .banner-scene-line');
      const plate = painted(scene.querySelector('p'));
      await wait(20); const first = painted(line) && line.textContent;
      await wait(130); const firstGone = painted(line);
      await wait(450);
      playScene(document, { text: 'Joined the circle.' }, { setTimer: fast, ms: 100000 });
      await wait(20); const second = painted(line);
      await wait(680); const afterStale = { scene: !scene.hidden, line: painted(line) };
      await wait(700); const end = !scene.hidden;
      return { plate, first, firstGone, second, afterStale, end };
    })`);
    assert.deepEqual(seen, { plate: false, first: 'Joined the circle.', firstGone: false, second: true, afterStale: { scene: true, line: false }, end: false });
    // The pop's corner on the agent page is the Awareness rail: it waits there, as in a thread (text QA, Dec 5).
    await tab.eval("location.hash = '#/agents/claude'");
    await until(() => tab.eval("!document.getElementById('view-agent').hidden"), 'the agent page');
    const pop = await tab.eval(`import('/ui/banner-layers.js').then(({ raiseMoment }) => getComputedStyle(raiseMoment('Pop check', { doc: document, setTimer() {} }).pop).display)`);
    assert.equal(pop, 'none', 'no pop over the agent page rail');
    // An 80-character artifact title at 390 wraps inside the strip; it once made the chip 950 px wide (review v4 #2).
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await tab.eval("location.hash = '#/'");
    await until(() => tab.eval("!document.getElementById('view-home').hidden && innerWidth === 390"), 'home at 390');
    const title = 'Artifact: the quarterly handoff for the room, with every lane and its open asks.';
    assert.equal(title.length, 80);
    const fit = await tab.eval(`import('/ui/banner-layers.js').then(async ({ playScene }) => {
      playScene(document, { text: ${JSON.stringify(title)} }, { setTimer() {}, ms: 100000 });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const strip = document.getElementById('now-strip').getBoundingClientRect();
      const chip = document.querySelector('#now-strip > .banner-scene-line').getBoundingClientRect();
      return { chipWidth: Math.round(chip.width), inside: chip.left >= strip.left - 1 && chip.right <= strip.right + 1,
        pageWidth: document.scrollingElement.scrollWidth };
    })`);
    assert.ok(fit.inside && fit.chipWidth <= 390 && fit.pageWidth <= 390, JSON.stringify(fit));
    // The pop on Home (review v5): at every width it shows, it sits in the Honest Now strip and nothing under its
    // centre or corners is a control or the Awareness rail. It once hit-tested over the Awareness card's notes at 1280
    // (fixed bottom-right). Its close button still takes a real pointer click (review v6: pointer-events none had
    // made the click do nothing).
    for (const [width, height] of [[760, 900], [1024, 768], [1280, 900], [1600, 1000]]) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      // The doorway from the agent page above holds data-door on <html> for 780 ms, and artifact-room swallows every
      // click while it does (Integration ask 18), so the pointer check waits for the door to close.
      await until(() => tab.eval(`innerWidth === ${width} && !document.getElementById('view-home').hidden && !document.documentElement.hasAttribute('data-door')`), `home at ${width}`);
      const hit = await tab.eval(`import('/ui/banner-layers.js').then(async ({ raiseMoment }) => {
        const { pop } = raiseMoment('Pop hit test', { doc: document, setTimer() {} });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const shown = pop.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        const box = pop.getBoundingClientRect();
        const points = [[box.left + box.width / 2, box.top + box.height / 2], [box.left + 2, box.top + 2], [box.right - 2, box.top + 2],
          [box.left + 2, box.bottom - 2], [box.right - 2, box.bottom - 2]];
        const CONTROL = 'a, button, input, select, textarea, summary, [tabindex], [role=button], [contenteditable]';
        const bad = [];
        for (const [x, y] of points) {
          for (const el of document.elementsFromPoint(x, y)) {
            if (el === pop || pop.contains(el)) continue;
            if (el.matches(CONTROL) || el.closest('aside.rail, .agent-card, #live-status-awareness')) {
              bad.push([el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + '.' + String(el.className).split(' ')[0], Math.round(x), Math.round(y)]);
              break;
            }
          }
        }
        pop.id = 'pop-under-test';
        const centre = [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)];
        return { shown, inStrip: !!pop.closest('#now-strip'), bad, centre, top: document.elementFromPoint(...centre) === pop };
      })`);
      const { centre, ...where } = hit;
      assert.deepEqual(where, { shown: true, inStrip: true, bad: [], top: true }, `${width}: ${JSON.stringify(hit)}`);
      // A real pointer click at the button's centre (CDP mouse events, not element.click()) closes the picture.
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await tab.send('Input.dispatchMouseEvent', { type, x: centre[0], y: centre[1], button: 'left', clickCount: 1 });
      }
      await until(() => tab.eval("!document.getElementById('pop-under-test')"), `${width}: the pop closes on a pointer click`);
    }
  } finally {
    tab?.ws.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    browser.kill();
    await stopped;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Review v2 #4: two blind spots. The entrance-art allowlist exempted every nameplate, and a scan rooted at the
// banner (home-return) never reported the banner covering words, because the cover was the scan root itself.
test('Chrome: a planted nameplate collision in the entrance art and a banner over a stage label are both found (regression: allowlist and scan-root blind spots)', { skip: !chrome, timeout: 120_000 }, async () => {
  const { Tab } = await import('../scripts/shots.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'text-qa-blind-'));
  const browser = spawn(chrome, qa.chromeArgs(path.join(dir, 'chrome')), { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    const portFile = path.join(dir, 'chrome', 'DevToolsActivePort');
    for (let i = 0; i < 600 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const pages = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(pages.find(({ type }) => type === 'page').webSocketDebuggerUrl, 60_000);
    await tab.open();
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false });
    const scan = async (html, root) => {
      await tab.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(html)}` });
      for (let i = 0; i < 300 && !(await tab.eval('document.readyState === "complete" && !!document.getElementById("ready")')); i++) await new Promise((r) => setTimeout(r, 100));
      const data = await tab.eval(`(${qa.collectInPage})(${JSON.stringify({ root, allow: qa.OVERLAP_ALLOW, alignAllow: qa.ALIGN_ALLOW, exclude: [] })})`);
      return { data, found: qa.detect(data, { minHeight: 32 }) };
    };

    // Two nameplates in the drawn room land on each other; the art's own shapes (no words) still overlap freely.
    const entrance = await scan(`<!doctype html><body style="font:16px/20px sans-serif;margin:0">
      <div id="tableau" style="position:relative;height:400px">
        <div class="tableau-room" style="position:absolute;inset:0">
          <div style="position:absolute;left:0;top:0;width:300px;height:200px;background:#333"></div>
          <div style="position:absolute;left:100px;top:100px;width:300px;height:200px;background:#555"></div>
          <ol style="list-style:none;margin:0;padding:0">
            <li class="tableau-seat" style="position:absolute;left:420px;top:300px"><p class="tableau-name" style="margin:0;color:#fff">Claude Hub</p></li>
            <li class="tableau-seat" style="position:absolute;left:440px;top:304px"><p class="tableau-name" style="margin:0;color:#fff">Floor Steward</p></li>
            <li class="tableau-seat" style="position:absolute;left:700px;top:300px"><p class="tableau-name" style="margin:0;color:#fff">Scout</p></li>
          </ol>
        </div>
        <p id="ready" style="position:absolute;left:0;top:360px;margin:0">The room is sitting.</p>
      </div></body>`, '#tableau');
    const plates = entrance.found.filter((f) => f.kind === 'overlap').map((f) => f.text);
    assert.deepEqual(plates, ['Claude Hub | Floor Steward'], JSON.stringify(entrance.found));
    assert.equal(qa.OVERLAP_ALLOW.some(([sel]) => sel === '#tableau .tableau-room'), true, 'the art itself stays allowlisted');

    // The section scans the banner (root #banner-scene, as home-return does); its plate sits on a stage label.
    const banner = await scan(`<!doctype html><body style="font:16px/20px sans-serif;margin:0;background:#101216;color:#f4f1ea">
      <main style="padding:20px"><h2 id="ready" style="margin:0 0 300px">Shelf</h2><p id="label" style="margin:0 0 0 40px">Release notes</p></main>
      <div id="banner-scene" style="position:fixed;inset:0;display:grid;align-items:start;justify-items:start;padding:330px 0 0 20px;pointer-events:none">
        <p style="margin:0;padding:10px 16px;background:#1c1f25;font-size:22px">Joined the circle and stayed.</p>
      </div></body>`, '#banner-scene');
    const covered = banner.found.filter((f) => f.kind === 'overlap' && f.detail?.coveredBy);
    assert.deepEqual(covered.map((f) => [f.text, f.detail.coveredBy]), [['Release notes', '#banner-scene']], JSON.stringify(banner.found));
  } finally {
    tab?.ws.close();
    browser.kill();
    await stopped;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
