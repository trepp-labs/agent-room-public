import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRange, findTrailers, isZeroSha, main } from '../scripts/check-trailers.mjs';

const script = fileURLToPath(new URL('../scripts/check-trailers.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../scripts/hooks/pre-push', import.meta.url));

function repo(prefix = 'trailer-check-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'warren t');
  git('config', 'user.email', '362837284+warren-trepp@users.noreply.github.com');
  fs.writeFileSync(path.join(dir, 'README'), 'ok\n');
  git('add', 'README');
  git('commit', '-q', '-m', 'first');
  return { dir, git, close: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function io() {
  return {
    stdout: { text: '', write(s) { this.text += s; } },
    stderr: { text: '', write(s) { this.text += s; } },
  };
}

function commit(git, dir, name, message) {
  fs.writeFileSync(path.join(dir, name), `${name}\n`);
  git('add', name);
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').trim();
}

test('findTrailers reports only commits that carry the trailer, in any usual spelling', () => {
  const log = [
    'aaa111\nsubject\n\nCo-authored-by: Someone <a@b.com>\n',
    'bbb222\nclean commit\n',
    'ccc333\n\n  co-authored-by: Other <c@d.com>\nSigned-off-by: x\n',
    'ddd444\n\nCo-authored-by : Spaced <s@t.com>\n',
    'eee555\n\nCo-authored-by\t: Tabbed <u@v.com>\n',
  ].join('\u0000');
  assert.deepEqual(findTrailers(log), [
    { sha: 'aaa111', trailers: ['Co-authored-by: Someone <a@b.com>'] },
    { sha: 'ccc333', trailers: ['co-authored-by: Other <c@d.com>'] },
    { sha: 'ddd444', trailers: ['Co-authored-by : Spaced <s@t.com>'] },
    { sha: 'eee555', trailers: ['Co-authored-by\t: Tabbed <u@v.com>'] },
  ]);
  assert.deepEqual(findTrailers(''), []);
  assert.deepEqual(findTrailers('deadbeef\nMentions a Co-authored-by trailer in the body, but not as a trailer line.\n'), []);
});

test('checkRange and the CLI fail only when a commit on the range has a trailer', (t) => {
  const { dir, git, close } = repo();
  t.after(close);
  const base = git('rev-parse', 'HEAD').trim();
  commit(git, dir, 'a', 'clean work');
  assert.deepEqual(checkRange(dir, base), []);
  const out = io();
  assert.equal(main([base], dir, out), 0);
  assert.match(out.stdout.text, /no Co-authored-by/);

  const sha = commit(git, dir, 'b', 'bad work\n\nCo-authored-by: Hook <hook@example.com>\n');
  const found = checkRange(dir, base);
  assert.equal(found.length, 1);
  assert.equal(found[0].sha, sha);
  assert.equal(main([base], dir, out), 1);
  assert.match(out.stderr.text, new RegExp(sha));
  assert.equal(checkRange(dir, sha).length, 0);
});

test('a push with HEAD already at origin/main still flags the pushed trailer commit', (t) => {
  const { dir, git, close } = repo('trailer-push-');
  t.after(close);
  const before = git('rev-parse', 'HEAD').trim();
  git('branch', '-M', 'main');
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'trailer-bare-'));
  t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'main');

  const tip = commit(git, dir, 'trailer', 'bad tip\n\nCo-authored-by: Hook <hook@example.com>\n');
  git('push', '-q', 'origin', 'main');

  // Same sequence Actions checkout uses on a push to main: fetch every branch,
  // then point the local main at origin/main, so HEAD and origin/main are equal.
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'trailer-co-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', checkout]);
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', bare]);
  execFileSync('git', ['-C', checkout, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
  execFileSync('git', ['-C', checkout, 'checkout', '-q', '-B', 'main', 'refs/remotes/origin/main']);
  const head = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD']).toString().trim();
  const originMain = execFileSync('git', ['-C', checkout, 'rev-parse', 'origin/main']).toString().trim();
  assert.equal(head, tip);
  assert.equal(originMain, tip);

  const stale = io();
  assert.equal(main(['origin/main'], checkout, stale), 0, 'the old origin/main..HEAD range is empty here');

  const out = io();
  assert.equal(main(['--event', 'push', '--before', before, '--sha', tip], checkout, out), 1);
  assert.match(out.stderr.text, new RegExp(tip));

  const viaEnv = io();
  assert.equal(main([], checkout, viaEnv, {
    EVENT_NAME: 'push', RANGE_BEFORE: before, RANGE_SHA: tip,
  }), 1);
  assert.match(viaEnv.stderr.text, new RegExp(tip));
});

