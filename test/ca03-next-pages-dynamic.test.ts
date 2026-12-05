import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { indexRepository, syncRepository } from "../src/core/indexing/index-pipeline.service.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";

async function write(root: string, rel: string, content: string) {
  const name = path.join(root, rel);
  await mkdir(path.dirname(name), { recursive: true });
  await writeFile(name, content);
}

async function fixture(run: (repo: string) => Promise<void>) {
  const repo = await mkdtemp(path.join(tmpdir(), "atlas-ca03-pages-"));
  try { await run(repo); } finally { await rm(repo, { recursive: true, force: true }); }
}

async function routeBindings(repo: string, operation = indexRepository) {
  const indexed = await operation(repo, { skipGit: true });
  assert.equal(indexed.kind, "published", indexed.kind === "failed" ? indexed.failure.message : undefined);
  const store = new AtlasStore(path.join(repo, ".codeatlas", "atlas.db"));
  try {
    const state = store.loadFramework(getRepositoryIdentity(repo).id);
    assert.ok(state);
    return state.entities.filter((row) => row.ref.framework === "next").map(row => ({
      route: row.displayName, capability: row.provenance.capability,
      refs: row.provenance.refs.map(ref => ref.relativePath).sort(),
    })).sort((a,b) => a.route.localeCompare(b.route));
  } finally { store.close(); }
}

const page = "export default function Entry() { return <div />; }";
const routerPage = "import { useRouter } from 'next/router'; export default function Entry() { return <p>{useRouter().query.slug}</p>; }";
const manifest = JSON.stringify({ dependencies: { next: "16.0.0", react: "19.0.0" } });
const dynamicFile = "pages/blog/[slug].tsx";
const dynamicRoute = { route: "/blog/[slug]", capability: "next.pages_routes", refs: ["package.json", dynamicFile] };

test("a Pages Router dynamic file with useRouter supplies Pages, not App, route evidence", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, routerPage);
  assert.deepEqual(await routeBindings(repo), [dynamicRoute]);
}));

test("a real App Router page and a Pages Router dynamic page remain distinct", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, page);
  await write(repo, "app/account/page.tsx", page);
  assert.deepEqual(await routeBindings(repo), [
    { route: "/account", capability: "next.app_routes", refs: ["app/account/page.tsx", "package.json"] },
    dynamicRoute,
  ]);
}));

test("Pages Router dynamic matching excludes framework wrappers, API files, and missing Next", async () => fixture(async (repo) => {
  await write(repo, dynamicFile, page);
  await write(repo, "pages/_app.tsx", page);
  await write(repo, "pages/_document.tsx", page);
  await write(repo, "pages/api/[slug].tsx", page);
  await write(repo, "pages/api/page.ts", "export default function Handler() {}");
  await write(repo, "pages/blog/[slug]/page.tsx", page);
  await write(repo, "pages/wrong/[slug].tsx", "export function NamedOnly() { return <div />; }");
  await write(repo, "pages/data/[slug].tsx", "const metadata = 5; export default metadata;");
  await write(repo, "package.json", JSON.stringify({ dependencies: { react: "19.0.0" } }));
  assert.deepEqual(await routeBindings(repo), []);
  await write(repo, "package.json", manifest);
  assert.deepEqual(await routeBindings(repo, syncRepository), [dynamicRoute]);
}));

test("literal custom Next extensions are respected and invalidate existing Pages data", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, page);
  const customFile = "pages/blog/[slug].page.tsx";
  await write(repo, customFile, page);
  assert.deepEqual(await routeBindings(repo), [dynamicRoute]);
  await write(repo, "next.config.mjs", "export default { pageExtensions: ['page.tsx'] };");
  assert.deepEqual(await routeBindings(repo, syncRepository), [
    { ...dynamicRoute, refs: ["next.config.mjs", "package.json", customFile] },
  ]);
  await rm(path.join(repo, "next.config.mjs"));
  assert.deepEqual(await routeBindings(repo, syncRepository), [dynamicRoute]);
}));

test("computed configuration stays incomplete and cannot replace the last accepted index", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, page);
  const first = await indexRepository(repo, { skipGit: true });
  assert.equal(first.kind, "published");
  if (first.kind !== "published") return;
  await write(repo, "next.config.mjs", "export default { pageExtensions: process.env.PAGE_EXTENSIONS };");
  const rejected = await syncRepository(repo, { skipGit: true });
  assert.equal(rejected.kind, "failed");
  if (rejected.kind !== "failed") return;
  assert.match(rejected.failure.message, /framework_config_incomplete/);
  const store = new AtlasStore(path.join(repo, ".codeatlas", "atlas.db"));
  try {
    assert.equal(store.getActiveGenerationId(getRepositoryIdentity(repo).id), first.generationId);
  } finally { store.close(); }
}));

