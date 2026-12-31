import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import type { SemanticProviderConfig } from "../../core/config/codeatlas-config.js";
import type { EmbeddingProvider } from "../../core/semantic/embedding-provider.js";
import { SemanticProviderError } from "../../core/semantic/semantic-provider-error.js";
import { managedSemanticRuntimeDirectory, type TransformersLocalProviderOptions } from "./transformers-local-embedding-provider.js";
import { NativeEmbeddingWorker, NATIVE_EMBEDDING_HELLO } from "./native-embedding-worker.js";

const MODEL_HASHES = {
  "onnx/model.onnx": "759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e",
  "tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  "config.json": "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7",
};
const ORT_HASH = "685d2be5dba1309c89d3a5324b7fd06a5c42f1a61bfea32d14c4cc28d072121d";
const error = (message: string) => new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", `Experimental native embedding: ${message}`);

async function verifyFile(file: string, expected: string) {
  if (!(await fs.lstat(file)).isFile()) throw error("required asset is not a regular file");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  if (hash.digest("hex") !== expected) throw error("required asset hash mismatch");
}

/** Explicit environment consent prevents repository-level configuration from executing arbitrary code. */
export function createNativeEmbeddingProvider(
  input: Extract<SemanticProviderConfig, { type: "builtin-local" }>,
  options: TransformersLocalProviderOptions = {},
): EmbeddingProvider {
  const hello = NATIVE_EMBEDDING_HELLO;
  const trustedPath = process.env.CODEATLAS_NATIVE_EMBEDDING_RUNNER;
  const runnerHash = process.env.CODEATLAS_NATIVE_EMBEDDING_RUNNER_SHA256?.toLowerCase();
  let worker: NativeEmbeddingWorker | undefined;
  let checked: Promise<{ runner: string; lib: string; model: string }> | undefined;
  let closed = false;

  async function validateAssets() {
    if (process.platform !== "darwin" || process.arch !== "arm64") throw error("only developer macOS arm64 prototype is supported");
    if (input.model !== hello.model || input.revision !== hello.revision || input.dimensions !== hello.dimensions) throw error("model and revision must match the pinned FP32 prototype");
    if (!trustedPath || !path.isAbsolute(trustedPath) || !runnerHash || !/^[a-f0-9]{64}$/.test(runnerHash)) throw error("explicit absolute CODEATLAS_NATIVE_EMBEDDING_RUNNER and CODEATLAS_NATIVE_EMBEDDING_RUNNER_SHA256 are required");
    const runner = await fs.realpath(trustedPath);
    if (input.runnerPath && await fs.realpath(input.runnerPath) !== runner) throw error("configured runnerPath does not match the explicitly trusted runner");
    await verifyFile(runner, runnerHash);
    const require = createRequire(import.meta.url);
    const transformersRequire = createRequire(require.resolve("@huggingface/transformers"));
    const runtimePackage = path.dirname(transformersRequire.resolve("onnxruntime-node/package.json"));
    const lib = path.join(runtimePackage, "bin", "napi-v6", "darwin", "arm64", "libonnxruntime.1.30.0.dylib");
    await verifyFile(lib, ORT_HASH);
    const cacheKey = createHash("sha256").update(`${hello.model}\n${hello.revision}`).digest("hex").slice(0, 24);
    const model = path.join(options.runtimeDirectory ?? managedSemanticRuntimeDirectory(), "models", cacheKey, hello.model, hello.revision);
    for (const [relative, hash] of Object.entries(MODEL_HASHES)) await verifyFile(path.join(model, relative), hash);
    return { runner, lib, model };
  }

  const ensure = () => checked ??= validateAssets();
  return {
    id: "rust-ort-local-experimental",
    version: `${hello.model}@${hello.revision}:${hello.precision}:ort1.30.0:protocol${hello.protocol}:${hello.tokenizer}:batch${hello.batchSize}:runner-${runnerHash ?? "missing"}`,
    dimensions: hello.dimensions,
    preferLengthGroupedBatches: true,
    required: true,
    async isAvailable() {
      if (closed) return false;
      await ensure();
      return true;
    },
    async embedBatch(texts, signal) {
      if (closed) throw error("provider is closed");
      if (!texts.length) return [];
      const assets = await ensure();
      if (closed || signal?.aborted) throw error("request cancelled or provider closed");
      worker ??= new NativeEmbeddingWorker(assets.runner, ["--worker-v1", assets.lib, assets.model]);
      return worker.embed(texts, signal);
    },
    async close() {
      closed = true;
      await worker?.close();
    },
  };
}