test('an empty range on a push event fails, and an all-zero before checks the tip', (t) => {
  const { dir, git, close } = repo();
  t.after(close);
  const clean = git('rev-parse', 'HEAD').trim();
  const empty = io();
  assert.equal(main(['--event', 'push', '--before', clean, '--sha', clean], dir, empty), 1);
  assert.match(empty.stderr.text, /empty range on a push event/);

  const tip = commit(git, dir, 'z', 'only the tip\n\nCo-authored-by : Spaced <s@t.com>\n');
  const zeros = '0'.repeat(40);
  assert.equal(isZeroSha(zeros), true);
  const out = io();
  assert.equal(main(['--event', 'push', '--before', zeros, '--sha', tip], dir, out), 1);
  assert.match(out.stderr.text, new RegExp(tip));

  const cleanTip = io();
  assert.equal(main(['--event', 'push', '--before', zeros, '--sha', clean], dir, cleanTip), 0);

  const missing = io();
  assert.equal(main(['--event', 'push', '--sha', tip], dir, missing), 1);
  assert.match(missing.stderr.text, /needs --before or RANGE_BEFORE/);
  const viaEnv = io();
  assert.equal(main([], dir, viaEnv, { EVENT_NAME: 'push', RANGE_BEFORE: '', RANGE_SHA: tip }), 1);
  assert.match(viaEnv.stderr.text, /needs --before or RANGE_BEFORE/);
});

test('the pre-push hook checks the refs on stdin, not origin/main..HEAD', (t) => {
  const { dir, git, close } = repo('trailer-hook-');
  t.after(close);
  git('branch', '-M', 'main');
  const first = git('rev-parse', 'HEAD').trim();
  const tip = commit(git, dir, 'hooked', 'hooked\n\nCo-authored-by: Hook <hook@example.com>\n');
  // HEAD equals a fake origin/main, the situation that made the old hook pass.
  git('remote', 'add', 'origin', dir);
  git('update-ref', 'refs/remotes/origin/main', tip);
  assert.equal(git('rev-parse', 'HEAD').trim(), git('rev-parse', 'origin/main').trim());

  const line = `refs/heads/topic ${tip} refs/heads/topic ${first}\n`;
  let err;
  try {
    execFileSync('sh', [hook], { cwd: dir, input: line, encoding: 'utf8' });
  } catch (e) { err = e; }
  assert.ok(err, 'hook should exit 1');
  assert.equal(err.status, 1);
  assert.equal(err.stdout, '');
  assert.match(err.stderr, new RegExp(tip));
});

function hookPushRepo(t, prefix = 'trailer-git-push-') {
  const { dir, git, close } = repo(prefix);
  t.after(close);
  git('branch', '-M', 'main');
  git('config', 'core.hooksPath', path.dirname(hook));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'trailer-git-bare-'));
  t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'main');
  return { dir, git };
}

function gitPush(dir, args) {
  try {
    const stdout = execFileSync('git', ['-C', dir, 'push', ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('a real git push of a new branch flags a trailer that is not on the tip', (t) => {
  const { dir, git } = hookPushRepo(t);
  git('checkout', '-q', '-b', 'topic');
  const mid = commit(git, dir, 'mid', 'middle\n\nCo-authored-by: Hook <hook@example.com>\n');
  const tip = commit(git, dir, 'tip', 'clean tip');
  const result = gitPush(dir, ['origin', 'topic']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(mid));
  assert.doesNotMatch(result.stderr, new RegExp(`trailers in ${tip}`));
});

test('a real git push allows delete-only, up-to-date, and empty-stdin pushes', (t) => {
  const { dir, git } = hookPushRepo(t);
  git('checkout', '-q', '-b', 'topic');
  commit(git, dir, 'clean', 'clean topic');
  const first = gitPush(dir, ['-u', 'origin', 'topic']);
  assert.equal(first.status, 0, first.stderr);

  const upToDate = gitPush(dir, ['origin', 'topic']);
  assert.equal(upToDate.status, 0, upToDate.stderr);

  const empty = (() => {
    try {
      execFileSync('sh', [hook, 'origin'], { cwd: dir, input: '', encoding: 'utf8' });
      return { status: 0, stderr: '' };
    } catch (err) {
      return { status: err.status, stderr: err.stderr || '' };
    }
  })();
  assert.equal(empty.status, 0, empty.stderr);

  const del = gitPush(dir, ['origin', '--delete', 'topic']);
  assert.equal(del.status, 0, del.stderr);
});
