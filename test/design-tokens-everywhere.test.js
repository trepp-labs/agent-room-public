// Design tokens (#250), held across every stylesheet. design-tokens.test.js checks the seven files
// the first adoption touched, and reads only the top level of src/ui. Lanes now add CSS under
// src/ui/wave/<lane>/, so these rules walk every folder and every later adopter.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = fileURLToPath(new URL('../src/ui/', import.meta.url));
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const CSS = fs.readdirSync(UI, { recursive: true })
  .filter((f) => f.endsWith('.css'))
  .map((f) => [f, strip(fs.readFileSync(path.join(UI, f), 'utf8'))]);
const SCRIPTS = fs.readdirSync(UI, { recursive: true })
  .filter((f) => /\.(js|html)$/.test(f))
  .map((f) => fs.readFileSync(path.join(UI, f), 'utf8'))
  .join('\n');
const TOKENS = CSS.find(([f]) => f === 'cockpit-tokens.css')[1];
const ROOT = new Map([...TOKENS.slice(0, TOKENS.indexOf('@media')).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)]
  .map(([, name, value]) => [name, value.trim()]));
const px = (v) => { const c = /^calc\(\s*(\d*\.?\d+)rem\s*\/\s*13\.5\s*\)$/.exec(v); return c ? parseFloat(c[1]) : v.endsWith('px') ? parseFloat(v) : NaN; };
const ms = (v) => (v.endsWith('ms') ? parseFloat(v) : v.endsWith('s') ? parseFloat(v) * 1000 : NaN);

// var(--name, fallback) with a fallback that may itself hold parentheses one level deep.
function* uses(css) {
  for (const m of css.matchAll(/var\(\s*(--[\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*?))?\s*\)/g)) yield { name: m[1], fallback: m[2] };
}

test('the scan reaches the lane folders', () => {
  assert.ok(CSS.some(([f]) => f.includes(path.sep)), 'no nested stylesheet found; did src/ui/wave move?');
  assert.ok(CSS.length > 40, `only ${CSS.length} stylesheets`);
});

test('every scale token used anywhere is declared, and its fallback equals the token', () => {
  for (const [file, css] of CSS) {
    if (file === 'cockpit-tokens.css') continue;
    for (const { name, fallback } of uses(css)) {
      if (!/^--(fs|lh|dur|ease)-/.test(name)) continue;
      const value = ROOT.get(name);
      assert.ok(value, `${file}: ${name} is not a token (a typo falls back silently)`);
      assert.ok(fallback, `${file}: ${name} needs a fallback for pages without cockpit-tokens.css`);
      if (name.startsWith('--fs-')) assert.equal(px(fallback), px(value), `${file}: ${name} fallback ${fallback}`);
      else if (name.startsWith('--dur-')) assert.equal(ms(fallback), ms(value), `${file}: ${name} fallback ${fallback}`);
      else assert.equal(fallback, value, `${file}: ${name} fallback ${fallback}`);
    }
  }
});

test('no stylesheet in any folder redefines a scale token', () => {
  for (const [file, css] of CSS) {
    if (file === 'cockpit-tokens.css') continue;
    assert.doesNotMatch(css, /(^|[{;\s])--(fs|lh|dur|ease)-[\w-]+\s*:/, `${file} redefines a scale token`);
  }
});

test('no loop in any folder runs on a duration token (0.01ms under reduced motion would strobe)', () => {
  for (const [file, css] of CSS) {
    for (const [decl] of css.matchAll(/animation(?:-duration)?\s*:[^;}]*/g)) {
      if (/infinite/.test(decl)) assert.doesNotMatch(decl, /--dur-/, `${file}: ${decl}`);
    }
    // A loop split into longhands: the rule that sets infinite must not take a --dur- duration either.
    for (const [rule] of css.matchAll(/\{[^{}]*animation-iteration-count\s*:\s*infinite[^{}]*\}/g)) {
      assert.doesNotMatch(rule, /animation-duration\s*:[^;]*--dur-/, `${file}: ${rule.replace(/\s+/g, ' ')}`);
    }
  }
});

test('every var() without a fallback names a property something defines', () => {
  const declared = new Set();
  for (const [, css] of CSS) for (const [, name] of css.matchAll(/(--[\w-]+)\s*:/g)) declared.add(name);
  const missing = [];
  for (const [file, css] of CSS) {
    for (const { name, fallback } of uses(css)) {
      // Set from script (style.setProperty, inline style strings) counts as defined.
      if (fallback === undefined && !declared.has(name) && !SCRIPTS.includes(name)) missing.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual([...new Set(missing)], [], 'an undefined custom property makes the whole declaration invalid');
});
