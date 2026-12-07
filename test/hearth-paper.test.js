import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyPaper, normalizePaper, recordPass, stopPaper } from '../src/house/paper.js';
import { createHouseHours } from '../src/house/hours.js';
import { paintHearthPaper } from '../src/ui/house-hours.js';
import { startHearthPaper } from '../src/ui/hearth-paper.js';
import { installDom } from './helpers.js';

const EMPTY = { idea: '', outcome: '', split: '', stopped: false, word: 'stopped', passes: 0 };

test('an empty paper is three lines and the word stopped', () => {
  assert.deepEqual(emptyPaper(), EMPTY);
  assert.deepEqual(normalizePaper(null), EMPTY);
  assert.deepEqual(normalizePaper({ idea: '  keep the kettle  ', outcome: '@Dot', split: 'also', stopped: false, passes: 9 }), {
    idea: 'keep the kettle', outcome: '', split: 'also', stopped: false, word: 'stopped', passes: 2,
  });
  assert.equal(normalizePaper({ idea: 'keep', outcome: 'won', split: 'also' }).split, '');
});

test('two passes, then a third has nowhere to go, and stop ends it', () => {
  const idea = recordPass(emptyPaper(), { pass: 'idea', text: 'Ship the thin paper.' });
  assert.equal(idea.passes, 1);
  assert.equal(idea.idea, 'Ship the thin paper.');
  assert.throws(() => recordPass(emptyPaper(), { pass: 'outcome', text: 'Too soon.' }), /idea comes first/);
  const outcome = recordPass(idea, { pass: 'outcome', text: 'The paper is the record.' });
  assert.equal(outcome.passes, 2);
  assert.equal(outcome.outcome, 'The paper is the record.');
  assert.equal(outcome.split, '');
  assert.throws(() => recordPass(outcome, { pass: 'split', text: 'One more.' }), /third pass has nowhere to go/);
  const split = recordPass(idea, { pass: 'split', text: 'Two endings.' });
  assert.equal(split.split, 'Two endings.');
  assert.equal(split.outcome, '');
  const stopped = stopPaper(split);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.word, 'stopped');
  assert.equal(stopped.split, 'Two endings.');
  assert.throws(() => stopPaper(stopped), /has stopped/);
  assert.throws(() => recordPass(stopped, { pass: 'idea', text: 'Again.' }), /has stopped/);
  assert.throws(() => recordPass(idea, { text: 'no pass' }), /idea, the outcome, or the split/);
  assert.throws(() => recordPass(emptyPaper(), { pass: 'idea', text: ' @Architect ' }), /does not mention anyone/);
});

test('the page paints the three lines and hides the next pass after stop', (t) => {
  const dom = installDom(t);
  const paper = dom.add('article', 'hearth-paper');
  const ideaLine = dom.add('p', 'hearth-idea-line', paper);
  dom.add('span', null, ideaLine).textContent = 'Idea';
  const idea = dom.add('span', 'hearth-idea', ideaLine);
  const secondLine = dom.add('p', 'hearth-second-line', paper);
  const label = dom.add('span', 'hearth-second-label', secondLine);
  label.textContent = 'Outcome';
  const second = dom.add('span', 'hearth-second', secondLine);
  const word = dom.add('p', 'hearth-stopped-line', paper);
  word.textContent = 'stopped';
  const form = dom.add('form', 'hearth-paper-form', paper);
  const field = dom.add('div', 'hearth-text-field', form);
  const passField = dom.add('label', 'hearth-pass-field', form);
  const pass = dom.add('select', 'hearth-pass', passField);
  const write = dom.add('button', 'hearth-write', form);
  const stop = dom.add('button', 'hearth-stop', form);
  paintHearthPaper(EMPTY);
  assert.equal(idea.textContent, '');
  assert.equal(second.textContent, '');
  assert.equal(label.textContent, 'Outcome');
  assert.equal(word.textContent, 'stopped');
  assert.equal(word.getAttribute('data-stopped'), 'false');
  assert.equal(field.hidden, false);
  assert.equal(pass.hidden, true);
  assert.equal(stop.hidden, false);
  paintHearthPaper({ ...EMPTY, idea: 'One line.', passes: 1 });
  assert.equal(pass.hidden, false);
  assert.equal(write.hidden, false);
  paintHearthPaper({ idea: 'One line.', outcome: '', split: 'Two endings.', stopped: true, word: 'stopped', passes: 2 });
  assert.equal(label.textContent, 'Split');
  assert.equal(second.textContent, 'Two endings.');
  assert.equal(word.getAttribute('data-stopped'), 'true');
  assert.equal(form.hidden, true);
  assert.equal(stop.hidden, true);
});

