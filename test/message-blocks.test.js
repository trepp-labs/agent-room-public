import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';
import { appendMessageBlocks, inlineParts, messageBlocks } from '../src/ui/app-core.js';

test('message blocks retain paragraph breaks, group quotes and distinguish list kinds', () => {
  const text = 'First line\r\nstill first\r\n \r\nSecond paragraph\n> A quote\n> > A literal nested marker\n- One\n* Two\n3. Three\n4. Four';
  assert.deepEqual(messageBlocks(text), [
    { type: 'p', text: 'First line\nstill first' },
    { type: 'p', text: 'Second paragraph' },
    { type: 'quote', text: 'A quote\n> A literal nested marker' },
    { type: 'list', ordered: false, items: ['One', 'Two'] },
    { type: 'list', ordered: true, start: 3, items: ['Three', 'Four'] },
  ]);
  assert.deepEqual(messageBlocks(' \n\t'), []);
});

test('fences preserve indents, whitespace, and literal markers including in an unfinished block', () => {
  const text = ['```` js', '  > x', '', '- y', '```', '`z`', '```` ', 'after', '```', '  unfinished  ', ''].join('\n');
  assert.deepEqual(messageBlocks(text), [
    { type: 'code', language: 'js', text: '  > x\n\n- y\n```\n`z`' },
    { type: 'p', text: 'after' },
    { type: 'code', language: '', text: '  unfinished  \n' },
  ]);
  const language = 'x'.repeat(49);
  assert.deepEqual(messageBlocks('```' + language + '\nbody'), [{ type: 'code', language, text: 'body' }]);
});

test('inline spans preserve unmatched ticks and longer runs', () => {
  assert.deepEqual(inlineParts('Keep `a < b` and `x`. `unclosed\n``literal``'), [
    { type: 'text', text: 'Keep ' },
    { type: 'code', text: 'a < b' },
    { type: 'text', text: ' and ' },
    { type: 'code', text: 'x' },
    { type: 'text', text: '. `unclosed\n``literal``' },
  ]);
  assert.deepEqual(inlineParts(''), []);
});

test('markup limits preserve the exact remainder from the first unformatted line', () => {
  for (const text of ['x'.repeat(1_000_000), '> '.repeat(500_000), '```\n'.repeat(250_000), '\n\nA'.repeat(334_000)]) {
    const blocks = messageBlocks(text);
    assert.ok(blocks.length <= 201);
    const tail = blocks.at(-1);
    assert.equal(tail.plain, true);
    assert.ok(tail.text.length >= text.length - 16_384);
    assert.equal(tail.text, text.slice(-tail.text.length));
  }

  const limit = 16_384;
  const exact = 'x'.repeat(limit);
  assert.deepEqual(messageBlocks(exact), [{ type: 'p', text: exact }]);
  const unicode = 'x'.repeat(limit - 3) + '🐈\r\nnext';
  assert.deepEqual(messageBlocks('A\n' + unicode), [
    { type: 'p', text: 'A' },
    { type: 'p', plain: true, text: unicode },
  ]);
  const splitLineEnding = 'x'.repeat(limit - 1) + '\r\nnext';
  assert.deepEqual(messageBlocks(splitLineEnding), [{ type: 'p', plain: true, text: splitLineEnding }]);

  const remainder = '`raw`\r\n- literal\n> <img src=x>';
  const blocks = messageBlocks('> x\n\n'.repeat(200) + remainder);
  assert.equal(blocks.length, 201);
  assert.deepEqual(blocks.at(-1), { type: 'p', plain: true, text: remainder });

  assert.equal(messageBlocks('- x\n'.repeat(200)).length, 1);
  const [list, tail] = messageBlocks('- x\r\n'.repeat(200) + '- literal\r\n' + remainder);
  assert.equal(list.items.length, 200);
  assert.deepEqual(tail, { type: 'p', plain: true, text: '- literal\r\n' + remainder });
});

test('the inline span limit leaves the remaining inline text literal', () => {
  const parts = inlineParts('`x` '.repeat(100));
  assert.equal(parts.filter((part) => part.type === 'code').length, 32);
  assert.equal(parts.at(-1).text, ' ' + '`x` '.repeat(68));
});

