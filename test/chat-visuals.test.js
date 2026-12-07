import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  buildVisual, describeVisual, layoutFlow, mountVisual, niceTicks, parseChart, parseFlow, parseSequence, parseStats, parseTimeline,
  readXml, renderVisual, safeHref, sanitizeSvg, spokenText, VISUAL_KINDS,
} from '../src/ui/chat-visuals.js';
import { appendMessageBlocks, messageBlocks, richParts } from '../src/ui/app-core.js';
import { VISUALS_NOTE } from '../src/agents/room-rules.js';

// A small DOM: enough for the renderer, and it records every element and attribute it is given.
function fakeDocument() {
  const created = [];
  const document = {
    created,
    createElement(tag) { return make(tag, null); },
    createElementNS(ns, tag) { return make(tag, ns); },
  };
  function make(tag, ns) {
    const element = {
      tag, ns, ownerDocument: document, attrs: {}, children: [], _text: '',
      set className(value) { this.attrs.class = value; },
      get className() { return this.attrs.class ?? ''; },
      set textContent(value) { this.children = []; this._text = String(value); },
      get textContent() { return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); },
      set innerHTML(_) { assert.fail('message text passed to the HTML parser'); },
      set start(value) { this.attrs.start = value; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      addEventListener() {},
      append(...items) { for (const item of items) { if (typeof item !== 'string') item.parentNode = this; this.children.push(item); } },
    };
    created.push(element);
    return element;
  }
  return document;
}

function walk(tree, visit) {
  if (typeof tree === 'string') return;
  visit(tree);
  for (const child of tree.children) walk(child, visit);
}

function texts(tree, out = []) {
  if (typeof tree === 'string') out.push(tree);
  else for (const child of tree.children) texts(child, out);
  return out;
}

