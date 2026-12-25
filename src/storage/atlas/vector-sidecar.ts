import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { endianness } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { VectorSearchResult } from "../../core/semantic/vector-store.js";

// Derived, optional storage. A descriptor is valid only while the original SQL
// mutation triggers remain installed and the active semantic cohort still matches.
const table = "semantic_vector_sidecars";
const ddl = {
  [table]: `CREATE TABLE ${table} (repository_id TEXT NOT NULL, generation_id TEXT NOT NULL, token TEXT NOT NULL, fingerprint TEXT NOT NULL, byte_size INTEGER NOT NULL, digest TEXT NOT NULL, source_digest TEXT NOT NULL, PRIMARY KEY(repository_id,generation_id))`,
  semantic_vector_sidecar_insert: `CREATE TRIGGER semantic_vector_sidecar_insert AFTER INSERT ON generation_semantic_vectors BEGIN DELETE FROM ${table} WHERE repository_id=NEW.repository_id AND generation_id=NEW.generation_id; END`,
  semantic_vector_sidecar_update: `CREATE TRIGGER semantic_vector_sidecar_update AFTER UPDATE ON generation_semantic_vectors BEGIN DELETE FROM ${table} WHERE (repository_id=OLD.repository_id AND generation_id=OLD.generation_id) OR (repository_id=NEW.repository_id AND generation_id=NEW.generation_id); END`,
  semantic_vector_sidecar_delete: `CREATE TRIGGER semantic_vector_sidecar_delete AFTER DELETE ON generation_semantic_vectors BEGIN DELETE FROM ${table} WHERE repository_id=OLD.repository_id AND generation_id=OLD.generation_id; END`,
};
const maxBytes = 512 * 1024 * 1024;
const tokenPattern = /^[0-9a-f-]{36}$/;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const vectorSidecarEnabled = () => process.env.CODEATLAS_VECTOR_SIDECAR === "1" && endianness() === "LE";
const filename = (databasePath: string, token: string) => `${databasePath}.${token}.vectors`;

function validSchema(db: DatabaseSync, create: boolean): boolean {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE name IN (?, ?, ?, ?)").all(...Object.keys(ddl)) as { name: keyof typeof ddl; sql: string }[];
  if (!rows.length && create) {
    for (const sql of Object.values(ddl)) db.exec(sql);
    return true;
  }
  // Repair only missing known triggers, invalidating every descriptor first.
  // An unknown table/trigger definition is not ours to replace.
  if (!rows.every(row => row.sql === ddl[row.name]) || !rows.some(row => row.name === table)) return false;
  if (rows.length === Object.keys(ddl).length) return true;
  if (!create) return false;
  db.exec(`DELETE FROM ${table}`);
  for (const [name, sql] of Object.entries(ddl)) if (!rows.some(row => row.name === name)) db.exec(sql);
  return true;
}

function identity(db: DatabaseSync, repo: string, generation: string) {
  const active = db.prepare(`SELECT s.active_provenance_metadata, g.versions_json FROM repository_index_state s JOIN index_generations g ON g.id=s.active_generation_id AND g.repository_id=s.repository_id WHERE s.repository_id=? AND g.id=? AND g.status='committed'`).get(repo, generation) as { active_provenance_metadata: string; versions_json: string } | undefined;
  if (!active || JSON.parse(active.active_provenance_metadata).semanticEnabled !== true) return undefined;
  const dimensions = (db.prepare("SELECT dimensions FROM semantic_vector_config WHERE id=1").get() as { dimensions: number } | undefined)?.dimensions;
  if (!dimensions || !Number.isSafeInteger(dimensions) || dimensions > maxBytes / 4) return undefined;
  const version = db.prepare("SELECT version FROM index_versions WHERE repository_id=? AND axis='semantic'").get(repo);
  const cohort = db.prepare("SELECT file_path,file_hash,version,state,generation,provider_identity,item_count FROM file_capability_state WHERE repository_id=? AND capability='semantic' ORDER BY file_path").all(repo);
  return { dimensions, fingerprint: digest(JSON.stringify([repo, generation, active, dimensions, version ?? null, cohort])) };
}

