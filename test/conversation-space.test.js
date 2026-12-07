import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../src/ui/conversation-space.css', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
const routes = fs.readFileSync(new URL('../src/api/routes.js', import.meta.url), 'utf8');

function blocks(sheet) {
  const stripped = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1].trim().replace(/\s+/g, ' '),
    body: match[2],
  }));
}

function luminance(hex) {
  const channels = hex.slice(1).match(/../g).map((pair) => parseInt(pair, 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('conversation space stays on the thread panel with the panel palette', () => {
  const rules = blocks(css);
  assert.ok(rules.length >= 6);
  for (const rule of rules) {
    assert.match(rule.selector, /#view-thread/);
    assert.equal(rule.selector.includes(':root'), false, rule.selector);
  }
  assert.equal(css.includes(':root'), false);
  assert.equal(css.includes('data-house'), false);
  assert.equal(/--bg|--house-wash/.test(css), false);
  assert.equal(css.includes('#6f6e78'), false);
  assert.equal(/@keyframes|\banimation\b|\btransition\b/.test(css), false);
  assert.equal(/hearth|tableau|house|\.seat/i.test(css), false);
  assert.equal(/url\s*\(|https?:/i.test(css), false);
  assert.equal(/\bopacity\b/.test(css), false);

  const hexes = [...new Set([...css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase()))];
  const allowed = ['#f4f1ea', '#c8c6d0', '#2c333a', '#0c0c0e'];
  for (const hex of hexes) assert.ok(allowed.includes(hex), hex);
});

test('the log breathes, the measure holds, and the name leads', () => {
  const rules = blocks(css);
  const find = (selector) => rules.filter((rule) => rule.selector === selector);

  const log = find('#view-thread #log');
  assert.equal(log.length, 2);
  assert.match(log[0].body, /row-gap:\s*28px/);
  assert.match(log[0].body, /padding:\s*24px 28px 28px/);
  assert.match(log[1].body, /row-gap:\s*22px/);
  assert.match(log[1].body, /padding:\s*16px 16px 20px/);
  assert.match(css, /@media \(max-width: 640px\)/);

  assert.match(find('#view-thread #log .msg')[0].body, /max-width:\s*min\(100%, 72ch\)/);
  assert.match(find('#view-thread #log .msg > div')[0].body, /min-width:\s*0/);

  const body = find('#view-thread #log .msg p:not(.tell)')[0].body;
  assert.match(body, /font-size:\s*15px/);
  assert.match(body, /line-height:\s*1\.65/);
  assert.match(body, /margin:\s*6px 0 0/);

  const name = find('#view-thread #log .msg header b')[0].body;
  assert.match(name, /color:\s*#f4f1ea/);
  assert.match(name, /font-size:\s*13px/);
  assert.match(name, /font-weight:\s*700/);

  const quiet = rules.find((rule) => /header :is\(time, \.badge\.quiet\)$/.test(rule.selector));
  assert.ok(quiet);
  assert.match(quiet.body, /color:\s*#c8c6d0/);
  assert.match(quiet.body, /font-size:\s*11px/);
  assert.match(quiet.body, /font-weight:\s*400/);

  const voice = find('#view-thread #log .msg header .voice-control')[0].body;
  assert.match(voice, /font-size:\s*11px/);
  assert.doesNotMatch(voice, /color/);

  assert.doesNotMatch(find('#view-thread #log .msg header')[0].body, /margin/);
});

test('the tell line keeps its own size from app.css', () => {
  const sheet = blocks(css);
  for (const rule of sheet) {
    if (/font-size|line-height|margin/.test(rule.body) && /\.msg p\b/.test(rule.selector)) {
      assert.match(rule.selector, /\.msg p:not\(\.tell\)/, rule.selector);
    }
  }
  assert.equal(css.includes('.tell {'), false);
  const app = fs.readFileSync(new URL('../src/ui/app.css', import.meta.url), 'utf8');
  assert.match(app, /\.msg \.tell \{ margin: 2px 0 0; font-size: 12px; \}/);
});

test('a message keeps its own line breaks and wraps long runs', () => {
  const body = blocks(css).find((rule) => rule.selector === '#view-thread #log .msg p:not(.tell)').body;
  assert.match(body, /white-space:\s*pre-wrap/);
  assert.match(body, /overflow-wrap:\s*anywhere/);
  const app = fs.readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const messageElement = app.slice(app.indexOf('function messageElement(')).split('\n}\n')[0];
  assert.match(messageElement, /paragraph\.textContent = text;/);
});

test('the page serves conversation space after the comm ground', () => {
  const ground = html.indexOf('<link rel="stylesheet" href="/ui/comm-ground.css">');
  const space = html.indexOf('<link rel="stylesheet" href="/ui/conversation-space.css">');
  assert.ok(ground > -1 && space > ground);
  assert.equal(html.split('href="/ui/conversation-space.css"').length, 2);
  assert.match(routes, /\['\/ui\/conversation-space\.css', 'conversation-space\.css'\]/);
});

test('primary and secondary text clear WCAG AA on both grounds', () => {
  for (const ink of ['#f4f1ea', '#c8c6d0']) {
    for (const ground of ['#0c0c0e', '#2c333a']) {
      assert.ok(contrast(ink, ground) >= 4.5, `${ink} on ${ground}: ${contrast(ink, ground).toFixed(2)}`);
    }
  }
  assert.ok(Math.abs(contrast('#ffffff', '#000000') - 21) < 1e-9);
});
