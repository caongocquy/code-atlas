import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { analyzeFramework, expandFrameworkAnalyzePaths } from "../src/core/framework/framework-registry.js";
import type { FrameworkSemanticAdapter } from "../src/core/framework/framework.types.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

const manifest = (next: boolean) => JSON.stringify({ dependencies: {
  react: "19.0.0",
  ...(next ? { next: "16.0.0" } : {}),
} });

async function write(root: string, name: string, content: string) {
  const target = path.join(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "atlas-ca03-next-"));
  try {
    await write(root, "app/account/page.tsx", "export default function Account() { return <div />; }");
    await write(root, "app/products/[id]/page.tsx", "export default function Product() { return <div />; }");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function publish(root: string, operation = indexRepository) {
  const indexed = await operation(root, { skipGit: true });
  assert.equal(indexed.kind, "published", indexed.kind === "failed" ? indexed.failure.message : undefined);
  const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"));
  try {
    const framework = store.loadFramework(getRepositoryIdentity(root).id);
    assert.ok(framework);
    const bindings = framework.relationships.filter((item) => item.relationKind === "route_binding"
      && item.provenance.framework === "next" && item.provenance.capability === "next.app_routes");
    return {
      names: framework.entities.filter((item) => item.ref.framework === "next").map((item) => item.displayName).sort(),
      bindings: bindings.length,
      manifestEvidence: bindings.every((item) => item.provenance.refs.some((ref) => ref.relativePath === "package.json")),
    };
  } finally { store.close(); }
}

const absent = { names: [], bindings: 0, manifestEvidence: true };
const present = { names: ["/account", "/products/[id]"], bindings: 2, manifestEvidence: true };

test("App Router paths alone or a sibling package cannot prove Next routes", async () => fixture(async (root) => {
  await write(root, "package.json", manifest(false));
  await write(root, "examples/site/package.json", manifest(true));
  await write(root, "pages/page.tsx", "export default function Example() { return null; }");
  assert.deepEqual(await publish(root), absent);
}));

test("a root Next dependency proves nested and dynamic App Router routes with manifest evidence", async () => fixture(async (root) => {
  await write(root, "package.json", manifest(true));
  assert.deepEqual(await publish(root), present);
}));

test("adding, removing, and deleting the Next manifest agrees with cold indexing", async () => fixture(async (root) => {
  assert.deepEqual(await publish(root), absent);
  await write(root, "package.json", manifest(true));
  assert.deepEqual(await publish(root, syncRepository), present);
  await write(root, "package.json", manifest(false));
  assert.deepEqual(await publish(root, syncRepository), absent);
  await write(root, "package.json", manifest(true));
  assert.deepEqual(await publish(root, syncRepository), present);
  await rm(path.join(root, "package.json"));
  assert.deepEqual(await publish(root, syncRepository), absent);
  await rm(path.join(root, ".codeatlas"), { recursive: true });
  assert.deepEqual(await publish(root), absent);
}));

test("sync refreshes legacy route provenance once without changing the certified index version", async () => fixture(async (root) => {
  await write(root, "package.json", manifest(true));
  const initial = await indexRepository(root, { skipGit: true });
  assert.equal(initial.kind, "published");
  if (initial.kind !== "published") return;
  const dbPath = path.join(root, ".codeatlas", "atlas.db");
  const db = new DatabaseSync(dbPath);
  try {
    // Recreate the legacy, source-only evidence shape in the test fixture.
    for (const table of ["generation_framework_entities", "generation_framework_relationships"]) {
      const rows = db.prepare(`SELECT rowid, payload_json FROM ${table} WHERE generation_id = ?`)
        .all(initial.generationId) as { rowid: number; payload_json: string }[];
      const update = db.prepare(`UPDATE ${table} SET payload_json = ? WHERE rowid = ?`);
      assert.equal(rows.length, 2);
      for (const row of rows) {
        const item = JSON.parse(row.payload_json) as { provenance: { refs: { relativePath: string }[] } };
        item.provenance.refs = item.provenance.refs.filter((ref) => ref.relativePath !== "package.json");
        update.run(JSON.stringify(item), row.rowid);
      }
    }
  } finally { db.close(); }

  assert.deepEqual(await publish(root, syncRepository), present);
  const repoId = getRepositoryIdentity(root).id;
  function snapshot() {
    const store = new AtlasStore(dbPath);
    try { return store.loadFramework(repoId); } finally { store.close(); }
  }
  const refreshed = snapshot();
  assert.ok(refreshed);
  assert.notEqual(refreshed.generationId, initial.generationId);
  assert.equal(refreshed.frameworkResolutionVersion, "1.7.1");
  assert.deepEqual(await publish(root, syncRepository), present);
  assert.equal(snapshot()?.generationId, refreshed.generationId, "next sync should reuse the refreshed generation");
}));

test("a route edit does not widen analysis through shared manifest evidence", async () => fixture(async (root) => {
  await write(root, "package.json", manifest(true));
  assert.deepEqual(await publish(root), present);
  const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"));
  try {
    const previous = store.loadFramework(getRepositoryIdentity(root).id);
    assert.ok(previous);
    const dirty = "app/account/page.tsx";
    const unchanged = "app/products/[id]/page.tsx";
    const paths = expandFrameworkAnalyzePaths(previous, new Set([dirty]));
    const observed: string[] = [];
    const spy: FrameworkSemanticAdapter = {
      id: "route-owner-spy", version: "1", frameworks: ["next"], detect: () => [],
      analyze(ctx) {
        observed.push(...ctx.facts.map((item) => item.relativePath));
        return { evidence: [], dependencies: [] };
      },
    };
    analyzeFramework({
      repositoryId: previous.repositoryId, generationId: "next", frameworkResolutionVersion: previous.frameworkResolutionVersion,
      facts: [dirty, unchanged].map((relativePath) => ({ relativePath, facts: {} as never })),
      graph: { nodes: [], edges: [] }, config: previous.config, detections: [], analyzePaths: paths,
      previousFramework: previous, maxObservations: 10,
    }, [spy]);
    assert.deepEqual(observed, [dirty]);
    assert.deepEqual([...paths], [dirty]);
  } finally { store.close(); }
}));