// Every tree a builder returns must pass the same checks mountVisual makes.
function assertSafeTree(tree) {
  walk(tree, (item) => {
    assert.ok(!['script', 'foreignObject', 'style', 'image', 'a', 'use', 'iframe', 'animate', 'set'].includes(item.tag), item.tag);
    for (const [name, value] of Object.entries(item.attrs)) {
      assert.doesNotMatch(name, /^on/i, name);
      if (name === 'aria-label') continue;
      assert.notEqual(name.toLowerCase(), 'style');
      assert.notEqual(name.toLowerCase(), 'href');
      if (/url\s*\(/i.test(String(value))) assert.match(String(value), /^url\(#[\w.-]+\)$/);
      assert.doesNotMatch(String(value), /javascript:|data:/i);
    }
  });
}

const BAR = '{"type":"bar","title":"Latency","unit":"ms","labels":["p50","p95","p99"],"series":[{"name":"before","values":[120,340,900]},{"name":"after","values":[4,9,22]}]}';

test('a bar chart draws one bar per value, a legend, a data table and a text alternative', () => {
  const tree = buildVisual('chart', BAR);
  assert.equal(tree.tag, 'figure');
  assert.match(tree.alt, /^Bar chart: Latency\. 3 categories, 2 series\. before highest: p99 \(900 ms\)/);
  const bars = [];
  walk(tree, (item) => { if (item.tag === 'rect' && /cv-fill/.test(item.attrs.class)) bars.push(item); });
  assert.equal(bars.length, 6);
  assert.deepEqual(texts(bars[1]), ['p50 · after: 4 ms']);
  let svg;
  walk(tree, (item) => { if (item.tag === 'svg') svg = item; });
  assert.equal(svg.attrs.role, 'img');
  assert.equal(svg.attrs['aria-label'], tree.alt);
  const all = texts(tree);
  assert.ok(all.includes('Latency') && all.includes('before') && all.includes('Data') && all.includes('900 ms'));
  assertSafeTree(tree);
});

test('the line format, every chart type and the shorthands parse', () => {
  const spec = parseChart('title: Traffic\ntype: line\nseries: msgs, replies\nMon: 10, 4\nTue: 22, 12', undefined);
  assert.deepEqual(spec.labels, ['Mon', 'Tue']);
  assert.deepEqual(spec.series, [{ name: 'msgs', values: [10, 22] }, { name: 'replies', values: [4, 12] }]);
  assert.equal(parseChart('a: 1\nb: 2', 'pie').type, 'pie');
  assert.deepEqual(parseChart('{"values":[1,2],"labels":["x","y"]}').series[0].values, [1, 2]);
  assert.deepEqual(parseChart('{"data":[{"label":"x","value":3}]}').labels, ['x']);
  for (const type of ['bar', 'hbar', 'line', 'area', 'pie', 'donut']) {
    const tree = buildVisual(`chart ${type}`, 'Alpha: 3\nBeta: 0\nGamma: 7');
    assert.ok(tree, type);
    assertSafeTree(tree);
  }
  assert.ok(buildVisual('chart', '{"type":"line","labels":["a","b","c"],"series":[{"values":[1,null,-3]}]}'));
  assert.ok(buildVisual('chart', '{"type":"donut","labels":["all"],"values":[5]}'));
});

test('a chart that does not parse or breaks a limit stays code', () => {
  for (const source of [
    '{"type":"bar"', '[1,2]', '{"type":"radar","labels":["a"],"values":[1]}', '{"labels":["a","b"],"values":[1]}',
    '{"labels":["a"],"values":["1"]}', '{"labels":["a"],"values":[null]}', '{"type":"pie","labels":["a","b"],"values":[1,-1]}',
    '{"type":"pie","labels":["a"],"values":[0]}', JSON.stringify({ labels: Array(61).fill('x'), values: Array(61).fill(1) }),
    JSON.stringify({ labels: ['a'], series: Array(9).fill({ values: [1] }) }), 'no colon here', 'a: one', 'a: 1e999',
    '{"labels":[{"x":1}],"values":[1]}', 'x'.repeat(13_000),
  ]) assert.equal(buildVisual('chart', source), null, source.slice(0, 60));
});

test('nice ticks cover the domain with round steps', () => {
  assert.deepEqual(niceTicks(0, 900), [0, 200, 400, 600, 800, 1000]);
  assert.deepEqual(niceTicks(-3, 1), [-3, -2, -1, 0, 1]);
  assert.deepEqual(niceTicks(0, 0), [0, 0.2, 0.4, 0.6, 0.8, 1]);
});

test('flow syntax gives nodes, shapes, labels, fan-out and settings', () => {
  const graph = parseFlow('title: Deploy\ndirection: LR\nPlan -> Build -> Test\nTest --fail--> Fix\nTest -> {Ship?} & (Done)\nFix -.-> Build\nA == fast ==> B\nC --- D\n# comment');
  assert.equal(graph.title, 'Deploy');
  assert.equal(graph.direction, 'LR');
  assert.equal(graph.nodes.get('Ship?').shape, 'diamond');
  assert.equal(graph.nodes.get('Done').shape, 'round');
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.label, e.style]), [
    ['Plan', 'Build', '', 'arrow'], ['Build', 'Test', '', 'arrow'], ['Test', 'Fix', 'fail', 'arrow'],
    ['Test', 'Ship?', '', 'arrow'], ['Test', 'Done', '', 'arrow'], ['Fix', 'Build', '', 'dotted'],
    ['A', 'B', 'fast', 'thick'], ['C', 'D', '', 'line'],
  ]);
  // Arrows inside a label are text; a name with a hyphen is one name.
  const quoted = parseFlow('A[Build -> test] --> follow-up');
  assert.deepEqual([...quoted.nodes.values()].map((n) => n.label), ['Build -> test', 'follow-up']);
  assert.equal(parseFlow('-> B'), null);
});

