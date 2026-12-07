// Runs scripts/check-hygiene.js inside npm test, so an agent sees a trailer, a wrong commit
// identity or a new brown token before it pushes, not after CI or review.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IDENTITY, checkHygiene, findBrownTokens, findIdentityProblems, isBrown, resolveBase,
} from '../scripts/check-hygiene.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(REPO, 'scripts', 'check-hygiene.js');
const [NAME, EMAIL] = /^(.*) <(.*)>$/.exec(IDENTITY).slice(1);

test('isBrown flags dark muted oranges and passes the room’s other warm colors', () => {
  // The browns the room shipped before the gunmetal finish.
  for (const brown of ['#3a2c1c', '#42321f', '#4a3824', '#7a6248', '#6a3a18', '#2a241c', '#8b4513', '#654321',
    'rgb(106, 58, 24)', 'rgba(74,56,36,.8)', 'hsl(30 40% 25%)', 'hsl(30deg, 40%, 25%)', '#643', '#6a3a18cc']) {
    assert.equal(isBrown(brown), true, brown);
  }
  for (const other of ['#e2b34d', '#c47a3a', '#e6d7c4', '#cbbba6', '#f4f1ea', '#16130f', '#0c0c0e', '#3a4156',
    '#e4364a', '#3c1820', '#1a1216', '#3dbe86', '#2c2c33', '#808080', 'rgb(0 0 0)', 'not-a-color', '#12345']) {
    assert.equal(isBrown(other), false, other);
  }
});

test('findBrownTokens reads only custom-property declarations', () => {
  const lines = [
    { file: 'a.css', line: 1, text: '  --bg: #3a2c1c;' },
    { file: 'a.css', line: 2, text: '  --wash: linear-gradient(#141418, rgb(106, 58, 24));' },
    { file: 'a.css', line: 3, text: '  background: #3a2c1c;' },
    { file: 'a.css', line: 4, text: '  --panel: #485170;' },
  ];
  assert.deepEqual(findBrownTokens(lines).map(({ line, token, color }) => [line, token, color]), [
    [1, '--bg', '#3a2c1c'], [2, '--wash', 'rgb(106, 58, 24)'],
  ]);
});

test('findIdentityProblems names a wrong author or committer', () => {
  const ok = { sha: 'a'.repeat(40), author: IDENTITY, committer: IDENTITY };
  const cursor = 'Cursor Agent <cursoragent@cursor.com>';
  assert.deepEqual(findIdentityProblems([ok]), []);
  assert.deepEqual(findIdentityProblems([{ ...ok, committer: cursor }]), [{ sha: ok.sha, wrong: [`committer ${cursor}`] }]);
  assert.deepEqual(findIdentityProblems([{ ...ok, author: 'warren t <me@example.com>' }])[0].wrong, ['author warren t <me@example.com>']);
});

function scratchRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: NAME, GIT_AUTHOR_EMAIL: EMAIL, GIT_COMMITTER_NAME: NAME, GIT_COMMITTER_EMAIL: EMAIL,
  };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'app.css'), ':root {\n  --bg: #3a2c1c;\n}\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base with an old brown');
  git('checkout', '-q', '-b', 'lane');
  return { dir, git, env };
}

test('a clean branch passes, and the old brown already on main is not blamed on it', (t) => {
  const { dir, git } = scratchRepo(t);
  fs.writeFileSync(path.join(dir, 'app.css'), ':root {\n  --bg: #3a2c1c;\n  --panel: #485170;\n}\n');
  git('commit', '-qam', 'add a gunmetal panel');
  assert.deepEqual(checkHygiene(dir), { base: 'main', commits: 1, problems: [] });
});

test('a trailer, a foreign committer and a new brown token each fail the branch', (t) => {
  const { dir, git, env } = scratchRepo(t);
  fs.writeFileSync(path.join(dir, 'app.css'), ':root {\n  --bg: #3a2c1c;\n  --side: #42321f;\n}\n');
  git('commit', '-qam', 'side\n\nCo-authored-by: Someone <s@example.com>');
  fs.writeFileSync(path.join(dir, 'x.txt'), 'x');
  git('add', 'x.txt');
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'x'], {
    env: { ...env, GIT_COMMITTER_NAME: 'Cursor Agent', GIT_COMMITTER_EMAIL: 'cursoragent@cursor.com' },
  });
  // An untracked stylesheet counts too: it is about to be committed.
  fs.writeFileSync(path.join(dir, 'new.css'), '.a { --wash: #6a3a18; }\n');
  const { problems } = checkHygiene(dir);
  assert.equal(problems.length, 4, problems.join('\n'));
  assert.match(problems[0], /has a trailer: Co-authored-by: Someone/);
  assert.match(problems[1], /committer Cursor Agent/);
  assert.match(problems[2], /^app\.css:3 adds a brown color #42321f in --side/);
  assert.match(problems[3], /^new\.css:1 adds a brown color #6a3a18 in --wash/);
  let failed;
  try {
    execFileSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    failed = err;
  }
  assert.equal(failed?.status, 1);
  assert.match(failed.stderr, /4 problem\(s\) against main/);
});

test('a repo with no base reports that, rather than passing silently', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-nobase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'trunk']);
  assert.equal(resolveBase(dir), null);
  assert.throws(() => resolveBase(dir, '--output=x'), /must not start with -/);
});

test('this branch is clean against origin/main', (t) => {
  const base = resolveBase(REPO);
  // CI checks out one commit with no origin/main; the commit-trailers workflow covers trailers there.
  if (!base) return t.skip('no origin/main or main in this checkout');
  const { problems } = checkHygiene(REPO, base);
  assert.deepEqual(problems, [], `fix these before pushing (node scripts/check-hygiene.js):\n${problems.join('\n')}`);
});