type SourceRow = { point_id: string; vector: Uint8Array; payload_json: string; file_path: string; file_hash: string };
type Descriptor = { token: string; fingerprint: string; byte_size: number; digest: string; source_digest: string };
function descriptor(db: DatabaseSync, repo: string, generation: string): Descriptor | undefined {
  return db.prepare(`SELECT token,fingerprint,byte_size,digest,source_digest FROM ${table} WHERE repository_id=? AND generation_id=?`).get(repo, generation) as Descriptor | undefined;
}

function readArtifact(databasePath: string, d: Descriptor): Buffer | undefined {
  if (!tokenPattern.test(d.token) || !Number.isSafeInteger(d.byte_size) || d.byte_size < 4 || d.byte_size > maxBytes) return undefined;
  const file = filename(databasePath, d.token);
  if (!fs.lstatSync(file).isFile()) return undefined;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== d.byte_size) return undefined;
    bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) { const n = fs.readSync(fd, bytes, read, bytes.length - read, read); if (!n) return undefined; read += n; }
    if (fs.fstatSync(fd).size !== stat.size) return undefined;
  } finally { fs.closeSync(fd); }
  if (digest(bytes) !== d.digest) return undefined;
  return bytes;
}

export function buildVectorSidecar(db: DatabaseSync, databasePath: string, repo: string, generation: string): void {
  if (!vectorSidecarEnabled()) return;
  let artifact: string | undefined;
  let opened = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    opened = true;
    if (!validSchema(db, true)) return;
    const key = identity(db, repo, generation);
    if (!key) return;
    const previous = descriptor(db, repo, generation);
    if (previous?.fingerprint === key.fingerprint) {
      try { if (readArtifact(databasePath, previous)) return; }
      catch { /* rebuild missing or unreadable cache */ }
    }
    const superseded = db.prepare(`SELECT token,fingerprint,byte_size,digest,source_digest FROM ${table} WHERE repository_id=?`).all(repo) as Descriptor[];
    // Bound source materialization before allocating a packed buffer. The cap
    // includes variable-width IDs, provenance paths and payload text.
    const footprint = db.prepare(`SELECT count(*) AS n, coalesce(sum(length(vector) + length(CAST(point_id AS BLOB)) + length(CAST(payload_json AS BLOB)) + length(CAST(file_path AS BLOB)) + length(CAST(file_hash AS BLOB))),0) AS bytes FROM generation_semantic_vectors WHERE repository_id=? AND generation_id=?`).get(repo, generation) as { n: number; bytes: number };
    if (!Number.isSafeInteger(footprint.n) || !Number.isSafeInteger(footprint.bytes) || footprint.bytes > maxBytes / 2 || footprint.n * key.dimensions * 4 > maxBytes / 2) return;
    const rows = db.prepare("SELECT point_id,vector,payload_json,file_path,file_hash FROM generation_semantic_vectors WHERE repository_id=? AND generation_id=?").all(repo, generation) as SourceRow[];
    const ids = Buffer.from(JSON.stringify(rows.map(row => row.point_id)));
    const offset = Math.ceil((4 + ids.length) / 4) * 4;
    const size = offset + rows.length * key.dimensions * 4;
    if (!Number.isSafeInteger(size) || size > maxBytes) return;
    const bytes = Buffer.alloc(size);
    bytes.writeUInt32LE(ids.length);
    ids.copy(bytes, 4);
    const source = createHash("sha256");
    for (const [i, row] of rows.entries()) {
      if (row.vector.byteLength !== key.dimensions * 4) return;
      const payload = JSON.parse(row.payload_json);
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return;
      const vec = Buffer.from(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength);
      for (let j = 0; j < vec.length; j += 4) if (!Number.isFinite(vec.readFloatLE(j))) return;
      vec.copy(bytes, offset + i * vec.length);
      const metadata = JSON.stringify([row.point_id, row.file_path, row.file_hash, row.payload_json]);
      source.update(`${Buffer.byteLength(metadata)}:`).update(metadata).update(vec);
    }
    const token = randomUUID();
    const file = filename(databasePath, token);
    // The unique path remains unpublished until the descriptor transaction commits.
    const fd = fs.openSync(file, "wx", 0o600);
    artifact = file;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    db.prepare(`INSERT OR REPLACE INTO ${table} (repository_id,generation_id,token,fingerprint,byte_size,digest,source_digest) VALUES(?,?,?,?,?,?,?)`).run(repo, generation, token, key.fingerprint, size, digest(bytes), source.digest("hex"));
    // Superseded generations are never selected by readers. Keep only active descriptors for this repo.
    db.prepare(`DELETE FROM ${table} WHERE repository_id=? AND generation_id<>?`).run(repo, generation);
    db.exec("COMMIT");
    opened = false;
    artifact = undefined;
    for (const previous of superseded) {
      if (tokenPattern.test(previous.token) && previous.token !== token) {
        try {
          if (readArtifact(databasePath, previous)) fs.rmSync(filename(databasePath, previous.token), { force: true });
        } catch { /* keep uncertain files, and readers may retain an older snapshot */ }
      }
    }
  } catch {
    // Cache IO/DDL failure must not fail a published index.
  } finally {
    if (opened) { try { db.exec("ROLLBACK"); } catch { /* cache transaction never affects publication */ } }
    if (artifact) { try { fs.rmSync(artifact, { force: true }); } catch { /* orphan is never referenced */ } }
  }
}

