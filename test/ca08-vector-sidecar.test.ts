import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AtlasStore } from "../src/storage/atlas/atlas.store.js";
import { createCandidateGeneration } from "../src/core/indexing/index-manifest.js";
import { getRepositoryIdentity } from "../src/core/repository/repository-identity.js";

const versions = { schemaVersion: "3", factsVersion: "facts-1", resolutionVersion: "resolution-1", derivedVersion: "derived-1" };
const env = "CODEATLAS_VECTOR_SIDECAR";
function fixture(run: (db: string, root: string, repo: string, gen: string) => void, enabled = true, ids = ["a", "e", "z"]) {
  const original = process.env[env];
  const root = fs.mkdtempSync(path.join(tmpdir(), "atlas-vector-sidecar-"));
  const db = path.join(root, "atlas.db");
  if (enabled) process.env[env] = "1"; else delete process.env[env];
  try {
    const store = new AtlasStore(db);
    const repo = store.ensureRepository(getRepositoryIdentity(path.join(root, "repo"))).id;
    store.ensureSemanticVectorDimensions(2);
    const gen = createCandidateGeneration(repo, undefined, versions, []);
    store.beginCandidateGeneration(gen);
    store.writeCandidateManifest(gen.manifest);
    store.writeCandidateSemanticVectors(gen.id, ids.map((id, i) => ({ id, vector: i === 2 ? [0, 1] : [1, 0], payload: { repoId: repo, file: `${id}.ts`, fileHash: id, content: id } })));
    store.publishCandidateGeneration(gen.id, { semanticEnabled: true });
    store.close();
    run(db, root, repo, gen.id);
  } finally {
    if (original === undefined) delete process.env[env]; else process.env[env] = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
function search(db: string, repo: string, enabled: boolean) {
  const original = process.env[env];
  if (enabled) process.env[env] = "1"; else delete process.env[env];
  const store = new AtlasStore(db, { readOnly: true });
  try { return store.searchSemanticVectors(repo, [1, 0], 2); }
  finally { store.close(); if (original === undefined) delete process.env[env]; else process.env[env] = original; }
}
function descriptor(db: string) {
  const sql = new DatabaseSync(db, { readOnly: true });
  try { return sql.prepare("SELECT * FROM semantic_vector_sidecars").get(); } finally { sql.close(); }
}
test("opt-in publishes derived file and exact read-only result; old writer invalidates", (t) => fixture((db, root, repo, gen) => {
  const d = descriptor(db)!;
  assert.ok(d);
  const files = fs.readdirSync(root);
  assert.ok(files.some(f => f.endsWith(".vectors")));
  const expected = search(db, repo, false);
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  assert.deepEqual(search(db, repo, true), expected);
  const statements = prepare.mock.calls.map(call => String(call.arguments[0]));
  assert.ok(statements.some(sql => sql.includes("SELECT payload_json FROM generation_semantic_vectors")), "sidecar hit hydrates winners");
  assert.ok(!statements.some(sql => sql.includes("SELECT point_id, vector, payload_json")), "no authoritative full-vector scan on hit");
  prepare.mock.restore();
  assert.deepEqual(fs.readdirSync(root), files);
  const sql = new DatabaseSync(db);
  sql.prepare("UPDATE generation_semantic_vectors SET vector = ? WHERE repository_id=? AND generation_id=? AND point_id=?").run(Buffer.from(new Float32Array([1,1]).buffer), repo, gen, "z");
  sql.close();
  assert.equal(descriptor(db), undefined);
  assert.deepEqual(search(db, repo, true), search(db, repo, false));
}));
test("default disabled creates neither descriptor schema nor file", () => fixture((db, root) => {
  assert.throws(() => descriptor(db), /no such table/);
  assert.ok(!fs.readdirSync(root).some(f => f.endsWith(".vectors")));
}, false));
test("corrupted derived bytes fall back exactly", () => fixture((db, root, repo) => {
  const file = fs.readdirSync(root).find(f => f.endsWith(".vectors"))!;
  fs.writeFileSync(path.join(root, file), Buffer.from([0]));
  assert.deepEqual(search(db, repo, true), search(db, repo, false));
}));

test("old writer replace and delete invalidate descriptors", () => fixture((db, _root, repo, gen) => {
  const sql = new DatabaseSync(db);
  sql.prepare("INSERT OR REPLACE INTO generation_semantic_vectors SELECT * FROM generation_semantic_vectors WHERE repository_id=? AND generation_id=? AND point_id=?").run(repo, gen, "z");
  assert.equal(descriptor(db), undefined);
  sql.close();
  const store = new AtlasStore(db);
  store.refreshSemanticSidecar(repo, gen);
  assert.ok(descriptor(db));
  store.deleteSemanticIndex(repo);
  store.close();
  assert.equal(descriptor(db), undefined);
  assert.deepEqual(search(db, repo, true), []);
}));
test("no-op refresh retains valid artifact and malformed trigger fails closed", () => fixture((db, root, repo, gen) => {
  const store = new AtlasStore(db);
  const before = descriptor(db);
  store.refreshSemanticSidecar(repo, gen);
  assert.deepEqual(descriptor(db), before);
  store.close();
  const sql = new DatabaseSync(db);
  sql.exec("DROP TRIGGER semantic_vector_sidecar_update");
  sql.prepare("UPDATE generation_semantic_vectors SET vector=? WHERE repository_id=? AND generation_id=? AND point_id=?").run(Buffer.from(new Float32Array([-1,0]).buffer), repo, gen, "a");
  sql.close();
  assert.deepEqual(search(db, repo, true), search(db, repo, false));
  assert.ok(fs.readdirSync(root).some(f => f.endsWith(".vectors")));
  const repaired = new AtlasStore(db);
  repaired.refreshSemanticSidecar(repo, gen);
  repaired.close();
  assert.ok(descriptor(db));
  assert.notEqual(descriptor(db)?.token, before?.token);
  assert.deepEqual(search(db, repo, true), search(db, repo, false));
}));
test("nonwinner malformed payload after old SQL mutation is not masked", () => fixture((db, _root, repo, gen) => {
  const sql = new DatabaseSync(db);
  sql.prepare("UPDATE generation_semantic_vectors SET payload_json=? WHERE repository_id=? AND generation_id=? AND point_id=?").run("invalid JSON", repo, gen, "z");
  sql.close();
  const store = new AtlasStore(db);
  store.refreshSemanticSidecar(repo, gen);
  store.close();
  assert.equal(descriptor(db), undefined);
  assert.throws(() => search(db, repo, true), SyntaxError);
}));

test("failed sidecar write never changes published index", (t) => {
  const original = fs.openSync;
  const open = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]).endsWith(".vectors")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return original(...args);
  });
  fixture((db, root, repo) => {
    open.mock.restore();
    assert.throws(() => descriptor(db), /no such table/);
    assert.ok(!fs.readdirSync(root).some(f => f.endsWith(".vectors")));
    assert.equal(search(db, repo, true).length, 2);
  });
});

test("locale-equivalent ties deliberately fall back to the original SQL order", (t) => fixture((db, _root, repo) => {
  const expected = search(db, repo, false);
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  assert.deepEqual(search(db, repo, true), expected);
  assert.ok(prepare.mock.calls.some(call => String(call.arguments[0]).includes("SELECT point_id, vector, payload_json")));
  prepare.mock.restore();
}, true, ["é", "e\u0301", "z"]));

test("rebuild leaves uncertain corrupt artifact untouched", () => fixture((db, root, repo, gen) => {
  const original = fs.readdirSync(root).find(f => f.endsWith(".vectors"))!;
  fs.writeFileSync(path.join(root, original), "uncertain bytes");
  const store = new AtlasStore(db);
  store.refreshSemanticSidecar(repo, gen);
  store.close();
  assert.equal(fs.readFileSync(path.join(root, original), "utf8"), "uncertain bytes");
  assert.equal(fs.readdirSync(root).filter(f => f.endsWith(".vectors")).length, 2);
  assert.deepEqual(search(db, repo, true), search(db, repo, false));
}));
