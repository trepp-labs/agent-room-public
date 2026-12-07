function updateBadge(badge, now) {
  const seconds = Math.ceil((Number(badge.dataset.claimDeadline) - now) / 1000);
  if (seconds <= 0) {
    badge.classList.add('stale');
    badge.textContent = 'Released (stale)';
    delete badge.dataset.claimDeadline;
    return;
  }
  const remaining = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  badge.textContent = `Claimed by ${badge.dataset.claimAgent} · ${remaining} left`;
}

export function claimBadge(task) {
  if (!task.claim && !task.claimExpiredAt) return null;
  const badge = document.createElement('span');
  badge.className = 'chip claim-badge';
  badge.dataset.claimAgent = task.claim?.agent ?? '';
  badge.dataset.claimDeadline = task.claim ? Date.parse(task.claim.expiresAt) : 0;
  updateBadge(badge, Date.now());
  return badge;
}

export function tickClaimBadges(tasks) {
  const now = Date.now();
  for (const badge of tasks.querySelectorAll('[data-claim-deadline]')) updateBadge(badge, now);
}