test('a mermaid graph renders through the flow layout, and other mermaid stays code', () => {
  const graph = parseFlow('graph TD;\n  A[User message] --> B{Mentioned?}\n  B -->|yes| C(Agent replies)\n  B -- no --> D\n  click A "javascript:alert(1)"\n  style A fill:#f00', true);
  assert.equal(graph.direction, 'TB');
  assert.deepEqual([...graph.nodes.values()].map((n) => [n.id, n.label, n.shape]), [
    ['A', 'User message', 'box'], ['B', 'Mentioned?', 'diamond'], ['C', 'Agent replies', 'round'], ['D', 'D', 'box'],
  ]);
  assert.deepEqual(graph.edges.map((e) => e.label), ['', 'yes', 'no']);
  assert.ok(buildVisual('mermaid', 'flowchart LR\nA --> B'));
  assert.match(buildVisual('mermaid', 'sequenceDiagram\nA->>B: hi').alt, /^Sequence diagram\. 1 message between A, B/);
  assert.equal(buildVisual('mermaid', 'pie title Pets\n"Dogs" : 386'), null);
});

test('the layout keeps nodes apart, ranks follow the arrows, and cycles and long links route cleanly', () => {
  const graph = parseFlow('A -> B -> C -> D\nA -> D\nD -> B\nC -> C\nB -> E & F & G\nE -> D');
  for (const direction of ['TB', 'LR']) {
    const { box, edges, count } = layoutFlow(graph, direction);
    const real = box.slice(0, count);
    for (const edge of edges.filter((e) => !e.back)) assert.ok(box[edge.b].rank > box[edge.a].rank);
    assert.ok(edges.some((e) => e.back));
    const long = edges.find((e) => e.from === 'A' && e.to === 'D');
    assert.equal(long.via.length, box[long.b].rank - box[long.a].rank - 1);
    for (const [i, p] of box.entries()) {
      assert.ok(Number.isFinite(p.cx) && Number.isFinite(p.cy));
      for (const q of box.slice(i + 1)) {
        if (p.rank !== q.rank) continue;
        const apart = direction === 'LR' ? Math.abs(p.cy - q.cy) >= (p.h + q.h) / 2 : Math.abs(p.cx - q.cx) >= (p.w + q.w) / 2;
        assert.ok(apart, `${p.id} and ${q.id} overlap`);
      }
    }
    assert.equal(real.length, graph.nodes.size);
  }
  const tree = buildVisual('flow', 'A -> B -> C -> D\nA -> D\nD -> B\nC -> C');
  assertSafeTree(tree);
  assert.match(tree.alt, /^Flow diagram\. 4 steps, 6 links\. A to B; B to C/);
});

test('a big flow lays out fast and an oversized one stays code', () => {
  const lines = [];
  for (let i = 0; i < 59; i += 1) lines.push(`N${i} -> N${i + 1}`, `N${i} -> N${(i * 7 + 3) % 60}`);
  const started = performance.now();
  assert.ok(buildVisual('flow', lines.join('\n')));
  assert.ok(performance.now() - started < 500);
  assert.equal(buildVisual('flow', Array.from({ length: 61 }, (_, i) => `X${i}`).join('\n')), null);
});

test('sequence diagrams take requests, replies, self messages, notes and mermaid participants', () => {
  const spec = parseSequence('title: Handoff\nparticipant GPT\nWarren -> Claude: plan it\nClaude --> Warren: done\nClaude -> Claude: test\nnote over Claude, GPT: both checked\nRoom-Checker -> GPT');
  assert.equal(spec.title, 'Handoff');
  assert.deepEqual([...spec.parties.keys()], ['GPT', 'Warren', 'Claude', 'Room-Checker']);
  assert.deepEqual(spec.steps.map((s) => [s.kind, s.from ?? s.who.join('+'), s.to ?? s.side, s.reply ?? null, s.text]), [
    ['message', 'Warren', 'Claude', false, 'plan it'], ['message', 'Claude', 'Warren', true, 'done'],
    ['message', 'Claude', 'Claude', false, 'test'], ['note', 'Claude+GPT', 'over', null, 'both checked'],
    ['message', 'Room-Checker', 'GPT', false, ''],
  ]);
  const mermaid = parseSequence('sequenceDiagram\n  participant W as Warren\n  autonumber\n  W->>+C: hi\n  C-->>-W: ok\n  Note right of C: thinking\n  loop every hour\n  W->>C: ping\n  end', true);
  assert.deepEqual([...mermaid.parties.values()].map((p) => p.label), ['Warren', 'C']);
  assert.deepEqual(mermaid.steps.map((s) => s.text), ['hi', 'ok', 'thinking', 'ping']);
  const tree = buildVisual('sequence', 'Warren -> Claude: plan it\nnote left of Warren: first\nClaude --> Warren: done');
  assertSafeTree(tree);
  assert.match(tree.alt, /^Sequence diagram\. 2 messages between Warren, Claude\. 1\. Warren to Claude: plan it; 2\. Claude to Warren: done\.$/);
  assert.equal(buildVisual('sequence', 'just words'), null);
  assert.equal(buildVisual('sequence', 'note over A: only a note'), null);
  assert.equal(buildVisual('sequence', Array.from({ length: 13 }, (_, i) => `P${i} -> P${i + 1}: x`).join('\n')), null);
});

