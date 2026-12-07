import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

// The home page is one shown view: porch, table, hearth, night desk, the note, and both buttons.
// A later change can light a room or move the note. The four rooms stay on that page.

const ROOMS = [
  ['porch', 'Porch', 'No one is on the porch.'],
  ['table', 'Table', 'No one is at the table.'],
  ['hearth', 'Hearth', 'No one is sitting.'],
  ['night-desk', 'Night desk', 'No one is at the desk.'],
];

const SHOWN = [
  '.view',
  '#view-home',
  '#house',
  '#live-presence',
  '.house-rooms',
  '.house-room',
  '.house-porch',
  '.house-table',
  '.house-hearth',
  '.house-night-desk',
  '#house-hours',
  '#house-note-form',
  '#house-note',
  '#house-note-line',
  '.house-rituals',
  '#open-the-house',
  '#last-light',
];

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

function element(tag, attrs) {
  return { type: 'element', tag, attrs, children: [] };
}

function adopt(parent, node) {
  Object.defineProperty(node, 'parent', { value: parent });
  parent.children.push(node);
  return node;
}

function attributes(raw) {
  const attrs = new Map();
  const re = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of raw.matchAll(re)) attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
  return attrs;
}

// Enough of an HTML tree to see what the home page shows: quoted attributes, void tags,
// and script or style bodies left unparsed so a "<" inside one cannot move a room.
function parseHtml(html) {
  const root = element('#document', new Map());
  const stack = [root];
  let i = 0;
  while (i < html.length) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', i) || html.startsWith('<?', i)) {
      const end = html.indexOf('>', i + 2);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html[i] !== '<') {
      const end = html.indexOf('<', i);
      const data = html.slice(i, end < 0 ? html.length : end);
      if (data) adopt(stack.at(-1), { type: 'text', data });
      i = end < 0 ? html.length : end;
      continue;
    }
    const close = /^<\/([a-zA-Z][\w:-]*)\s*>/.exec(html.slice(i));
    if (close) {
      const tag = close[1].toLowerCase();
      for (let at = stack.length - 1; at > 0; at -= 1) {
        if (stack[at].tag === tag) {
          stack.length = at;
          break;
        }
      }
      i += close[0].length;
      continue;
    }
    const open = /^<([a-zA-Z][\w:-]*)([^>]*)>/.exec(html.slice(i));
    if (!open) {
      adopt(stack.at(-1), { type: 'text', data: html[i] });
      i += 1;
      continue;
    }
    const tag = open[1].toLowerCase();
    const raw = open[2].replace(/\/\s*$/, '');
    const node = adopt(stack.at(-1), element(tag, attributes(raw)));
    i += open[0].length;
    if (raw.length !== open[2].length || VOID.has(tag)) continue;
    if (tag === 'script' || tag === 'style') {
      const end = new RegExp(`</${tag}\\s*>`, 'i').exec(html.slice(i));
      const inner = end ? html.slice(i, i + end.index) : html.slice(i);
      if (inner) adopt(node, { type: 'text', data: inner });
      i += end ? end.index + end[0].length : html.length - i;
      continue;
    }
    stack.push(node);
  }
  assert.equal(stack.length, 1, `unbalanced markup: ${stack.map((node) => node.tag).join(' > ')}`);
  return root;
}

function walk(node) {
  const out = [];
  const visit = (current) => {
    out.push(current);
    for (const child of current.children ?? []) visit(child);
  };
  visit(node);
  return out;
}

function find(node, pred) {
  return walk(node).find((current) => current.type === 'element' && pred(current)) ?? null;
}

function byId(node, id) {
  return find(node, (current) => current.attrs.get('id') === id);
}

function classes(node) {
  return (node.attrs.get('class') ?? '').split(/\s+/).filter(Boolean);
}

function text(node) {
  if (!node) return '';
  if (node.type === 'text') return node.data;
  return node.children.map(text).join('');
}

function shown(node) {
  if (node?.type !== 'element') return false;
  for (let current = node; current; current = current.parent) {
    if (current.attrs?.has('hidden')) return false;
  }
  return true;
}

function inside(node, ancestor) {
  for (let current = node; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

function requireShown(node, label) {
  assert.ok(node, `missing ${label}`);
  assert.equal(shown(node), true, `${label} is hidden`);
  return node;
}

function concealed(css, needle) {
  const boundary = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hit = new RegExp(`${boundary}(?![\\w-])`);
  const found = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/.test(match[2])) continue;
    if (hit.test(match[1])) found.push(match[1].trim().replace(/\s+/g, ' '));
  }
  return found;
}

