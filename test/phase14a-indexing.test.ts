import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import type { EmbeddingProvider } from "../src/core/semantic/embedding-provider.js";
import type { VectorPoint, VectorStore } from "../src/core/semantic/vector-store.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { CURRENT_INDEX_VERSION_DOMAINS } from "../src/core/repository/index-version.js";
import { getRepositoryStatusReadOnly } from "../src/core/repository/repository-status.service.js";
import { getLanguageAdapter } from "../src/core/graph/parsers/registry.js";

function semanticFixtures(): { embeddingProvider: EmbeddingProvider & { calls: number; fail: boolean }; vectorStore: VectorStore; upsertCalls: number } {
  const points = new Map<string, VectorPoint>();
  const counters = { upsertCalls: 0 };
  const provider = {
    id: "task7-embedding",
    version: "1",
    dimensions: 2,
    calls: 0,
    fail: false,
    isAvailable: async () => true,
    embedBatch: async (texts: string[]) => {
      provider.calls += 1;
      if (provider.fail) throw new Error("temporary embedding failure");
      return texts.map(() => [1, 0]);
    },
  };
  return {
    embeddingProvider: provider,
    vectorStore: {
      id: "task7-vector",
      isAvailable: async () => true,
      ensureCollection: async () => undefined,
      search: async () => [],
      count: async () => points.size,
      getIndexedFileStates: async () => new Map(),
      upsert: async (values) => {
        counters.upsertCalls += 1;
        values.forEach((point) => points.set(String(point.id), point));
      },
      deletePointIds: async () => undefined,
      deleteFile: async () => undefined,
    },
    get upsertCalls() {
      return counters.upsertCalls;
    },
  };
}

