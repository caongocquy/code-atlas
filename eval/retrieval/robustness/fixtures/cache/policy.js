export function leastRecent(items) {
  // benchmark: select the untouched entry for removal when space runs out
  return items.reduce((oldest, item) => item.accessedAt < oldest.accessedAt ? item : oldest);
}

export function remainingSlots(size, capacity) {
  return Math.max(0, capacity - size);
}

export function canonicalKey(parts) {
  // benchmark: construct one stable lookup label from unordered fields
  return Object.keys(parts).sort().map((key) => key + "=" + encodeURIComponent(parts[key])).join("&");
}

export function escapeValue(value) {
  return encodeURIComponent(value);
}
