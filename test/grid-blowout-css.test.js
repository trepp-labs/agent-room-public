import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function rules(path) {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const css = path.endsWith('.html') ? source.match(/<style>([\s\S]*?)<\/style>/)[1] : source;
  const uncommented = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return Array.from(uncommented.matchAll(/([^{}]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g))
    .filter(([, selectors]) => !selectors.trim().startsWith('@'))
    .map(([, selectors, body]) => ({
      selectors: selectors.split(',').map((selector) => selector.trim().replace(/\s+/g, ' ')),
      body,
    }));
}

function assertRule(sheet, selector, ...declarations) {
  const body = sheet.filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body).join('\n');
  assert.ok(body, `Missing rule for ${selector}`);
  for (const declaration of declarations) {
    assert.match(body, declaration, selector);
  }
  return body;
}

const shrink = /(?:^|;)\s*min-width:\s*0\s*(?:;|$)/;
const wrap = /(?:^|;)\s*overflow-wrap:\s*anywhere\s*(?:;|$)/;
const normal = /(?:^|;)\s*word-break:\s*normal\s*(?:;|$)/;
const inbox = rules('src/ui/lane9-inbox.css');

test('Room grid children can shrink within their tracks', () => {
  for (const child of ['.top', '.side', '.stage', '.rail']) {
    assertRule(inbox, `body > ${child}`, shrink);
  }
  assertRule(inbox, '#lane9-list', shrink);
  assertRule(inbox, '#lane9-detail', shrink, wrap, normal);
});

test('Inbox items wrap long tokens', () => {
  for (const item of ['.inbox-item', '.lane9-option']) {
    assertRule(inbox, item, shrink, wrap, normal);
  }
  assertRule(
    inbox,
    '.lane9-option strong',
    /(?:^|;)\s*overflow:\s*hidden\s*(?:;|$)/,
    /(?:^|;)\s*text-overflow:\s*ellipsis\s*(?:;|$)/,
    /(?:^|;)\s*white-space:\s*nowrap\s*(?:;|$)/,
  );
});

test('Message text can shrink and wrap at desktop widths', () => {
  const voice = rules('src/ui/lane12-voice.css');
  assertRule(voice, '.msg > div', shrink, wrap, normal);
});

test('Slate sections and row bodies can shrink and wrap', () => {
  const slate = rules('public/slate.html');
  assertRule(slate, 'main > section', shrink);
  assertRule(slate, '.body', shrink);
  assertRule(slate, '.line', shrink, wrap, normal);
});

test('Shelf rows can shrink and wrap', () => {
  assertRule(inbox, '.shelf-row', shrink, wrap, normal);
  assertRule(inbox, '.shelf-row > *', shrink);
});
