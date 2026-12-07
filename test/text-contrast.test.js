// Text contrast for --gold, --red-2, --green and the morning-brief link (--link).
// Parses the cascade in app.css → cockpit-tokens.css → cockpit-a11y.css the same way
// test/a11y.test.js does, and fails if any used text/background pair drops under 4.5:1.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (file) => fs.readFileSync(new URL(`../src/ui/${file}`, import.meta.url), 'utf8');

function tokens(css, selector) {
  const out = {};
  const head = selector.replace(/[[\]"]/g, '\\$&');
  for (const block of css.matchAll(new RegExp(`(?:^|\\n)${head}\\s*\\{([^}]*)\\}`, 'g'))) {
    for (const [, name, value] of block[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[name] = value.trim();
  }
  return out;
}

function phaseTokens(phase) {
  const sheets = ['app.css', 'cockpit-tokens.css', 'cockpit-a11y.css'].map(read);
  const all = Object.assign({}, ...sheets.map((css) => tokens(css, ':root')),
    ...sheets.map((css) => tokens(css, `:root[data-house="${phase}"]`)));
  const resolve = (value, depth = 0) => {
    if (value == null) return value;
    const ref = value.match(/^var\((--[\w-]+)(?:,\s*([^)]+))?\)$/);
    if (!ref || depth >= 8) return value;
    return all[ref[1]] != null ? resolve(all[ref[1]], depth + 1) : (ref[2] ? resolve(ref[2].trim(), depth + 1) : value);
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

// Tokens used as text (color:) in src/ui, including aliases the morning brief and cockpit use.
const TEXTS = ['--gold', '--red-2', '--green', '--link', '--sev-needs-you', '--sev-ok', '--sev-stuck'];
const GROUNDS = ['--bg', '--side', '--panel', '--card', '--top', '--field'];
const PHASES = ['morning', 'afternoon', 'evening', 'night'];

test('gold, red-2, green and link text reach 4.5:1 on every house surface', () => {
  const app = read('app.css');
  const failures = [];
  for (const phase of PHASES) {
    const head = `:root[data-house="${phase}"]`.replace(/[[\]"]/g, '\\$&');
    const body = app.match(new RegExp(`(?:^|\\n)${head}\\s*\\{([^}]*)\\}`))?.[1];
    assert.ok(body, `app.css has no :root[data-house="${phase}"] block`);
    assert.match(body, /--panel\s*:/, `${phase} data-house block must set --panel`);
    const token = phaseTokens(phase);
    for (const fg of TEXTS) {
      const fgHex = token(fg);
      assert.match(fgHex, /^#[0-9a-fA-F]{6}$/, `${phase} ${fg} should resolve to a hex, got ${fgHex}`);
      for (const bg of GROUNDS) {
        const bgHex = token(bg);
        assert.match(bgHex, /^#[0-9a-fA-F]{6}$/, `${phase} ${bg} should resolve to a hex, got ${bgHex}`);
        const ratio = contrast(fgHex, bgHex);
        if (ratio < 4.5) failures.push(`${phase} ${fg} ${fgHex} on ${bg} ${bgHex}: ${ratio.toFixed(2)}:1`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('the morning brief link uses --link, and that token clears 4.5:1 on the brief card', () => {
  const css = read('morning-brief.js').match(/const CSS = `([\s\S]*?)`;/)[1];
  assert.match(css, /(^|\n)a \{[^}]*color:\s*var\(--link/);
  const token = phaseTokens('morning');
  const ratio = contrast(token('--link'), token('--card'));
  assert.ok(ratio >= 4.5, `morning brief --link ${token('--link')} on --card ${token('--card')} is ${ratio.toFixed(2)}:1`);
  // --link follows --red-2, so a drift in only one of them still fails the pair test above.
  assert.equal(token('--link'), token('--red-2'));
});
