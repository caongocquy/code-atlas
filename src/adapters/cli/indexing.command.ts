import path from "node:path";

import { createCliCommandReporter } from "./cli-command-reporter.js";
import { createCliIndexCancellation } from "./cli-index-cancellation.js";
import { IndexCancelledError, throwIfIndexCancelled } from "../../core/indexing/index-cancellation.js";
import { createInlineProgressRunner } from "./cli-progress-reporter.js";
import { formatIndexFailure, formatIndexResult, formatRepositoryStatus } from "./cli-output.js";
import { getRepositoryStatusReadOnly } from "../../core/repository/repository-status.service.js";
import { indexRepository, reindexRepository, syncRepository, type IndexPipelineResult } from "../../core/indexing/index-pipeline.service.js";
import { createConfiguredProviders, closeConfiguredProviders } from "../../infrastructure/semantic/repository-providers.js";
import { readRepositoryConfig } from "../../infrastructure/semantic/semantic-config.store.js";
import type { DefaultProviderSet } from "../../infrastructure/provider-defaults.js";

export async function runIndexingCommand(
  operation: "index" | "sync" | "reindex" | "status",
  args: string[],
  repoPath = path.resolve("."),
): Promise<void> {
  const json = args.includes("--json");
  const allowedOptions = new Set(operation === "status" ? ["--json"] : ["--json", "--quiet", "--skip-git", "--diagnostic-timings"]);
  const unknownOption = args.find((arg) => arg.startsWith("-") && !allowedOptions.has(arg));
  if (unknownOption) {
    const hint = unknownOption === "--diagnostic-timing" && operation !== "status" ? " Did you mean --diagnostic-timings?" : "";
    throw new Error(`Unknown option ${unknownOption} for ${operation}.${hint}`);
  }
  const paths = args.filter((arg) => !arg.startsWith("-"));
  if (paths.length > 1) throw new Error(`${operation} accepts only one repository path.`);
  const explicitPath = paths[0];
  const targetPath = explicitPath ? path.resolve(repoPath, explicitPath) : repoPath;
  if (operation === "status") {
    const result = await getRepositoryStatusReadOnly(targetPath);
    const reporter = createCliCommandReporter({ command: "status", json });
    if (json) reporter.output(result);
    else reporter.success(formatRepositoryStatus(result));
    return;
  }
  const index = operation === "index"
    ? indexRepository
    : operation === "reindex" ? reindexRepository : syncRepository;
  const quiet = args.includes("--quiet");
  const diagnosticTimings = args.includes("--diagnostic-timings");
  const reporter = createCliCommandReporter({ command: operation, json, quiet, cooperativeCancellation: true });
  const cancellation = createCliIndexCancellation();
  const action = operation === "index" ? "Index" : operation === "reindex" ? "Reindex" : "Sync";
  let providers: DefaultProviderSet | undefined;
  let publishedGenerationId: string | undefined;

  try {
    reporter.start(`CodeAtlas ${action}`);
    throwIfIndexCancelled(cancellation.signal);
    const config = await readRepositoryConfig(targetPath);
    throwIfIndexCancelled(cancellation.signal);
    const includeSemantic = config.semantic?.enabled === true;
    if (includeSemantic) providers = await createConfiguredProviders(targetPath);
    throwIfIndexCancelled(cancellation.signal);
    const result = await reporter.run(
      action === "Reindex" ? "Rebuilding repository indexes" : action === "Index" ? "Indexing repository" : "Syncing repository",
      async (progressReporter) => {
        const outcome = await index(targetPath, {
          signal: cancellation.signal,
          progress: createInlineProgressRunner(progressReporter),
          skipGit: args.includes("--skip-git"),
          includeSemantic,
          diagnosticTimings,
          semanticProviders: includeSemantic && providers?.embeddingProvider ? {
            embeddingProvider: providers.embeddingProvider,
            vectorStore: providers.vectorStore,
          } : undefined,
        });
        if (outcome.kind === "failed" && (outcome.failure.kind === "cancelled" || cancellation.signal.aborted)) throw new IndexCancelledError();
        if (outcome.kind === "published") publishedGenerationId = outcome.generationId;
        return outcome;
      },
    );
    if (diagnosticTimings && result.phaseTimingsMs) {
      process.stderr.write(`CODEATLAS_PHASE_TIMINGS_MS=${JSON.stringify(result.phaseTimingsMs)}\n`);
    }
    if (diagnosticTimings && result.kind === "published" && result.counters) {
      process.stderr.write(`CODEATLAS_WORK_COUNTERS=${JSON.stringify(result.counters)}\n`);
    }
    if (result.kind === "failed") {
      process.exitCode = 1;
      const error = new Error(result.failure.message);
      if (json) reporter.output({ error: error.message });
      else reporter.failure(formatIndexFailure(operation, error));
      return;
    }
    // A signal received after atomic publication must not claim rollback.
    if (quiet) return;
    if (json) reporter.output(result);
    else reporter.success(formatIndexResult(result as IndexPipelineResult));
  } catch (error) {
    if (error instanceof IndexCancelledError || cancellation.signal.aborted) {
      cancellation.report(reporter, operation, publishedGenerationId);
      return;
    }
    process.exitCode = 1;
    if (json) {
      reporter.output({ error: error instanceof Error ? error.message : String(error) });
    } else {
      reporter.failure(formatIndexFailure(operation, error));
      if (process.env.DEBUG) process.stderr.write(`${error instanceof Error ? error.stack ?? "" : ""}\n`);
    }
  } finally {
    try { await closeConfiguredProviders(providers); }
    finally { cancellation.dispose(); }
  }
}