test('timeline, compare and stats parse their line formats', () => {
  const timeline = parseTimeline('title: Launch\n[done] Dec 1: Kickoff\n[now] 10:30: Beta | 40 testers\nShip it');
  assert.deepEqual(timeline.items, [
    { state: 'done', when: 'Dec 1', what: 'Kickoff', detail: '' },
    { state: 'now', when: '10:30', what: 'Beta', detail: '40 testers' },
    { state: '', when: '', what: 'Ship it', detail: '' },
  ]);
  assert.match(buildVisual('timeline', '[x] Mon: Plan\n[ ] Tue: Build').alt, /Mon, Plan \(done\); Tue, Build \(not started\)/);

  const compare = buildVisual('compare', 'title: Stores\n| Postgres | SQLite\n|---|---|---|\nSetup | Server | File\nWrites | yes | partial\nCost | $$ | ✓');
  assert.match(compare.alt, /Comparison: Stores of Postgres, SQLite across 3 rows/);
  const tones = [];
  walk(compare, (item) => { if (item.attrs['data-tone']) tones.push(item.attrs['data-tone']); });
  assert.deepEqual(tones, ['yes', 'partial', 'yes']);
  assert.equal(buildVisual('compare', 'only one row'), null);

  const stats = parseStats('title: Week\nMessages: 1,284 | +12%\nCoverage: 82%\nDone: 3/4 | -1 | behind');
  assert.deepEqual(stats.tiles.map((t) => [t.label, t.value, t.tone, t.meter, t.note]), [
    ['Messages', '1,284', 'up', null, ''], ['Coverage', '82%', null, 0.82, ''], ['Done', '3/4', 'down', 0.75, 'behind'],
  ]);
  assertSafeTree(buildVisual('stats', 'Coverage: 82%'));
});

test('untrusted text lands in text nodes in every visual', () => {
  const evil = '<img src=x onerror=alert(1)>';
  for (const [language, source] of [
    ['chart', `${evil}: 3\nb: 4`],
    ['chart', JSON.stringify({ title: evil, unit: evil, labels: [evil], series: [{ name: evil, values: [1] }] })],
    ['flow', `title: ${evil}\n${evil} --${evil}--> [${evil}]`],
    ['sequence', `title: ${evil}\n${evil} -> B: ${evil}\nnote over B: ${evil}`],
    ['timeline', `title: ${evil}\n${evil}: ${evil} | ${evil}`],
    ['compare', `${evil} | ${evil}\n${evil} | ${evil}`],
    ['stats', `${evil}: ${evil.slice(0, 20)} | ${evil}`],
  ]) {
    const tree = buildVisual(language, source);
    assert.ok(tree, language);
    assertSafeTree(tree);
    assert.ok(texts(tree).some((text) => text.includes('<img')), language);
    const document = fakeDocument();
    mountVisual(document, tree);
    for (const element of document.created) for (const name of Object.keys(element.attrs)) assert.doesNotMatch(name, /^on/i);
  }
});