test("competing dynamic filenames are not guessed and invalidate each other on add/delete", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, page);
  assert.deepEqual(await routeBindings(repo), [dynamicRoute]);
  const alternate = "pages/blog/[id].tsx";
  await write(repo, alternate, page);
  assert.deepEqual(await routeBindings(repo, syncRepository), []);
  await rm(path.join(repo, alternate));
  assert.deepEqual(await routeBindings(repo, syncRepository), [dynamicRoute]);
  const alternateExtension = "pages/blog/[slug].jsx";
  await write(repo, alternateExtension, page);
  assert.deepEqual(await routeBindings(repo, syncRepository), []);
}));

test("directory-index and descendant routes cannot hide conflicts with a dynamic filename", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, page);
  assert.deepEqual(await routeBindings(repo), [dynamicRoute]);
  await write(repo, "pages/blog/[id]/index.tsx", page);
  assert.deepEqual(await routeBindings(repo, syncRepository), []);
  await rm(path.join(repo, "pages/blog/[id]/index.tsx"));
  await write(repo, "pages/blog/[slug]/comments.tsx", page);
  assert.deepEqual(await routeBindings(repo, syncRepository), [dynamicRoute]);
  await write(repo, "pages/blog/[id]/details.tsx", page);
  assert.deepEqual(await routeBindings(repo, syncRepository), []);
}));

test("a configured extension outside the indexed language inventory cannot prove a Pages route", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, page);
  await write(repo, "pages/blog/[id].mdx", "# Alternative");
  await write(repo, "next.config.mjs", "export default {pageExtensions: ['tsx','mdx']};");
  assert.deepEqual(await routeBindings(repo), []);
}));

test("a potentially overlapping App Router shape invalidates only the Pages claim", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, page);
  assert.deepEqual(await routeBindings(repo), [dynamicRoute]);
  const appFile = "app/(site)/blog/[id]/page.tsx";
  await write(repo, appFile, page);
  assert.deepEqual(await routeBindings(repo, syncRepository), [
    { route: "/blog/[id]", capability: "next.app_routes", refs: [appFile, "package.json"] },
  ]);
  await rm(path.join(repo, appFile));
  assert.deepEqual(await routeBindings(repo, syncRepository), [dynamicRoute]);
}));

test("same-named functions outside the default export statement cannot prove a page", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, dynamicFile, "const Entry = 5; { function Entry() { return <div />; } } export default Entry;");
  assert.deepEqual(await routeBindings(repo), []);
  await write(repo, dynamicFile, "function Entry() { return <div />; }\nexport default Entry;");
  assert.deepEqual(await routeBindings(repo, syncRepository), []);
  await write(repo, dynamicFile, page);
  assert.deepEqual(await routeBindings(repo, syncRepository), [dynamicRoute]);
}));

test("editing only an App page reuses valid Pages coverage and matches a full reindex", async () => fixture(async (repo) => {
  const appFile = "app/account/page.tsx";
  await write(repo, "package.json", manifest);
  await write(repo, appFile, "export default function Account() { return 'before'; }");
  await write(repo, dynamicFile, "export default function Entry() { return 'existing'; }");
  const expected = [
    { route: "/account", capability: "next.app_routes", refs: [appFile, "package.json"] },
    dynamicRoute,
  ];
  assert.deepEqual(await routeBindings(repo), expected);
  await write(repo, appFile, "export default function Account() { return 'after'; }");
  const run: typeof syncRepository = async (...args) => {
    const synced = await syncRepository(...args);
    assert.equal(synced.kind, "published", synced.kind === "failed" ? synced.failure.message : undefined);
    if (synced.kind === "published") {
      assert.deepEqual(synced.incrementalPlan?.framework.dirtyPaths, [appFile]);
      assert.deepEqual(synced.incrementalPlan?.framework.reusedPaths, [dynamicFile]);
    }
    return synced;
  };
  assert.deepEqual(await routeBindings(repo, run), expected);
  const { reindexRepository } = await import("../src/core/indexing/index-pipeline.service.js");
  assert.deepEqual(await routeBindings(repo, reindexRepository), expected);
}));

test("a real coverage gap during sync keeps the last accepted generation", async () => fixture(async (repo) => {
  await write(repo, "package.json", manifest);
  await write(repo, "app/account/page.tsx", "export default function Account() { return 'app'; }");
  await write(repo, dynamicFile, "export default function Entry() { return 'pages'; }");
  const first = await indexRepository(repo, { skipGit: true });
  assert.equal(first.kind, "published");
  if (first.kind !== "published") return;
  // This import is not a proved Pages entry. The general framework
  // requirements still apply and are not satisfied by retained route rows.
  await write(repo, "lib/unproven.ts", "import { useRouter } from 'next/router'; export const imported = useRouter;");
  const result = await syncRepository(repo, { skipGit: true });
  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.match(result.failure.message, /Candidate framework materialization is incomplete/);
  const store = new AtlasStore(path.join(repo, ".codeatlas", "atlas.db"));
  try {
    assert.equal(store.getActiveGenerationId(getRepositoryIdentity(repo).id), first.generationId);
  } finally { store.close(); }
}));