test('the home page shows porch, table, hearth, night desk, the note, and both buttons together', async () => {
  // A hidden ancestor hides the room. The attribute on the room itself does too.
  const covered = adopt(element('div', new Map([['hidden', '']])), element('section', new Map()));
  assert.equal(covered.attrs.has('hidden'), false);
  assert.equal(shown(covered), false);
  assert.equal(shown(element('section', new Map([['hidden', '']]))), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-together-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    const doc = parseHtml(await response.text());

    const home = requireShown(byId(doc, 'view-home'), 'home');
    const house = requireShown(byId(home, 'house'), 'house');
    const grid = requireShown(byId(house, 'live-presence'), 'rooms');
    assert.ok(classes(grid).includes('house-rooms'));

    const rooms = grid.children.filter((node) => node.type === 'element' && node.attrs.has('data-room'));
    assert.deepEqual(rooms.map((room) => room.attrs.get('data-room')), ROOMS.map(([id]) => id));
    const inDocument = walk(doc).filter((node) => node.type === 'element' && node.attrs.has('data-room'));
    assert.deepEqual(inDocument.map((room) => room.attrs.get('data-room')), ROOMS.map(([id]) => id));

    for (const [index, [id, title, empty]] of ROOMS.entries()) {
      const room = rooms[index];
      requireShown(room, title);
      assert.equal(room.tag, 'section', title);
      assert.equal(room.attrs.get('aria-labelledby'), `${id}-title`, title);
      const heading = requireShown(byId(room, `${id}-title`), `${title} title`);
      assert.equal(heading.tag, 'h2', title);
      assert.equal(text(heading).trim(), title);
      const body = requireShown(
        find(room, (node) => node.attrs.get('data-room-body') === id),
        `${title} body`,
      );
      const emptyLine = requireShown(
        find(body, (node) => classes(node).includes('house-empty')),
        `${title} empty line`,
      );
      assert.equal(text(emptyLine).trim(), empty);
    }

    const hours = requireShown(byId(house, 'house-hours'), 'note and buttons');
    const blocks = house.children.filter((node) => node.type === 'element');
    assert.ok(blocks.indexOf(hours) > blocks.indexOf(grid), 'the note and buttons sit with the rooms');

    const form = requireShown(byId(hours, 'house-note-form'), 'note');
    const label = requireShown(
      find(form, (node) => node.tag === 'label' && node.attrs.get('for') === 'house-note'),
      'note label',
    );
    assert.equal(text(label).trim(), 'Table note');
    const field = requireShown(byId(form, 'house-note'), 'note field');
    assert.equal(field.tag, 'input');
    assert.equal(field.attrs.has('disabled'), true);
    assert.equal(field.attrs.get('placeholder'), 'One line for whoever is home');
    const line = requireShown(byId(hours, 'house-note-line'), 'note line');
    assert.equal(line.attrs.get('data-house-object'), 'note');
    assert.equal(text(line).trim(), 'Loading note…');

    const open = requireShown(byId(hours, 'open-the-house'), 'Open the house');
    const last = requireShown(byId(hours, 'last-light'), 'Last light');
    assert.equal(open.tag, 'button');
    assert.equal(last.tag, 'button');
    assert.equal(open.attrs.get('type'), 'button');
    assert.equal(last.attrs.get('type'), 'button');
    assert.equal(open.parent, last.parent);
    const group = open.parent;
    assert.equal(shown(group), true, 'both buttons stay shown');
    assert.equal(group.attrs.get('role'), 'group');
    assert.equal(group.attrs.get('aria-label'), 'House hours');
    assert.ok(classes(group).includes('house-rituals'));
    const buttons = group.children.filter((node) => node.type === 'element' && node.tag === 'button');
    assert.deepEqual(buttons.map((button) => text(button).trim()), ['Open the house', 'Last light']);

    for (const [piece, labelText] of [
      [rooms[0], 'porch'],
      [rooms[1], 'table'],
      [rooms[2], 'hearth'],
      [rooms[3], 'night desk'],
      [field, 'note'],
      [line, 'note'],
      [open, 'Open the house'],
      [last, 'Last light'],
    ]) {
      assert.equal(inside(piece, home), true, `${labelText} stays on the home page`);
    }

    const hrefs = walk(doc)
      .filter((node) => (
        node.type === 'element'
        && node.tag === 'link'
        && (node.attrs.get('rel') ?? '').split(/\s+/).includes('stylesheet')
      ))
      .map((node) => node.attrs.get('href'));
    assert.ok(hrefs.includes('/ui/house-hours.css'));
    for (const href of hrefs) {
      const sheet = await fetch(new URL(href, base));
      assert.equal(sheet.status, 200, href);
      const css = (await sheet.text()).replace(/\/\*[\s\S]*?\*\//g, '');
      for (const needle of SHOWN) assert.deepEqual(concealed(css, needle), [], `${href} hides ${needle}`);
      if (href === '/ui/house-hours.css') {
        assert.match(css, /\.house-rooms\s*\{[^}]*display\s*:\s*grid[^}]*grid-template-columns\s*:\s*1fr\s+1fr/);
        assert.match(css, /\.house-rituals\s*\{[^}]*display\s*:\s*flex/);
      } else {
        assert.equal(/\.house-rooms[^{]*\{[^}]*grid-template-columns/.test(css), false, href);
      }
    }
  } finally {
    server.close();
  }
});