test('random input never throws and never yields an unsafe tree', () => {
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const alphabet = ['a', 'B', ' ', ':', '|', '-', '>', '<', '[', ']', '(', ')', '{', '}', '&', '\n', '"', '1', '9', ',', '#', '%', '=', '.', '/', 'on', 'url(', 'x'];
  for (let round = 0; round < 400; round += 1) {
    const source = Array.from({ length: 1 + Math.floor(random() * 80) }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');
    for (const language of VISUAL_KINDS) {
      const tree = buildVisual(language, source);
      if (tree) assertSafeTree(tree);
    }
  }
});

const SVG_ATTACKS = [
  '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>',
  '<svg viewBox="0 0 10 10"><SCRIPT>alert(1)</SCRIPT></svg>',
  '<svg viewBox="0 0 10 10"><svg:script>alert(1)</svg:script></svg>',
  '<svg viewBox="0 0 10 10" onload="alert(1)"></svg>',
  '<svg viewBox="0 0 10 10"><rect ONCLICK="alert(1)" width="5" height="5"/></svg>',
  '<svg viewBox="0 0 10 10"><g><g><circle r="2" onmouseover="alert(1)"/></g></g></svg>',
  '<svg viewBox="0 0 10 10"><foreignObject><iframe src="https://evil.test"></iframe></foreignObject></svg>',
  '<svg viewBox="0 0 10 10"><style>@import url(https://evil.test/x.css)</style></svg>',
  '<svg viewBox="0 0 10 10"><a href="javascript:alert(1)"><text>hi</text></a></svg>',
  '<svg viewBox="0 0 10 10"><a xlink:href="https://evil.test"><text>hi</text></a></svg>',
  '<svg viewBox="0 0 10 10"><image href="https://evil.test/pixel.png"/></svg>',
  '<svg viewBox="0 0 10 10"><use href="https://evil.test/sprite.svg#x"/></svg>',
  '<svg viewBox="0 0 10 10"><use xlink:href="#a"/></svg>',
  '<svg viewBox="0 0 10 10"><linearGradient id="g" xlink:href="https://evil.test/g.svg#g"/></svg>',
  '<svg viewBox="0 0 10 10"><animate attributeName="href" to="javascript:alert(1)"/></svg>',
  '<svg viewBox="0 0 10 10"><set attributeName="onmouseover" to="alert(1)"/></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="url(https://evil.test/track)"/></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="url( \'//evil.test/a\' )"/></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" style="fill:url(https://evil.test/a)"/></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" style="background-image:url(https://evil.test/a)"/></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" style="fill:re\\64"/></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" filter="url(#f)"/><filter id="f"><feImage href="https://evil.test"/></filter></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="&#x6a;avascript:alert(1)"/></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="&amp;#106;avascript:x"/></svg>',
  '<!DOCTYPE svg [<!ENTITY x "boom">]><svg viewBox="0 0 10 10"><text>&x;</text></svg>',
  '<svg viewBox="0 0 10 10"><text><![CDATA[<script>alert(1)</script>]]></text></svg>',
  '<svg viewBox="0 0 10 10"><?xml-stylesheet href="https://evil.test/a.css"?></svg>',
  '<svg viewBox="0 0 10 10"><text>unclosed</svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="a" fill="b"/></svg>',
  '<svg viewBox="0 0 10 10"></svg><script>alert(1)</script>',
  '<div><svg viewBox="0 0 10 10"></svg></div>',
  'hello <svg viewBox="0 0 10 10"></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="data:image/png;base64,AAAA"/></svg>',
  '<svg viewBox="0 0 10 10"><iframe src="javascript:alert(1)"/></svg>',
  '<svg viewBox="0 0 10 10"><handler type="text/javascript">alert(1)</handler></svg>',
  '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill=red/></svg>',
  `<svg viewBox="0 0 10 10">${'<g>'.repeat(30)}${'</g>'.repeat(30)}</svg>`,
  `<svg viewBox="0 0 10 10">${'<rect width="1" height="1"/>'.repeat(2001)}</svg>`,
];

test('the SVG sanitizer rejects every script, handler, external reference and malformed input', () => {
  for (const attack of SVG_ATTACKS) {
    assert.equal(sanitizeSvg(attack), null, attack.slice(0, 120));
    assert.equal(buildVisual('svg', attack), null, attack.slice(0, 120));
  }
});

test('a benign drawing keeps its shapes, gets private ids, and loses classes, metadata and roles', () => {
  const source = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:sodipodi="x" width="120" height="60" class="avatar" role="button">
  <title>Two boxes &amp; a line</title>
  <!-- <script>alert(1)</script> -->
  <metadata><rdf>junk</rdf></metadata>
  <sodipodi:namedview/>
  <defs><linearGradient id="g"><stop offset="0" stop-color="#e2b34d"/></linearGradient></defs>
  <rect id="window" x="1" y="1" width="50" height="40" fill="url(#g)" style="stroke: #fff; stroke-width: 2; cursor: pointer"/>
  <path d="M0 0 L10 10" stroke="currentColor" aria-label="spoof"/>
  <text x="5" y="55" font-family="'Segoe UI', sans-serif">a &lt; b &#x2192; c</text>
</svg>`;
  const svg = sanitizeSvg(source);
  assert.ok(svg);
  assert.equal(svg.attrs.viewBox, '0 0 120 60');
  assert.equal(svg.attrs.class, 'cv-svg cv-drawn');
  assert.equal(svg.attrs.role, 'img');
  assert.equal(svg.attrs['aria-label'], 'Drawing: Two boxes & a line');
  assert.deepEqual(svg.children.map((c) => c.tag), ['title', 'defs', 'rect', 'path', 'text']);
  const rect = svg.children[2];
  assert.match(rect.attrs.id, /^cv\d+-window$/);
  assert.equal(rect.attrs.fill, `url(#${svg.children[1].children[0].attrs.id})`);
  assert.equal(rect.attrs.stroke, '#fff');
  assert.equal(rect.attrs['stroke-width'], '2');
  assert.equal(rect.attrs.cursor, undefined);
  assert.equal(svg.children[3].attrs['aria-label'], undefined);
  assert.deepEqual(svg.children[4].children, ['a < b → c']);
  assertSafeTree(svg);
  const document = fakeDocument();
  const element = renderVisual(document, 'svg', source);
  assert.equal(element.tag, 'figure');
  assert.ok(document.created.filter((e) => e.ns).every((e) => e.ns === 'http://www.w3.org/2000/svg'));
});

test('the XML reader decodes the five entities and numeric references, and nothing else', () => {
  assert.deepEqual(readXml('<svg viewBox="0 0 1 1"><text>&lt;&gt;&amp;&quot;&apos;&#65;&#x42;</text></svg>').children[0].children[0].children, ['<>&"\'AB']);
  assert.throws(() => readXml('<svg><text>&nbsp;</text></svg>'));
  assert.throws(() => readXml('<svg><text>&#0;</text></svg>'));
});

test('mountVisual refuses a tree with a handler, a style, a script element or a script link', () => {
  const document = fakeDocument();
  assert.throws(() => mountVisual(document, { tag: 'div', attrs: { onclick: 'x' }, children: [] }));
  assert.throws(() => mountVisual(document, { tag: 'div', attrs: { style: 'color:red' }, children: [] }));
  assert.throws(() => mountVisual(document, { tag: 'script', attrs: {}, children: ['x'] }));
  assert.throws(() => mountVisual(document, { tag: 'a', attrs: { href: 'javascript:alert(1)' }, children: [] }));
  assert.throws(() => mountVisual(document, { tag: 'svg', attrs: {}, children: [{ tag: 'foreignObject', attrs: {}, children: [] }] }));
  assert.throws(() => mountVisual(document, { tag: 'svg', attrs: {}, children: [{ tag: 'rect', attrs: { fill: 'url(https://x)' }, children: [] }] }));
});

test('links allow only web, mail and in-room fragment targets', () => {
  for (const ok of ['https://example.com/a?b=c#d', 'http://x.test', 'mailto:a@b.test', '#/threads/abc']) assert.equal(safeHref(ok), ok);
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', 'vbscript:x', '//evil.test', 'https://', '/local', 'https://a.test/"onmouseover', 'java\nscript:x', '#"><x']) {
    assert.equal(safeHref(bad), '', bad);
  }
});

test('messages render headings, rules, emphasis, safe links and pipe tables; unsafe links stay text', () => {
  assert.deepEqual(messageBlocks('# Title\n## Sub ##\ntext\n---\n#5 is not a heading'), [
    { type: 'heading', level: 1, text: 'Title' },
    { type: 'heading', level: 2, text: 'Sub' },
    { type: 'p', text: 'text' },
    { type: 'rule' },
    { type: 'p', text: '#5 is not a heading' },
  ]);
  assert.deepEqual(richParts('a **b *c* e** ~~d~~ [e](https://e.test) [f](javascript:x) https://g.test/h. 2*3*4'), [
    { type: 'text', text: 'a ' },
    { type: 'strong', children: [{ type: 'text', text: 'b ' }, { type: 'em', children: [{ type: 'text', text: 'c' }] }, { type: 'text', text: ' e' }] },
    { type: 'text', text: ' ' },
    { type: 'del', children: [{ type: 'text', text: 'd' }] },
    { type: 'text', text: ' ' },
    { type: 'link', href: 'https://e.test', text: 'e' },
    { type: 'text', text: ' [f](javascript:x) ' },
    { type: 'link', href: 'https://g.test/h', text: 'https://g.test/h' },
    { type: 'text', text: '. 2*3*4' },
  ]);

  const document = fakeDocument();
  const body = document.createElement('div');
  appendMessageBlocks(body, '# Plan\nSee **this** and [docs](https://docs.test) or `x`\n\n| A | B |\n|---|---|\n| 1 | <b>2</b> |\n\n---', document.createElement('p'));
  assert.deepEqual(body.children.map((c) => c.tag), ['h3', 'p', 'div', 'hr']);
  const [, paragraph, table] = body.children;
  const link = document.created.find((e) => e.tag === 'a');
  assert.deepEqual([link.attrs.href, link.attrs.target, link.attrs.rel, link.textContent], ['https://docs.test', '_blank', 'noopener noreferrer', 'docs']);
  assert.equal(paragraph.textContent, 'See this and docs or x');
  assert.equal(table.children[0].tag, 'table');
  assert.ok(table.textContent.includes('<b>2</b>'));
});

test('a visual fence renders as a figure, and a broken one falls back to the code text', () => {
  const document = fakeDocument();
  const body = document.createElement('div');
  const broken = '{"type":"bar","labels":["a"]';
  appendMessageBlocks(body, `Here:\n\`\`\`chart\n${BAR}\n\`\`\`\n\`\`\`chart\n${broken}\n\`\`\`\n\`\`\`svg\n<svg onload="x"></svg>\n\`\`\``, document.createElement('p'));
  assert.deepEqual(body.children.map((c) => c.tag), ['p', 'figure', 'span', 'pre', 'span', 'pre']);
  assert.equal(body.children[3].children[0].textContent, broken);
  assert.equal(body.children[5].children[0].textContent, '<svg onload="x"></svg>');
  assert.ok(document.created.every((e) => Object.keys(e.attrs).every((name) => !/^on/i.test(name))));
});

test('read-aloud text swaps a visual for its description and leaves code alone', () => {
  const text = `Before.\n\`\`\`chart\n${BAR}\n\`\`\`\n\`\`\`js\nlet x = 1;\n\`\`\`\nAfter.`;
  const spoken = spokenText(text);
  assert.ok(spoken.startsWith(`Before.\n${describeVisual('chart', BAR)}\n\`\`\`js`));
  assert.ok(spoken.endsWith('let x = 1;\n```\nAfter.'));
  assert.equal(spokenText('plain'), 'plain');
});

test('agents are told every visual format, and the room serves the files', () => {
  for (const kind of VISUAL_KINDS) assert.ok(VISUALS_NOTE.includes(`\`\`\`${kind}`), kind);
  const html = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const routes = fs.readFileSync(new URL('../src/api/routes.js', import.meta.url), 'utf8');
  assert.ok(html.includes('<link rel="stylesheet" href="/ui/chat-visuals.css">'));
  assert.match(routes, /\['\/ui\/chat-visuals\.js', 'chat-visuals\.js'\]/);
  assert.match(routes, /\['\/ui\/chat-visuals\.css', 'chat-visuals\.css'\]/);
});