function textOnlyDocument() {
  const allowed = ['blockquote', 'code', 'li', 'ol', 'p', 'pre', 'span', 'ul'];
  return {
    createElement(tag) {
      assert.ok(allowed.includes(tag), tag);
      return {
        tag,
        ownerDocument: this,
        children: [],
        textContent: '',
        addEventListener() {},
        set innerHTML(_) { assert.fail('message text passed to the HTML parser'); },
        append(...children) {
          for (const child of children) {
            child.parentNode = this;
            this.children.push(child);
          }
        },
      };
    },
  };
}

test('message renderer puts untrusted labels, URLs and markup in text nodes', () => {
  const document = textOnlyDocument();
  const body = document.createElement('span');
  const paragraph = document.createElement('p');
  const script = '<script>test</script>';
  const image = '<img src=bad onerror=test>';
  const url = 'javascript:test';
  const text = [script + ' `' + image + '` ' + url, '```' + image, script, '```', '> ' + image, '- ' + url, '2. ' + script].join('\n');
  appendMessageBlocks(body, text, paragraph);

  assert.equal(body.children[0], paragraph);
  assert.deepEqual(body.children.map((node) => node.tag), ['p', 'span', 'pre', 'blockquote', 'ul', 'ol']);
  const [p, label, pre, quote, unordered, ordered] = body.children;
  assert.deepEqual(p.children.map((node) => [node.tag, node.textContent]), [
    ['span', script + ' '], ['code', image], ['span', ' ' + url],
  ]);
  assert.equal(label.textContent, image);
  assert.equal(pre.children[0].textContent, script);
  assert.equal(quote.textContent, image);
  assert.equal(unordered.children[0].textContent, url);
  assert.equal(ordered.start, 2);
  assert.equal(ordered.children[0].textContent, script);

  for (const text of ['x'.repeat(1_000_000), '> '.repeat(500_000), '```\n'.repeat(250_000)]) {
    const body = document.createElement('span');
    appendMessageBlocks(body, text, document.createElement('p'));
    const tail = body.children.at(-1);
    assert.equal(tail.tag, 'p');
    assert.equal(tail.textContent, text.slice(-tail.textContent.length));
    assert.deepEqual(tail.children, []);
  }

  const remainder = '- `code` ' + image + '\r\n> ' + script;
  const overflow = document.createElement('span');
  appendMessageBlocks(overflow, '- x\n'.repeat(200) + remainder, document.createElement('p'));
  const tail = overflow.children.at(-1);
  assert.equal(tail.tag, 'p');
  assert.equal(tail.textContent, remainder);
  assert.deepEqual(tail.children, []);
});

async function waitFor(check, what) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await check()) return;
    await delay(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const chrome = process.env.CHROME;
test('a persisted agent error shows a visible Failed label before the reply', { skip: !chrome }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'msg-'));
  const profile = join(dataDir, 'chrome');
  const at = '2026-12-04T22:00:00.000Z';
  const messages = [
    { id: 'reply-ok', role: 'agent', agent: 'claude', text: 'Exported.', at },
    { id: 'reply-error', role: 'agent', agent: 'claude', text: 'Export timed out.', at, meta: { error: true } },
  ];
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{
    id: 'reply-status', agent: 'claude', project: { kind: 'new', name: 'Export' }, createdAt: at, messages,
  }]));
  const server = createServer({ dataDir, boardClient: { async getJson() { throw new Error('Board offline'); } } });
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(() => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/#/threads/reply-status` });
    await waitFor(() => tab.eval("document.querySelectorAll('#log .msg').length === 2"), 'the persisted replies');
    assert.deepEqual(await tab.eval(`[...document.querySelectorAll('#log .msg')].map((row) => {
      const label = row.querySelector('.message-failure');
      return {
        error: row.classList.contains('error'),
        label: label?.innerText ?? '',
        visible: !!label?.checkVisibility(),
        beforeReply: label?.nextElementSibling?.textContent === 'Export timed out.',
      };
    })`), [
      { error: false, label: '', visible: false, beforeReply: false },
      { error: true, label: '⚠ Failed', visible: true, beforeReply: true },
    ]);
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
    rmSync(dataDir, { recursive: true, force: true });
  }
});
