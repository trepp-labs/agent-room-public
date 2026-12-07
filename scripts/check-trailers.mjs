#!/usr/bin/env node
// Fails if any commit in a range has a Co-authored-by trailer.
// Usage:
//   node scripts/check-trailers.mjs [base [head]]
//   node scripts/check-trailers.mjs --event push --before <sha> --sha <sha>
// Defaults for a bare invocation: base = origin/main (then main), head = HEAD.
// On a push event the range is before..sha, taken from flags or
// RANGE_BEFORE / RANGE_SHA / EVENT_NAME. An all-zero before checks the tip only
// (the Actions new-branch case). An empty RANGE_BEFORE fails closed.
// An empty range on a push event fails, so a job never goes green without looking.
// The pre-push hook uses --hook --remote <name> --sha <local>, and when the
// remote sha is all zeros it checks every commit being sent with
// git rev-list <sha> --not --remotes=<remote>.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const TRAILER = /^[ \t]*co-authored-by[ \t]*:/im;
const ZERO = /^0+$/;

export function findTrailers(log) {
  const found = [];
  for (const block of String(log).split('\u0000')) {
    if (!block.trim()) continue;
    const nl = block.indexOf('\n');
    const sha = (nl === -1 ? block : block.slice(0, nl)).trim();
    const body = nl === -1 ? '' : block.slice(nl + 1);
    const lines = body.split(/\r?\n/).filter((line) => TRAILER.test(line));
    if (sha && lines.length) found.push({ sha, trailers: lines.map((line) => line.trim()) });
  }
  return found;
}

function git(repo, args, input) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    input: input == null ? undefined : input,
  });
}

function refuteDash(ref, name) {
  if (typeof ref === 'string' && ref.startsWith('-')) {
    throw Object.assign(new Error(`${name} must not start with -`), { exitCode: 1 });
  }
  return ref;
}

function logArgs(...revs) {
  return ['log', '-z', '--format=%H%n%B', '--end-of-options', ...revs];
}

export function checkRange(repo, base, head = 'HEAD') {
  refuteDash(base, 'base');
  refuteDash(head, 'head');
  return findTrailers(git(repo, logArgs(`${base}..${head}`)));
}

export function checkTip(repo, sha) {
  refuteDash(sha, 'sha');
  // -1 is a log option, so it must come before --end-of-options.
  return findTrailers(git(repo, ['log', '-z', '--format=%H%n%B', '-1', '--end-of-options', sha]));
}

export function rangeEmpty(repo, base, head) {
  refuteDash(base, 'base');
  refuteDash(head, 'head');
  const count = git(repo, ['rev-list', '--count', '--end-of-options', `${base}..${head}`]).trim();
  return count === '0';
}

export function isZeroSha(sha) {
  return typeof sha === 'string' && sha.length >= 40 && ZERO.test(sha);
}

function refuteRemote(remote) {
  if (typeof remote !== 'string' || !remote || remote.startsWith('-') || /[\s\n]/.test(remote)) {
    throw Object.assign(new Error('remote must be a plain name'), { exitCode: 1 });
  }
  return remote;
}

// Commits reachable from sha that are not on any tracking ref of the remote.
// Same set as: git rev-list <sha> --not --remotes=<remote>
export function checkUnpushed(repo, sha, remote) {
  refuteDash(sha, 'sha');
  refuteRemote(remote);
  const list = git(repo, ['rev-list', sha, '--not', `--remotes=${remote}`]).trim();
  if (!list) return [];
  return findTrailers(git(repo, ['log', '-z', '--format=%H%n%B', '--no-walk', '--stdin'], `${list}\n`));
}

export function parseArgs(argv, env = {}) {
  const opts = {
    event: env.EVENT_NAME || '',
    before: env.RANGE_BEFORE || '',
    sha: env.RANGE_SHA || '',
    base: env.BASE || '',
    head: '',
    remote: env.HOOK_REMOTE || '',
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const take = () => {
      if (i + 1 >= argv.length) throw Object.assign(new Error(`${flag} needs a value`), { exitCode: 1 });
      return argv[++i];
    };
    if (flag === '--event') opts.event = take();
    else if (flag === '--hook') opts.event = 'hook';
    else if (flag === '--before') opts.before = take();
    else if (flag === '--sha') opts.sha = take();
    else if (flag === '--base') opts.base = take();
    else if (flag === '--head') opts.head = take();
    else if (flag === '--remote') opts.remote = take();
    else if (flag.startsWith('-')) throw Object.assign(new Error(`unknown option ${flag}`), { exitCode: 1 });
    else rest.push(flag);
  }
  if (rest[0] && !opts.base) opts.base = rest[0];
  if (rest[1] && !opts.head) opts.head = rest[1];
  return opts;
}

function resolveBase(repo, requested) {
  if (requested) return requested;
  for (const name of ['origin/main', 'main']) {
    try {
      git(repo, ['rev-parse', '--verify', '--quiet', name]);
      return name;
    } catch { /* try the next name */ }
  }
  throw Object.assign(new Error('no base ref: pass one, or fetch origin/main'), { exitCode: 1 });
}

function report(found, label, io) {
  if (!found.length) {
    io.stdout.write(`ok: no Co-authored-by trailers in ${label}\n`);
    return 0;
  }
  io.stderr.write(`Co-authored-by trailers are not allowed (${found.length} commit${found.length === 1 ? '' : 's'} in ${label}):\n`);
  for (const { sha, trailers } of found) {
    io.stderr.write(`  ${sha}\n`);
    for (const line of trailers) io.stderr.write(`    ${line}\n`);
  }
  return 1;
}

export function main(argv, repo, io, env = {}) {
  try {
    const opts = parseArgs(argv, env);
    if (opts.event === 'hook') {
      const sha = opts.sha;
      if (!sha) throw Object.assign(new Error('hook needs --sha'), { exitCode: 1 });
      const remote = opts.remote || 'origin';
      if (!opts.before || isZeroSha(opts.before)) {
        return report(checkUnpushed(repo, sha, remote), `${sha} --not --remotes=${remote}`, io);
      }
      const label = `${opts.before}..${sha}`;
      if (rangeEmpty(repo, opts.before, sha)) {
        io.stderr.write(`empty range on a hook check: refusing to pass without checking anything (${label})\n`);
        return 1;
      }
      return report(checkRange(repo, opts.before, sha), label, io);
    }
    if (opts.event === 'push') {
      const sha = opts.sha;
      if (!sha) throw Object.assign(new Error('push event needs --sha or RANGE_SHA'), { exitCode: 1 });
      if (!opts.before) {
        throw Object.assign(new Error('push event needs --before or RANGE_BEFORE'), { exitCode: 1 });
      }
      if (isZeroSha(opts.before)) {
        return report(checkTip(repo, sha), sha, io);
      }
      const label = `${opts.before}..${sha}`;
      if (rangeEmpty(repo, opts.before, sha)) {
        io.stderr.write(`empty range on a push event: refusing to pass without checking anything (${label})\n`);
        return 1;
      }
      return report(checkRange(repo, opts.before, sha), label, io);
    }
    const base = resolveBase(repo, opts.base);
    const head = opts.head || opts.sha || 'HEAD';
    return report(checkRange(repo, base, head), `${base}..${head}`, io);
  } catch (err) {
    io.stderr.write(`${err.message}\n`);
    return err.exitCode || 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2), process.cwd(), process, process.env));
}
