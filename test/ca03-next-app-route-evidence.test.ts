import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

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