export function searchVectorSidecar(db: DatabaseSync, databasePath: string, repo: string, vector: number[], queryNorm: number, limit: number): VectorSearchResult[] | undefined {
  if (!vectorSidecarEnabled() || !Number.isFinite(queryNorm) || !Number.isSafeInteger(limit)) return undefined;
  let opened = false;
  try {
    db.exec("SAVEPOINT vector_sidecar_read");
    opened = true;
    if (!validSchema(db, false)) return undefined;
    const state = db.prepare("SELECT active_generation_id FROM repository_index_state WHERE repository_id=?").get(repo) as { active_generation_id: string | null } | undefined;
    const generation = state?.active_generation_id;
    if (!generation) return undefined;
    const key = identity(db, repo, generation);
    if (!key || key.dimensions !== vector.length) return undefined;
    const d = descriptor(db, repo, generation);
    if (!d || d.fingerprint !== key.fingerprint || !tokenPattern.test(d.token) || !Number.isSafeInteger(d.byte_size) || d.byte_size < 4 || d.byte_size > maxBytes) return undefined;
    const bytes = readArtifact(databasePath, d);
    if (!bytes) return undefined;
    const idLength = bytes.readUInt32LE();
    const offset = Math.ceil((4 + idLength) / 4) * 4;
    if (offset > bytes.length) return undefined;
    const ids: unknown = JSON.parse(bytes.toString("utf8", 4, 4 + idLength));
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length || offset + ids.length * key.dimensions * 4 !== bytes.length) return undefined;
    const packed = new Float32Array(bytes.buffer, bytes.byteOffset + offset, ids.length * key.dimensions);
    const scores: { pointId: string; score: number }[] = [];
    for (const [i, pointId] of (ids as string[]).entries()) {
      let dot = 0, norm = 0;
      for (let j = 0; j < vector.length; j++) {
        const value = packed[i * vector.length + j]!;
        if (!Number.isFinite(value)) return undefined;
        dot += (vector[j] ?? 0) * value;
        norm += value * value;
      }
      if (norm) scores.push({ pointId, score: dot / (queryNorm * Math.sqrt(norm)) });
    }
    scores.sort((a,b) => b.score-a.score || a.pointId.localeCompare(b.pointId));
    // Distinct locale-equivalent IDs can compare equal. SQL does not promise
    // the original scan order in this case; preserve its existing behavior.
    if (scores.some((score, i) => i > 0 && score.score === scores[i-1]!.score && score.pointId.localeCompare(scores[i-1]!.pointId) === 0)) return undefined;
    const hydrate = db.prepare("SELECT payload_json FROM generation_semantic_vectors WHERE repository_id=? AND generation_id=? AND point_id=?");
    return scores.slice(0,limit).map(({ pointId, score }) => {
      const row = hydrate.get(repo, generation, pointId) as { payload_json: string } | undefined;
      if (!row) throw new Error("Stale sidecar result");
      return { score, payload: JSON.parse(row.payload_json) as Record<string, unknown> };
    });
  } catch { return undefined; }
  finally { if (opened) db.exec("RELEASE vector_sidecar_read"); }
}
