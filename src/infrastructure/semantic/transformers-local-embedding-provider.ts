import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { EMBEDDING_BATCH_SIZE } from "../../config/constants.js";
import os from "node:os";
import path from "node:path";

import type { SemanticProviderConfig } from "../../core/config/codeatlas-config.js";
import type { EmbeddingProvider } from "../../core/semantic/embedding-provider.js";
import { SemanticProviderError } from "../../core/semantic/semantic-provider-error.js";

export const DEFAULT_LOCAL_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
const DEFAULT_REVISION = "main";
export const PINNED_Q8_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
const Q8_ASSETS = {
  "tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  "config.json": "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7",
  "onnx/model_quantized.onnx": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
} as const;

class MissingQ8AssetsError extends SemanticProviderError {}

async function verifyQ8Assets(directory: string): Promise<void> {
  let missing = false;
  try {
    for (const [relative, expected] of Object.entries(Q8_ASSETS)) {
      const file = path.join(directory, relative);
      try {
        if (!(await fs.lstat(file)).isFile()) throw new Error("not a regular file");
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
          missing = true;
          continue;
        }
        throw cause;
      }
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(file)) hash.update(bytes);
      if (hash.digest("hex") !== expected) throw new Error("hash mismatch");
    }
  } catch (cause) {
    throw new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", "Pinned q8 model asset is invalid; restore the pinned cache asset before setup.", { cause });
  }
  if (missing) throw new MissingQ8AssetsError("SEMANTIC_RUNTIME_FAILED", "Pinned q8 model assets are missing; run semantic setup --provider builtin-local --precision q8.");
}

type PipelineOutput = { tolist(): unknown };
export type TransformersFeaturePipeline = (texts: string[], options: { pooling: "mean"; normalize: true }) => Promise<PipelineOutput>;
export type TransformersPipelineOptions = {
  revision: string;
  cache_dir: string;
  local_files_only: boolean;
  device: "cpu";
  dtype?: "q8";
  progress_callback?: (event: { status: string; progress?: number; file?: string }) => void;
};
export type TransformersPipelineLoader = (
  model: string,
  options: TransformersPipelineOptions,
) => Promise<TransformersFeaturePipeline>;

type TransformersEnvironment = { cacheDir: string | null; allowRemoteModels: boolean };
type TransformersModule = {
  env: TransformersEnvironment;
  pipeline(task: "feature-extraction", model: string, options: TransformersPipelineOptions): Promise<TransformersFeaturePipeline>;
};

let pipelineInitializations = Promise.resolve();

export function withTransformersEnvironment<T>(
  environment: TransformersEnvironment,
  options: TransformersPipelineOptions,
  initialize: () => Promise<T>,
): Promise<T> {
  // ponytail: serialize process-global startup settings; use per-cache locks if concurrent model setup becomes a bottleneck.
  const pending = pipelineInitializations.then(async () => {
    const previousCacheDir = environment.cacheDir;
    const previousAllowRemoteModels = environment.allowRemoteModels;
    environment.cacheDir = options.cache_dir;
    environment.allowRemoteModels = !options.local_files_only;
    try {
      return await initialize();
    } finally {
      environment.cacheDir = previousCacheDir;
      environment.allowRemoteModels = previousAllowRemoteModels;
    }
  });
  pipelineInitializations = pending.then(() => undefined, () => undefined);
  return pending;
}

export type TransformersLocalProviderOptions = {
  runtimeDirectory?: string;
  allowRemoteModels?: boolean;
  loader?: TransformersPipelineLoader;
  fetch?: typeof fetch;
  onProgress?: (event: { status: string; progress?: number; file?: string }) => void;
};

export type ManagedModelIdentity = { model: string; revision: string; dimensions: number; precision?: "q8" };

function modelKey(model: string, revision: string): string {
  return createHash("sha256").update(`${model}\n${revision}`).digest("hex").slice(0, 24);
}

export function managedSemanticRuntimeDirectory(): string {
  return path.join(os.homedir(), ".code-atlas", "runtime", "semantic");
}

