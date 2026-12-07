// Counts the distinct type and motion values (font size, line height, duration, delay, easing) the room's stylesheets spell out by hand.
// node scripts/token-audit.mjs [--dir src/ui] [--json]
// A value written as var(--token, fallback) counts as one outer var() reference, not as a literal; a var() nested in the fallback is not counted. Reads files only; no network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TIME = /(?<![\w.-])-?\d*\.?\d+m?s\b/g;
const EASING = /\b(?:ease(?:-in-out|-in|-out)?|linear|step-start|step-end)\b|(?:cubic-bezier|steps)\([^)]*\)/g;

// Replace var(--name, fallback) with @--name so the fallback is not counted as a literal.
function tokenize(value) {
  let out = value;
  for (let prev; prev !== out;) {
    prev = out;
    out = out.replace(/var\(\s*(--[\w-]+)\s*(?:,[^()]*(?:\([^()]*\)[^()]*)*)?\)/g, '@$1');
  }
  return out;
}

export function auditCss(css) {
  const found = { 'font-size': [], 'line-height': [], duration: [], delay: [], easing: [], tokens: [] };
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
  for (const [, prop, raw] of body.matchAll(/(?:^|[{;\s])([a-z-]+)\s*:\s*([^;{}]+)/g)) {
    const value = tokenize(raw.replace(/!important/, '').trim());
    found.tokens.push(...(value.match(/@--[\w-]+/g) ?? []));
    const literal = (v) => v && !v.startsWith('@') && !/^(inherit|initial|unset|normal)$/.test(v);
    if (prop === 'font-size' && literal(value)) found['font-size'].push(value);
    else if (prop === 'line-height' && literal(value)) found['line-height'].push(value);
    else if (prop === 'font') {
      const m = value.match(/(?:^|\s)([^\s/]+)(?:\s*\/\s*([^\s]+))?\s+[^\s]/);
      if (m && /\d/.test(m[1]) && literal(m[1])) found['font-size'].push(m[1]);
      if (m && m[2] && literal(m[2])) found['line-height'].push(m[2]);
    } else if (/^(transition|animation)-duration$/.test(prop)) {
      found.duration.push(...(value.match(TIME) ?? []));
    } else if (/^(transition|animation)-delay$/.test(prop)) {
      found.delay.push(...(value.match(TIME) ?? []));
    } else if (/^(transition|animation)-timing-function$/.test(prop)) {
      found.easing.push(...(value.replace(/@--[\w-]+/g, "").match(EASING) ?? []));
    } else if (prop === 'transition' || prop === 'animation') {
      // In a shorthand layer the first time is the duration and the second the delay. A token counts as a time
      // slot unless its name says easing. shortcut: guesses from token names; a token named otherwise would shift slots.
      for (const layer of value.split(/,(?![^()]*\))/)) { // split layers, not commas inside cubic-bezier()
        const slots = layer.match(/@--[\w-]+|(?<![\w.-])-?\d*\.?\d+m?s\b/g)?.filter((s) => !/^@--.*(ease|curve)/.test(s)) ?? [];
        if (slots[0] && !slots[0].startsWith('@')) found.duration.push(slots[0]);
        if (slots[1] && !slots[1].startsWith('@')) found.delay.push(slots[1]);
        found.easing.push(...(layer.replace(/@--[\w-]+/g, '').match(EASING) ?? []));
      }
    }
  }
  return found;
}

export function auditDir(dir) {
  const totals = { 'font-size': new Map(), 'line-height': new Map(), duration: new Map(), delay: new Map(), easing: new Map(), tokens: new Map() };
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.css')).sort()) {
    const found = auditCss(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const [kind, values] of Object.entries(found)) for (const v of values) totals[kind].set(v, (totals[kind].get(v) ?? 0) + 1);
  }
  return totals;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--dir');
  const dir = at >= 0 ? args[at + 1] : 'src/ui';
  const totals = auditDir(dir);
  if (args.includes('--json')) {
    console.log(JSON.stringify(Object.fromEntries(Object.entries(totals).map(([k, m]) => [k, Object.fromEntries(m)])), null, 2));
  } else {
    for (const [kind, map] of Object.entries(totals)) {
      const uses = [...map.values()].reduce((a, b) => a + b, 0);
      const label = kind === 'tokens' ? 'outer var() references (a var() nested in a fallback is not counted)' : `${kind} literals`;
      console.log(`${label}: ${map.size} distinct, ${uses} uses`);
    }
  }
}
