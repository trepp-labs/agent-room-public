import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fingerprintTests, selectTests } from '../scripts/test-changed.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-room-test-changed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, body) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  return { root, write };
}

test('hashes file contents through relative imports and literal fixtures', (t) => {
  const { root, write } = fixture(t);
  const dependent = 'test/uses.test.js';
  const independent = 'test/other.test.js';
  write(dependent, `
    import {
      value as renamed,
    } from '../src/entry.js';
    import './side-effect.js';
    await import(\`../src/lazy.js?\${name}\`);
    const data = new URL('./fixture.json', import.meta.url);
    const markup = path.join(root, 'public', 'fixture.html');
  `);
  write(independent, '// No local imports.');
  write('src/entry.js', "export { value } from './leaf.js';");
  write('src/leaf.js', "import './entry.js'; export const value = 1;");
  write('src/lazy.js', 'export const lazy = true;');
  write('test/side-effect.js', '// Side effect.');
  write('test/fixture.json', '{}');
  write('public/fixture.html', '<p>Fixture</p>');

  const snapshot = () => fingerprintTests(root, [dependent, independent]);
  const initial = snapshot();
  utimesSync(join(root, 'src/leaf.js'), 1, 1);
  assert.deepEqual(snapshot(), initial);
  write('src/unrelated.js', 'export const unrelated = true;');
  assert.deepEqual(snapshot(), initial);

  for (const input of ['src/leaf.js', 'src/lazy.js', 'test/side-effect.js', 'test/fixture.json', 'public/fixture.html', dependent]) {
    const before = snapshot();
    write(input, 'changed');
    const after = snapshot();
    assert.notEqual(after[dependent], before[dependent], input);
    assert.equal(after[independent], before[independent], input);
  }
  const beforeRemoval = snapshot();
  rmSync(join(root, independent));
  assert.notEqual(snapshot()[independent], beforeRemoval[independent]);
});

test('selects new, changed, and previously failing files', () => {
  const hashes = { passing: 'a', changed: 'b', failing: 'c', added: 'd' };
  const previous = {
    passing: { hash: 'a', passed: true },
    changed: { hash: 'old', passed: true },
    failing: { hash: 'c', passed: false },
    removed: { hash: 'e', passed: true },
  };
  assert.deepEqual(selectTests(hashes, previous), ['changed', 'failing', 'added']);
});

test('selects the CLI test when bin/room changes', (t) => {
  const { root, write } = fixture(t);
  const cli = 'test/cli.test.js';
  write(cli, "const bin = path.join(root, 'bin', 'room');");
  write('bin/room', '#!/bin/sh\necho before');
  const previous = { [cli]: { hash: fingerprintTests(root, [cli])[cli], passed: true } };

  assert.deepEqual(selectTests(fingerprintTests(root, [cli]), previous), []);
  write('bin/room', '#!/bin/sh\necho after');
  assert.deepEqual(selectTests(fingerprintTests(root, [cli]), previous), [cli]);
});

test('selects the MCP stdio test when bin/room-mcp changes', (t) => {
  const { root, write } = fixture(t);
  const stdio = 'test/mcp-stdio.test.js';
  mkdirSync(join(root, 'test'));
  copyFileSync(new URL(`../${stdio}`, import.meta.url), join(root, stdio));
  write('bin/room-mcp', '#!/bin/sh\necho before');
  const previous = { [stdio]: { hash: fingerprintTests(root, [stdio])[stdio], passed: true } };

  assert.deepEqual(selectTests(fingerprintTests(root, [stdio]), previous), []);
  write('bin/room-mcp', '#!/bin/sh\necho after');
  assert.deepEqual(selectTests(fingerprintTests(root, [stdio]), previous), [stdio]);
});

test('selects real tests when each repository bin file changes', (t) => {
  const { root, write } = fixture(t);
  const mentions = 'test/mention-wake.test.js';
  const tests = ['test/cli.test.js', mentions, 'test/mcp-stdio.test.js'];
  for (const file of tests) write(file, readFileSync(new URL(`../${file}`, import.meta.url)));

  const binDir = new URL('../bin/', import.meta.url);
  const files = readdirSync(binDir, { withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(files.length > 0);
  for (const { name } of files) {
    const file = `bin/${name}`;
    const contents = readFileSync(new URL(name, binDir), 'utf8');
    write(file, contents);
    const previous = Object.fromEntries(Object.entries(fingerprintTests(root, tests))
      .map(([test, hash]) => [test, { hash, passed: true }]));

    write(file, `${contents}\n`);
    const selected = selectTests(fingerprintTests(root, tests), previous);
    assert.ok(selected.length > 0, `${file} must select at least one test`);
    if (name === 'room') assert.ok(selected.includes(mentions), `${file} must select ${mentions}`);
  }
});

test('persists per-file results and retries failures on the next invocation', (t) => {
  const { root, write } = fixture(t);
  write('package.json', '{"type":"module"}');
  const script = 'scripts/test-changed.mjs';
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL(`../${script}`, import.meta.url), join(root, script));
  write('test/pass.test.js', "import { test } from 'node:test'; test('pass', () => {});");
  write('test/fail.test.js', "import { test } from 'node:test'; test('fail', () => { throw Error('fixture failure'); });");

  function check(status, summary) {
    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout, /^Test selection is best-effort\. `npm test` is still the real gate\.$/m);
    assert.match(result.stdout, summary);
    return result;
  }

  assert.match(check(1, /2 ran, 0 skipped, 1 passed, 1 failed/).stderr, /fixture failure/);
  const { results } = JSON.parse(readFileSync(join(root, '.test-cache', 'last-run.json'), 'utf8'));
  assert.equal(results['test/pass.test.js'].passed, true);
  assert.equal(results['test/fail.test.js'].passed, false);
  check(1, /1 ran, 1 skipped, 0 passed, 1 failed/);
  write('test/fail.test.js', "import { test } from 'node:test'; test('recovered', () => {});");
  check(0, /1 ran, 1 skipped, 1 passed, 0 failed/);
  check(0, /0 ran, 2 skipped, 0 passed, 0 failed/);
  write('.test-cache/last-run.json', '{partial');
  check(0, /2 ran, 0 skipped, 2 passed, 0 failed/);
});
