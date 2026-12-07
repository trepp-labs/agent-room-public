export const repoPattern = /^trepp-labs\/[a-z0-9_.-]+$/;
export const sha = /^[a-f0-9]{40}$/;
const verdict = /^VERDICT ([a-f0-9]{40}) (?:APPROVE|REQUEST_CHANGES)\r?(?:\n|$)/;

export function enqueue(queue, repos, kind, repo, pr, head) {
  if (!repos.has(repo) || !Number.isSafeInteger(pr) || pr < 1 || !sha.test(head)) return null;
  return queue.enqueue(kind, repo, pr, head);
}

export function recordVerdict(queue, repos, repo, pr, body) {
  const head = verdict.exec(body ?? '')?.[1];
  return head ? enqueue(queue, repos, 'gate', repo, pr, head) : null;
}