export async function resolveHuggingFaceRevision(
  model: string,
  revision: string,
  request: typeof fetch = fetch,
): Promise<string> {
  if (/^[a-f0-9]{40}$/i.test(revision)) return revision.toLowerCase();
  let response: Response;
  try {
    response = await request(`https://huggingface.co/api/models/${model}/revision/${encodeURIComponent(revision)}`, {
      signal: AbortSignal.timeout(30_000),
    });
  } catch (cause) {
    throw new SemanticProviderError("SEMANTIC_PROVIDER_UNREACHABLE", "Could not resolve the local embedding model revision.", { cause });
  }
  if (!response.ok) {
    throw new SemanticProviderError("SEMANTIC_PROVIDER_UNREACHABLE", `Hugging Face returned HTTP ${response.status} while resolving the local embedding model.`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new SemanticProviderError("SEMANTIC_INVALID_RESPONSE", "Hugging Face returned malformed model metadata.", { cause });
  }
  const sha = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>).sha : undefined;
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/i.test(sha)) {
    throw new SemanticProviderError("SEMANTIC_INVALID_RESPONSE", "Hugging Face model metadata did not contain a commit revision.");
  }
  return sha.toLowerCase();
}

export async function loadTransformersPipeline(
  model: string,
  options: TransformersPipelineOptions,
  transformersModule?: TransformersModule,
): Promise<TransformersFeaturePipeline> {
  const transformers = (transformersModule ?? await import("@huggingface/transformers")) as TransformersModule;
  const modelPath = options.local_files_only ? path.join(options.cache_dir, model, options.revision) : model;
  return withTransformersEnvironment(transformers.env, options, () =>
    transformers.pipeline("feature-extraction", modelPath, options));
}