test("index publishes one typed generation and unchanged sync reuses it", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-indexing-"));

  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return true; }\n");

    const first = await indexRepository(repoPath, { skipGit: true });
    assert.equal(first.kind, "published");
    assert.equal(first.published, true);
    assert.equal(first.plan.parsePaths.length, 1);

    const second = await syncRepository(repoPath, { skipGit: true });
    assert.equal(second.kind, "published");
    assert.equal(second.published, true);
    assert.deepEqual(second.plan.parsePaths, []);
    assert.deepEqual(second.plan.reusePaths, ["source.ts"]);
    assert.equal(first.counters.filesParsed, 1);
    assert.equal(first.counters.filesResolved, 1);
    assert.equal(first.counters.lexicalFilesUpdated, 1);
    assert.equal(second.counters.filesParsed, 0);
    assert.equal(second.counters.filesResolved, 0);
    assert.equal(second.counters.factCacheHits, 0);
    assert.equal(second.counters.storageTransactions, 0);
    assert.equal(second.counters.lexicalFilesReused, 1);
    assert.doesNotMatch(JSON.stringify(first), /filesParsed|factCacheMisses/);

    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
      assert.equal(store.getActiveGenerationId(repository.id), second.generationId);
      assert.equal(first.generationId, second.generationId);
    } finally {
      store.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("index work counters observe importer invalidation and uncertain resolution fallback", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-counter-evidence-"));
  try {
    await writeFile(path.join(repoPath, "dependency.ts"), "export const dependency = true;\n");
    await writeFile(path.join(repoPath, "consumer.ts"), 'import { dependency } from "./dependency.js"; export const consumer = dependency;\n');
    await writeFile(path.join(repoPath, "external.ts"), 'import path from "node:path"; export const external = path;\n');
    await indexRepository(repoPath, { skipGit: true });

    await writeFile(path.join(repoPath, "dependency.ts"), "export const dependency = false;\n");
    const result = await syncRepository(repoPath, { skipGit: true });
    assert.equal(result.kind, "published");
    assert.equal(result.counters.importersInvalidated, 1);
    assert.equal(result.counters.fullResolutionFallbacks, 0);
    assert.equal(result.counters.filesResolved, 2);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("version domains drive parsing and resolution counters independently", async () => {
  const run = async (domain: "resolutionVersion" | "factsVersion" | "derivedVersion") => {
    const repoPath = await mkdtemp(path.join(tmpdir(), `code-atlas-phase14a-version-${domain}-`));
    try {
      await writeFile(path.join(repoPath, "one.ts"), "export const one = 1;\n");
      await writeFile(path.join(repoPath, "two.ts"), "export const two = 2;\n");
      await indexRepository(repoPath, { skipGit: true });
      const previous = CURRENT_INDEX_VERSION_DOMAINS[domain];
      CURRENT_INDEX_VERSION_DOMAINS[domain] = `${previous}-bump`;
      try {
        return await syncRepository(repoPath, { skipGit: true });
      } finally {
        CURRENT_INDEX_VERSION_DOMAINS[domain] = previous;
      }
    } finally {
      await rm(repoPath, { recursive: true, force: true });
    }
  };

  const resolution = await run("resolutionVersion");
  assert.equal(resolution.kind, "published");
  assert.equal(resolution.counters.filesParsed, 0);
  assert.equal(resolution.counters.filesResolved, 2);

  const facts = await run("factsVersion");
  assert.equal(facts.kind, "published");
  assert.equal(facts.counters.filesParsed, 2);

  const derived = await run("derivedVersion");
  assert.equal(derived.kind, "published");
  assert.equal(derived.counters.filesParsed, 0);
  assert.equal(derived.counters.filesResolved, 0);
});

test("index work counters are deterministic for a cold, unchanged, modified, and renamed fixture", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-counters-"));

  try {
    await Promise.all(Array.from({ length: 100 }, (_, index) =>
      writeFile(path.join(repoPath, `file-${String(index).padStart(3, "0")}.ts`), `export const value${index} = ${index};\n`)));

    const cold = await indexRepository(repoPath, { skipGit: true });
    assert.equal(cold.kind, "published");
    assert.equal(cold.counters.filesParsed, 100);
    assert.equal(cold.counters.factCacheMisses, 100);
    assert.equal(cold.counters.filesScanned, 100);
    assert.equal(cold.counters.filesHashed, 100);

    const unchanged = await syncRepository(repoPath, { skipGit: true });
    assert.equal(unchanged.kind, "published");
    assert.equal(unchanged.counters.filesParsed, 0);
    assert.equal(unchanged.counters.factCacheHits, 0);

    await writeFile(path.join(repoPath, "file-042.ts"), "export const value42 = 4200;\n");
    const modified = await syncRepository(repoPath, { skipGit: true });
    assert.equal(modified.kind, "published");
    assert.equal(modified.counters.filesParsed, 1);
    assert.equal(modified.counters.factCacheMisses, 1);

    await rm(path.join(repoPath, "file-042.ts"));
    await writeFile(path.join(repoPath, "renamed.ts"), "export const value42 = 4200;\n");
    const renamed = await syncRepository(repoPath, { skipGit: true });
    assert.equal(renamed.kind, "published");
    assert.equal(renamed.counters.filesParsed, 0);
    assert.equal(renamed.counters.factCacheHits, 100);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("sync removes deleted files from the published candidate", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-delete-"));

  try {
    await writeFile(path.join(repoPath, "kept.ts"), "export function kept() {}\n");
    await writeFile(path.join(repoPath, "removed.ts"), "export function removed() {}\n");
    await indexRepository(repoPath, { skipGit: true });
    await rm(path.join(repoPath, "removed.ts"));

    const result = await syncRepository(repoPath, { skipGit: true });
    assert.equal(result.kind, "published");
    assert.deepEqual(result.plan.removedPaths, ["removed.ts"]);

    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
      assert.equal(store.loadGraph(repository.id).nodes.some((node) => node.file === "removed.ts"), false);
      assert.equal(store.getGenerationManifest(repository.id)?.files.some((file) => file.relativePath === "removed.ts"), false);
    } finally {
      store.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("enabled semantic indexing embeds shared facts and publishes active semantic rows", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-semantic-"));
  const fixtures = semanticFixtures();

  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return true; }\n");
    const result = await indexRepository(repoPath, {
      skipGit: true,
      includeSemantic: true,
      semanticProviders: fixtures,
    });
    assert.equal(result.kind, "published");
    assert.equal(fixtures.embeddingProvider.calls > 0, true);
    assert.equal(fixtures.upsertCalls > 0, true);
    assert.equal(result.semantic?.files, 1);
    assert.equal(result.semantic?.points > 0, true);

    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
      assert.equal(store.countSemanticVectors(repository.id) > 0, true);
      assert.equal(await fixtures.vectorStore.count(repository.id) > 0, true);
    } finally {
      store.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("v2 publication preserves graph resolution coverage and diagnostics for status readers", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-resolution-state-"));

  try {
    await writeFile(path.join(repoPath, "dynamic.ts"), "export function dynamic(obj: unknown, method: string) { return obj[method](); }\n");
    const result = await indexRepository(repoPath, { skipGit: true });
    assert.equal(result.kind, "published");

    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
      const coverage = store.getGraphResolutionCoverage(repository.id);
      const diagnostics = store.getGraphResolutionDiagnostics(repository.id);
      assert.equal(coverage.mayBeIncomplete, true);
      assert.equal(coverage.unsupportedDynamic > 0, true);
      assert.equal(diagnostics.some((item) => item.kind === "unresolved" && item.unsupportedDynamic === true && item.evidence.length > 0), true);

      const status = await getRepositoryStatusReadOnly(repoPath);
      assert.deepEqual(status.graph.resolutionCoverage, coverage);
      const second = await syncRepository(repoPath, { skipGit: true });
      assert.equal(second.kind, "published");
      const afterSync = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
      try {
        assert.deepEqual(afterSync.getGraphResolutionCoverage(repository.id), coverage);
        assert.deepEqual(afterSync.getGraphResolutionDiagnostics(repository.id), diagnostics);
      } finally {
        afterSync.close();
      }
    } finally {
      store.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("supported empty source files publish as complete zero-fact units", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-empty-file-"));

  try {
    await writeFile(path.join(repoPath, "empty.ts"), "");
    await writeFile(path.join(repoPath, "empty.js"), "");
    await writeFile(path.join(repoPath, "notes.txt"), "");
    const result = await indexRepository(repoPath, { skipGit: true });
    assert.equal(result.kind, "published");

    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
      const manifest = store.getGenerationManifest(repository.id);
      assert.deepEqual(manifest?.files.map((file) => file.relativePath), ["empty.js", "empty.ts"]);
      const graph = store.loadGraph(repository.id);
      assert.equal(graph.nodes.filter((node) => node.type === "file").length, 2);
      assert.equal(graph.nodes.some((node) => node.type !== "file"), false);
      assert.equal(store.getFileStates(repository.id).size, 2);
    } finally {
      store.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("disabled semantic indexing does not invoke an available provider", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-semantic-disabled-"));
  const fixtures = semanticFixtures();

  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() {}\n");
    const result = await indexRepository(repoPath, {
      skipGit: true,
      semanticProviders: fixtures,
    });
    assert.equal(result.kind, "published");
    assert.equal(fixtures.embeddingProvider.calls, 0);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("unavailable semantic indexing remains non-mandatory", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-semantic-unavailable-"));
  const fixtures = semanticFixtures();
  fixtures.embeddingProvider.isAvailable = async () => false;

  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() {}\n");
    const result = await indexRepository(repoPath, {
      skipGit: true,
      includeSemantic: true,
      semanticProviders: fixtures,
    });
    assert.equal(result.kind, "published");
    assert.equal(fixtures.embeddingProvider.calls, 0);
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("a semantic preparation failure publishes graph and lexical updates and marks semantic state as error", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-semantic-failure-"));
  const fixtures = semanticFixtures();

  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return true; }\n");
    const first = await indexRepository(repoPath, {
      skipGit: true,
      includeSemantic: true,
      semanticProviders: fixtures,
    });
    assert.equal(first.kind, "published");
    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
    const activeBefore = store.getActiveGenerationId(repository.id);
    const semanticRowsBefore = store.countSemanticVectors(repository.id);
    store.close();

    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return false; }\n");
    fixtures.embeddingProvider.fail = true;
    const failed = await syncRepository(repoPath, {
      skipGit: true,
      includeSemantic: true,
      semanticProviders: fixtures,
    });
    assert.equal(failed.kind, "published");
    assert.notEqual(failed.generationId, activeBefore);

    const after = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      assert.equal(after.getActiveGenerationId(repository.id), failed.generationId);
      assert.equal(after.countSemanticVectors(repository.id), semanticRowsBefore);
      const manifest = after.getGenerationManifest(repository.id);
      assert.equal(manifest?.files.some((file) => file.relativePath === "source.ts"), true);
      const semanticState = after.getFileCapabilityStates(repository.id, "semantic").get("source.ts");
      assert.equal(semanticState?.state, "error");
      assert.match(semanticState?.lastError ?? "", /embedding/i);
    } finally {
      after.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("disabled semantic sync preserves active semantic rows", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-semantic-preserved-"));
  const fixtures = semanticFixtures();

  try {
    await writeFile(path.join(repoPath, "kept.ts"), "export function kept() { return true; }\n");
    await writeFile(path.join(repoPath, "removed.ts"), "export function removed() { return false; }\n");
    const first = await indexRepository(repoPath, {
      skipGit: true,
      includeSemantic: true,
      semanticProviders: fixtures,
    });
    assert.equal(first.kind, "published");

    const before = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    const repository = before.ensureRepository(getRepositoryIdentity(repoPath));
    const activeBefore = before.getActiveGenerationId(repository.id);
    before.close();
    await unlink(path.join(repoPath, "removed.ts"));

    const result = await syncRepository(repoPath, { skipGit: true });
    assert.equal(result.kind, "published");

    const after = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      assert.notEqual(after.getActiveGenerationId(repository.id), activeBefore);
      const semanticFiles = after.getSemanticIndexedFileStates(repository.id);
      assert.equal(semanticFiles.has("kept.ts"), true);
      assert.equal(semanticFiles.has("removed.ts"), false);
    } finally {
      after.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("a pre-publication candidate write failure retains the active generation", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-rollback-"));
  const original = AtlasStore.prototype.writeCandidateLexicalDocuments;

  try {
    await writeFile(path.join(repoPath, "source.ts"), "export function source() {}\n");
    const first = await indexRepository(repoPath, { skipGit: true });
    assert.equal(first.kind, "published");
    const activeBefore = first.kind === "published" ? first.generationId : undefined;
    AtlasStore.prototype.writeCandidateLexicalDocuments = () => {
      throw new Error("injected candidate write failure");
    };
    await writeFile(path.join(repoPath, "source.ts"), "export function source() { return true; }\n");
    const failed = await syncRepository(repoPath, { skipGit: true });
    assert.equal(failed.kind, "failed");
    assert.equal(failed.published, false);

    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
      assert.equal(store.getActiveGenerationId(repository.id), activeBefore);
    } finally {
      store.close();
    }
  } finally {
    AtlasStore.prototype.writeCandidateLexicalDocuments = original;
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("an empty repository publishes a valid zero-symbol generation", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-phase14a-empty-"));

  try {
    const result = await indexRepository(repoPath, { skipGit: true });
    assert.equal(result.kind, "published");
    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try {
      const repository = store.ensureRepository(getRepositoryIdentity(repoPath));
      assert.equal(store.getActiveGenerationId(repository.id), result.kind === "published" ? result.generationId : undefined);
      assert.deepEqual(store.loadGraph(repository.id), { nodes: [], edges: [] });
    } finally {
      store.close();
    }
  } finally {
    await rm(repoPath, { recursive: true, force: true });
  }
});

test("parser identity mismatch marks unchanged active index stale until explicit sync", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ca07-parser-status-"));
  const fixtures = semanticFixtures();
  const adapter = getLanguageAdapter("entry.js")!;
  const original = adapter.metadata.grammarVersion;
  const repoId = getRepositoryIdentity(root).id;
  const generation = () => {
    const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
    try { return store.getActiveGenerationId(repoId); } finally { store.close(); }
  };
  try {
    await writeFile(path.join(root, "other.ts"), "export function other() { return 2; }\n");
    adapter.metadata.grammarVersion = "0.25.0+codeatlas.jsx-reserved.1";
    assert.equal((await indexRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures })).kind, "published");
    adapter.metadata.grammarVersion = original;
    assert.equal((await getRepositoryStatusReadOnly(root, fixtures)).indexState, "current");
    adapter.metadata.grammarVersion = "0.25.0+codeatlas.jsx-reserved.1";
    await writeFile(path.join(root, "entry.js"), "export function entry() { return 1; }\n");
    assert.equal((await syncRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures })).kind, "published");
    assert.equal((await getRepositoryStatusReadOnly(root, fixtures)).indexState, "current");
    const before = generation();
    adapter.metadata.grammarVersion = original;
    const stale = await getRepositoryStatusReadOnly(root, fixtures);
    assert.equal(stale.indexState, "stale");
    assert.equal(stale.capabilities.graph.state, "stale");
    assert.equal(stale.capabilities.lexical.state, "stale");
    assert.equal(stale.capabilities.semantic.state, "stale");
    assert.equal(stale.graph.status, "stale");
    assert.equal(stale.graph.needsRebuild, true);
    assert.equal(stale.vector.status, "stale");
    assert.equal(stale.vector.needsSync, true);
    assert.equal(generation(), before);
    assert.equal((await syncRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures })).kind, "published");
    const current = await getRepositoryStatusReadOnly(root, fixtures);
    assert.equal(current.indexState, "current");
    assert.equal(current.capabilities.semantic.state, "ready");
    assert.equal(current.graph.needsRebuild, false);
    assert.equal(current.vector.needsSync, false);
    assert.notEqual(generation(), before);
  } finally {
    adapter.metadata.grammarVersion = original;
    await rm(root, { recursive: true, force: true });
  }
});

test("parser identity change refreshes only affected derived files and retains disabled semantic rows as stale", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ca07-parser-identity-"));
  const fixtures = semanticFixtures();
  const adapter = getLanguageAdapter("entry.js")!;
  const original = adapter.metadata.grammarVersion;
  const repoId = getRepositoryIdentity(root).id;
  const snapshot = () => {
    const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"));
    try {
      return {
        generation: store.getActiveGenerationId(repoId),
        facts: store.getGenerationManifest(repoId)!.files.map(file => [file.relativePath, file.factBlobKey] as const),
        lexical: store.getFileCapabilityStates(repoId, "lexical"),
        semantic: store.getFileCapabilityStates(repoId, "semantic"),
        unaffectedVectors: store.getActiveSemanticPoints(repoId, ["other.ts"]),
        affectedVectors: store.getActiveSemanticPoints(repoId, ["entry.js"]),
      };
    } finally { store.close(); }
  };
  try {
    await writeFile(path.join(root, "entry.js"), "export function entry() { return 1; }\n");
    await writeFile(path.join(root, "other.ts"), "export function other() { return 2; }\n");
    // The fixture parses identically under both grammar versions; the real
    // generation, facts, lexical and vector stores are exercised across the
    // persisted identity change without needing a second host-native binary.
    adapter.metadata.grammarVersion = "0.25.0+codeatlas.jsx-reserved.1";
    const first = await indexRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures });
    assert.equal(first.kind, "published", JSON.stringify(first));
    const before = snapshot();
    assert.ok(before.affectedVectors.length > 0);
    assert.ok(before.unaffectedVectors.length > 0);
    adapter.metadata.grammarVersion = "0.25.0+codeatlas.jsx-reserved.1.asi.1";
    const migrated = await syncRepository(root, { skipGit: true });
    assert.equal(migrated.kind, "published", JSON.stringify(migrated));
    assert.equal(migrated.counters.filesParsed, 1);
    assert.deepEqual(migrated.incrementalPlan.lexical.dirtyPaths, ["entry.js"]);
    assert.deepEqual(migrated.incrementalPlan.lexical.reusedPaths, ["other.ts"]);
    const after = snapshot();
    assert.notEqual(after.generation, before.generation);
    assert.notEqual(new Map(after.facts).get("entry.js"), new Map(before.facts).get("entry.js"));
    assert.equal(new Map(after.facts).get("other.ts"), new Map(before.facts).get("other.ts"));
    assert.equal(after.semantic.get("entry.js")?.state, "stale");
    assert.equal(after.semantic.get("other.ts")?.state, "ready");
    assert.deepEqual(after.affectedVectors, before.affectedVectors);
    assert.deepEqual(after.unaffectedVectors, before.unaffectedVectors);
    const refreshed = await syncRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures });
    assert.equal(refreshed.kind, "published", JSON.stringify(refreshed));
    assert.deepEqual(refreshed.incrementalPlan.semantic.dirtyPaths, ["entry.js"]);
    assert.deepEqual(refreshed.incrementalPlan.semantic.reusedPaths, ["other.ts"]);
    const final = snapshot();
    assert.equal(final.semantic.get("entry.js")?.state, "ready");
    assert.deepEqual(final.unaffectedVectors, before.unaffectedVectors);
    assert.ok(final.affectedVectors.length > 0);
    const noOp = await syncRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures });
    assert.equal(noOp.kind, "published");
    assert.equal(noOp.counters.filesParsed, 0);
    assert.equal(noOp.counters.lexicalFilesUpdated, 0);
    assert.equal(noOp.generationId, final.generation);

    // An enabled provider also refreshes an affected, formerly-ready file on
    // identity changes, and a pre-publication failure must retain last-good.
    adapter.metadata.grammarVersion = "0.25.0+codeatlas.jsx-reserved.1";
    const writeCandidate = AtlasStore.prototype.writeCandidateLexicalDocuments;
    try {
      AtlasStore.prototype.writeCandidateLexicalDocuments = () => { throw new Error("parser-migration write failure"); };
      const failed = await syncRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures });
      assert.equal(failed.kind, "failed");
      assert.deepEqual(snapshot(), final);
    } finally { AtlasStore.prototype.writeCandidateLexicalDocuments = writeCandidate; }
    const enabled = await syncRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures });
    assert.equal(enabled.kind, "published");
    assert.deepEqual(enabled.incrementalPlan.lexical.dirtyPaths, ["entry.js"]);
    assert.deepEqual(enabled.incrementalPlan.semantic.dirtyPaths, ["entry.js"]);
    assert.deepEqual(enabled.incrementalPlan.semantic.reusedPaths, ["other.ts"]);
    const restored = snapshot();
    assert.equal(restored.semantic.get("entry.js")?.state, "ready");
    assert.deepEqual(restored.unaffectedVectors, before.unaffectedVectors);
  } finally {
    adapter.metadata.grammarVersion = original;
    await rm(root, { recursive: true, force: true });
  }
});

