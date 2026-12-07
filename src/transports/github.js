import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

// Real client talks to GitHub only through `gh`, which is already authenticated
// on Warren's Mac. CI injects createFakeGitHub and never spawns gh.

function runGh(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', () => reject(Object.assign(new Error('gh api request failed'), { status: 0 })));
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    if (input == null) child.stdin.end();
    else child.stdin.end(input);
  });
}

function httpStatus(text) {
  const match = /HTTP\/\S+\s+(\d+)/.exec(text);
  return match ? Number(match[1]) : 0;
}

function ghErrorStatus(stderr) {
  const diagnostic = /^gh: .*\(HTTP (\d{3})\)\r?$/m.exec(stderr);
  return diagnostic ? Number(diagnostic[1]) : httpStatus(stderr);
}

export function splitIncluded(stdout) {
  const status = httpStatus(stdout);
  const boundary = /\r?\n\r?\n/.exec(stdout);
  const head = boundary ? stdout.slice(0, boundary.index) : stdout;
  const body = boundary ? stdout.slice(boundary.index + boundary[0].length) : '';
  const etag = /^etag:\s*(.+)$/im.exec(head)?.[1]?.trim() || null;
  return { status, body, etag };
}

function included(stdout) {
  const http = splitIncluded(stdout);
  const boundary = /\r?\n\r?\n/.exec(stdout);
  http.rate = rateHeaders(boundary ? stdout.slice(0, boundary.index) : stdout);
  return http;
}

// Retry-After (seconds) and x-ratelimit-* from a response head. Times are epoch ms.
export function rateHeaders(head, now = Date.now()) {
  const header = (name) => new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(head)?.[1]?.trim();
  const number = (name) => {
    const value = Number(header(name));
    return Number.isFinite(value) ? value : null;
  };
  const retryAfter = number('retry-after');
  const reset = number('x-ratelimit-reset');
  return {
    remaining: number('x-ratelimit-remaining'),
    limit: number('x-ratelimit-limit'),
    resetAt: reset == null ? null : reset * 1000,
    retryAfterMs: retryAfter == null ? null : Math.max(0, retryAfter * 1000),
    pollIntervalMs: number('x-poll-interval') == null ? null : number('x-poll-interval') * 1000,
    now,
  };
}

function failed(status, rate) {
  const error = Object.assign(new Error('gh api request failed'), { status });
  if (rate) {
    const waits = [rate.retryAfterMs];
    if (rate.remaining === 0 && rate.resetAt) waits.push(rate.resetAt - rate.now);
    const wait = Math.max(0, ...waits.filter((ms) => Number.isFinite(ms)));
    if (wait) error.retryAfterMs = wait;
  }
  return error;
}

export function createGhClient() {
  return {
    async getIssue({ repo, issue, etag }) {
      const args = ['api', '--hostname=github.com', '--include'];
      if (etag) args.push('-H', `If-None-Match: ${etag}`);
      args.push(`repos/${repo}/issues/${issue}`);
      const result = await runGh(args);
      const http = included(result.stdout);
      if (http.status === 304) return { notModified: true, etag, status: 304 };
      if (result.code !== 0 || http.status !== 200) throw failed(http.status || ghErrorStatus(result.stderr), http.rate);
      return { notModified: false, etag: http.etag, status: 200, issue: JSON.parse(http.body) };
    },
    // One page of comments updated at or after `since`, as a conditional read. GitHub
    // answers 304 when nothing changed, and a 304 does not count against the rate limit.
    async listCommentsSince({ repo, issue, since, etag }) {
      const args = ['api', '--hostname=github.com', '--include'];
      if (etag) args.push('-H', `If-None-Match: ${etag}`);
      const query = since ? `&since=${encodeURIComponent(since)}` : '';
      args.push(`repos/${repo}/issues/${issue}/comments?per_page=100${query}`);
      const result = await runGh(args);
      const http = included(result.stdout);
      if (http.status === 304) return { notModified: true, etag, status: 304, comments: [], rate: http.rate };
      if (result.code !== 0 || http.status !== 200) throw failed(http.status || ghErrorStatus(result.stderr), http.rate);
      return { notModified: false, etag: http.etag, status: 200, comments: JSON.parse(http.body || '[]'), rate: http.rate };
    },
    async listComments({ repo, issue }) {
      const result = await runGh([
        'api', '--hostname=github.com', '--paginate', '--slurp',
        `repos/${repo}/issues/${issue}/comments?per_page=100`,
      ]);
      if (result.code !== 0) throw failed(ghErrorStatus(result.stderr));
      const parsed = JSON.parse(result.stdout || '[]');
      return { status: 200, comments: parsed.flat() };
    },
    async postComment({ repo, issue, body }) {
      const result = await runGh([
        'api', '--hostname=github.com', '--method', 'POST',
        `repos/${repo}/issues/${issue}/comments`, '--input', '-',
      ], JSON.stringify({ body }));
      if (result.code !== 0) throw failed(ghErrorStatus(result.stderr));
      return JSON.parse(result.stdout);
    },
  };
}

export function createFakeGitHub({ issue = 565, label = 'hub-ask' } = {}) {
  const comments = [];
  const calls = [];
  let etag = '"0"';
  let open = true;
  let failStatus = 0;
  return {
    comments,
    calls,
    setOpen(value) { open = value; },
    failNext(status) { failStatus = status; },
    async getIssue({ etag: prev } = {}) {
      calls.push('getIssue');
      if (failStatus) {
        const status = failStatus;
        failStatus = 0;
        throw Object.assign(new Error('gh api request failed'), { status });
      }
      if (prev && prev === etag) return { notModified: true, etag, status: 304 };
      return {
        notModified: false,
        etag,
        status: 200,
        issue: { number: issue, state: open ? 'open' : 'closed', labels: [{ name: label }] },
      };
    },
    async listComments() {
      calls.push('listComments');
      if (failStatus) {
        const status = failStatus;
        failStatus = 0;
        throw Object.assign(new Error('gh api request failed'), { status });
      }
      return { status: 200, comments: comments.map((comment) => ({ ...comment })) };
    },
    // Built on listComments so a test that wraps listComments also shapes this read.
    async listCommentsSince({ since, etag: prev } = {}) {
      const { comments: all } = await this.listComments();
      const floor = since ? Date.parse(since) : -Infinity;
      const rows = all.filter((comment) => !comment.updated_at || Date.parse(comment.updated_at) >= floor).slice(0, 100);
      const tag = `W/"${createHash('sha1').update(JSON.stringify(rows)).digest('hex')}"`;
      if (prev && prev === tag) return { notModified: true, etag: prev, status: 304, comments: [] };
      return { notModified: false, etag: tag, status: 200, comments: rows };
    },
    async postComment({ body }) {
      calls.push('postComment');
      const created = new Date().toISOString();
      const comment = {
        id: comments.length + 1,
        body,
        html_url: `https://github.com/trepp-labs/hub/issues/${issue}#issuecomment-${comments.length + 1}`,
        created_at: created,
        updated_at: created,
      };
      comments.push(comment);
      etag = `"${comments.length}"`;
      return { ...comment };
    },
  };
}
