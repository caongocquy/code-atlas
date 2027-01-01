import { retryPause, canRedeliver, hasExpired } from "./policy.js";

export function redeliveryPause(attempt, baseMs, maxMs) {
  return Math.min(maxMs, baseMs * Math.pow(2, attempt));
}

export function scheduleAgain(job, attempt, now) {
  if (!canRedeliver(attempt, job.maxAttempts)) return null;
  return { job, availableAt: now + retryPause(attempt, job.baseMs, job.maxMs) };
}

export function claimIsStale(claim, now) {
  return now >= claim.acquiredAt + claim.duration;
}

export function releaseAbandoned(claims, now) {
  return claims.filter((claim) => hasExpired(claim.acquiredAt, claim.duration, now));
}