function paperDom(dom) {
  const paper = dom.add('article', 'hearth-paper');
  const ideaLine = dom.add('p', 'hearth-idea-line', paper);
  dom.add('span', null, ideaLine).textContent = 'Idea';
  const idea = dom.add('span', 'hearth-idea', ideaLine);
  const secondLine = dom.add('p', 'hearth-second-line', paper);
  const label = dom.add('span', 'hearth-second-label', secondLine);
  label.textContent = 'Outcome';
  const second = dom.add('span', 'hearth-second', secondLine);
  const word = dom.add('p', 'hearth-stopped-line', paper);
  word.textContent = 'stopped';
  const form = dom.add('form', 'hearth-paper-form', paper);
  form.setAttribute('action', '#/');
  const field = dom.add('div', 'hearth-text-field', form);
  const textLabel = dom.add('label', 'hearth-text-label', field);
  textLabel.textContent = 'Idea';
  const text = dom.add('input', 'hearth-text', field);
  const passField = dom.add('label', 'hearth-pass-field', form);
  passField.hidden = true;
  const pass = dom.add('select', 'hearth-pass', passField);
  pass.hidden = true;
  pass.value = 'outcome';
  const write = dom.add('button', 'hearth-write', form);
  const stop = dom.add('button', 'hearth-stop', form);
  const status = dom.add('p', 'hearth-paper-status', paper);
  return { idea, second, label, word, form, field, text, passField, pass, write, stop, status };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

test('writing stays in the house, and a third pass has nowhere to go', async (t) => {
  const dom = installDom(t);
  const nodes = paperDom(dom);
  location.hash = '#/';
  let stored = emptyPaper();
  const calls = [];
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const api = async (url, options = {}) => {
    calls.push(url);
    if (url === '/api/house' && options.method == null) {
      await gate;
      return { paper: emptyPaper() };
    }
    if (url === '/api/house/paper' && options.method === 'POST') {
      stored = options.body.stop ? stopPaper(stored) : recordPass(stored, options.body);
      return { paper: stored, speech: 'should not be spoken' };
    }
    throw new Error(`unexpected ${url}`);
  };

  startHearthPaper({ api, root: dom.body });
  const prevented = { defaultPrevented: false, preventDefault() { prevented.defaultPrevented = true; } };
  nodes.text.value = 'The fight already ended.';
  nodes.form.onsubmit(prevented);
  await settle();
  assert.equal(prevented.defaultPrevented, true);
  assert.equal(location.hash, '#/');
  assert.equal(nodes.idea.textContent, 'The fight already ended.');
  assert.equal(nodes.pass.hidden, false);
  assert.equal(nodes.status.textContent, '');

  releaseRead();
  await settle();
  assert.equal(nodes.idea.textContent, 'The fight already ended.');

  nodes.pass.value = 'split';
  nodes.text.value = 'Two endings.';
  nodes.form.onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(nodes.label.textContent, 'Split');
  assert.equal(nodes.second.textContent, 'Two endings.');
  assert.equal(nodes.write.hidden, true);
  assert.equal(location.hash, '#/');

  nodes.pass.hidden = false;
  nodes.text.value = 'One more.';
  nodes.form.onsubmit({ preventDefault() {} });
  await settle();
  assert.match(nodes.status.textContent, /third pass has nowhere to go/);
  assert.equal(stored.split, 'Two endings.');
  assert.equal(stored.passes, 2);

  nodes.stop.onclick();
  await settle();
  assert.equal(nodes.word.getAttribute('data-stopped'), 'true');
  assert.equal(nodes.form.hidden, true);
  assert.equal(stored.stopped, true);
  assert.equal(stored.word, 'stopped');
  assert.equal(location.hash, '#/');
  startHearthPaper({ api, root: dom.body });
  assert.deepEqual(calls.filter((url) => url === '/api/house'), ['/api/house']);
});

test('a named line is refused and the house still holds the idea', async (t) => {
  const dom = installDom(t);
  const nodes = paperDom(dom);
  location.hash = '#/agents/grok';
  let stored = recordPass(emptyPaper(), { pass: 'idea', text: 'The fight already ended.' });
  const api = async (url, options = {}) => {
    if (url === '/api/house' && options.method == null) return { paper: stored };
    if (url === '/api/house/paper') {
      stored = recordPass(stored, options.body);
      return { paper: stored };
    }
    throw new Error(`unexpected ${url}`);
  };
  startHearthPaper({ api, root: dom.body });
  await settle();
  nodes.text.value = 'Ask @Architect';
  nodes.pass.hidden = false;
  nodes.pass.value = 'outcome';
  nodes.form.onsubmit({ preventDefault() {} });
  await settle();
  assert.match(nodes.status.textContent, /does not mention anyone/);
  assert.equal(nodes.idea.textContent, 'The fight already ended.');
  assert.equal(stored.outcome, '');
  assert.equal(location.hash, '#/agents/grok');
});

test('opening the house keeps the paper where it was written', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-paper-keep-'));
  const kept = recordPass(recordPass(emptyPaper(), { pass: 'idea', text: 'The fight already ended.' }), {
    pass: 'outcome', text: 'Leave it on the hearth.',
  });
  fs.writeFileSync(path.join(dir, 'house.json'), `${JSON.stringify({
    brief: { place: 'night-desk' },
    note: { label: 'table', value: 'leave the kettle on', place: 'night-desk' },
    paper: kept,
  })}\n`);
  const hours = createHouseHours({ dataDir: dir, readJson: async () => ({}) });
  const opened = hours.ritual('open');
  assert.equal(opened.paper.idea, 'The fight already ended.');
  assert.equal(opened.paper.outcome, 'Leave it on the hearth.');
  assert.equal(opened.paper.passes, 2);
  assert.equal(opened.brief.place, 'table');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'));
  assert.equal(stored.paper.idea, 'The fight already ended.');
  assert.equal(stored.paper.outcome, 'Leave it on the hearth.');
  assert.equal(hours.ritual('last-light').paper.outcome, 'Leave it on the hearth.');
});

