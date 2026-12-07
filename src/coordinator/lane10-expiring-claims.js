export function claimDue(task, now) {
  return task.status === 'claimed' && task.claim && now >= task.claim.leasedUntil;
}

export function expireClaim(task, now) {
  task.claimExpiredAt = new Date(task.claim.leasedUntil).toISOString();
  task.claim = null;
  task.status = 'ready';
  task.updatedAt = new Date(now).toISOString();
}

export function publicClaim({ agent, leasedUntil }) {
  return { agent, expiresAt: new Date(leasedUntil).toISOString() };
}

export function claimResult(task, claim) {
  return { ok: true, claim: { ...publicClaim(claim), token: claim.token }, task, token: claim.token };
}
