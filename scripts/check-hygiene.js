#!/usr/bin/env node
// Repo hygiene for the current branch, measured against origin/main (or main).
// Catches three mistakes agents keep repeating:
//   1. a Co-authored-by trailer on a commit (AGENTS.md: no trailers);
//   2. a commit not authored and committed as warren t (AGENTS.md: commit identity);
//   3. a new brown color in a CSS custom property (the room moved off brown to gunmetal).
// Only what this branch adds is checked: existing colors on main are left alone.
// Usage: node scripts/check-hygiene.js [base]
// Exit 0 when clean, 1 when something is wrong, 2 when there is no base to compare with.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findTrailers } from './check-trailers.mjs';

export const IDENTITY = 'warren t <362837284+warren-trepp@users.noreply.github.com>';

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

export function resolveBase(repo, requested) {
  for (const name of requested ? [requested] : ['origin/main', 'main']) {
    if (name.startsWith('-')) throw new Error('base must not start with -');
    try {
      git(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]);
      git(repo, ['merge-base', name, 'HEAD']);
      return name;
    } catch { /* try the next one */ }
  }
  return null;
}

// --- colors ---------------------------------------------------------------

function parseColor(text) {
  const value = text.trim().toLowerCase();
  let m = /^#([0-9a-f]{3,8})$/.exec(value);
  if (m) {
    let hex = m[1];
    if (hex.length === 3 || hex.length === 4) hex = [...hex.slice(0, 3)].map((c) => c + c).join('');
    else if (hex.length === 8) hex = hex.slice(0, 6);
    else if (hex.length !== 6) return null;
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }
  m = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)/.exec(value);
  if (m) return m.slice(1, 4).map((part) => (part.endsWith('%') ? parseFloat(part) * 2.55 : parseFloat(part)));
  m = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%/.exec(value);
  if (m) return { h: parseFloat(m[1]) % 360, s: parseFloat(m[2]) / 100, l: parseFloat(m[3]) / 100 };
  return null;
}

export function toHsl(color) {
  const parsed = typeof color === 'string' ? parseColor(color) : color;
  if (!parsed) return null;
  if (!Array.isArray(parsed)) return parsed;
  const [r, g, b] = parsed.map((v) => Math.min(255, Math.max(0, v)) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r) h = 60 * (((g - b) / d) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  return { h: (h + 360) % 360, s, l };
}

// Brown is a dark, muted orange: hue 10-50, some saturation, not light, not near-black.
// Gold (#e2b34d), copper lamp (#c47a3a) and beige (#e6d7c4) are lighter and pass.
export function isBrown(color) {
  const hsl = toHsl(color);
  if (!hsl) return false;
  return hsl.h >= 10 && hsl.h <= 50 && hsl.s >= 0.15 && hsl.l >= 0.08 && hsl.l <= 0.45;
}

const COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\([^)]*\)/gi;

// Brown colors on added lines that declare a custom property (--name: value).
export function findBrownTokens(added) {
  const found = [];
  for (const { file, line, text } of added) {
    const decl = /(--[\w-]+)\s*:\s*([^;]*)/.exec(text);
    if (!decl) continue;
    for (const [color] of decl[2].matchAll(COLOR)) {
      if (isBrown(color)) found.push({ file, line, token: decl[1], color });
    }
  }
  return found;
}

// Lines this branch adds to CSS, including uncommitted and untracked files.
export function addedCssLines(repo, base) {
  const added = [];
  const diff = git(repo, ['diff', '--no-color', '--no-ext-diff', '-U0', '--merge-base', base, '--', '*.css']);
  let file = null;
  let line = 0;
  for (const row of diff.split('\n')) {
    if (row.startsWith('+++ ')) file = row === '+++ /dev/null' ? null : row.slice(6);
    else if (row.startsWith('@@')) line = Number(/\+(\d+)/.exec(row)?.[1] ?? 0);
    else if (row.startsWith('+') && file) added.push({ file, line: line++, text: row.slice(1) });
  }
  const untracked = git(repo, ['ls-files', '--others', '--exclude-standard', '-z', '--', '*.css']).split('\0').filter(Boolean);
  for (const name of untracked) {
    readFileSync(path.join(repo, name), 'utf8').split('\n').forEach((row, i) => added.push({ file: name, line: i + 1, text: row }));
  }
  return added;
}

// --- commits --------------------------------------------------------------

export function branchCommits(repo, base) {
  const log = git(repo, ['log', '--no-merges', '-z', '--format=%H%n%an <%ae>%n%cn <%ce>%n%B', '--end-of-options', `${base}..HEAD`]);
  return log.split('\0').filter((block) => block.trim()).map((block) => {
    const [sha, author, committer, ...body] = block.replace(/^\n/, '').split('\n');
    return { sha, author, committer, body: body.join('\n') };
  });
}

export function findIdentityProblems(commits) {
  return commits.flatMap(({ sha, author, committer }) => {
    const wrong = [];
    if (author !== IDENTITY) wrong.push(`author ${author}`);
    if (committer !== IDENTITY) wrong.push(`committer ${committer}`);
    return wrong.length ? [{ sha, wrong }] : [];
  });
}

export function checkHygiene(repo, requestedBase) {
  const base = resolveBase(repo, requestedBase);
  if (!base) return { base: null, problems: [] };
  const commits = branchCommits(repo, base);
  const trailers = findTrailers(commits.map((c) => `${c.sha}\n${c.body}`).join('\0'));
  const problems = [
    ...trailers.map(({ sha, trailers: lines }) => `${sha.slice(0, 12)} has a trailer: ${lines.join('; ')}`),
    ...findIdentityProblems(commits).map(({ sha, wrong }) => `${sha.slice(0, 12)} is not by ${IDENTITY}: ${wrong.join(', ')}`),
    ...findBrownTokens(addedCssLines(repo, base))
      .map(({ file, line, token, color }) => `${file}:${line} adds a brown color ${color} in ${token}; use the gunmetal tokens instead`),
  ];
  return { base, commits: commits.length, problems };
}

function main() {
  const repo = process.cwd();
  const result = checkHygiene(repo, process.argv[2]);
  if (!result.base) {
    process.stderr.write('check-hygiene: no base ref; fetch origin/main or pass a base\n');
    return 2;
  }
  if (result.problems.length === 0) {
    process.stdout.write(`ok: hygiene clean against ${result.base} (${result.commits} commit${result.commits === 1 ? '' : 's'})\n`);
    return 0;
  }
  process.stderr.write(`check-hygiene: ${result.problems.length} problem(s) against ${result.base}:\n`);
  for (const line of result.problems) process.stderr.write(`  ${line}\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
