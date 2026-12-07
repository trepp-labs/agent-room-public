import { execFile } from 'node:child_process';

const actions = { review: 'REVIEW_CMD', gate: 'GATE_CMD', 'fix-lane': 'FIXLANE_CMD' };

export function dispatch(queue, worker, env = process.env) {
  return new Promise((resolve) => {
    const job = queue.claim(worker);
    if (!job) return resolve(false);
    const finish = (state, decision) => {
      queue.log('dispatch', job.key, queue.finish(job.id, job.claim_token, state) ? decision : 'claim-expired');
      resolve(true);
    };
    if (job.kind === 'fix-lane') queue.log('fix-lane', job.key, 'requested');
    if (env.DRY_RUN !== '0') return finish('done', 'dry-run');
    const command = env[actions[job.kind]];
    const options = { env: { ...env }, timeout: 540_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 };
    delete options.env.WEBHOOK_SECRET;
    if (!command && job.kind === 'fix-lane') return finish('done', 'request-recorded');
    if (!command && job.kind !== 'gate') return finish('failed', 'command-unconfigured');
    const args = command ? ['/bin/sh', ['-c', command]] : ['factory-approve', ['check', '--repo', job.repo, '--pr', String(job.pr)]];
    const child = execFile(...args, options, (error, stdout) => {
      const answer = job.kind === 'gate' && /^auto path: (yes|no)\r?(?:\n|$)/.exec(stdout)?.[1];
      finish(error && !answer ? 'failed' : 'done', answer ? `auto path: ${answer}` : error ? 'command-failed' : 'completed');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ key: job.key, kind: job.kind, repo: job.repo, pr: job.pr, head: job.head }) + '\n');
  });
}