test('the paper module does not keep a timer, name a seat, or leave the house', () => {
  const src = fs.readFileSync(new URL('../src/ui/hearth-paper.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../src/ui/hearth-paper.css', import.meta.url), 'utf8');
  const page = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /registerPoll|setInterval|setTimeout|EventSource|child_process|launchd|\bsay\b|\/api\/voice|speak\(|location\.hash|location\.href|#\/agents|#\/threads/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /animation:\s*none/);
  assert.doesNotMatch(css, /@keyframes/);
  const hearth = page.slice(page.indexOf('data-room="hearth"'), page.indexOf('data-room="night-desk"'));
  assert.match(hearth, /id="hearth-paper"/);
  assert.match(hearth, /id="hearth-paper-form"/);
  assert.doesNotMatch(hearth, /hearth-paper-form"[^>]*#\//);
  assert.match(page, /src="\/ui\/hearth-paper\.js"/);
  assert.match(page, /href="\/ui\/hearth-paper\.css"/);
});

// WCAG contrast of the paper's text, computed from the real CSS values, at the four house hours.
const UI = (name) => fs.readFileSync(new URL(`../src/ui/${name}`, import.meta.url), 'utf8');

function cssVars(app, selector) {
  const escaped = selector.replace(/[[\]"]/g, '\\$&');
  const body = app.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]));
}

function splitTop(text) {
  const parts = [];
  let depth = 0;
  let part = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(part.trim()); part = ''; } else part += ch;
  }
  parts.push(part.trim());
  return parts;
}

