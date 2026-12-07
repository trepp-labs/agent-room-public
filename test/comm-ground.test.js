import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyCommGround, COMM_GROUND_THEMES } from '../src/ui/comm-ground.js';
import { installDom } from './helpers.js';

const css = fs.readFileSync(new URL('../src/ui/comm-ground.css', import.meta.url), 'utf8');
const source = fs.readFileSync(new URL('../src/ui/comm-ground.js', import.meta.url), 'utf8');

function blocks(sheet) {
  const stripped = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1].trim().replace(/\s+/g, ' '),
    body: match[2],
  }));
}

test('the conversation ground is black, gunmetal, or glass on the panel only', () => {
  const rules = blocks(css);
  assert.ok(rules.length >= 4);
  for (const rule of rules) {
    assert.match(rule.selector, /#view-thread/);
    assert.equal(rule.selector.includes(':root'), false, rule.selector);
  }
  assert.equal(css.includes(':root'), false);
  assert.equal(css.includes('data-house'), false);
  assert.equal(css.includes('house-wash'), false);
  assert.equal(css.includes('#6f6e78'), false);
  assert.equal(/@keyframes|\banimation\b|\btransition\b|prefers-reduced-motion/.test(css), false);
  assert.equal(/tableau|hearth|house-light|house-paper|\.seat/.test(css), false);

  const hexes = [...css.matchAll(/#[0-9a-fA-F]{3,8}/g)].map((match) => match[0].toLowerCase());
  assert.deepEqual([...new Set(hexes)].sort(), ['#0c0c0e', '#2c333a', '#c8c6d0', '#f4f1ea']);

  const glass = rules.filter((rule) => rule.selector.includes('data-comm-ground="glass"'));
  assert.equal(glass.length, 1);
  assert.match(glass[0].body, /color:\s*#f4f1ea/);
  assert.match(glass[0].body, /linear-gradient/);
  assert.match(glass[0].body, /rgb\(12 12 14 \/ 0\.72\)/);
  assert.match(glass[0].body, /rgb\(44 51 58 \/ 0\.84\)/);
  assert.match(glass[0].body, /rgb\(12 12 14 \/ 0\.93\)/);
  assert.doesNotMatch(glass[0].body, /86%/);
  assert.match(glass[0].body, /backdrop-filter:\s*blur\(16px\)/);
  assert.equal(glass[0].selector.includes('#view-thread'), true);
  assert.match(css, /font-family:\s*"Open Mono Kinkie", "JetBrains Mono", "Cascadia Mono", ui-monospace, monospace/);
  assert.equal(/url\s*\(|https?:/i.test(css), false);

  const chair = rules.find((rule) => rule.selector === '#view-thread .shared-seats li');
  assert.ok(chair);
  assert.match(chair.body, /min-height:\s*36px/);
  assert.match(chair.body, /color:\s*#f4f1ea/);

  const gunmetal = rules.filter((rule) => rule.selector.includes('data-comm-ground="gunmetal"'));
  assert.equal(gunmetal.length, 1);
  assert.match(gunmetal[0].body, /background:\s*#2c333a/);
  assert.equal(/color-mix|backdrop-filter|transparent/.test(gunmetal[0].body), false);

  const black = rules.filter((rule) => rule.selector.includes('data-comm-ground="black"'));
  assert.equal(black.length, 1);
  assert.match(black[0].body, /background:\s*#0c0c0e/);
  assert.equal(/color-mix|backdrop-filter|transparent/.test(black[0].body), false);

  const blur = rules.filter((rule) => /backdrop-filter/.test(rule.body));
  assert.deepEqual(blur.map((rule) => rule.selector), glass.map((rule) => rule.selector));
});

test('applyCommGround is the only theme switch and it stays on the panel', (t) => {
  assert.deepEqual([...COMM_GROUND_THEMES], ['black', 'gunmetal', 'glass']);
  assert.equal(Object.isFrozen(COMM_GROUND_THEMES), true);
  assert.match(source, /export function applyCommGround/);
  assert.equal(source.includes('documentElement'), false);
  assert.equal(source.includes('data-house'), false);
  assert.equal(source.includes(':root'), false);

  const dom = installDom(t);
  const root = dom.add('html');
  document.documentElement = root;
  const panel = dom.add('section', 'view-thread');
  const seat = dom.add('li', 'seat');
  seat.className = 'tableau-seat';

  assert.equal(applyCommGround('black'), 'black');
  assert.equal(panel.getAttribute('data-comm-ground'), 'black');
  assert.equal(applyCommGround('glass'), 'glass');
  assert.equal(panel.getAttribute('data-comm-ground'), 'glass');
  assert.equal(applyCommGround('gunmetal'), 'gunmetal');
  assert.equal(panel.getAttribute('data-comm-ground'), 'gunmetal');
  assert.equal(applyCommGround('black'), 'black');
  assert.equal(panel.getAttribute('data-comm-ground'), 'black');

  assert.equal(root.getAttribute('data-comm-ground'), null);
  assert.equal(root.dataset.commGround, undefined);
  assert.equal(root.getAttribute('data-house'), null);
  assert.equal(root.dataset.house, undefined);
  assert.equal(seat.getAttribute('data-comm-ground'), null);
  assert.equal(document.body.querySelectorAll('[data-comm-ground]').length, 1);

  assert.throws(() => applyCommGround('tan'), /unknown communication ground/);
  assert.equal(panel.getAttribute('data-comm-ground'), 'black');
  panel.remove();
  assert.throws(() => applyCommGround('glass'), /communication panel missing/);
});

test('a conversation chair can be chosen and read', () => {
  const attrs = new Map();
  const chair = {
    textContent: 'TOP DAWG',
    style: { color: '#e2b34d', boxShadow: '' },
    dataset: {},
    tabIndex: -1,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.get(name) ?? null; },
    hasAttribute(name) { return attrs.has(name); },
    closest(selector) { return selector === '.shared-seats li' ? this : null; },
  };
  const field = { value: 'Hold', focused: false, focus() { this.focused = true; } };
  const chairs = [chair];
  const listeners = {};
  const panel = {
    setAttribute(name, value) { attrs.set(`panel:${name}`, String(value)); },
    getAttribute(name) { return attrs.get(`panel:${name}`) ?? null; },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    querySelectorAll(selector) { return selector === '.shared-seats li' ? chairs : []; },
    querySelector(selector) { return selector === '#text' ? field : null; },
    contains(node) { return chairs.includes(node); },
  };
  const doc = { getElementById(id) { return id === 'view-thread' ? panel : null; } };
  assert.equal(applyCommGround('black', doc), 'black');
  assert.equal(chair.getAttribute('role'), 'button');
  assert.equal(chair.tabIndex, 0);
  assert.equal(chair.getAttribute('aria-label'), 'Choose TOP DAWG');
  assert.equal(chair.style.boxShadow, 'inset 3px 0 0 #e2b34d');
  listeners.click[0]({ target: chair });
  assert.equal(field.value, 'Hold @TOP DAWG ');
  assert.equal(chair.getAttribute('aria-pressed'), 'true');
  assert.equal(field.focused, true);
  listeners.click[0]({ target: chair });
  assert.equal(field.value, 'Hold @TOP DAWG ');
});

test('the page serves the ground and starts on black', () => {
  const html = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const routes = fs.readFileSync(new URL('../src/api/routes.js', import.meta.url), 'utf8');
  assert.ok(html.indexOf('href="/ui/evening-visit.css"') < html.indexOf('href="/ui/comm-ground.css"'));
  assert.match(html, /import \{ applyCommGround \} from '\/ui\/comm-ground\.js';\s*applyCommGround\('black'\);/);
  assert.equal(html.split("applyCommGround('black')").length, 2);
  assert.match(routes, /\['\/ui\/comm-ground\.css', 'comm-ground\.css'\]/);
  assert.match(routes, /\['\/ui\/comm-ground\.js', 'comm-ground\.js'\]/);
});
