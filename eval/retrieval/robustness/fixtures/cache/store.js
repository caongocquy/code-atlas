import { leastRecent, remainingSlots, canonicalKey } from "./policy.js";

export function pickVictim(entries) {
  return [...entries].sort((left, right) => left.accessedAt - right.accessedAt)[0];
}

export function dropIfFull(entries, capacity) {
  if (remainingSlots(entries.length, capacity)) return entries;
  const victim = leastRecent(entries);
  return entries.filter((item) => item !== victim);
}

export function stableLabel(fields) {
  return Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => key + "=" + encodeURIComponent(value)).join("&");
}

export function locateEntry(cache, fields) {
  return cache.get(canonicalKey(fields));
}