export function createTransformersLocalEmbeddingProvider(
  input: Extract<SemanticProviderConfig, { type: "builtin-local" }>,
  options: TransformersLocalProviderOptions = {},
): EmbeddingProvider & { readonly model: string; readonly revision: string } {
  const model = input.model ?? DEFAULT_LOCAL_EMBEDDING_MODEL;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model)) {
    throw new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", "The managed local model must be a Hugging Face model ID in namespace/name form.");
  }
  const q8 = input.precision === "q8";
  const requestedRevision = input.revision ?? (q8 ? PINNED_Q8_REVISION : DEFAULT_REVISION);
  if (q8 && (model !== DEFAULT_LOCAL_EMBEDDING_MODEL || requestedRevision !== PINNED_Q8_REVISION || (input.dimensions !== undefined && input.dimensions !== 384))) {
    throw new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", "q8 requires the pinned MiniLM model, revision and 384 dimensions.");
  }
  const runtimeDirectory = options.runtimeDirectory ?? managedSemanticRuntimeDirectory();
  const allowRemoteModels = options.allowRemoteModels ?? false;
  const load = options.loader ?? loadTransformersPipeline;
  let resolvedRevision: string | undefined = /^[a-f0-9]{40}$/i.test(requestedRevision) ? requestedRevision.toLowerCase() : undefined;
  let dimensions = input.dimensions ?? (q8 ? 384 : 0);
  let checkedQ8: Promise<void> | undefined;
  let pipelinePromise: Promise<TransformersFeaturePipeline> | undefined;

  async function loadPipeline(): Promise<TransformersFeaturePipeline> {
    if (!resolvedRevision) {
      if (!allowRemoteModels) {
        throw new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", "The local embedding model revision is not pinned; run semantic setup to provision it.");
      }
      resolvedRevision = await resolveHuggingFaceRevision(model, requestedRevision, options.fetch);
    }
    const cacheDirectory = path.join(runtimeDirectory, "models", modelKey(model, resolvedRevision));
    await fs.mkdir(cacheDirectory, { recursive: true });
    const modelDirectory = path.join(cacheDirectory, model, resolvedRevision);
    const ensureQ8 = () => checkedQ8 ??= verifyQ8Assets(modelDirectory);
    let localOnly = !allowRemoteModels;
    if (q8) {
      try { await ensureQ8(); localOnly = true; }
      catch (error) {
        checkedQ8 = undefined;
        if (!allowRemoteModels || !(error instanceof MissingQ8AssetsError)) throw error;
      }
    }
    const pipeline = await load(model, {
      revision: resolvedRevision,
      cache_dir: cacheDirectory,
      local_files_only: localOnly,
      device: "cpu",
      ...(q8 ? { dtype: "q8" as const } : {}),
      ...(options.onProgress ? { progress_callback: options.onProgress } : {}),
    });
    if (q8) await ensureQ8();
    return pipeline;
  }

  async function getPipeline(): Promise<TransformersFeaturePipeline> {
    pipelinePromise ??= loadPipeline().catch((error: unknown) => {
      pipelinePromise = undefined;
      if (error instanceof SemanticProviderError) throw error;
      throw new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", "Could not load the managed local embedding model.", { cause: error });
    });
    return pipelinePromise;
  }

  return {
    id: "transformers-local",
    preferLengthGroupedBatches: true,
    ...(q8 ? { required: true } : {}),
    get model() { return model; },
    get revision() { return resolvedRevision ?? requestedRevision; },
    get version() { return `${model}@${resolvedRevision ?? requestedRevision}${q8 ? `:q8:batch${EMBEDDING_BATCH_SIZE}:length-grouped-v1:${Q8_ASSETS["onnx/model_quantized.onnx"]}` : ""}`; },
    get dimensions() { return dimensions; },
    async isAvailable() {
      if (!resolvedRevision) return false;
      try {
        const metadata = JSON.parse(await fs.readFile(path.join(runtimeDirectory, "versions", `${modelKey(model, resolvedRevision)}${q8 ? "-q8" : ""}.json`), "utf8")) as ManagedModelIdentity;
        if (metadata.model !== model || metadata.revision !== resolvedRevision || metadata.dimensions <= 0 || (q8 && (metadata.precision !== "q8" || metadata.dimensions !== 384))) return false;
        if (q8) await (checkedQ8 ??= verifyQ8Assets(path.join(runtimeDirectory, "models", modelKey(model, resolvedRevision), model, resolvedRevision)));
        return true;
      } catch {
        return false;
      }
    },
    async embedBatch(texts) {
      if (texts.length === 0) return [];
      if (q8 && texts.length > EMBEDDING_BATCH_SIZE) throw new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", "q8 batch exceeds the pinned maximum.");
      const pipeline = await getPipeline();
      let result: unknown;
      try {
        result = await pipeline(texts, { pooling: "mean", normalize: true });
      } catch (cause) {
        throw new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", "Managed local embedding inference failed.", { cause });
      }
      const rows = typeof result === "object" && result !== null && "tolist" in result
        ? await (result as PipelineOutput).tolist()
        : result;
      if (!Array.isArray(rows) || rows.length !== texts.length || rows.some((row) => !Array.isArray(row) || row.length === 0 || row.some((value) => typeof value !== "number" || !Number.isFinite(value)))) {
        throw new SemanticProviderError("SEMANTIC_INVALID_RESPONSE", "Managed local model returned malformed embeddings.");
      }
      const vectors = rows as number[][];
      const returnedDimensions = vectors[0]!.length;
      if (vectors.some((vector) => vector.length !== returnedDimensions) || (dimensions > 0 && returnedDimensions !== dimensions)) {
        throw new SemanticProviderError("SEMANTIC_DIMENSION_MISMATCH", "Managed local model returned inconsistent embedding dimensions.");
      }
      dimensions = returnedDimensions;
      return vectors;
    },
  };
}

export async function markManagedModelInstalled(
  runtimeDirectory: string,
  identity: ManagedModelIdentity,
): Promise<void> {
  const key = modelKey(identity.model, identity.revision) + (identity.precision === "q8" ? "-q8" : "");
  const versionsDirectory = path.join(runtimeDirectory, "versions");
  await fs.mkdir(versionsDirectory, { recursive: true });
  await atomicWrite(path.join(versionsDirectory, `${key}.json`), `${JSON.stringify(identity, null, 2)}\n`);
  await atomicWrite(path.join(runtimeDirectory, "current.json"), `${JSON.stringify({ version: 1, type: "builtin-local", ...identity }, null, 2)}\n`);
}

async function atomicWrite(destination: string, contents: string): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, contents, { flag: "wx" });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
