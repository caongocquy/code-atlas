export function retryPause(attempt, baseMs, maxMs) {
  // benchmark: wait progressively longer after each failed delivery
  return Math.min(maxMs, baseMs * 2 ** attempt);
}

export function canRedeliver(attempt, ceiling) {
  return attempt < ceiling;
}

export function leaseDeadline(start, duration) {
  // benchmark: determine whether a reservation is no longer valid
  return start + duration;
}

export function hasExpired(start, duration, now) {
  return now >= leaseDeadline(start, duration);
}
