import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { FrameworkSnapshot } from "../src/core/framework/framework.types.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

const tables = [
  "file_fact_bindings", "generation_symbols", "generation_edges", "generation_graph_resolution_files",
  "generation_lexical_documents", "generation_semantic_vectors", "generation_framework_entities",
  "generation_framework_relationships", "generation_framework_classifications", "generation_framework_diagnostics",
  "generation_framework_coverage", "generation_framework_state", "generation_reliability_contributions",
];
function activeSnapshot(root: string) {
  const file = path.join(root, ".codeatlas", "atlas.db");
  const id = getRepositoryIdentity(root).id;
  const store = new AtlasStore(file, { readOnly: true });
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const generation = store.getActiveGenerationId(id);
    assert.ok(generation);
    const framework = store.loadFramework(id);
    assert.ok(framework);
    const { generationId: _generationId, repositoryId: _repositoryId, ...frameworkPayload } = framework;
    const hashes = tables.map(table => {
      const rows = db.prepare(`SELECT * FROM ${table} WHERE repository_id=? AND generation_id=?`).all(id, generation);
      const normalized = rows.map(row => JSON.stringify(Object.entries(row)
        .filter(([key]) => !["generation_id", "repository_id", "updated_at"].includes(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value]))).sort();
      return [table, rows.length, createHash("sha256").update(JSON.stringify(normalized)).digest("hex")];
    });
    return { generation, version: framework.frameworkResolutionVersion, framework: frameworkPayload, hashes, semanticEnabled: store.hasActiveSemanticCapability(id) };
  } finally { db.close(); store.close(); }
}

type SnapshotInternals = {
  loadFrameworkInternal(this: AtlasStore, repositoryId: string, generationId?: string): FrameworkSnapshot | undefined;
};
// Test-only instrumentation of actual hydration and the existing SQLite transaction.
// Neither production method nor the external writer is simulated.
const internals = AtlasStore.prototype as unknown as SnapshotInternals;

test("no-op framework validation hydrates once, pins WAL proof, and repairs corruption without changing evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ca09-noop-framework-snapshot-"));
  const proto = internals;
  const originalLoad = proto.loadFrameworkInternal;
  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), '{"dependencies":{"react":"19"}}');
    await writeFile(path.join(root, "src/Child.tsx"), "export function Child(){ return <div />; }");
    await writeFile(path.join(root, "src/App.tsx"), "import { Child } from './Child'; export function App({Widget}: any){ return <><Child/><Widget/></>; }");
    const options = { skipGit: true, includeSemantic: false };
    const cold = await indexRepository(root, options);
    assert.equal(cold.kind, "published", JSON.stringify(cold));
    const before = activeSnapshot(root);
    assert.ok(before.framework.relationships.some(row => row.relationKind === "component_usage"));
    let loads = 0;
    proto.loadFrameworkInternal = function(repositoryId, generationId) {
      loads += 1;
      return originalLoad.call(this, repositoryId, generationId);
    };
    try {
      const noop = await syncRepository(root, options);
      assert.equal(noop.kind, "published");
      assert.equal(noop.generationId, before.generation);
      assert.equal(noop.generationReused, true);
      assert.equal(loads, 1, "unchanged active framework is hydrated and validated exactly once");
      assert.equal(noop.counters.storageTransactions, 0);
    } finally { proto.loadFrameworkInternal = originalLoad; }
    assert.deepEqual(activeSnapshot(root), before);

    const file = path.join(root, ".codeatlas", "atlas.db");
    const writer = new DatabaseSync(file);
    const store = new AtlasStore(file);
    try {
      const id = getRepositoryIdentity(root).id;
      let raced = false;
      proto.loadFrameworkInternal = function(repositoryId, generationId) {
        const snapshot = originalLoad.call(this, repositoryId, generationId);
        if (this === store && !raced) {
          const database = (this as unknown as { database: DatabaseSync }).database;
          assert.equal(database.isTransaction, true, "hydration and completeness proof share the read transaction");
          const target = writer.prepare("SELECT fact_blob_key FROM file_fact_bindings WHERE repository_id=? AND generation_id=? AND relative_path=?")
            .get(id, before.generation, "src/App.tsx") as { fact_blob_key: string } | undefined;
          assert.ok(target);
          assert.equal(writer.prepare("UPDATE fact_blobs SET payload_json='{}' WHERE fact_blob_key=?").run(target.fact_blob_key).changes, 1);
          raced = true;
        }
        return snapshot;
      };
      try {
        const pinned = store.loadFrameworkForIncrementalValidation(id, before.generation, before.version);
        assert.equal(raced, true);
        assert.equal(pinned.compatible, true, "in-flight WAL snapshot retains its previously valid proof");
      } finally { proto.loadFrameworkInternal = originalLoad; }
      assert.equal(store.loadFrameworkForIncrementalValidation(id, before.generation, before.version).compatible, false, "next read sees corrupted facts");
      assert.equal(store.loadFrameworkForIncrementalValidation(id, "not-active", before.version).compatible, false);
      assert.equal(store.loadFrameworkForIncrementalValidation(id, before.generation, "wrong-version").compatible, false);
      assert.throws(() => store.assertCandidateFrameworkComplete(id, before.generation, before.version));
    } finally {
      proto.loadFrameworkInternal = originalLoad;
      store.close();
      writer.close();
    }
    const repaired = await syncRepository(root, options);
    assert.equal(repaired.kind, "published", JSON.stringify(repaired));
    assert.notEqual(repaired.generationId, before.generation);
    const { generation: _beforeGeneration, ...beforeEvidence } = before;
    const { generation: _afterGeneration, ...afterEvidence } = activeSnapshot(root);
    assert.deepEqual(afterEvidence, beforeEvidence);
  } finally {
    proto.loadFrameworkInternal = originalLoad;
    await rm(root, { recursive: true, force: true });
  }
});
