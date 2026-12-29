import type { CliCommandReporter } from "./cli-command-reporter.js";

export function createCliIndexCancellation() {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  // A second SIGINT is still cooperative: do not bypass writer cleanup.
  process.on("SIGINT", onSigint);
  return {
    signal: controller.signal,
    report(reporter: CliCommandReporter, operation: string, generationId?: string) {
      process.exitCode = 130;
      if (reporter.json) {
        reporter.output({ cancelled: true, operation, ...(generationId ? { published: true, generationId } : {}) });
      } else if (generationId) {
        reporter.failure(`${operation} cancelled after indexing; generation ${generationId} was already published`);
      } else {
        reporter.failure(`${operation} cancelled`);
      }
    },
    dispose() {
      process.off("SIGINT", onSigint);
    },
  };
}
