import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditCss } from '../scripts/token-audit.mjs';

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui');
const read = (file) => fs.readFileSync(path.join(UI, file), 'utf8');
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const TOKENS = strip(read('cockpit-tokens.css'));
const ADOPTED = ['now-strip.css', 'conversation-space.css', 'lane9-inbox.css', 'mcp-flow.css', 'lane7-replay-strip.css', 'acp.css', 'seat-presence.css'];
const SCALE = /--(fs|lh|dur|ease)-[\w-]+/;

// Token values as declared in the first :root block (the non-reduced-motion one).
function rootValues() {
  const values = new Map();
  const first = TOKENS.slice(0, TOKENS.indexOf('@media'));
  for (const [, name, value] of first.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) values.set(name, value.trim());
  return values;
}
const values = rootValues();
// The room root is 13.5px (app.css), so calc(Nrem / 13.5) is exactly N px there.
const px = (v) => { const c = /^calc\(\s*(\d*\.?\d+)rem\s*\/\s*13\.5\s*\)$/.exec(v); return c ? parseFloat(c[1]) : v.endsWith('px') ? parseFloat(v) : NaN; };

test('the room root the type scale is written against is still 13.5px', () => {
  assert.match(strip(read('app.css')), /:root\s*\{[^}]*font:\s*13\.5px\//);
});
const ms = (v) => (v.endsWith('ms') ? parseFloat(v) : v.endsWith('s') ? parseFloat(v) * 1000 : NaN);

test('the type scale exists, is rem-based, and reading sizes are never below 12px', () => {
  for (const step of ['deco', 'xs', 'sm', 'md', 'lg', 'xl']) {
    const v = values.get(`--fs-${step}`);
    assert.match(v ?? '', /^calc\(\d*\.?\d+rem \/ 13\.5\)$/, `--fs-${step} is rem, relative to the 13.5px room root`);
  }
  for (const step of ['xs', 'sm', 'md', 'lg', 'xl']) {
    assert.ok(px(values.get(`--fs-${step}`)) >= 12, `--fs-${step} is at least 12px`);
    assert.match(values.get(`--lh-${step}`) ?? '', /^\d*\.?\d+$/, `--lh-${step} is unitless`);
  }
  assert.equal(px(values.get('--fs-deco')), 11);
});

test('motion tokens exist', () => {
  for (const name of ['--dur-fast', '--dur-base', '--dur-slow']) assert.ok(ms(values.get(name)) > 0, name);
  assert.ok(ms(values.get('--dur-fast')) < ms(values.get('--dur-base')) && ms(values.get('--dur-base')) < ms(values.get('--dur-slow')));
  assert.ok(values.get('--ease-out'));
  assert.ok(values.get('--ease-in-out'));
  assert.equal(values.get('--motion-play'), 'running');
});

test('one reduced-motion rule sets the durations to 0.01ms, and no other stylesheet redefines the scale', () => {
  const rules = [...TOKENS.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{([^}]*)\}/g)];
  assert.equal(rules.length, 1);
  for (const name of ['--dur-fast', '--dur-base', '--dur-slow']) {
    assert.match(rules[0][1], new RegExp(`${name}\\s*:\\s*0?\\.01ms`));
  }
  assert.match(rules[0][1], /--motion-play\s*:\s*paused/);
  for (const file of fs.readdirSync(UI).filter((f) => f.endsWith('.css') && f !== 'cockpit-tokens.css')) {
    assert.doesNotMatch(strip(read(file)), /(^|[{;\s])--(fs|lh|dur|ease)-[\w-]+\s*:/, `${file} must not redefine a scale token`);
  }
});

test('the color tokens that were here before are all still here', () => {
  for (const name of ['--surface', '--surface-raised', '--surface-sunken', '--text-muted', '--border', '--border-strong', '--accent', '--focus',
    '--link', '--selection-bg', '--scrim', '--sev-stuck', '--sev-down', '--sev-down-bg', '--sev-needs-you', '--sev-stale', '--sev-ok']) {
    assert.ok(values.has(name), name);
  }
});

test('adopted files use scale tokens only with a fallback equal to the token value', () => {
  let uses = 0;
  for (const file of ADOPTED) {
    for (const [, name, fallback] of strip(read(file)).matchAll(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]+?))?\s*\)/g)) {
      if (!SCALE.test(name)) continue;
      uses++;
      const value = values.get(name);
      assert.ok(value, `${file}: ${name} is a declared token`);
      assert.ok(fallback, `${file}: ${name} has a fallback`);
      if (name.startsWith('--fs-')) assert.equal(px(fallback), px(value), `${file}: ${name} fallback ${fallback}`);
      else if (name.startsWith('--dur-')) assert.equal(ms(fallback), ms(value), `${file}: ${name} fallback ${fallback}`);
      else assert.equal(fallback, value, `${file}: ${name} fallback ${fallback}`);
    }
  }
  assert.ok(uses > 40, `expected the adoption to hold, saw ${uses} uses`);
});

test('no infinite loop takes a duration token (0.01ms under reduced motion would strobe)', () => {
  for (const file of fs.readdirSync(UI).filter((f) => f.endsWith('.css'))) {
    for (const [decl] of strip(read(file)).matchAll(/animation\s*:[^;}]*/g)) {
      if (/infinite/.test(decl)) assert.doesNotMatch(decl, /--dur-/, `${file}: ${decl}`);
    }
  }
});

test('token-audit counts literals and leaves var() fallbacks out', () => {
  const found = auditCss(`a { font-size: 12px; line-height: var(--lh-md, 1.65); transition: opacity 180ms ease; }
    b { font: var(--fs-xs, 12px)/1.45 monospace; animation: x var(--dur-fast, 180ms) var(--ease-out, ease-out) 1; }
    @keyframes x { 50% { opacity: .5; } }`);
  assert.deepEqual(found['font-size'], ['12px']);
  assert.deepEqual(found['line-height'], ['1.45']);
  assert.deepEqual(found.duration, ['180ms']);
  assert.deepEqual(found.easing, ['ease']);
  assert.deepEqual(found.tokens.sort(), ['@--dur-fast', '@--ease-out', '@--fs-xs', '@--lh-md']);
});

test('token-audit counts delays apart from durations', () => {
  const found = auditCss(`a { animation: sway 9s ease-in-out -4.2s infinite, glow 2s cubic-bezier(.2, 0, 0, 1); }
    b { transition: opacity var(--dur-fast, 180ms) var(--ease-out, ease-out) 60ms; animation-delay: -1s; animation-timing-function: var(--ease-out, ease-out); }`);
  assert.deepEqual(found.duration, ['9s', '2s']);
  assert.deepEqual(found.delay, ['-4.2s', '60ms', '-1s']);
  assert.deepEqual(found.easing, ['ease-in-out', 'cubic-bezier(.2, 0, 0, 1)']);
});