test("import-type parser identity marks TS and TSX stale, refreshes only their derived files, and preserves last-good on failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ca10-parser-identity-"));
  const fixtures = semanticFixtures();
  const adapters = [getLanguageAdapter("entry.ts")!, getLanguageAdapter("view.tsx")!];
  const currentVersions = adapters.map(adapter => adapter.metadata.grammarVersion);
  const setVersion = (version: string) => adapters.forEach(adapter => { adapter.metadata.grammarVersion = version; });
  const repoId = getRepositoryIdentity(root).id;
  const snapshot = () => {
    const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"));
    try {
      return {
        generation: store.getActiveGenerationId(repoId),
        facts: new Map(store.getGenerationManifest(repoId)!.files.map(file => [file.relativePath, file.factBlobKey])),
        semantic: store.getFileCapabilityStates(repoId, "semantic"),
        unaffected: store.getActiveSemanticPoints(repoId, ["other.js"]),
        affected: store.getActiveSemanticPoints(repoId, ["entry.ts", "view.tsx"]),
      };
    } finally { store.close(); }
  };
  try {
    await writeFile(path.join(root, "entry.ts"), "export function entry() { return 1; }");
    await writeFile(path.join(root, "view.tsx"), "export const View = () => <div />;");
    await writeFile(path.join(root, "other.js"), "export function other() { return 2; }");
    const options = { skipGit: true, includeSemantic: true, semanticProviders: fixtures };
    // This fixture has an unchanged AST under both dialect versions. Real
    // native old/new migration is independently tested on separate processes.
    setVersion("0.23.2");
    assert.equal((await indexRepository(root, options)).kind, "published");
    assert.equal((await getRepositoryStatusReadOnly(root, fixtures)).indexState, "current");
    const before = snapshot();
    assert.ok(before.affected.length > 0 && before.unaffected.length > 0);
    setVersion(currentVersions[0]!);
    const stale = await getRepositoryStatusReadOnly(root, fixtures);
    assert.equal(stale.indexState, "stale");
    assert.equal(stale.capabilities.graph.state, "stale");
    assert.equal(stale.capabilities.lexical.state, "stale");
    assert.equal(stale.capabilities.semantic.state, "stale");
    assert.equal(stale.vector.needsSync, true);
    assert.equal(snapshot().generation, before.generation);
    const failedWriter = AtlasStore.prototype.writeCandidateLexicalDocuments;
    try {
      AtlasStore.prototype.writeCandidateLexicalDocuments = () => { throw new Error("parser migration failure"); };
      assert.equal((await syncRepository(root, options)).kind, "failed");
      assert.deepEqual(snapshot(), before);
    } finally { AtlasStore.prototype.writeCandidateLexicalDocuments = failedWriter; }
    const migrated = await syncRepository(root, { skipGit: true });
    assert.equal(migrated.kind, "published", JSON.stringify(migrated));
    assert.deepEqual([...migrated.incrementalPlan.lexical.dirtyPaths].sort(), ["entry.ts", "view.tsx"]);
    assert.deepEqual(migrated.incrementalPlan.lexical.reusedPaths, ["other.js"]);
    const after = snapshot();
    for (const file of ["entry.ts", "view.tsx"]) {
      assert.notEqual(after.facts.get(file), before.facts.get(file));
      assert.equal(after.semantic.get(file)?.state, "stale");
    }
    assert.equal(after.facts.get("other.js"), before.facts.get("other.js"));
    assert.equal(after.semantic.get("other.js")?.state, "ready");
    assert.deepEqual(after.affected, before.affected);
    assert.deepEqual(after.unaffected, before.unaffected);
    const refreshed = await syncRepository(root, options);
    assert.equal(refreshed.kind, "published", JSON.stringify(refreshed));
    assert.deepEqual([...refreshed.incrementalPlan.semantic.dirtyPaths].sort(), ["entry.ts", "view.tsx"]);
    assert.deepEqual(refreshed.incrementalPlan.semantic.reusedPaths, ["other.js"]);
    const final = snapshot();
    assert.deepEqual(final.unaffected, before.unaffected);
    assert.equal((await getRepositoryStatusReadOnly(root, fixtures)).indexState, "current");
    const noOp = await syncRepository(root, options);
    assert.equal(noOp.kind, "published");
    assert.equal(noOp.generationId, final.generation);
    assert.equal(noOp.counters.filesParsed, 0);
    assert.equal(noOp.counters.lexicalFilesUpdated, 0);
  } finally {
    adapters.forEach((adapter, i) => { adapter.metadata.grammarVersion = currentVersions[i]!; });
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic indexing reports bounded chunk progress before and between embedding batches", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "atlas-semantic-progress-"));
  const fixtures = semanticFixtures();
  const messages: string[] = [];
  const observed: string[][] = [];
  const reporter = { update(message: string) { messages.push(message); }, setProgress() {} };
  const progress = {
    update: reporter.update,
    async run<T>(_title: string, work: (r: typeof reporter) => T | Promise<T>) { return work(reporter); },
    async runAll(tasks: readonly { work: (r: typeof reporter) => void | Promise<void> }[]) {
      for (const task of tasks) await task.work(reporter);
    },
  };
  const embed = fixtures.embeddingProvider.embedBatch;
  fixtures.embeddingProvider.embedBatch = async (texts) => {
    observed.push([...messages]);
    return embed(texts);
  };
  try {
    await writeFile(path.join(root, "source.ts"), Array.from({ length: 70 }, (_, i) =>
      `export function symbol${i}() { return ${i}; }`).join("\n"));
    const result = await indexRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures, progress });
    assert.equal(result.kind, "published");
    const count = result.semantic?.embeddedSymbols ?? 0;
    assert.ok(count > 64);
    assert.ok(observed[0]?.includes(`Embedding semantic chunks 0/${count}`));
    assert.ok(observed[1]?.includes(`Embedding semantic chunks 32/${count}`));
    assert.ok(observed[2]?.includes(`Embedding semantic chunks 64/${count}`));
    assert.ok(messages.includes(`Embedding semantic chunks ${count}/${count}`));
    assert.ok(messages.some((message) => message.startsWith("Staging semantic vectors ")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic batching groups local lengths without changing vector-to-chunk association", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "atlas-semantic-batch-length-"));
  const fixtures = semanticFixtures();
  const provider = Object.assign(fixtures.embeddingProvider, { preferLengthGroupedBatches: true });
  const input: string[] = [];
  const staged: VectorPoint[] = [];
  provider.embedBatch = async (texts) => {
    input.push(...texts);
    return texts.map((text) => [text.length, 1]);
  };
  const upsert = fixtures.vectorStore.upsert;
  fixtures.vectorStore.upsert = async (points) => { staged.push(...points); return upsert(points); };
  try {
    await writeFile(path.join(root, "mixed.ts"), Array.from({ length: 70 }, (_, i) =>
      `export function symbol${i}() { return "${"x".repeat((i % 8 + 1) * 24)}"; }`).join("\n"));
    const result = await indexRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: fixtures });
    assert.equal(result.kind, "published");
    assert.ok(input.length > 64);
    assert.deepEqual(input.map((text) => text.length), input.map((text) => text.length).sort((a, b) => a - b));
    assert.equal(staged.length, input.length);
    for (const point of staged) {
      const { file, language, symbolType, symbolName, content } = point.payload;
      const embedding = [`File: ${file}`, `Language: ${language}`, `Type: ${symbolType}`, `Symbol: ${symbolName}`, "", content].join("\n");
      assert.deepEqual(point.vector, [embedding.length, 1]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic indexing yields queued cancellation before starting another embedding batch", async () => {
  const repoPath = await mkdtemp(path.join(tmpdir(), "code-atlas-semantic-cancel-"));
  const fixtures = semanticFixtures();
  const controller = new AbortController();
  try {
    await writeFile(path.join(repoPath, "source.ts"), Array.from({ length: 80 }, (_, i) => `export function source${i}() { return ${i}; }`).join("\n"));
    const baseline = await indexRepository(repoPath, { skipGit: true });
    assert.equal(baseline.kind, "published");
    const embed = fixtures.embeddingProvider.embedBatch;
    fixtures.embeddingProvider.embedBatch = async (texts) => {
      if (fixtures.embeddingProvider.calls === 0) setImmediate(() => controller.abort());
      return embed(texts);
    };
    const result = await indexRepository(repoPath, { skipGit: true, includeSemantic: true, semanticProviders: fixtures, signal: controller.signal });
    assert.equal(result.kind, "failed");
    assert.equal(result.failure.kind, "cancelled");
    assert.equal(fixtures.embeddingProvider.calls, 1, "queued cancellation must prevent the next batch");
    assert.equal(fixtures.upsertCalls, 0);
    const store = new AtlasStore(path.join(repoPath, ".codeatlas", "atlas.db"));
    try { assert.equal(store.getActiveGenerationId(getRepositoryIdentity(repoPath).id), baseline.generationId); }
    finally { store.close(); }
    assert.equal((await syncRepository(repoPath, { skipGit: true, includeSemantic: true, semanticProviders: fixtures })).kind, "published");
  } finally { await rm(repoPath, { recursive: true, force: true }); }
});

test("indexing reports real stage boundaries and completed file counts through atomic publish", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "atlas-progress-stages-"));
  const messages: string[] = [];
  const forced = new Map<string, boolean | undefined>();
  const reporter = { update(message: string, force?: boolean) { messages.push(message); forced.set(message, force); }, setProgress() {} };
  const progress = {
    update: reporter.update,
    async run<T>(title: string, work: (r: typeof reporter) => T | Promise<T>) { messages.push(title); return work(reporter); },
    async runAll(tasks: readonly { work: (r: typeof reporter) => void | Promise<void> }[]) { for (const task of tasks) await task.work(reporter); },
  };
  try {
    await writeFile(path.join(root, "a.ts"), "export function a() { return 1; }\n");
    await writeFile(path.join(root, "b.ts"), "export function b() { return 2; }\n");
    const result = await indexRepository(root, { skipGit: true, includeSemantic: true, semanticProviders: semanticFixtures(), progress });
    assert.equal(result.kind, "published");
    const expected = ["Scanning repository", "Hashing files", "Reading source files — 0/2", "Reading source files — 2/2", "Parsing repository — 0/2", "Parsing repository — 2/2", "Preparing language resolution", "Resolving language relationships", "Writing graph index", "Detecting frameworks", "Analyzing framework relationships", "Writing framework index", "Building lexical documents — 0/2", "Building lexical documents — 2/2", "Writing lexical index", "Preparing semantic chunks", "Embedding semantic chunks 0/2", "Embedding semantic chunks 2/2", "Writing semantic index", "Preparing index metadata", "Publishing index", "Publishing index (validating, then atomic commit)"];
    let previous = -1;
    for (const stage of expected) {
      const next = messages.indexOf(stage, previous + 1);
      assert.ok(next > previous, `Missing or out-of-order stage ${stage}: ${messages.join(" | ")}`);
      previous = next;
    }
    for (const stage of expected.slice(2).filter((stage) => stage !== "Resolving language relationships")) assert.equal(forced.get(stage), true, stage);
    messages.length = 0;
    const noop = await syncRepository(root, { skipGit: true, progress });
    assert.equal(noop.kind, "published");
    assert.ok(messages.includes("No changes — reusing current index"));
    assert.ok(!messages.includes("Publishing index (validating, then atomic commit)"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
