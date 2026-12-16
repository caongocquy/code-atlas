import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { captureReactRouterOccupancy } from "../src/core/indexing/react-router-occupancy.js";
import { loadIndexedGraphReadOnly } from "../src/core/graph/indexed-graph.service.js";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import type { IndexPipelineOptions } from "../src/core/indexing/indexing.types.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

const registryPath = "src/routes.tsx";
const componentPath = "src/OrderRoute.tsx";
const rivalPath = "src/OrderRoute.ts";
const unsupportedPath = "src/OrderRoute.mts";
const registry = 'import { createBrowserRouter } from "react-router";\nconst router = createBrowserRouter([{path:"/orders",children:[{path:":id",lazy:()=>import("./OrderRoute")}]}]);';
const component = "export function Component() { return <h1 />; }";

async function withRepo(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "ca03-occupancy-"));
  try {
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, ".gitignore"), "/src/OrderRoute.ts\n");
    await writeFile(path.join(root, registryPath), registry);
    await writeFile(path.join(root, componentPath), component);
    await run(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("bounded occupancy sees an ignored sibling omitted from indexed facts", async () => {
  await withRepo(async root => {
    const capture = () => captureReactRouterOccupancy(root, registryPath, "./OrderRoute");
    const before = await capture();
    assert.equal(before.find(item => item.relativePath === rivalPath)?.state, "missing");
    assert.equal(before.find(item => item.relativePath === componentPath)?.state, "file");

    await writeFile(path.join(root, rivalPath), "export function Component() {}");
    const after = await capture();
    assert.equal(after.find(item => item.relativePath === rivalPath)?.state, "file");
    assert.notDeepEqual(after, before);
    assert.deepEqual(await capture(), after);
    await writeFile(path.join(root, unsupportedPath), "export function Component() {}");
    const unsupported = await capture();
    assert.equal(unsupported.find(item => item.relativePath === unsupportedPath)?.state, "file");
    assert.notDeepEqual(unsupported, after);
    assert.deepEqual(await captureReactRouterOccupancy(root, "../../outside", "./OrderRoute"), []);
    assert.deepEqual(await captureReactRouterOccupancy(root, registryPath, "./../outside"), []);
  });
});

test("symlink and nested-repository candidate paths are blocked rather than missing", async () => {
  await withRepo(async root => {
    const directory = path.join(root, "src/OrderRoute");
    await mkdir(directory);
    await mkdir(path.join(directory, ".git"));
    await writeFile(path.join(directory, "index.tsx"), component);
    let hasSymlink = false;
    try {
      await symlink(path.posix.basename(componentPath), path.join(root, rivalPath), "file");
      hasSymlink = true;
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    const capture = await captureReactRouterOccupancy(root, registryPath, "./OrderRoute");
    if (hasSymlink) assert.equal(capture.find(item => item.relativePath === rivalPath)?.state, "symlink");
    assert.equal(capture.find(item => item.relativePath === "src/OrderRoute/index.tsx")?.state, "nested_repository");
    assert.equal(capture.find(item => item.relativePath === "src/OrderRoute/index.js")?.state, "nested_repository");
    if (hasSymlink) {
      await symlink(directory, path.join(root, "src/Link"), "dir");
      const linked = await captureReactRouterOccupancy(root, registryPath, "./Link/Other");
      assert.equal(linked.find(item => item.relativePath === "src/Link/Other.tsx")?.state, "symlink");
    }
  });
});

test("staged real sync rechecks ignored candidate occupancy at publication; normal sync is unchanged", async () => {
  for (const { verifyReactRouterStaging, latePath } of [
    { verifyReactRouterStaging: false, latePath: rivalPath },
    { verifyReactRouterStaging: true, latePath: rivalPath },
    { verifyReactRouterStaging: true, latePath: componentPath },
  ]) {
    await withRepo(async root => {
      const initial = await indexRepository(root, { skipGit: true, verifyReactRouterStaging });
      assert.equal(initial.kind, "published", JSON.stringify(initial));
      const activeBefore = initial.generationId;
      await writeFile(path.join(root, registryPath), registry + "\nexport const changed = true;");
      let wrote = false;
      const progress: IndexPipelineOptions["progress"] = {
        async run(_label, task) {
          return task({ update() {}, setProgress() {} });
        },
        async runAll() {},
        update(label: string) {
          if (label === "Writing index results" && !wrote) {
            wrote = true;
            writeFileSync(path.join(root, latePath), "export function Component() { return null; }");
          }
        },
      };
      const updated = await syncRepository(root, { skipGit: true, progress, verifyReactRouterStaging });
      assert.equal(wrote, true);
      const store = new AtlasStore(path.join(root, ".codeatlas", "atlas.db"), { readOnly: true });
      try {
        const actual = store.getActiveGenerationId(getRepositoryIdentity(root).id);
        if (verifyReactRouterStaging) {
          assert.equal(updated.kind, "failed", JSON.stringify(updated));
          assert.equal(updated.failure.kind, "source_race");
          assert.equal(actual, activeBefore);
        } else {
          assert.equal(updated.kind, "published", JSON.stringify(updated));
          assert.equal(actual, updated.generationId);
          assert.notEqual(actual, activeBefore);
        }
      } finally { store.close(); }
      const loaded = await loadIndexedGraphReadOnly(root);
      assert.ok(!JSON.stringify(loaded.framework).includes("/orders/:id"));
      if (verifyReactRouterStaging) {
        assert.equal(loaded.evidenceState.generationId, activeBefore);
        assert.equal(loaded.evidenceState.freshness, "stale");
      }
    });
  }
});

test("an oversized ignored directory is unavailable and cannot publish from incomplete staging evidence", async () => {
  await withRepo(async root => {
    const initial = await indexRepository(root, { skipGit: true, verifyReactRouterStaging: true });
    assert.equal(initial.kind, "published", JSON.stringify(initial));

    const directory = path.join(root, "src/OrderRoute");
    await mkdir(directory);
    await writeFile(path.join(root, ".gitignore"), "/src/OrderRoute.ts\n/src/OrderRoute/\n");
    for (let start = 0; start < 4097; start += 32) {
      await Promise.all(Array.from({ length: Math.min(32, 4097 - start) },
        (_, offset) => writeFile(path.join(directory, `ignored-${start + offset}`), "")));
    }

    const occupancy = await captureReactRouterOccupancy(root, registryPath, "./OrderRoute");
    assert.equal(occupancy.find(entry => entry.relativePath === "src/OrderRoute/index.tsx")?.state, "unavailable");
    assert.equal(occupancy.find(entry => entry.relativePath === componentPath)?.state, "file");

    await writeFile(path.join(root, registryPath), registry + "\nexport const changed = true;");
    const staged = await syncRepository(root, { skipGit: true, verifyReactRouterStaging: true });
    assert.equal(staged.kind, "failed", JSON.stringify(staged));
    assert.equal(staged.failure.kind, "source_race");
    const retained = await loadIndexedGraphReadOnly(root);
    assert.equal(retained.evidenceState.generationId, initial.generationId);
    assert.equal(retained.evidenceState.freshness, "stale");

    const standard = await syncRepository(root, { skipGit: true });
    assert.equal(standard.kind, "published", JSON.stringify(standard));
    assert.notEqual(standard.generationId, initial.generationId);
  });
});
