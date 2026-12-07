// Offline accessibility checks (no browser, no network). The full axe-core + headless Chrome pass
// and its findings live in docs/audits/a11y-2026-12-04.md; these pin the fixes that pass made.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (file) => fs.readFileSync(new URL(`../src/ui/${file}`, import.meta.url), 'utf8');

// Custom properties declared in `selector { ... }` blocks of one stylesheet, in source order.
function tokens(css, selector) {
  const out = {};
  const head = selector.replace(/[[\]"]/g, '\\$&');
  for (const block of css.matchAll(new RegExp(`(?:^|\\n)${head}\\s*\\{([^}]*)\\}`, 'g'))) {
    for (const [, name, value] of block[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[name] = value.trim();
  }
  return out;
}

// Tokens on <html> for one house phase, in cascade order: every :root block, then every phase block.
function phaseTokens(phase) {
  const sheets = ['app.css', 'cockpit-tokens.css', 'cockpit-a11y.css'].map(read);
  const all = Object.assign({}, ...sheets.map((css) => tokens(css, ':root')),
    ...sheets.map((css) => tokens(css, `:root[data-house="${phase}"]`)));
  const resolve = (value, depth = 0) => {
    const ref = value.match(/^var\((--[\w-]+)\)$/);
    return ref && depth < 8 ? resolve(all[ref[1]], depth + 1) : value;
  };
  return (name) => resolve(all[name]);
}

function luminance(hex) {
  const [r, g, b] = hex.match(/^#(\w\w)(\w\w)(\w\w)$/).slice(1).map((x) => {
    const v = parseInt(x, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('text tokens reach 4.5:1 on every surface in every house phase', () => {
  const texts = ['--text', '--text-muted', '--faint', '--link', '--sev-down', '--sev-stale', '--sev-needs-you'];
  const grounds = ['--bg', '--side', '--panel', '--card'];
  const failures = [];
  for (const phase of ['morning', 'afternoon', 'evening', 'night']) {
    const token = phaseTokens(phase);
    for (const fg of texts) {
      for (const bg of grounds) {
        const ratio = contrast(token(fg), token(bg));
        if (ratio < 4.5) failures.push(`${phase} ${fg} ${token(fg)} on ${bg} ${token(bg)}: ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('stale widgets grey out without fading text below contrast', () => {
  const css = read('cockpit-a11y.css');
  assert.doesNotMatch(css, /\[data-state="stale"\][^{]*\{[^}]*opacity/);
});

test('morning brief links are underlined, not color alone (WCAG 1.4.1)', () => {
  const css = read('morning-brief.js').match(/const CSS = `([\s\S]*?)`;/)[1];
  assert.doesNotMatch(css, /(^|\n)a \{[^}]*text-decoration:\s*none/);
});

test('the command palette trigger is at least 24px square (WCAG 2.5.8)', () => {
  assert.match(read('cockpit-a11y.css'), /\.search kbd \{[^}]*min-height: 24px;[^}]*min-width: 24px;/);
});

test('nothing focusable sits inside aria-hidden markup', () => {
  const html = read('index.html');
  const offenders = [];
  for (const open of html.matchAll(/<(\w+)\b[^>]*\baria-hidden="true"[^>]*>/g)) {
    // Walk to the balanced close of this element.
    const tags = new RegExp(`<(/?)${open[1]}\\b[^>]*>`, 'g');
    tags.lastIndex = open.index + open[0].length;
    let depth = 1;
    let tag;
    while (depth && (tag = tags.exec(html))) depth += tag[1] ? -1 : 1;
    const inner = html.slice(open.index + open[0].length, tag ? tag.index : html.length);
    if (/tabindex="0"|<button\b|<a\s[^>]*href/.test(inner)) offenders.push(open[0]);
  }
  assert.deepEqual(offenders, []);
});

test('the room has a visually hidden level-one heading inside main', () => {
  assert.match(read('index.html'), /<main\b[^>]*\bid="main"[^>]*>\s*<h1 class="sr">Agent Room<\/h1>/);
});

test('the visually hidden room heading cannot shift the stage layout', () => {
  const app = read('app.css');
  const a11y = read('cockpit-a11y.css');
  // The conflict that caused a 37px shift: .stage > * sets position:relative on the h1.
  assert.match(app, /\.stage\s*>\s*\*\s*\{[^}]*position:\s*relative/);
  // A more specific rule must keep .sr absolutely positioned, with no margin, so it stays out of flow.
  const block = a11y.match(/\.stage\s*>\s*\.sr\s*\{([^}]*)\}/);
  assert.ok(block, 'cockpit-a11y.css must declare .stage > .sr');
  assert.match(block[1], /position:\s*absolute/);
  assert.match(block[1], /margin:\s*0/);
});

test('the sidebar and activity rail have distinct landmark names', () => {
  const html = read('index.html');
  assert.match(html, /<aside class="side" aria-label="Chats and agents">/);
  assert.match(html, /<aside class="rail" aria-label="Room activity and tools">/);
});

test('the message log holds announcements while a reply streams', async () => {
  globalThis.CSS ??= { escape: (s) => s };
  const { createMessageView } = await import('../src/ui/lane11-instant.js');
  const attrs = {};
  const log = {
    querySelector: () => null,
    setAttribute: (k, v) => { attrs[k] = v; },
    removeAttribute: (k) => { delete attrs[k]; },
  };
  const view = createMessageView(() => ({}), () => {});
  view.update(log, { id: 'm1', discard: true, streaming: true });
  assert.equal(attrs['aria-busy'], 'true');
  view.update(log, { id: 'm1', discard: true });
  assert.equal('aria-busy' in attrs, false);
});
