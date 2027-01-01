export function fractionHits(hits, misses) {
  return hits / Math.max(1, hits + misses);
}

export function resetTallies() {
  return { hits: 0, misses: 0 };
}
