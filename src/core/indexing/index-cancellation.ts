import { setImmediate } from "node:timers/promises";

export class IndexCancelledError extends Error {
  constructor() {
    super("Index operation cancelled");
    this.name = "IndexCancelledError";
  }
}

export function throwIfIndexCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new IndexCancelledError();
}

// Let queued signals run at phase boundaries, always before atomic publication.
export async function yieldIndexCancellation(signal: AbortSignal): Promise<void> {
  throwIfIndexCancelled(signal);
  await setImmediate();
  throwIfIndexCancelled(signal);
}

export function createIndexCancellationCheckpoint(signal?: AbortSignal): () => Promise<void> | undefined {
  if (!signal) return () => undefined;
  let nextYield = performance.now();
  let steps = 0;
  return () => {
    throwIfIndexCancelled(signal);
    if (++steps < 128 && performance.now() < nextYield) return undefined;
    steps = 0;
    nextYield = performance.now() + 25;
    return yieldIndexCancellation(signal);
  };
}