// Understands var(--x), #rrggbb and color-mix(in srgb, a p%, b): all the paper uses.
function colorOf(value, vars) {
  const x = value.trim();
  const named = x.match(/^var\((--[\w-]+)\)$/);
  if (named) return colorOf(vars[named[1]], vars);
  if (/^#[0-9a-f]{6}$/i.test(x)) return [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16));
  const mix = x.match(/^color-mix\(in srgb,(.*)\)$/s);
  assert.ok(mix, `cannot read color ${x}`);
  const [a, b] = splitTop(mix[1]).map((p) => {
    const m = p.match(/^(.*?)(?:\s+([\d.]+)%)?$/s);
    return { color: m[1], pct: m[2] == null ? null : Number(m[2]) };
  });
  const pa = a.pct ?? 100 - (b.pct ?? 50);
  const pb = b.pct ?? 100 - pa;
  const ca = colorOf(a.color, vars);
  const cb = colorOf(b.color, vars);
  return ca.map((v, i) => (v * pa + cb[i] * pb) / (pa + pb));
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('the paper has an edge: a lit lip, a sheet beneath, a soft shadow, and nothing moves', () => {
  const css = UI('hearth-paper.css');
  const rule = css.match(/\.hearth-paper \{([^}]*)\}/)[1];
  const shadow = rule.match(/box-shadow:([^;]*);/s)?.[1];
  assert.ok(shadow, 'the paper has a box-shadow edge');
  const layers = splitTop(shadow);
  assert.equal(layers.length, 3);
  assert.match(layers[0], /^inset 0 1px 0 /);
  assert.match(layers[1], /^0 2px 0 -1px /);
  assert.match(layers[2], /^0 \d+px \d+px -\d+px rgba\(0, 0, 0, /);
  assert.match(rule, /border:\s*1px solid/);
  assert.doesNotMatch(css, /@keyframes|(?:transition|animation):\s*(?!none)\S/);
});

test('paper text stays at 4.5:1 or better over the paper at all four house hours', () => {
  const app = UI('app.css');
  const css = UI('hearth-paper.css');
  const gradient = css.match(/\.hearth-paper \{[^}]*?background:\s*linear-gradient\(([^;]*)\);/s)[1];
  const [, ...stops] = splitTop(gradient);
  assert.equal(stops.length, 2);
  const phases = { morning: 'morning', afternoon: 'afternoon', 'last light': 'evening', night: 'night' };
  for (const [hour, phase] of Object.entries(phases)) {
    const selector = `:root[data-house="${phase}"]`;
    const phaseVars = cssVars(app, selector);
    assert.ok(Object.keys(phaseVars).length, `${hour}: no ${selector} block in app.css`);
    assert.ok(phaseVars['--panel'], `${hour}: ${selector} must set --panel`);
    const vars = { ...cssVars(app, ':root'), ...phaseVars };
    for (const [name, token] of [['text', 'var(--text)'], ['dim', 'var(--dim)']]) {
      for (const stop of stops) {
        const ratio = contrast(colorOf(token, vars), colorOf(stop, vars));
        assert.ok(ratio >= 4.5, `${name} over the paper at ${hour} is ${ratio.toFixed(2)}:1`);
      }
    }
  }
});
