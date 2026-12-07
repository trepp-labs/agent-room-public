import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { enqueue, recordVerdict, repoPattern, sha } from './events.mjs';

const run = promisify(execFile);
const ghEnv = { ...process.env, GH_PROMPT_DISABLED: '1' };
delete ghEnv.WEBHOOK_SECRET;

async function pages(path) {
  const { stdout } = await run('gh', ['api', '--paginate', '--slurp', path], {
    env: ghEnv, timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function requiredChecksGreen(repo, head, read = pages) {
  if (!repoPattern.test(repo) || !sha.test(head)) return false;
  const required = (process.env.REQUIRED_CHECKS ?? 'checks,trailers').split(',').map((name) => name.trim()).filter(Boolean);
  const result = await read(`repos/${repo}/commits/${head}/check-runs?filter=latest&per_page=100`);
  const runs = result.flatMap((page) => page.check_runs).sort((left, right) => right.id - left.id);
  return required.length > 0 && required.every((name) => {
    const latest = runs.find((run) => run.name === name && run.head_sha === head && run.app?.slug === 'github-actions');
    return latest?.status === 'completed' && latest.conclusion === 'success';
  });
}

export async function poll(queue, repos, read = pages, now = Date.now) {
  const backlog = queue.beginPoll();
  const log = (key) => { if (key) queue.log('poll', key, 'enqueued'); };
  for (const repo of repos) {
    try {
      for (const pr of (await read(`repos/${repo}/pulls?state=open&per_page=100`)).flat()) {
        try {
          const head = pr.head.sha;
          const updated = pr.updated_at ?? '';
          const seen = queue.observed(repo, pr.number, head);
          if (seen?.updated !== updated) {
            log(recordVerdict(queue, repos, repo, pr.number, pr.body));
            for (const comment of (await read(`repos/${repo}/issues/${pr.number}/comments?per_page=100`)).flat()) {
              log(recordVerdict(queue, repos, repo, pr.number, comment.body));
            }
            queue.observe(repo, pr.number, head, updated, backlog);
          }
          const since = queue.reviewSince(repo, pr.number, head);
          if (since === undefined && await requiredChecksGreen(repo, head, read)) {
            log(enqueue(queue, repos, 'review', repo, pr.number, head));
          }
          if (!(seen?.backlog ?? backlog) && now() - since > 30 * 60_000 && !queue.hasVerdict(repo, pr.number, head)) {
            log(enqueue(queue, repos, 'fix-lane', repo, pr.number, head));
          }
        } catch {
          queue.log('poll', null, 'pull-read-failed');
        }
      }
    } catch {
      queue.log('poll', null, 'repository-read-failed');
    }
  }
}
