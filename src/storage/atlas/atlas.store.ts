import { validateNextAppRootMarker } from "../../core/config/codeatlas-config.js";
import { decodeTerminalDependencies, type TerminalDependency } from "../../core/indexing/terminal-dependencies.js";
import { isScheduledMetadata, isPublishableScheduledDiagnostic, isScheduledCoverage } from "../../core/framework/framework-scheduled.js";
import { decodeMessageIdentity, isMessageMetadata, isPublishableMessageDiagnostic, isMessageCoverage } from "../../core/framework/framework-message.js";
import fs from "node:fs";
import { buildVectorSidecar, searchVectorSidecar } from "./vector-sidecar.js";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { initializeAtlasSchema, migrateAtlasSchema, validateAtlasSchemaForReadOnly, ATLAS_SCHEMA_VERSION } from "./atlas.schema.js";
import { decodeFacts, encodeFacts } from "../../core/facts/facts-codec.js";
import { factBlobKey } from "../../core/facts/facts-identity.js";
import type { FactBlobKey, FileFactBinding, IndexVersionDomains, ParsedFactsBlob, ParserIdentity } from "../../core/facts/facts.types.js";
import type { IndexGeneration, IndexManifest } from "../../core/indexing/index-manifest.js";
import type {
  AtlasCapability,
  AtlasFileCapabilityState,
  AtlasIndexAxis,
  AtlasRepository,
  AtlasFactBlobRow,
  CapabilityState,
  FileCapabilityStateInput,
  GraphFileState,
  GraphFileUpdate,
  IndexMetadata,
  LexicalFileUpdate,
  LexicalSearchRow,
  FrameworkQueryInputs,
  AtlasMessageGraphQueryInputs,
} from "./atlas.types.js";
import {
  decodeFrameworkAcceptedOutput,
  frameworkEntityKey,
  frameworkSubjectKey,
} from "../../core/framework/framework-identity.js";
import type {
  DetectionResult,
  FrameworkClassification,
  FrameworkConfigFact,
  FrameworkCoverage,
  FrameworkDependency,
  FrameworkDiagnostic,
  FrameworkEntity,
  FrameworkEntityRef,
  FrameworkId,
  FrameworkMaterialization,
  FrameworkProvenance,
  FrameworkRelationship,
  FrameworkSnapshot,
  FrameworkSubjectRef,
} from "../../core/framework/framework.types.js";
import type {
  GraphResolutionFile,
  ResolutionCoverage,
  ResolutionDiagnostic,
} from "../../core/graph/resolution.types.js";
import type { CodeGraph, GraphEdge, GraphEdgeType, GraphNode, GraphNodeType } from "../../core/graph/types.js";
import { createGraphNodeId } from "../../core/graph/node-id.js";
import type { RepositoryIdentity } from "../../core/repository/repository-identity.js";
import type { IndexedFileState } from "../../core/repository/indexed-file-state.js";
import type { VectorPoint, VectorSearchResult } from "../../core/semantic/vector-store.js";
import type { ReliabilityContribution } from "../../core/reliability/reliability.types.js";
import { withProvenance } from "../../core/graph/resolver/provenance.js";
import { isSymbolIdentityKey } from "../../core/graph/resolver/identities.js";

export const DEFAULT_ATLAS_DB_PATH = ".codeatlas/atlas.db";

const GENERATED_LEXICAL_RELEVANCE = {
  exactName: 4,
  nameCoverage: 2,
  fileCoverage: 1,
  contentCoverage: 0.5,
} as const;

type ExactLexicalTargetRow = {
  file: string;
  symbol_name: string | null;
  qualified_name: string | null;
  assigned_name: string | null;
  symbol_type: string | null;
  start_line: number | null;
  end_line: number | null;
};

function matchesBareIdentifier(row: ExactLexicalTargetRow, identifier: string): boolean {
  const normalize = (value: string | null): string => value?.replace(/\$/g, "").toLowerCase() ?? "";
  return normalize(row.assigned_name) === identifier || [normalize(row.symbol_name), normalize(row.qualified_name)]
    .some((value) => value === identifier || value.startsWith(`${identifier} `));
}

function countLogicalExactTargets(rows: ExactLexicalTargetRow[]): number {
  const groups = new Map<string, ExactLexicalTargetRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.file,
      row.symbol_type,
      row.symbol_name?.replace(/\$/g, "").toLowerCase() ?? null,
      row.qualified_name?.replace(/\$/g, "").toLowerCase() ?? null,
    ]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  let count = 0;
  for (const group of groups.values()) {
    const ranges = group
      .filter((row): row is ExactLexicalTargetRow & { start_line: number; end_line: number } =>
        row.start_line !== null && row.end_line !== null && row.end_line >= row.start_line)
      .sort((left, right) => left.start_line - right.start_line || left.end_line - right.end_line);
    if (ranges.length !== group.length) {
      count += 1;
      continue;
    }

    let groupTargets = 0;
    let currentEnd = Number.NEGATIVE_INFINITY;
    for (const range of ranges) {
      if (range.start_line > currentEnd) {
        groupTargets += 1;
        currentEnd = range.end_line;
      } else {
        currentEnd = Math.max(currentEnd, range.end_line);
      }
    }
    count += groupTargets;
  }
  return count;
}

const MAX_FRAMEWORK_ITEMS = 100_000;
const MAX_FRAMEWORK_REFS = 32;
const MAX_FRAMEWORK_STRING_LENGTH = 4_096;
const MAX_FRAMEWORK_RECORD_JSON_LENGTH = 256 * 1024;
const MAX_FRAMEWORK_STATE_JSON_LENGTH = 2 * 1024 * 1024;
// Framework output rows are stored independently, not in a single state JSON cell.
// Bound the aggregate persisted payload as bytes without serializing a whole generation.
const MAX_FRAMEWORK_PAYLOAD_BYTES = 64 * 1024 * 1024;
// A UTF-16 code unit is at most three UTF-8 bytes. Retain exact length checks when decoding.
const MAX_FRAMEWORK_RECORD_JSON_BYTES = MAX_FRAMEWORK_RECORD_JSON_LENGTH * 3;
const MAX_FRAMEWORK_STATE_JSON_BYTES = MAX_FRAMEWORK_STATE_JSON_LENGTH * 3;
// Dependencies grow with the number of source files and JSX lookup sites.
// Keep the existing TEXT representation and independently cap that single cell
// at half the total generation budget; config and detections retain their limits.
const MAX_FRAMEWORK_DEPENDENCY_STATE_BYTES = MAX_FRAMEWORK_PAYLOAD_BYTES / 2;
const FRAMEWORK_IDS: readonly FrameworkId[] = ["react", "next", "nestjs", "spring", "flutter"];
const FRAMEWORK_RELATION_KINDS: readonly FrameworkRelationship["relationKind"][] = [
  "component_usage",
  "route_binding",
  "layout_binding",
  "controller_route",
  "graphql_resolver",
  "scheduled_handler",
  "message_handler",
  "module_provider",
  "dependency_injection",
  "bean_relationship",
  "widget_composition",
  "navigation_binding",
];

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: JsonRecord, keys: readonly string[]): boolean {
  const expected = new Set(keys);
  return Object.keys(value).every((key) => expected.has(key))
    && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isBoundedString(value: unknown, maxLength = MAX_FRAMEWORK_STRING_LENGTH): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isSafeRelativePath(value: unknown, allowEmpty = false): value is string {
  if (typeof value !== "string" || value.length > MAX_FRAMEWORK_STRING_LENGTH) return false;
  if (!allowEmpty && value.length === 0) return false;
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.includes("\\")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function stableClone(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Framework JSON contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map(stableClone);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableClone(value[key])]));
  }
  throw new TypeError("Framework JSON contains an unsupported value");
}

function stableJson(value: unknown, maxLength = MAX_FRAMEWORK_RECORD_JSON_LENGTH): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(stableClone(value));
  } catch (error) {
    throw new TypeError(`Invalid framework JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!serialized) throw new RangeError("Framework JSON payload is oversize");
  if (serialized.length > maxLength) throw new RangeError(`Framework JSON payload is oversize (${serialized.length} UTF-16 code units; limit ${maxLength})`);
  return serialized;
}

function parseJson(value: string, maxLength = MAX_FRAMEWORK_RECORD_JSON_LENGTH): unknown {
  if (value.length > maxLength) throw new RangeError("Framework JSON payload is oversize");
  return JSON.parse(value) as unknown;
}

function assertDependencyStateBytes(bytes: number): void {
  if (bytes > MAX_FRAMEWORK_DEPENDENCY_STATE_BYTES) {
    throw new RangeError(`Framework dependency state JSON payload is oversize (${bytes} UTF-8 bytes; limit ${MAX_FRAMEWORK_DEPENDENCY_STATE_BYTES})`);
  }
}

function serializeDependencyState(dependencies: readonly FrameworkDependency[]): string {
  const json = stableJson(dependencies, MAX_FRAMEWORK_DEPENDENCY_STATE_BYTES);
  assertDependencyStateBytes(Buffer.byteLength(json));
  return json;
}

function sortedUniqueStrings(value: unknown, label: string, allowEmpty = false, context?: string): string[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must contain at most ${MAX_FRAMEWORK_REFS} items`);
  if (value.length > MAX_FRAMEWORK_REFS) {
    if (!context) throw new TypeError(`${label} must contain at most ${MAX_FRAMEWORK_REFS} items`);
    const sample = value.slice(0, 128).filter((item): item is string => typeof item === "string");
    const uniqueKeys = sample.length === value.length ? String(new Set(sample).size) : "unavailable";
    const keyFamilies = [...new Set(sample.map((item) => item.split(":", 1)[0]?.slice(0, 40) ?? ""))].sort().slice(0, 8);
    const lookupKeys = sample.slice(0, 8).map((item) => item.slice(0, 160));
    throw new TypeError(`${label} must contain at most ${MAX_FRAMEWORK_REFS} items (${context}; totalKeys=${value.length}; uniqueKeys=${uniqueKeys}; keyFamilies=${JSON.stringify(keyFamilies)}; lookupKeys=${JSON.stringify(lookupKeys)})`);
  }
  const values = value.map((item) => {
    if (typeof item !== "string" || item.length > MAX_FRAMEWORK_STRING_LENGTH || (!allowEmpty && item.length === 0)) {
      throw new TypeError(`${label} contains an invalid string`);
    }
    return item;
  });
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of values) {
    if (seen.has(item)) duplicates.add(item);
    else seen.add(item);
  }
  if (duplicates.size > 0) {
    const preview = (items: readonly string[]) => JSON.stringify(items.slice(0, 8).map((item) => item.slice(0, 160)));
    throw new TypeError(`${label} contains duplicates${context ? ` (${context}; lookupKeys=${preview(values)}; duplicateValues=${preview([...duplicates])}; totalKeys=${values.length})` : ""}`);
  }
  return values.sort((left, right) => left.localeCompare(right));
}

function normalizeEvidenceRef(value: unknown, framework: FrameworkId): FrameworkProvenance["refs"][number] {
  const decoded = decodeFrameworkAcceptedOutput({
    outputKind: "classification",
    subject: { kind: "language", nodeId: "framework-diagnostic-subject" },
    classificationKind: "execution_boundary",
    classificationValue: "client",
    provenance: {
      origin: "framework_inferred",
      framework,
      adapterId: "storage-validation",
      adapterVersion: "1",
      strategy: "storage-validation",
      confidence: "exact",
      evidenceIds: ["storage-validation"],
      refs: [value],
    },
  });
  if (!decoded) throw new TypeError("Invalid framework evidence reference");
  return decoded.provenance.refs[0]!;
}

function normalizeEvidenceLists(framework: FrameworkId, evidenceIds: unknown, refs: unknown): { evidenceIds: string[]; refs: FrameworkProvenance["refs"] } {
  const normalizedEvidenceIds = sortedUniqueStrings(evidenceIds, "evidenceIds");
  if (!Array.isArray(refs) || refs.length > MAX_FRAMEWORK_REFS) throw new TypeError("refs must contain at most 32 items");
  const normalizedRefs = refs.map((ref) => normalizeEvidenceRef(ref, framework));
  const refKeys = normalizedRefs.map((ref) => stableJson(ref));
  if (new Set(refKeys).size !== refKeys.length) throw new TypeError("refs contains duplicates");
  normalizedRefs.sort((left, right) => stableJson(left).localeCompare(stableJson(right)));
  return { evidenceIds: normalizedEvidenceIds, refs: normalizedRefs };
}

function normalizeProvenance(value: unknown): FrameworkProvenance {
  if (!isRecord(value)) throw new TypeError("Invalid framework provenance");
  const decoded = decodeFrameworkAcceptedOutput({
    outputKind: "classification",
    subject: { kind: "language", nodeId: "framework-provenance-subject" },
    classificationKind: "execution_boundary",
    classificationValue: "client",
    provenance: value,
  });
  if (!decoded) throw new TypeError("Invalid framework provenance");
  const lists = normalizeEvidenceLists(decoded.provenance.framework, decoded.provenance.evidenceIds, decoded.provenance.refs);
  return {
    origin: "framework_inferred",
    framework: decoded.provenance.framework,
    ...(decoded.provenance.capability ? { capability: decoded.provenance.capability } : {}),
    adapterId: decoded.provenance.adapterId,
    adapterVersion: decoded.provenance.adapterVersion,
    strategy: decoded.provenance.strategy,
    confidence: decoded.provenance.confidence,
    evidenceIds: lists.evidenceIds,
    refs: lists.refs,
  };
}

function normalizeEntity(value: unknown): FrameworkEntity {
  const refValue = isRecord(value) && isRecord(value.ref) ? value.ref : undefined;
  const extra = refValue?.kind === "scheduled_job" ? ["scheduledMetadata"] : refValue?.kind === "message_consumer" ? ["messageMetadata"] : [];
  if (!isRecord(value) || !hasExactKeys(value, ["ref", "displayName", "provenance", ...extra]) || !isBoundedString(value.displayName)) {
    throw new TypeError("Invalid framework entity");
  }
  const ref = value.ref as FrameworkEntityRef;
  const key = frameworkEntityKey(ref);
  void key;
  const provenance = normalizeProvenance(value.provenance);
  if (provenance.framework !== ref.framework) throw new TypeError("Framework entity provenance does not match its framework");
  if (ref.kind === "scheduled_job" && !isScheduledMetadata(value.scheduledMetadata)) throw new TypeError("Invalid scheduled declaration metadata");
  if (ref.kind === "message_consumer") {
    const identity = decodeMessageIdentity(ref.framework, ref.logicalKey);
    const metadata = value.messageMetadata;
    if (!identity || !isMessageMetadata(metadata) || provenance.capability !== messageCapability(ref.framework, identity)) throw new TypeError("Invalid message consumer identity, metadata, or capability");
    const [,, protocol,, , destination, options] = identity;
    const dynamic = (text: string | null) => text !== null && /\$\{|#\{/.test(text);
    if ((protocol !== "unspecified" && (dynamic(destination) || dynamic(options.id) || dynamic(options.groupId)
      || dynamic(metadata.concurrency) || dynamic(metadata.containerFactory)))
      || (protocol === "unspecified" && (options.id !== null || options.groupId !== null || metadata.groupSource !== null
        || metadata.concurrency !== null || metadata.containerFactory !== null))) {
      throw new TypeError("Message consumer identity and metadata are invalid or dynamic");
    }
    const validGroupSource = protocol === "kafka"
      ? metadata.groupSource === "explicit" ? options.groupId !== null
        : metadata.groupSource === "id" ? options.groupId !== null && options.id === options.groupId
          : metadata.groupSource === "default" && options.groupId === null
      : metadata.groupSource === null && options.groupId === null;
    if (!validGroupSource) throw new TypeError("Message consumer group metadata does not match its identity");
  }
  const result: FrameworkEntity = {
    ref: { framework: ref.framework, kind: ref.kind, logicalKey: ref.logicalKey }, displayName: value.displayName, provenance,
    ...(isScheduledMetadata(value.scheduledMetadata) ? { scheduledMetadata: { ...value.scheduledMetadata } } : {}),
    ...(isMessageMetadata(value.messageMetadata) ? { messageMetadata: { ...value.messageMetadata } } : {}),
  };
  stableJson(result);
  return result;
}

function messageCapability(framework: FrameworkId, identity: ReturnType<typeof decodeMessageIdentity>): string | undefined {
  if (!identity) return undefined;
  if (framework === "nestjs") return identity[3] === "request_response" ? "nestjs.message_pattern" : "nestjs.event_pattern";
  if (framework === "spring") return identity[2] === "kafka" ? "spring.kafka_listener" : identity[2] === "rabbit" ? "spring.rabbit_listener" : undefined;
  return undefined;
}

type FrameworkLanguageNode = { type: string; name: string; qualifiedName: string | null; file: string };

function messageConsumerFiles(entities: readonly FrameworkEntity[]): string[] {
  return [...new Set(entities.flatMap((entity) => {
    if (entity.ref.kind !== "message_consumer") return [];
    const identity = decodeMessageIdentity(entity.ref.framework, entity.ref.logicalKey);
    return identity ? [identity[1][0]] : [];
  }))].sort();
}

function messageCallableKey(facts: ParsedFactsBlob, file: string, methodId: string): readonly [string, string, string] | undefined {
  const method = facts.symbols.find((symbol) => symbol.localId === methodId && symbol.kind === "method");
  if (!method) return undefined;
  const scopes = new Map(facts.containmentScopes.map((scope) => [scope.localId, scope]));
  const types: string[] = [];
  let scopeId = method.scopeId;
  while (scopeId) {
    const type = facts.symbols.find((symbol) => symbol.scopeId === scopeId && (symbol.kind === "class" || symbol.kind === "interface"));
    if (type) types.unshift(type.name);
    scopeId = scopes.get(scopeId)?.parentId;
  }
  return types.length ? [file, types.join("."), method.name] : undefined;
}

function normalizeSubject(value: unknown): FrameworkSubjectRef {
  if (!isRecord(value) || typeof value.kind !== "string") throw new TypeError("Invalid framework subject");
  if (value.kind === "language" && hasExactKeys(value, ["kind", "nodeId"]) && isBoundedString(value.nodeId)) {
    const result: FrameworkSubjectRef = { kind: "language", nodeId: value.nodeId };
    frameworkSubjectKey(result);
    return result;
  }
  if (value.kind === "framework" && hasExactKeys(value, ["kind", "entity"])) {
    const entity = value.entity as FrameworkEntityRef;
    frameworkEntityKey(entity);
    const result: FrameworkSubjectRef = { kind: "framework", entity: { framework: entity.framework, kind: entity.kind, logicalKey: entity.logicalKey } };
    frameworkSubjectKey(result);
    return result;
  }
  throw new TypeError("Invalid framework subject");
}

function normalizeAcceptedOutput(value: unknown): FrameworkRelationship | FrameworkClassification {
  const decoded = decodeFrameworkAcceptedOutput(value);
  if (!decoded) throw new TypeError("Invalid framework accepted output");
  const provenance = normalizeProvenance(decoded.provenance);
  if (decoded.outputKind === "relationship") {
    if (!FRAMEWORK_RELATION_KINDS.includes(decoded.relationKind)) throw new TypeError("Invalid framework relationship kind");
    const result: FrameworkRelationship = {
      outputKind: "relationship",
      source: normalizeSubject(decoded.source),
      target: normalizeSubject(decoded.target),
      relationKind: decoded.relationKind,
      provenance,
    };
    stableJson(result);
    return result;
  }
  if (decoded.classificationKind !== "execution_boundary" || (decoded.classificationValue !== "client" && decoded.classificationValue !== "server")) {
    throw new TypeError("Invalid framework classification kind or value");
  }
  const result: FrameworkClassification = {
    outputKind: "classification",
    subject: normalizeSubject(decoded.subject),
    classificationKind: decoded.classificationKind,
    classificationValue: decoded.classificationValue,
    provenance,
  };
  stableJson(result);
  return result;
}

function isFrameworkId(value: unknown): value is FrameworkId {
  return typeof value === "string" && FRAMEWORK_IDS.includes(value as FrameworkId);
}

function normalizeEvidenceMetadata(framework: FrameworkId, evidenceIds: unknown, refs: unknown): { evidenceIds: string[]; refs: FrameworkProvenance["refs"] } {
  return normalizeEvidenceLists(framework, evidenceIds, refs);
}

function normalizeConfigValue(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === undefined || typeof value === "function" || typeof value === "symbol") throw new TypeError("Invalid framework config value");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => normalizeConfigValue(item, depth + 1));
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalizeConfigValue(value[key], depth + 1)]));
  throw new TypeError("Invalid framework config value");
}

function normalizeConfig(value: unknown): FrameworkConfigFact {
  if (!isRecord(value) || !hasExactKeys(value, ["relativePath", "scope", "inputKey", "kind", "values", "complete"])
    || !isSafeRelativePath(value.relativePath) || typeof value.scope !== "string" || value.scope.length > MAX_FRAMEWORK_STRING_LENGTH || !isBoundedString(value.inputKey)
    || !["package", "tsconfig", "jsconfig", "next", "maven", "gradle", "pubspec", "next-app-root-map"].includes(String(value.kind)) || typeof value.complete !== "boolean" || !isRecord(value.values)) {
    throw new TypeError("Invalid framework config fact");
  }
  if(value.kind==="next-app-root-map"){
    if(value.relativePath!=="codeatlas.config.json"||value.scope!==""||value.complete!==true||!/^next-app-root-map:codeatlas\.config\.json:[0-9a-f]{64}$/.test(value.inputKey))throw new TypeError("Invalid Next root marker.");
    validateNextAppRootMarker(value.values);
  }
  const result = { relativePath: value.relativePath, scope: value.scope, inputKey: value.inputKey, kind: value.kind as FrameworkConfigFact["kind"], values: normalizeConfigValue(value.values) as FrameworkConfigFact["values"], complete: value.complete };
  stableJson(result);
  return result;
}

function normalizeDetection(value: unknown): DetectionResult {
  if (!isRecord(value) || !hasExactKeys(value, ["framework", "scope", "configured", "observed", "capabilities", "refs", "complete"])
    || !isFrameworkId(value.framework) || !isBoundedString(value.scope) || typeof value.configured !== "boolean" || typeof value.observed !== "boolean" || typeof value.complete !== "boolean") {
    throw new TypeError("Invalid framework detection");
  }
  const metadata = normalizeEvidenceMetadata(value.framework, ["detection"], value.refs);
  const capabilities = sortedUniqueStrings(value.capabilities, "capabilities", false);
  const result: DetectionResult = { framework: value.framework, scope: value.scope, configured: value.configured, observed: value.observed, capabilities, refs: metadata.refs, complete: value.complete };
  stableJson(result);
  return result;
}

function normalizeDependency(value: unknown): FrameworkDependency {
  if (!isRecord(value) || !hasExactKeys(value, ["framework", "scope", "ownerPath", "inputKeys", "lookupKeys", "complete"])
    || !isFrameworkId(value.framework) || !isBoundedString(value.scope) || !isSafeRelativePath(value.ownerPath) || typeof value.complete !== "boolean") {
    throw new TypeError("Invalid framework dependency");
  }
  const result: FrameworkDependency = { framework: value.framework, scope: value.scope, ownerPath: value.ownerPath, inputKeys: sortedUniqueStrings(value.inputKeys, "inputKeys"), lookupKeys: sortedUniqueStrings(value.lookupKeys, "lookupKeys", false, `file=${value.ownerPath} language=unavailable siteKind=framework_dependency localId=unavailable owner=${value.ownerPath} caller=unavailable framework=${value.framework}`), complete: value.complete };
  stableJson(result);
  return result;
}

function normalizeDiagnostic(value: unknown): FrameworkDiagnostic {
  const codes = ["framework_schedule_unsupported", "framework_message_unsupported", "framework_construct_unsupported", "framework_target_ambiguous", "framework_target_unknown", "framework_budget_exhausted", "framework_config_incomplete", "framework_adapter_failed", "framework_entity_identity_collision", "framework_subject_ambiguous", "framework_subject_unknown", "framework_classification_conflict"] as const;
  const outcomes = ["ambiguous", "unknown", "unsupported", "budget_exhausted", "adapter_failed"] as const;
  if (!isRecord(value) || !hasExactKeys(value, ["code", "outcome", "framework", "capability", "relativePath", "strategy", "evidenceIds", "refs", "reason"])
    || !codes.includes(value.code as typeof codes[number]) || !outcomes.includes(value.outcome as typeof outcomes[number]) || !isFrameworkId(value.framework)
    || !isBoundedString(value.capability) || !isSafeRelativePath(value.relativePath, true) || !isBoundedString(value.strategy) || !isBoundedString(value.reason)) {
    throw new TypeError("Invalid framework diagnostic");
  }
  if (value.code === "framework_adapter_failed" && value.outcome !== "adapter_failed") throw new TypeError("Adapter failure diagnostic has an invalid outcome");
  const metadata = normalizeEvidenceMetadata(value.framework, value.evidenceIds, value.refs);
  const result: FrameworkDiagnostic = { code: value.code as FrameworkDiagnostic["code"], outcome: value.outcome as FrameworkDiagnostic["outcome"], framework: value.framework, capability: value.capability, relativePath: value.relativePath, strategy: value.strategy, evidenceIds: metadata.evidenceIds, refs: metadata.refs, reason: value.reason };
  stableJson(result);
  return result;
}

function normalizeCoverage(value: unknown): FrameworkCoverage {
  if (!isRecord(value) || !hasExactKeys(value, ["framework", "capability", "relativePath", "strategy", "outputKind", "kind", "applicable", "supported", "attempted", "resolved", "ambiguous", "unknown", "unsupported", "budgetExhausted", "weakDropped"])
    || !isFrameworkId(value.framework) || !isBoundedString(value.capability) || !isSafeRelativePath(value.relativePath, true) || !isBoundedString(value.strategy)
    || (value.outputKind !== "relationship" && value.outputKind !== "classification")) throw new TypeError("Invalid framework coverage");
  const validKind = value.outputKind === "relationship" ? FRAMEWORK_RELATION_KINDS.includes(value.kind as FrameworkRelationship["relationKind"]) : value.kind === "execution_boundary";
  if (!validKind) throw new TypeError("Invalid framework coverage kind");
  const counts = ["applicable", "supported", "attempted", "resolved", "ambiguous", "unknown", "unsupported", "budgetExhausted", "weakDropped"] as const;
  for (const count of counts) if (!Number.isInteger(value[count]) || (value[count] as number) < 0) throw new TypeError("Framework coverage counts must be non-negative integers");
  if ((value.supported as number) > (value.applicable as number) || (value.attempted as number) > (value.applicable as number) || (value.resolved as number) > (value.attempted as number) || (value.resolved as number) + (value.ambiguous as number) + (value.unknown as number) + (value.unsupported as number) + (value.budgetExhausted as number) > (value.attempted as number)) throw new TypeError("Framework coverage counters are inconsistent");
  const result = { framework: value.framework, capability: value.capability, relativePath: value.relativePath, strategy: value.strategy, outputKind: value.outputKind, kind: value.kind, ...Object.fromEntries(counts.map((count) => [count, value[count]])) } as FrameworkCoverage;
  stableJson(result);
  return result;
}

function dedupeRecords<T>(records: readonly unknown[], normalize: (value: unknown) => T, key: (record: T) => string, label: string, account: (json: string) => void): T[] {
  const byKey = new Map<string, { record: T; json: string }>();
  for (const value of records) {
    const record = normalize(value);
    const recordKey = key(record);
    const json = stableJson(record);
    const existing = byKey.get(recordKey);
    if (existing && existing.json !== json) throw new TypeError(`Conflicting duplicate framework ${label}`);
    if (!existing) {
      account(json);
      byKey.set(recordKey, { record, json });
    }
  }
  return [...byKey.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, entry]) => entry.record);
}

function frameworkDiagnosticKey(record: FrameworkDiagnostic): string {
  return stableJson([record.code, record.outcome, record.framework, record.capability, record.relativePath, record.strategy, record.evidenceIds, record.refs, record.reason]);
}

function incompleteFrameworkContext(snapshot: FrameworkSnapshot | undefined): string {
  if (!snapshot) return JSON.stringify({ stagedFramework: "missing_or_invalid" });
  const coverage = snapshot.coverage;
  const diagnostics = snapshot.diagnostics;
  const outputs = [...snapshot.relationships, ...snapshot.classifications];
  const unresolvedByReason: Record<string, number> = {};
  const coverageByCategory: Record<string, number> = {};
  for (const item of coverage) {
    for (const [reason, count] of [
      ["coverage_not_supported", Math.max(0, item.applicable - item.supported)],
      ["coverage_not_attempted", Math.max(0, item.applicable - item.attempted)],
      ["coverage_ambiguous", item.ambiguous],
      ["coverage_unknown", item.unknown],
      ["coverage_unsupported", item.unsupported],
      ["coverage_budget_exhausted", item.budgetExhausted],
    ] as const) if (count > 0) coverageByCategory[reason] = (coverageByCategory[reason] ?? 0) + count;
  }
  for (const item of diagnostics) unresolvedByReason[item.code] = (unresolvedByReason[item.code] ?? 0) + item.evidenceIds.length;
  const incompleteConfig = snapshot.config.filter((item) => !item.complete).length;
  const incompleteDependencies = snapshot.dependencies.filter((item) => !item.complete).length;
  if (incompleteConfig) unresolvedByReason.config_incomplete = incompleteConfig;
  if (incompleteDependencies) unresolvedByReason.dependency_incomplete = incompleteDependencies;
  const sites = [...new Set(coverage.map((item) => JSON.stringify([item.framework, item.relativePath])))];
  const fileSummaries = sites.map((key) => {
    const [framework, file] = JSON.parse(key) as [FrameworkId, string];
    const rows = coverage.filter((item) => item.framework === framework && item.relativePath === file);
    const related = outputs.filter((item) => item.provenance.framework === framework && item.provenance.refs.some((ref) => ref.relativePath === file));
    const unresolved = diagnostics.filter((item) => item.framework === framework && item.relativePath === file);
    return {
      framework, file,
      owner: snapshot.dependencies.find((item) => item.framework === framework && item.ownerPath === file)?.ownerPath,
      attemptedSites: rows.reduce((total, item) => total + item.attempted, 0),
      representedSites: new Set([...related.flatMap((item) => item.provenance.evidenceIds), ...unresolved.flatMap((item) => item.evidenceIds)]).size,
      resolvedSites: new Set(related.flatMap((item) => item.provenance.evidenceIds)).size,
      uniqueRelations: related.filter((item) => item.outputKind === "relationship").length,
      unresolved: new Set(unresolved.flatMap((item) => item.evidenceIds)).size,
    };
  }).sort((left, right) => right.unresolved - left.unresolved || left.framework.localeCompare(right.framework) || left.file.localeCompare(right.file));
  return JSON.stringify({
    attemptedSites: coverage.reduce((total, item) => total + item.attempted, 0),
    representedSites: new Set([...outputs.flatMap((item) => item.provenance.evidenceIds), ...diagnostics.flatMap((item) => item.evidenceIds)]).size,
    resolvedSites: new Set(outputs.flatMap((item) => item.provenance.evidenceIds)).size,
    unresolvedSites: new Set(diagnostics.flatMap((item) => item.evidenceIds)).size,
    uniqueRelations: snapshot.relationships.length,
    unresolvedByReason,
    coverageByCategory,
    files: fileSummaries.slice(0, 5),
    omittedFiles: Math.max(0, fileSummaries.length - 5),
    unresolvedSamples: diagnostics.slice(0, 5).map((item) => ({
      framework: item.framework,
      file: item.relativePath,
      owner: snapshot.dependencies.find((dependency) => dependency.framework === item.framework && dependency.ownerPath === item.relativePath)?.ownerPath,
      site: item.refs.find((ref) => ref.localId)?.localId,
      reason: item.code,
      strategy: item.strategy,
      detail: item.reason.slice(0, 160),
    })),
    omittedUnresolved: Math.max(0, diagnostics.length - 5),
  });
}

function canPublishFramework(snapshot: FrameworkSnapshot): boolean {
  if (snapshot.config.some((item) => !item.complete) || snapshot.dependencies.some((item) => !item.complete) || snapshot.detections.some((item) => !item.complete)) return false;
  const coverageKeys = new Set(snapshot.coverage.map((item) => stableJson([
    item.framework, item.capability, item.relativePath, item.strategy, item.outputKind, item.kind,
  ])));
  if (snapshot.relationships.some((item) => item.provenance.framework === "react"
    && item.provenance.capability === "react.component_usage" && item.provenance.strategy === "jsx-component-usage"
    && item.provenance.refs.some((ref) => !coverageKeys.has(stableJson([
      "react", "react.component_usage", ref.relativePath, "jsx-component-usage", "relationship", "component_usage",
    ]))))) return false;

  const dynamicCounts = new Map<string, number>();
  const dynamicEvidenceIds = new Set<string>();
  const unsupportedMessageRefs = new Set<string>();
  const evidenceRefKeys = (ref: FrameworkProvenance["refs"][number]): string[] => [
    ...(ref.localId ? [stableJson(["localId", ref.relativePath, ref.inputKey, ref.localId])] : []),
    ...(ref.range ? [stableJson(["range", ref.relativePath, ref.inputKey, ref.range])] : []),
  ];
  for (const item of snapshot.diagnostics) {
    const reactUnresolved = item.framework === "react" && item.capability === "react.component_usage"
      && item.strategy === "jsx-component-usage" && item.reason === "relationship endpoint is not unique"
      && ((item.code === "framework_target_unknown" && item.outcome === "unknown")
        || (item.code === "framework_target_ambiguous" && item.outcome === "ambiguous"))
      && item.evidenceIds.length === 1
      && item.refs.length === 1 && Boolean(item.refs[0]?.localId && item.refs[0]?.range);
    if ((!(item.code === "framework_construct_unsupported" && item.outcome === "unsupported"
      && item.framework === "react" && item.capability === "react.component_usage"
      && item.strategy === "jsx-dynamic-component-usage" && item.reason === "framework construct is unsupported") && !reactUnresolved && !isPublishableScheduledDiagnostic(item) && !isPublishableMessageDiagnostic(item))
      || item.evidenceIds.length === 0
      || !item.refs.some((ref) => ref.relativePath === item.relativePath && ref.inputKey === `facts:${item.relativePath}`)) return false;
    if (isPublishableMessageDiagnostic(item) && item.evidenceIds.length !== 1) return false;
    if (isPublishableMessageDiagnostic(item)) {
      const sourceRefs = item.refs.filter((ref) => ref.relativePath === item.relativePath && ref.inputKey === `facts:${item.relativePath}`);
      if (sourceRefs.length !== 1 || (!sourceRefs[0]!.localId && !sourceRefs[0]!.range)) return false;
      for (const key of evidenceRefKeys(sourceRefs[0]!)) {
        if (unsupportedMessageRefs.has(key)) return false;
        unsupportedMessageRefs.add(key);
      }
    }
    if ((isPublishableScheduledDiagnostic(item) || isPublishableMessageDiagnostic(item)) && !snapshot.detections.some((d) => d.framework === item.framework && d.observed && d.capabilities.includes(item.capability))) return false;
    const key = stableJson([item.framework, item.capability, item.relativePath, item.strategy]);
    dynamicCounts.set(key, (dynamicCounts.get(key) ?? 0) + item.evidenceIds.length);
    for (const evidenceId of item.evidenceIds) {
      if (dynamicEvidenceIds.has(evidenceId)) return false;
      dynamicEvidenceIds.add(evidenceId);
    }
  }
  if ([...snapshot.entities, ...snapshot.relationships, ...snapshot.classifications].some((item) => item.provenance.evidenceIds.some((id) => dynamicEvidenceIds.has(id)))) return false;
  if ([...snapshot.entities, ...snapshot.relationships, ...snapshot.classifications]
    .some((item) => item.provenance.refs.some((ref) => evidenceRefKeys(ref).some((key) => unsupportedMessageRefs.has(key))))) return false;

  for (const item of snapshot.coverage) {
    if (item.framework === "react" && item.capability === "react.component_usage"
      && (item.strategy === "jsx-component-usage" || item.strategy === "jsx-dynamic-component-usage")) {
      const diagnostics = snapshot.diagnostics.filter((diagnostic) => diagnostic.framework === item.framework
        && diagnostic.capability === item.capability && diagnostic.relativePath === item.relativePath && diagnostic.strategy === item.strategy);
      const outputs = snapshot.relationships.filter((output) => output.provenance.framework === item.framework
        && output.provenance.capability === item.capability && output.provenance.strategy === item.strategy
        && output.provenance.refs.some((ref) => ref.relativePath === item.relativePath));
      const resolvedIds = new Set(outputs.flatMap((output) => output.provenance.evidenceIds));
      const unresolvedIds = new Set(diagnostics.flatMap((diagnostic) => diagnostic.evidenceIds));
      // Publication requires every attempted JSX site, including unresolved sites, to survive staging.
      if (item.outputKind !== "relationship" || item.kind !== "component_usage" || item.attempted !== item.applicable
        || item.budgetExhausted || item.weakDropped || item.supported !== item.applicable - item.unsupported
        || item.resolved !== outputs.length || resolvedIds.size !== outputs.reduce((sum, output) => sum + output.provenance.evidenceIds.length, 0)
        || resolvedIds.size + unresolvedIds.size !== item.attempted
        || ["unknown", "ambiguous", "unsupported"].some((outcome) => diagnostics.filter((diagnostic) => diagnostic.outcome === outcome)
          .reduce((sum, diagnostic) => sum + diagnostic.evidenceIds.length, 0) !== item[outcome as "unknown" | "ambiguous" | "unsupported"])) return false;
      dynamicCounts.delete(stableJson([item.framework, item.capability, item.relativePath, item.strategy]));
      continue;
    }
    if (item.attempted !== item.applicable || item.ambiguous || item.unknown || item.budgetExhausted || item.weakDropped) return false;
    const key = stableJson([item.framework, item.capability, item.relativePath, item.strategy]);
    if (item.unsupported || item.supported !== item.applicable) {
      if ((!(item.framework === "react" && item.capability === "react.component_usage" && item.strategy === "jsx-dynamic-component-usage"
        && item.kind === "component_usage") && !isScheduledCoverage(item.framework, item.capability, item.strategy, item.kind) && !isMessageCoverage(item.framework, item.capability, item.strategy, item.kind))
        || item.outputKind !== "relationship"
        || item.supported !== 0 || item.unsupported !== item.applicable || item.resolved !== 0
        || dynamicCounts.get(key) !== item.unsupported) return false;
      dynamicCounts.delete(key);
    }
  }
  return dynamicCounts.size === 0 && snapshot.complete === (snapshot.diagnostics.length === 0);
}

function normalizeMaterialization(value: unknown, languageNodes: ReadonlyMap<string, FrameworkLanguageNode>, repositoryId: string, sourceFacts: ReadonlyMap<string, ParsedFactsBlob>): FrameworkMaterialization {
  if (!isRecord(value) || !hasExactKeys(value, ["frameworkResolutionVersion", "entities", "relationships", "classifications", "diagnostics", "coverage", "config", "detections", "dependencies", "complete"])
    || !isBoundedString(value.frameworkResolutionVersion) || typeof value.complete !== "boolean") throw new TypeError("Invalid framework materialization");
  const arrays = ["entities", "relationships", "classifications", "diagnostics", "coverage", "config", "detections", "dependencies"] as const;
  for (const name of arrays) if (!Array.isArray(value[name]) || value[name].length > MAX_FRAMEWORK_ITEMS) throw new RangeError("Framework materialization has too many records");

  let payloadBytes = 0;
  const account = (bytes: number): void => {
    payloadBytes += bytes;
    if (payloadBytes > MAX_FRAMEWORK_PAYLOAD_BYTES) throw new RangeError(`Framework materialization payload exceeds byte budget (${payloadBytes} bytes; limit ${MAX_FRAMEWORK_PAYLOAD_BYTES})`);
  };
  const accountRow = (json: string): void => account(Buffer.byteLength(json));
  // Account each actual state cell as a JSON array, including its delimiters.
  // Sorting and deduplication leave its serialized length unchanged.
  const accountState = (label: "config" | "detections" | "dependencies"): ((json: string) => void) => {
    let length = 2;
    let bytes = 2;
    account(2);
    return (json) => {
      const delimiter = length > 2 ? 1 : 0;
      length += json.length + delimiter;
      const recordBytes = Buffer.byteLength(json) + delimiter;
      bytes += recordBytes;
      if (label === "dependencies") assertDependencyStateBytes(bytes);
      else if (length > MAX_FRAMEWORK_STATE_JSON_LENGTH) throw new RangeError(`Framework JSON payload is oversize (${label}: ${length} UTF-16 code units; limit ${MAX_FRAMEWORK_STATE_JSON_LENGTH})`);
      account(recordBytes);
    };
  };
  const detections = dedupeRecords(value.detections as unknown[], normalizeDetection, (record) => stableJson([record.framework, record.scope]), "detections", accountState("detections"));
  const entities = dedupeRecords(value.entities as unknown[], normalizeEntity, (record) => frameworkEntityKey(record.ref), "entities", accountRow);
  const entityKeys = new Set(entities.map((record) => frameworkEntityKey(record.ref)));
  const relationships = dedupeRecords(value.relationships as unknown[], (item) => {
    const record = normalizeAcceptedOutput(item);
    if (record.outputKind !== "relationship") throw new TypeError("Framework relationships contain a classification");
    return record;
  }, (record) => stableJson([frameworkSubjectKey(record.source), frameworkSubjectKey(record.target), record.relationKind]), "relationships", accountRow);
  const classifications = dedupeRecords(value.classifications as unknown[], (item) => {
    const record = normalizeAcceptedOutput(item);
    if (record.outputKind !== "classification") throw new TypeError("Framework classifications contain a relationship");
    return record;
  }, (record) => stableJson([frameworkSubjectKey(record.subject), record.classificationKind]), "classifications", accountRow);
  const checkSubject = (subject: FrameworkSubjectRef): void => {
    if (subject.kind === "language" && !languageNodes.has(subject.nodeId)) throw new TypeError("Framework output has a dangling language node");
    if (subject.kind === "framework" && !entityKeys.has(frameworkEntityKey(subject.entity))) throw new TypeError("Framework output has a dangling framework entity");
  };
  for (const relationship of relationships) {
    checkSubject(relationship.source); checkSubject(relationship.target);
    const touchesMessageConsumer = (relationship.source.kind === "framework" && relationship.source.entity.kind === "message_consumer")
      || (relationship.target.kind === "framework" && relationship.target.entity.kind === "message_consumer");
    if (touchesMessageConsumer && relationship.relationKind !== "message_handler") {
      throw new TypeError("Message consumers may only use message_handler relationships");
    }
    if (relationship.relationKind === "scheduled_handler" && (relationship.source.kind !== "language"
      || !["function", "method"].includes(languageNodes.get(relationship.source.nodeId)?.type ?? ""))) {
      throw new TypeError("Scheduled handler source must be callable");
    }
    if (relationship.relationKind === "message_handler" && (relationship.source.kind !== "language"
      || !["function", "method"].includes(languageNodes.get(relationship.source.nodeId)?.type ?? "")
      || relationship.target.kind !== "framework" || relationship.target.entity.kind !== "message_consumer")) {
      throw new TypeError("Message handler must connect a callable to a message consumer");
    }
    if (relationship.relationKind === "message_handler" && relationship.target.kind === "framework") {
      const identity = decodeMessageIdentity(relationship.target.entity.framework, relationship.target.entity.logicalKey);
      if (!identity || relationship.provenance.capability !== messageCapability(relationship.target.entity.framework, identity)) {
        throw new TypeError("Message handler capability does not match its consumer identity");
      }
    }
  }
  for (const classification of classifications) checkSubject(classification.subject);
  for (const entity of entities) {
    if (entity.ref.kind === "scheduled_job") {
      const handlers = relationships.filter((r) => r.relationKind === "scheduled_handler" && r.target.kind === "framework" && frameworkEntityKey(r.target.entity) === frameworkEntityKey(entity.ref));
      if (handlers.length !== 1) throw new TypeError("Scheduled entity must have exactly one handler");
    }
    if (entity.ref.kind === "message_consumer") {
      const handlers = relationships.filter((r) => r.relationKind === "message_handler" && r.target.kind === "framework" && frameworkEntityKey(r.target.entity) === frameworkEntityKey(entity.ref));
      if (handlers.length !== 1) throw new TypeError("Message consumer must have exactly one handler");
      const identity = decodeMessageIdentity(entity.ref.framework, entity.ref.logicalKey)!;
      const callable = identity[1];
      const qualifiedName = `${callable[1]}.${callable[2]}`;
      const callableNodes = [...languageNodes.entries()].filter(([, node]) => node.file === callable[0] && ["function", "method"].includes(node.type)
        && node.name === callable[2]);
      const handler = handlers[0]!;
      const sourceId = handler.source.kind === "language" ? handler.source.nodeId : "";
      const node = languageNodes.get(sourceId);
      if (callableNodes.length !== 1 || callableNodes[0]![0] !== sourceId || !node || node.file !== callable[0] || node.name !== callable[2]) {
        throw new TypeError("Message consumer callable identity does not match its handler");
      }
      const qualifiedProof = node.qualifiedName === qualifiedName || node.qualifiedName?.endsWith(`.${qualifiedName}`);
      if (!qualifiedProof) {
        const sourceRef = entity.provenance.refs.find((ref) => ref.relativePath === callable[0] && ref.inputKey === `facts:${callable[0]}` && ref.localId);
        const facts = sourceFacts.get(callable[0]);
        const annotation = sourceRef?.localId && facts?.frameworkSyntax?.nodes.find((item) => item.id === sourceRef.localId && item.kind === "annotation");
        const ownerId = annotation ? annotation.ownerSymbolId : undefined;
        const owner = ownerId && facts?.symbols.find((item) => item.localId === ownerId && item.kind === "method");
        const proof = facts && ownerId ? messageCallableKey(facts, callable[0], ownerId) : undefined;
        const matchingOwners = facts?.symbols.filter((item) => item.kind === "method" && messageCallableKey(facts, callable[0], item.localId)?.join("\0") === callable.join("\0")) ?? [];
        const ownerGraphId = owner && createGraphNodeId(repositoryId, callable[0], "method", owner.declaredQualifiedName ?? owner.name);
        if (!sourceRef || !proof || proof.join("\0") !== callable.join("\0") || matchingOwners.length !== 1 || matchingOwners[0]?.localId !== ownerId || ownerGraphId !== sourceId) {
          throw new TypeError("Message consumer has no matching persisted callable scope proof");
        }
      }
      const capability = messageCapability(entity.ref.framework, identity);
      if (!capability || !detections.some((detection) => detection.framework === entity.ref.framework && detection.scope === identity[0]
        && detection.observed && detection.capabilities.includes(capability))) {
        throw new TypeError("Message consumer has no matching observed capability detection");
      }
    }
  }

  const diagnostics = dedupeRecords(value.diagnostics as unknown[], normalizeDiagnostic, frameworkDiagnosticKey, "diagnostics", accountRow);
  const coverage = dedupeRecords(value.coverage as unknown[], normalizeCoverage, (record) => stableJson([record.framework, record.capability, record.relativePath, record.strategy, record.outputKind, record.kind]), "coverage", accountRow);
  const config = dedupeRecords(value.config as unknown[], normalizeConfig, (record) => stableJson([record.relativePath, record.scope, record.inputKey, record.kind]), "config", accountState("config"));
  const dependencies = dedupeRecords(value.dependencies as unknown[], normalizeDependency, (record) => stableJson([record.framework, record.scope, record.ownerPath, ...(record.framework === "react" ? record.lookupKeys : [])]), "dependencies", accountState("dependencies"));
  const result: FrameworkMaterialization = { frameworkResolutionVersion: value.frameworkResolutionVersion, entities, relationships, classifications, diagnostics, coverage, config, detections, dependencies, complete: value.complete };
  return result;
}

type RepositoryRow = {
  id: string;
  identity_key: string;
  root_path: string;
  display_name: string;
  created_at: string;
  updated_at: string;
};

type FileStateRow = {
  file: string;
  file_hash: string | null;
};

type CapabilityStateRow = {
  repository_id: string;
  file_path: string;
  file_hash: string | null;
  capability: AtlasCapability;
  version: string;
  state: CapabilityState;
  generation: string | null;
  provider_identity: string | null;
  item_count: number;
  last_error: string | null;
  updated_at: string;
};

type GraphResolutionFileRow = {
  calls: number;
  resolved_calls: number;
  unresolved_calls: number;
  ambiguous_calls: number;
  extends_count: number;
  resolved_extends: number;
  unresolved_extends: number;
  ambiguous_extends: number;
  parser_errors: number;
  unsupported_dynamic: number;
  may_be_incomplete: number;
};

function ensureDatabaseDirectory(databasePath: string): void {
  const directory = path.dirname(path.resolve(databasePath));

  fs.mkdirSync(directory, { recursive: true });

  const ignorePath = path.join(directory, ".gitignore");
  const existing = fs.existsSync(ignorePath)
    ? fs.readFileSync(ignorePath, "utf8")
    : "";
  const lines = new Set(existing.split(/\r?\n/));
  const missing = ["*", "!.gitignore"].filter((rule) => !lines.has(rule));

  if (missing.length > 0) {
    const prefix = existing.trimEnd();
    fs.writeFileSync(
      ignorePath,
      `${prefix}${prefix ? "\n" : ""}${missing.join("\n")}\n`,
    );
  }
}

function repositoryFromRow(row: RepositoryRow): AtlasRepository {
  return {
    id: row.id,
    identityKey: row.identity_key,
    rootPath: row.root_path,
    displayName: row.display_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type StoredResolution = {
  resolution_strategy: string | null;
  resolution_confidence: "exact" | "strong" | null;
  resolution_evidence_json: string | null;
  resolution_version: string | null;
  resolution_source_identity: string | null;
  resolution_target_identity: string | null;
};

function resolutionColumns(edge: GraphEdge): [string | null, string | null, string | null, string | null, string | null, string | null] {
  const resolution = edge.resolution;
  if (!resolution) return [null, null, null, null, null, null];
  const normalized = withProvenance(edge, resolution).resolution!;
  return [normalized.strategy, normalized.confidence, JSON.stringify(normalized.evidence), normalized.resolutionVersion, normalized.sourceLogicalIdentity, normalized.targetLogicalIdentity];
}

function restoreResolution(row: StoredResolution): GraphEdge["resolution"] | undefined {
  if (!row.resolution_strategy && !row.resolution_confidence && !row.resolution_evidence_json && !row.resolution_version && !row.resolution_source_identity && !row.resolution_target_identity) return undefined;
  if (
    !row.resolution_strategy ||
    (row.resolution_confidence !== "exact" && row.resolution_confidence !== "strong") ||
    !row.resolution_version ||
    !row.resolution_source_identity ||
    !row.resolution_target_identity ||
    !isSymbolIdentityKey(row.resolution_source_identity) ||
    !isSymbolIdentityKey(row.resolution_target_identity)
  ) return undefined;
  try {
    const evidence = JSON.parse(row.resolution_evidence_json ?? "[]");
    if (!Array.isArray(evidence)) return undefined;
    return withProvenance(
      { from: "unused", to: "unused", type: "calls" },
      {
        strategy: row.resolution_strategy,
        confidence: row.resolution_confidence,
        evidence,
        resolutionVersion: row.resolution_version,
        sourceLogicalIdentity: row.resolution_source_identity,
        targetLogicalIdentity: row.resolution_target_identity,
      },
    ).resolution;
  } catch {
    return undefined;
  }
}

// Candidate duplicates are not published legacy vectors, including during first v2 indexing.
const LEGACY_SEMANTIC_VECTOR_FILTER = `AND NOT EXISTS (
  SELECT 1 FROM index_generations
  WHERE index_generations.repository_id = semantic_vectors.repository_id
    AND index_generations.id = json_extract(semantic_vectors.payload_json, '$.generationId')
)`;

export class AtlasStore {
  private readonly database: DatabaseSync;
  private readonly readOnly: boolean;

  constructor(private readonly databasePath = DEFAULT_ATLAS_DB_PATH, options: { readOnly?: boolean } = {}) {
    this.databasePath = path.resolve(databasePath);
    this.readOnly = options.readOnly === true;
    if (!options.readOnly) ensureDatabaseDirectory(databasePath);

    const database = new DatabaseSync(
      options.readOnly
        ? `${pathToFileURL(path.resolve(databasePath)).href}?${fs.existsSync(`${databasePath}-wal`) || fs.existsSync(`${databasePath}-shm`) ? "mode=ro" : "immutable=1"}`
        : databasePath,
      { readOnly: options.readOnly },
    );

    try {
      if (options.readOnly) {
        validateAtlasSchemaForReadOnly(database);
        this.database = database;
        return;
      }
      database.exec("PRAGMA foreign_keys = ON;");
      database.exec("PRAGMA journal_mode = WAL;");
      initializeAtlasSchema(database);
      this.database = database;
      this.migrateWritableSchema();
    } catch (error) {
      database.close();
      throw error;
    }
  }

  migrateWritableSchema(): void {
    migrateAtlasSchema(this.database);
  }

  findRepository(identity: RepositoryIdentity): AtlasRepository | undefined {
    const row = this.database
      .prepare("SELECT * FROM repositories WHERE identity_key = ?")
      .get(identity.identityKey) as RepositoryRow | undefined;
    if (row) return repositoryFromRow(row);
    const byId = this.database
      .prepare("SELECT * FROM repositories WHERE id = ?")
      .get(identity.id) as RepositoryRow | undefined;
    return byId ? repositoryFromRow(byId) : undefined;
  }

  ensureRepository(identity: RepositoryIdentity): AtlasRepository {
    const now = new Date().toISOString();
    const byIdentity = this.database
      .prepare("SELECT * FROM repositories WHERE identity_key = ?")
      .get(identity.identityKey) as RepositoryRow | undefined;
    let row = byIdentity;

    if (row) {
      this.database
        .prepare(
          `UPDATE repositories
           SET root_path = ?, display_name = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(identity.rootPath, identity.displayName, now, row.id);
    } else {
      const byId = this.database
        .prepare("SELECT * FROM repositories WHERE id = ?")
        .get(identity.id) as RepositoryRow | undefined;

      if (byId) {
        this.database
          .prepare(
            `UPDATE repositories
             SET identity_key = ?, root_path = ?, display_name = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            identity.identityKey,
            identity.rootPath,
            identity.displayName,
            now,
            byId.id,
          );
        row = byId;
      } else {
        this.database
          .prepare(
            `INSERT INTO repositories
             (id, identity_key, root_path, display_name, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            identity.id,
            identity.identityKey,
            identity.rootPath,
            identity.displayName,
            now,
            now,
          );
        row = {
          id: identity.id,
          identity_key: identity.identityKey,
          root_path: identity.rootPath,
          display_name: identity.displayName,
          created_at: now,
          updated_at: now,
        };
      }
    }

    const repository = row
      ? repositoryFromRow({
          ...row,
          identity_key: identity.identityKey,
          root_path: identity.rootPath,
          display_name: identity.displayName,
          updated_at: now,
        })
      : undefined;

    if (!repository) {
      throw new Error("AtlasStore failed to initialize repository identity");
    }

    this.setVersionRow(repository.id, "schema", ATLAS_SCHEMA_VERSION, now);

    return repository;
  }

  private ensureRepositoryId(repoId: string): void {
    const existing = this.database
      .prepare("SELECT 1 FROM repositories WHERE id = ?")
      .get(repoId);

    if (existing) {
      return;
    }

    const now = new Date().toISOString();
    this.database
      .prepare(
        `INSERT INTO repositories
         (id, identity_key, root_path, display_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(repoId, `legacy:${repoId}`, repoId, path.basename(repoId), now, now);
    this.setVersionRow(repoId, "schema", ATLAS_SCHEMA_VERSION, now);
  }

  getFileStates(repoId: string): Map<string, GraphFileState> {
    const rows = this.database
      .prepare(
        `SELECT f.path AS file, c.file_hash
         FROM files f
         JOIN file_capability_state c
           ON c.repository_id = f.repository_id
          AND c.file_path = f.path
          AND c.capability = 'graph'
         WHERE f.repository_id = ? AND c.file_hash IS NOT NULL`,
      )
      .all(repoId) as FileStateRow[];

    return new Map(
      rows.map((row) => [row.file, { fileHash: row.file_hash! }]),
    );
  }

  getIndexedFilePaths(repoId: string): Set<string> {
    const rows = this.database
      .prepare(
        `SELECT path AS file FROM files WHERE repository_id = ?
         UNION
         SELECT file_path AS file
         FROM file_capability_state
         WHERE repository_id = ?`,
      )
      .all(repoId, repoId) as Array<{ file: string }>;

    const paths = new Set(rows.map((row) => row.file));
    const manifest = this.getGenerationManifest(repoId);
    for (const file of manifest?.files ?? []) paths.add(file.relativePath);
    return paths;
  }

  replaceGraph(
    repoId: string,
    graph: CodeGraph,
    fileHashes: Map<string, string>,
    graphVersion?: string,
    resolutionByFile?: Map<string, GraphResolutionFile>,
  ): void {
    this.ensureRepositoryId(repoId);

    const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
    const nodesByFile = new Map<string, number>();

    for (const node of graph.nodes) {
      nodesByFile.set(node.file, (nodesByFile.get(node.file) ?? 0) + 1);
    }

    this.database.exec("BEGIN IMMEDIATE;");

    try {
      this.database.prepare("DELETE FROM edges WHERE repository_id = ?").run(repoId);
      this.database.prepare("DELETE FROM symbols WHERE repository_id = ?").run(repoId);
      this.database.prepare("DELETE FROM graph_resolution_files WHERE repository_id = ?").run(repoId);
      this.deleteCapabilityStates(repoId, "graph");

      const insertNode = this.createInsertNodeStatement();
      const insertEdge = this.createInsertEdgeStatement();

      for (const node of graph.nodes) {
        this.insertNode(insertNode, repoId, node);
      }

      for (const edge of graph.edges) {
        const sourceNode = nodeById.get(edge.from);

        if (!sourceNode) {
          throw new Error(`Missing source node for edge: ${edge.from}`);
        }

        this.insertEdge(insertEdge, repoId, sourceNode.file, edge);
      }

      for (const [file, fileHash] of fileHashes) {
        this.upsertFile(file, repoId, fileHash);
        this.upsertCapabilityState(repoId, file, "graph", {
          version: graphVersion ?? "legacy",
          state: "ready",
          itemCount: nodesByFile.get(file) ?? 0,
          fileHash,
        });
        const resolution = resolutionByFile?.get(file);
        if (resolution) this.upsertGraphResolutionFile(repoId, file, resolution);
      }

      this.deleteOrphanFiles(repoId);

      if (graphVersion) {
        this.setVersionRow(repoId, "graph", graphVersion, new Date().toISOString());
      }

      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  applyFileUpdates(
    repoId: string,
    updates: GraphFileUpdate[],
    deletedFiles: string[],
    graphVersion?: string,
  ): void {
    this.ensureRepositoryId(repoId);
    // Graph identities are repository-relative POSIX paths on all hosts.
    // Callers may still supply native Windows separators for deleted files.
    const canonicalDeletedFiles = deletedFiles.map((file) => file.replaceAll("\\", "/"));
    this.database.exec("BEGIN IMMEDIATE;");

    try {
      const deleteOwnedEdges = this.database.prepare(
        "DELETE FROM edges WHERE repository_id = ? AND owner_file = ?",
      );
      const deleteNodes = this.database.prepare(
        "DELETE FROM symbols WHERE repository_id = ? AND file_path = ?",
      );

      for (const file of canonicalDeletedFiles) {
        deleteOwnedEdges.run(repoId, file);
        deleteNodes.run(repoId, file);
        this.deleteCapabilityState(repoId, file, "graph");
        this.deleteGraphResolutionFile(repoId, file);
      }

      for (const update of updates) {
        deleteOwnedEdges.run(repoId, update.file);
        deleteNodes.run(repoId, update.file);
        this.deleteCapabilityState(repoId, update.file, "graph");
        this.deleteGraphResolutionFile(repoId, update.file);
        this.upsertFile(update.file, repoId, update.fileHash);

        const insertNode = this.createInsertNodeStatement();
        const insertEdge = this.createInsertEdgeStatement();
        const nodeById = new Map(update.nodes.map((node) => [node.id, node]));

        for (const node of update.nodes) {
          this.insertNode(insertNode, repoId, node);
        }

        for (const edge of update.edges) {
          const sourceNode = nodeById.get(edge.from);

          if (!sourceNode) {
            throw new Error(`Missing source node for edge: ${edge.from}`);
          }

          this.insertEdge(insertEdge, repoId, update.file, edge);
        }

        this.upsertCapabilityState(repoId, update.file, "graph", {
          version: graphVersion ?? "legacy",
          state: "ready",
          itemCount: update.nodes.length,
          fileHash: update.fileHash,
        });
        if (update.resolution) this.upsertGraphResolutionFile(repoId, update.file, update.resolution);
      }

      for (const file of canonicalDeletedFiles) {
        this.deleteOrphanFile(repoId, file);
      }

      if (graphVersion) {
        this.setVersionRow(repoId, "graph", graphVersion, new Date().toISOString());
      }

      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  loadGraph(repoId: string): CodeGraph {
    return this.loadGraphInternal(repoId);
  }

  loadFramework(repositoryId: string, generationId?: string): FrameworkSnapshot | undefined {
    return this.readTransaction(() => this.loadFrameworkInternal(repositoryId, generationId));
  }

  loadFrameworkForIncrementalValidation(repositoryId: string, expectedGenerationId: string | undefined, expectedVersion: string | undefined): {
    snapshot: FrameworkSnapshot | undefined;
    compatible: boolean;
  } {
    return this.readTransaction(() => {
      const generationId = this.getActiveGenerationId(repositoryId);
      const snapshot = this.loadFrameworkInternal(repositoryId, generationId);
      if (!generationId || generationId !== expectedGenerationId || !snapshot
        || !expectedVersion || snapshot.frameworkResolutionVersion !== expectedVersion) return { snapshot, compatible: false };
      try {
        this.assertFrameworkSnapshotComplete(repositoryId, generationId, expectedVersion, snapshot);
        return { snapshot, compatible: true };
      } catch {
        // Missing/invalid materialization requires recovery, not no-op reuse.
        return { snapshot, compatible: false };
      }
    });
  }

  loadFrameworkQueryInputs(repositoryId: string): FrameworkQueryInputs {
    return this.readTransaction(() => {
      const generationId = this.getActiveGenerationId(repositoryId);
      const framework = this.loadFrameworkInternal(repositoryId, generationId);
      return {
        generationId,
        graph: this.loadGraphInternal(repositoryId),
        framework,
        reliability: this.loadReliabilityInputs(repositoryId),
      };
    });
  }

  loadMessageGraphQueryInputs(repositoryId: string): AtlasMessageGraphQueryInputs {
    return this.readTransaction(() => {
      const generationId = this.getActiveGenerationId(repositoryId);
      if (!generationId) {
        return {
          graph: { nodes: [], edges: [] },
          framework: undefined,
          reliability: [],
          sourceFacts: [],
          factDiagnostics: [{ code: "generation_unavailable" }],
        };
      }

      const factDiagnostics: AtlasMessageGraphQueryInputs["factDiagnostics"] = [];
      let generationManifest: IndexManifest | undefined;
      try {
        generationManifest = this.getGenerationManifestById(generationId);
      } catch {
        factDiagnostics.push({ code: "generation_manifest_invalid" });
      }

      const sourceFacts: AtlasMessageGraphQueryInputs["sourceFacts"] = [];
      if (!generationManifest) {
        factDiagnostics.push({ code: "generation_manifest_unavailable" });
      } else if (generationManifest.generationId !== generationId) {
        factDiagnostics.push({ code: "generation_manifest_mismatch" });
      } else if (
        !Array.isArray(generationManifest.files)
        || !generationManifest.versions
        || typeof generationManifest.versions.factsVersion !== "string"
        || typeof generationManifest.versions.factsSchemaVersion !== "string"
      ) {
        factDiagnostics.push({ code: "generation_manifest_invalid" });
      } else {
        const pathCounts = new Map<string, number>();
        for (const binding of generationManifest.files) {
          if (typeof binding.relativePath === "string") {
            pathCounts.set(binding.relativePath, (pathCounts.get(binding.relativePath) ?? 0) + 1);
          }
        }
        for (const binding of generationManifest.files) {
          const file = binding.relativePath;
          const normalizedPath = typeof file === "string" ? path.posix.normalize(file) : "";
          if (
            binding.repositoryId !== repositoryId
            || binding.generationId !== generationId
            || typeof file !== "string"
            || !file
            || file.includes("\\")
            || path.posix.isAbsolute(file)
            || normalizedPath !== file
            || normalizedPath === "."
            || normalizedPath === ".."
            || normalizedPath.startsWith("../")
            || (pathCounts.get(file) ?? 0) !== 1
          ) {
            factDiagnostics.push({ file, code: "fact_binding_invalid" });
            continue;
          }

          const payload = this.getFactBlob(binding.factBlobKey);
          if (!payload) {
            factDiagnostics.push({ file, code: "fact_blob_unavailable" });
            continue;
          }
          try {
            const facts = JSON.parse(payload) as ParsedFactsBlob;
            if (
              facts.contentHash !== binding.contentHash
              || facts.language !== binding.language
              || facts.factsVersion !== generationManifest.versions.factsVersion
              || facts.factsSchemaVersion !== generationManifest.versions.factsSchemaVersion
              || factBlobKey(facts) !== binding.factBlobKey
            ) {
              factDiagnostics.push({ file, code: "fact_provenance_mismatch" });
              continue;
            }
            sourceFacts.push({ relativePath: file, facts });
          } catch {
            factDiagnostics.push({ file, code: "fact_blob_invalid" });
          }
        }
      }

      return {
        generationId,
        graph: this.loadGenerationGraph(repositoryId, generationId),
        framework: this.loadFrameworkInternal(repositoryId, generationId),
        reliability: this.loadReliabilityContributions(repositoryId, generationId),
        sourceFacts,
        factDiagnostics,
        ...(generationManifest ? { generationManifest } : {}),
      };
    });
  }

  private loadGraphInternal(repoId: string): CodeGraph {
    const indexState = this.getRepositoryIndexState(repoId);
    if (indexState) {
      return indexState.activeGenerationId
        ? this.loadGenerationGraph(repoId, indexState.activeGenerationId)
        : { nodes: [], edges: [] };
    }
    const nodeRows = this.database
      .prepare(
        `SELECT id, type, name, qualified_name, file_path, start_line, end_line
         FROM symbols WHERE repository_id = ?`,
      )
      .all(repoId) as Array<{
      id: string;
      type: string;
      name: string;
      qualified_name: string | null;
      file_path: string;
      start_line: number | null;
      end_line: number | null;
    }>;
    const edgeRows = this.database
      .prepare(
        `SELECT from_symbol_id, to_symbol_id, type,
                resolution_method, evidence_kind, confidence,
                resolution_file, resolution_line,
                ${this.edgeResolutionSelect("edges")}
         FROM edges WHERE repository_id = ?`,
      )
      .all(repoId) as Array<{
      from_symbol_id: string;
      to_symbol_id: string;
      type: string;
      resolution_method: string | null;
      evidence_kind: "EXTRACTED" | "INFERRED" | "AMBIGUOUS" | null;
      confidence: number | null;
      resolution_file: string | null;
      resolution_line: number | null;
    } & StoredResolution>;

    return {
      nodes: nodeRows.map((row) => ({
        id: row.id,
        type: row.type as GraphNodeType,
        name: row.name,
        qualifiedName: row.qualified_name ?? undefined,
        file: row.file_path,
        startLine: row.start_line ?? undefined,
        endLine: row.end_line ?? undefined,
      })),
      edges: edgeRows.map((row) => ({
        from: row.from_symbol_id,
        to: row.to_symbol_id,
        type: row.type as GraphEdgeType,
        ...(row.resolution_method ? { resolutionMethod: row.resolution_method as GraphEdge["resolutionMethod"] } : {}),
        ...(row.evidence_kind ? { evidenceKind: row.evidence_kind } : {}),
        ...(row.confidence !== null ? { confidence: row.confidence } : {}),
        ...(row.resolution_file && row.resolution_line !== null
          ? { resolutionSource: { file: row.resolution_file, line: row.resolution_line } }
          : {}),
        ...(restoreResolution(row) ? { resolution: restoreResolution(row) } : {}),
      })),
    };
  }

  writeCandidateLexicalDocuments(generationId: string, updates: LexicalFileUpdate[]): { filesUpdated: number; documentsInserted: number; documentsDeleted: number; transactions: number; transactionCommitMs: number } {
    const generation = this.generationRepository(generationId);
    let documentsInserted = 0;
    let documentsDeleted = 0;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const deleteFile = this.database.prepare("DELETE FROM generation_lexical_documents WHERE generation_id = ? AND file = ?");
      const insert = this.database.prepare(
        `INSERT INTO generation_lexical_documents
         (repository_id, generation_id, document_id, file, symbol_name, qualified_name, symbol_type, content, start_line, end_line, assigned_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const update of updates) {
        documentsDeleted += Number(deleteFile.run(generationId, update.file).changes);
        for (const document of update.documents) {
          insert.run(generation.repository_id, generationId, document.documentId, document.file, document.symbolName ?? null, document.qualifiedName ?? null, document.symbolType ?? null, document.content, document.startLine ?? null, document.endLine ?? null, document.assignedName ?? null);
          documentsInserted += 1;
        }
      }
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { filesUpdated: updates.length, documentsInserted, documentsDeleted, transactions: 1, transactionCommitMs };
  }

  copyActiveLexicalToCandidate(generationId: string, reusePaths: readonly string[]): { filesReused: number; documentsCopied: number; transactions: number; transactionCommitMs: number } {
    const generation = this.generationRepository(generationId);
    const activeGenerationId = this.getActiveGenerationId(generation.repository_id);
    if (!activeGenerationId) return { filesReused: 0, documentsCopied: 0, transactions: 0, transactionCommitMs: 0 };

    let documentsCopied = 0;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.database.prepare("DELETE FROM generation_lexical_documents WHERE repository_id = ? AND generation_id = ?")
        .run(generation.repository_id, generationId);
      const insertSql =
        `INSERT INTO generation_lexical_documents
         (repository_id, generation_id, document_id, file, symbol_name, qualified_name, symbol_type, content, start_line, end_line, assigned_name)
         SELECT repository_id, ?, document_id, file, symbol_name, qualified_name, symbol_type, content, start_line, end_line, assigned_name
         FROM generation_lexical_documents
         WHERE repository_id = ? AND generation_id = ? AND file IN (%PATHS%)`;
      for (let offset = 0; offset < reusePaths.length; offset += 400) {
        const paths = reusePaths.slice(offset, offset + 400);
        const result = this.database.prepare(insertSql.replace("%PATHS%", paths.map(() => "?").join(", ")))
          .run(generationId, generation.repository_id, activeGenerationId, ...paths);
        documentsCopied += Number(result.changes);
      }
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { filesReused: new Set(reusePaths).size, documentsCopied, transactions: 1, transactionCommitMs };
  }

  writeCandidateSemanticVectors(generationId: string, points: VectorPoint[]): { vectorsWritten: number; transactions: number; transactionCommitMs: number } {
    const generation = this.generationRepository(generationId);
    let vectorsWritten = 0;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const insert = this.database.prepare(
        `INSERT OR REPLACE INTO generation_semantic_vectors
         (repository_id, generation_id, point_id, vector, file_path, file_hash, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const point of points) {
        const payload = point.payload as { file?: string; fileHash?: string };
        if (typeof payload.file !== "string" || typeof payload.fileHash !== "string") throw new Error("Semantic vector payload must include file and fileHash");
        vectorsWritten += Number(insert.run(generation.repository_id, generationId, String(point.id), Buffer.from(Float32Array.from(point.vector).buffer), payload.file, payload.fileHash, JSON.stringify(point.payload)).changes);
      }
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { vectorsWritten, transactions: 1, transactionCommitMs };
  }

  deleteUnreferencedFactBlobs(): number {
    if (!this.hasTable("repository_index_state")) return 0;
    const hasPublishedGeneration = Boolean(this.database.prepare(
      "SELECT 1 FROM repository_index_state WHERE active_generation_id IS NOT NULL",
    ).get());
    if (!hasPublishedGeneration) return 0;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const result = this.database.prepare(
        `DELETE FROM fact_blobs
         WHERE NOT EXISTS (
           SELECT 1 FROM file_fact_bindings b
           WHERE b.fact_blob_key = fact_blobs.fact_blob_key
         )`,
      ).run();
      this.database.exec("COMMIT;");
      return Number(result.changes);
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  getGraphResolutionCoverage(repoId: string): ResolutionCoverage {
    const activeGenerationId = this.getActiveGenerationId(repoId);
    if (activeGenerationId && this.hasTable("generation_graph_resolution_files")) {
      return this.aggregateGraphResolutionCoverage(repoId, activeGenerationId);
    }

    return this.aggregateLegacyGraphResolutionCoverage(repoId);
  }

  private aggregateGraphResolutionCoverage(repoId: string, generationId: string): ResolutionCoverage {
    const row = this.database
      .prepare(
        `SELECT COALESCE(SUM(calls), 0) calls,
                COALESCE(SUM(resolved_calls), 0) resolved_calls,
                COALESCE(SUM(unresolved_calls), 0) unresolved_calls,
                COALESCE(SUM(ambiguous_calls), 0) ambiguous_calls,
                COALESCE(SUM(extends_count), 0) extends_count,
                COALESCE(SUM(resolved_extends), 0) resolved_extends,
                COALESCE(SUM(unresolved_extends), 0) unresolved_extends,
                COALESCE(SUM(ambiguous_extends), 0) ambiguous_extends,
                COALESCE(SUM(parser_errors), 0) parser_errors,
                COALESCE(SUM(unsupported_dynamic), 0) unsupported_dynamic,
                MAX(may_be_incomplete) may_be_incomplete
         FROM generation_graph_resolution_files WHERE repository_id = ? AND generation_id = ?`,
      )
      .get(repoId, generationId) as GraphResolutionFileRow;
    return {
      calls: row.calls,
      resolvedCalls: row.resolved_calls,
      unresolvedCalls: row.unresolved_calls,
      ambiguousCalls: row.ambiguous_calls,
      extends: row.extends_count,
      resolvedExtends: row.resolved_extends,
      unresolvedExtends: row.unresolved_extends,
      ambiguousExtends: row.ambiguous_extends,
      parserErrors: row.parser_errors,
      unsupportedDynamic: row.unsupported_dynamic,
      mayBeIncomplete: row.may_be_incomplete === 1,
    };
  }

  private aggregateLegacyGraphResolutionCoverage(repoId: string): ResolutionCoverage {
    const row = this.database
      .prepare(
        `SELECT COALESCE(SUM(calls), 0) calls,
                COALESCE(SUM(resolved_calls), 0) resolved_calls,
                COALESCE(SUM(unresolved_calls), 0) unresolved_calls,
                COALESCE(SUM(ambiguous_calls), 0) ambiguous_calls,
                COALESCE(SUM(extends_count), 0) extends_count,
                COALESCE(SUM(resolved_extends), 0) resolved_extends,
                COALESCE(SUM(unresolved_extends), 0) unresolved_extends,
                COALESCE(SUM(ambiguous_extends), 0) ambiguous_extends,
                COALESCE(SUM(parser_errors), 0) parser_errors,
                COALESCE(SUM(unsupported_dynamic), 0) unsupported_dynamic,
                MAX(may_be_incomplete) may_be_incomplete
         FROM graph_resolution_files WHERE repository_id = ?`,
      )
      .get(repoId) as GraphResolutionFileRow;
    return {
      calls: row.calls,
      resolvedCalls: row.resolved_calls,
      unresolvedCalls: row.unresolved_calls,
      ambiguousCalls: row.ambiguous_calls,
      extends: row.extends_count,
      resolvedExtends: row.resolved_extends,
      unresolvedExtends: row.unresolved_extends,
      ambiguousExtends: row.ambiguous_extends,
      parserErrors: row.parser_errors,
      unsupportedDynamic: row.unsupported_dynamic,
      mayBeIncomplete: row.may_be_incomplete === 1,
    };
  }

  getGraphResolutionDiagnostics(repoId: string): ResolutionDiagnostic[] {
    const activeGenerationId = this.getActiveGenerationId(repoId);
    const generationTable = activeGenerationId && this.hasTable("generation_graph_resolution_files");
    const table = generationTable ? "generation_graph_resolution_files" : "graph_resolution_files";
    const rows = this.database
      .prepare(
        `SELECT diagnostics_json
         FROM ${table}
         WHERE repository_id = ? ${generationTable ? "AND generation_id = ?" : ""}
         ORDER BY file_path ASC`,
      )
      .all(...(generationTable ? [repoId, activeGenerationId!] : [repoId])) as Array<{ diagnostics_json: string }>;
    return rows.flatMap((row) => JSON.parse(row.diagnostics_json) as ResolutionDiagnostic[]);
  }

  getActiveGenerationId(repositoryId: string): string | undefined {
    return this.getRepositoryIndexState(repositoryId)?.activeGenerationId;
  }

  getActiveGenerationVersions(repositoryId: string): IndexVersionDomains | undefined {
    const generationId = this.getActiveGenerationId(repositoryId);
    if (!generationId) return undefined;
    const row = this.database.prepare("SELECT versions_json FROM index_generations WHERE id = ? AND repository_id = ?").get(generationId, repositoryId) as { versions_json: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.versions_json) as IndexVersionDomains;
    } catch {
      return undefined;
    }
  }

  hasV2RepositoryState(repositoryId: string): boolean {
    return this.getRepositoryIndexState(repositoryId) !== undefined;
  }

  hasActiveSemanticCapability(repositoryId: string): boolean {
    const row = this.database
      .prepare("SELECT active_provenance_metadata FROM repository_index_state WHERE repository_id = ?")
      .get(repositoryId) as { active_provenance_metadata: string } | undefined;
    if (!row) return false;
    try {
      return (JSON.parse(row.active_provenance_metadata) as { semanticEnabled?: boolean }).semanticEnabled === true;
    } catch {
      return false;
    }
  }

  copyActiveSemanticVectorsToCandidate(generationId: string, reusePaths?: readonly string[]): { vectorsCopied: number; transactions: number; transactionCommitMs: number } {
    const generation = this.generationRepository(generationId);
    const activeGenerationId = this.getActiveGenerationId(generation.repository_id);
    if (!activeGenerationId) return { vectorsCopied: 0, transactions: 0, transactionCommitMs: 0 };

    let vectorsCopied = 0;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.database.prepare("DELETE FROM generation_semantic_vectors WHERE repository_id = ? AND generation_id = ?")
        .run(generation.repository_id, generationId);
      const bindingFilter = ` AND file_path IN (
        SELECT relative_path
        FROM file_fact_bindings
        WHERE repository_id = ? AND generation_id = ?
      )`;
      if (reusePaths === undefined) {
        const result = this.database.prepare(
          `INSERT OR REPLACE INTO generation_semantic_vectors
           (repository_id, generation_id, point_id, vector, file_path, file_hash, payload_json)
           SELECT repository_id, ?, point_id, vector, file_path, file_hash, payload_json
           FROM generation_semantic_vectors
           WHERE repository_id = ? AND generation_id = ?${bindingFilter}`,
        ).run(generationId, generation.repository_id, activeGenerationId, generation.repository_id, generationId);
        vectorsCopied = Number(result.changes);
      } else {
        for (let offset = 0; offset < reusePaths.length; offset += 400) {
          const paths = reusePaths.slice(offset, offset + 400);
          const result = this.database.prepare(
            `INSERT OR REPLACE INTO generation_semantic_vectors
             (repository_id, generation_id, point_id, vector, file_path, file_hash, payload_json)
             SELECT repository_id, ?, point_id, vector, file_path, file_hash, payload_json
             FROM generation_semantic_vectors
             WHERE repository_id = ? AND generation_id = ?
               AND file_path IN (${paths.map(() => "?").join(", ")})${bindingFilter}`,
          ).run(generationId, generation.repository_id, activeGenerationId, ...paths, generation.repository_id, generationId);
          vectorsCopied += Number(result.changes);
        }
      }
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { vectorsCopied, transactions: 1, transactionCommitMs };
  }

  private copyActiveGraphResolutionRows(generationId: string, repositoryId: string, activeGenerationId: string, paths?: readonly string[]): void {
    const pathFilter = paths === undefined
      ? ` AND file_path IN (
           SELECT relative_path
           FROM file_fact_bindings
           WHERE repository_id = ? AND generation_id = ?
         )`
      : paths.length > 0
        ? ` AND file_path IN (${paths.map(() => "?").join(", ")})`
        : " AND 1 = 0";
    const pathParameters = paths === undefined ? [repositoryId, generationId] : [...paths];
    this.database.prepare(
      `INSERT OR REPLACE INTO generation_graph_resolution_files
       (repository_id, generation_id, file_path, calls, resolved_calls, unresolved_calls,
        ambiguous_calls, extends_count, resolved_extends, unresolved_extends,
        ambiguous_extends, parser_errors, unsupported_dynamic,
        may_be_incomplete, diagnostics_json, updated_at)
       SELECT repository_id, ?, file_path, calls, resolved_calls, unresolved_calls,
              ambiguous_calls, extends_count, resolved_extends, unresolved_extends,
              ambiguous_extends, parser_errors, unsupported_dynamic,
              may_be_incomplete, diagnostics_json, updated_at
       FROM generation_graph_resolution_files
       WHERE repository_id = ? AND generation_id = ?${pathFilter}`,
    ).run(generationId, repositoryId, activeGenerationId, ...pathParameters);
  }

  copyActiveGraphResolutionToCandidate(generationId: string, paths?: readonly string[]): void {
    const generation = this.generationRepository(generationId);
    const activeGenerationId = this.getActiveGenerationId(generation.repository_id);
    if (!activeGenerationId || !this.hasTable("generation_graph_resolution_files")) return;

    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.copyActiveGraphResolutionRows(generationId, generation.repository_id, activeGenerationId, paths);
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  beginCandidateGeneration(generation: IndexGeneration): void {
    this.ensureRepositoryId(generation.repositoryId);
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.database.prepare(
        `INSERT INTO index_generations
         (id, repository_id, parent_generation_id, status, versions_json, created_at)
         VALUES (?, ?, ?, 'candidate', ?, ?)`,
      ).run(
        generation.id,
        generation.repositoryId,
        generation.parentGenerationId ?? null,
        JSON.stringify(generation.versions),
        generation.manifest.createdAt,
      );
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  writeCandidateManifest(manifest: IndexManifest): void {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const generation = this.database.prepare(
        "SELECT repository_id, status FROM index_generations WHERE id = ?",
      ).get(manifest.generationId) as { repository_id: string; status: string } | undefined;
      if (!generation || generation.status !== "candidate") throw new Error("Candidate generation is missing or already published");
      this.database.prepare(
        `INSERT OR REPLACE INTO index_manifests
         (generation_id, repository_id, versions_json, created_at) VALUES (?, ?, ?, ?)`,
      ).run(manifest.generationId, generation.repository_id, JSON.stringify(manifest.versions), manifest.createdAt);
      this.database.prepare("DELETE FROM file_fact_bindings WHERE generation_id = ?").run(manifest.generationId);
      const insert = this.database.prepare(
        `INSERT INTO file_fact_bindings
         (repository_id, generation_id, relative_path, fact_blob_key, content_hash, language)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const file of manifest.files) {
        insert.run(generation.repository_id, manifest.generationId, file.relativePath, file.factBlobKey, file.contentHash, file.language);
      }
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  writeCandidateFileFactBindings(generationId: string, bindings: FileFactBinding[]): void {
    const manifest = this.getGenerationManifestById(generationId);
    if (!manifest) throw new Error("Candidate manifest is missing");
    this.writeCandidateManifest({ ...manifest, files: bindings });
  }

  getGenerationManifest(repositoryId: string): IndexManifest | undefined {
    const id = this.getActiveGenerationId(repositoryId);
    return id ? this.getGenerationManifestById(id) : undefined;
  }

  writeCandidateGraph(
    generationId: string,
    graph: CodeGraph,
    fileHashes: Map<string, string>,
    resolutionByFile?: Map<string, GraphResolutionFile>,
    reuseResolutionPaths?: readonly string[],
    dirtyPaths?: readonly string[],
  ): { symbolsInserted: number; edgesInserted: number; symbolsCopied: number; edgesCopied: number; resolutionRowsCopied: number; transactions: number; transactionCommitMs: number } {
    const generation = this.generationRepository(generationId);
    const activeGenerationId = this.getActiveGenerationId(generation.repository_id);
    const dirty = new Set(dirtyPaths ?? []);
    let symbolsInserted = 0;
    let edgesInserted = 0;
    let symbolsCopied = 0;
    let edgesCopied = 0;
    let resolutionRowsCopied = 0;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      this.database.prepare("DELETE FROM generation_edges WHERE generation_id = ?").run(generationId);
      this.database.prepare("DELETE FROM generation_symbols WHERE generation_id = ?").run(generationId);
      if (this.hasTable("generation_graph_resolution_files")) {
        this.database.prepare("DELETE FROM generation_graph_resolution_files WHERE generation_id = ?").run(generationId);
        if (activeGenerationId && reuseResolutionPaths && reuseResolutionPaths.length > 0) {
          this.copyActiveGraphResolutionRows(generationId, generation.repository_id, activeGenerationId, reuseResolutionPaths);
          const copied = this.database.prepare(
            "SELECT COUNT(*) AS count FROM generation_graph_resolution_files WHERE repository_id = ? AND generation_id = ?",
          ).get(generation.repository_id, generationId) as { count: number };
          resolutionRowsCopied = copied.count;
        }
      }

      if (activeGenerationId && dirtyPaths !== undefined) {
        const nodeColumns = ["id", "type", "name", "qualified_name", "file_path", "start_line", "end_line"];
        const reusableNodes = graph.nodes
          .filter((node) => !dirty.has(node.file))
          .map((node) => [node.id, node.type, node.name, node.qualifiedName ?? null, node.file, node.startLine ?? null, node.endLine ?? null]);
        for (let offset = 0; offset < reusableNodes.length; offset += 50) {
        const rows = reusableNodes.slice(offset, offset + 50);
          const values = rows.map(() => `(${nodeColumns.map(() => "?").join(", ")})`).join(", ");
          const exactMatch = nodeColumns.map((column) => `source.${column} IS expected.${column}`).join(" AND ");
          symbolsCopied += Number(this.database.prepare(
            `WITH expected (${nodeColumns.join(", ")}) AS (VALUES ${values})
             INSERT INTO generation_symbols
             (repository_id, generation_id, id, type, name, qualified_name, file_path, start_line, end_line)
             SELECT source.repository_id, ?, source.id, source.type, source.name,
                    source.qualified_name, source.file_path, source.start_line, source.end_line
             FROM generation_symbols AS source
             JOIN expected ON source.id = expected.id
             WHERE source.repository_id = ? AND source.generation_id = ? AND ${exactMatch}`,
          ).run(...rows.flat(), generationId, generation.repository_id, activeGenerationId).changes);
        }
      }

      const insertNode = this.database.prepare(
        `INSERT INTO generation_symbols
         (repository_id, generation_id, id, type, name, qualified_name, file_path, start_line, end_line)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const candidateNodeIds = new Set((this.database.prepare(
        "SELECT id FROM generation_symbols WHERE repository_id = ? AND generation_id = ?",
      ).all(generation.repository_id, generationId) as Array<{ id: string }>).map(({ id }) => id));
      for (const node of graph.nodes) {
        if (candidateNodeIds.has(node.id)) continue;
        insertNode.run(generation.repository_id, generationId, node.id, node.type, node.name, node.qualifiedName ?? null, node.file, node.startLine ?? null, node.endLine ?? null);
        symbolsInserted += 1;
        candidateNodeIds.add(node.id);
      }
      const insertEdge = this.database.prepare(
        `INSERT INTO generation_edges
         (repository_id, generation_id, owner_file, from_symbol_id, to_symbol_id, type,
          resolution_method, evidence_kind, confidence, resolution_file, resolution_line,
          resolution_strategy, resolution_confidence, resolution_evidence_json,
          resolution_version, resolution_source_identity, resolution_target_identity)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const nodes = new Map(graph.nodes.map((node) => [node.id, node]));

      const edgeRow = (edge: GraphEdge): SQLInputValue[] => {
        const owner = nodes.get(edge.from)?.file;
        if (!owner) throw new Error(`Missing source node for edge: ${edge.from}`);
        return [
          owner, edge.from, edge.to, edge.type, edge.resolutionMethod ?? null, edge.evidenceKind ?? null,
          edge.confidence ?? null, edge.resolutionSource?.file ?? null, edge.resolutionSource?.line ?? null,
          ...resolutionColumns(edge),
        ];
      };
      const edgeColumns = [
        "owner_file", "from_symbol_id", "to_symbol_id", "type", "resolution_method", "evidence_kind",
        "confidence", "resolution_file", "resolution_line", "resolution_strategy", "resolution_confidence",
        "resolution_evidence_json", "resolution_version", "resolution_source_identity", "resolution_target_identity",
      ];
      const reusableEdgeRows: SQLInputValue[][] = activeGenerationId && dirtyPaths !== undefined
        ? graph.edges.flatMap((edge) => {
          const source = nodes.get(edge.from);
          const target = nodes.get(edge.to);
          if (!source || !target || dirty.has(source.file) || dirty.has(target.file)
            || (edge.resolutionSource && dirty.has(edge.resolutionSource.file))) return [];
          return [edgeRow(edge)];
        })
        : [];
      for (let offset = 0; offset < reusableEdgeRows.length; offset += 40) {
        const rows = reusableEdgeRows.slice(offset, offset + 40);
        const values = rows.map(() => `(${edgeColumns.map(() => "?").join(", ")})`).join(", ");
        const exactMatch = edgeColumns.map((column) => `source.${column} IS expected.${column}`).join(" AND ");
        const parameters: SQLInputValue[] = [generationId, generation.repository_id, activeGenerationId!];
        edgesCopied += Number(this.database.prepare(
          `WITH expected (${edgeColumns.join(", ")}) AS (VALUES ${values})
           INSERT INTO generation_edges
           (repository_id, generation_id, owner_file, from_symbol_id, to_symbol_id, type,
            resolution_method, evidence_kind, confidence, resolution_file, resolution_line,
            resolution_strategy, resolution_confidence, resolution_evidence_json,
            resolution_version, resolution_source_identity, resolution_target_identity)
           SELECT source.repository_id, ?, source.owner_file, source.from_symbol_id, source.to_symbol_id, source.type,
                  source.resolution_method, source.evidence_kind, source.confidence, source.resolution_file, source.resolution_line,
                  source.resolution_strategy, source.resolution_confidence, source.resolution_evidence_json,
                  source.resolution_version, source.resolution_source_identity, source.resolution_target_identity
           FROM generation_edges AS source
           JOIN expected ON source.owner_file = expected.owner_file
             AND source.from_symbol_id = expected.from_symbol_id
             AND source.to_symbol_id = expected.to_symbol_id
             AND source.type = expected.type
           WHERE source.repository_id = ? AND source.generation_id = ? AND ${exactMatch}`,
        ).run(...rows.flat(), ...parameters).changes);
      }
      const copiedEdgeKeys = new Set((this.database.prepare(
        `SELECT ${edgeColumns.join(", ")} FROM generation_edges WHERE repository_id = ? AND generation_id = ?`,
      ).all(generation.repository_id, generationId) as Array<Record<string, unknown>>).map((row) => JSON.stringify(edgeColumns.map((column) => row[column]))));
      for (const edge of graph.edges) {
        const row = edgeRow(edge);
        if (copiedEdgeKeys.has(JSON.stringify(row))) continue;
        insertEdge.run(generation.repository_id, generationId, ...row);
        edgesInserted += 1;
        copiedEdgeKeys.add(JSON.stringify(row));
      }
      if (resolutionByFile && this.hasTable("generation_graph_resolution_files")) {
        for (const [file, resolution] of resolutionByFile) {
          this.upsertGenerationGraphResolutionFile(generation.repository_id, generationId, file, resolution);
        }
      }
      void fileHashes;
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { symbolsInserted, edgesInserted, symbolsCopied, edgesCopied, resolutionRowsCopied, transactions: 1, transactionCommitMs };
  }

  copyActiveGraphToCandidate(generationId: string): { symbolsCopied: number; edgesCopied: number; resolutionFilesCopied: number; transactions: number; transactionCommitMs: number } {
    const generation = this.generationRepository(generationId);
    const activeGenerationId = this.getActiveGenerationId(generation.repository_id);
    if (!activeGenerationId) return { symbolsCopied: 0, edgesCopied: 0, resolutionFilesCopied: 0, transactions: 0, transactionCommitMs: 0 };

    let symbolsCopied: number;
    let edgesCopied: number;
    let resolutionFilesCopied = 0;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      for (const table of ["generation_symbols", "generation_edges"]) {
        this.database.prepare(`DELETE FROM ${table} WHERE repository_id = ? AND generation_id = ?`)
          .run(generation.repository_id, generationId);
      }
      symbolsCopied = Number(this.database.prepare(
        `INSERT INTO generation_symbols
         (repository_id, generation_id, id, type, name, qualified_name, file_path, start_line, end_line)
         SELECT repository_id, ?, id, type, name, qualified_name, file_path, start_line, end_line
         FROM generation_symbols WHERE repository_id = ? AND generation_id = ?`,
      ).run(generationId, generation.repository_id, activeGenerationId).changes);
      edgesCopied = Number(this.database.prepare(
        `INSERT INTO generation_edges
         (repository_id, generation_id, owner_file, from_symbol_id, to_symbol_id, type,
          resolution_method, evidence_kind, confidence, resolution_file, resolution_line,
          resolution_strategy, resolution_confidence, resolution_evidence_json,
          resolution_version, resolution_source_identity, resolution_target_identity)
         SELECT repository_id, ?, owner_file, from_symbol_id, to_symbol_id, type,
                resolution_method, evidence_kind, confidence, resolution_file, resolution_line,
                resolution_strategy, resolution_confidence, resolution_evidence_json,
                resolution_version, resolution_source_identity, resolution_target_identity
         FROM generation_edges WHERE repository_id = ? AND generation_id = ?`,
      ).run(generationId, generation.repository_id, activeGenerationId).changes);
      if (this.hasTable("generation_graph_resolution_files")) {
        this.database.prepare("DELETE FROM generation_graph_resolution_files WHERE repository_id = ? AND generation_id = ?")
          .run(generation.repository_id, generationId);
        this.copyActiveGraphResolutionRows(generationId, generation.repository_id, activeGenerationId);
        resolutionFilesCopied = Number(this.database.prepare("SELECT changes() AS count").get()?.count ?? 0);
      }
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { symbolsCopied, edgesCopied, resolutionFilesCopied, transactions: 1, transactionCommitMs };
  }

  copyActiveFrameworkToCandidate(generationId: string): { rowsCopied: number; transactions: number; transactionCommitMs: number } {
    const generation = this.generationRepository(generationId);
    const activeGenerationId = this.getActiveGenerationId(generation.repository_id);
    if (!activeGenerationId) return { rowsCopied: 0, transactions: 0, transactionCommitMs: 0 };

    let rowsCopied = 0;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      for (const table of [
        "generation_framework_entities",
        "generation_framework_relationships",
        "generation_framework_classifications",
        "generation_framework_diagnostics",
        "generation_framework_coverage",
        "generation_framework_state",
        "generation_reliability_contributions",
      ]) {
        if (!this.hasTable(table)) continue;
        const columns = this.database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (columns.length === 0) continue;
        const columnList = columns.map(({ name }) => `"${name.replaceAll('"', '""')}"`).join(", ");
        const selectList = columns.map(({ name }) => name === "generation_id" ? "?" : `"${name.replaceAll('"', '""')}"`).join(", ");
        this.database.prepare(`DELETE FROM ${table} WHERE repository_id = ? AND generation_id = ?`)
          .run(generation.repository_id, generationId);
        const result = this.database.prepare(
          `INSERT INTO ${table} (${columnList})
           SELECT ${selectList} FROM ${table} WHERE repository_id = ? AND generation_id = ?`,
        ).run(generationId, generation.repository_id, activeGenerationId);
        rowsCopied += Number(result.changes);
      }
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { rowsCopied, transactions: 1, transactionCommitMs };
  }

  private loadMessageSourceFacts(repositoryId: string, generationId: string, paths: readonly string[]): ReadonlyMap<string, ParsedFactsBlob> {
    if (paths.length === 0) return new Map();
    const rows = this.database.prepare(
      `SELECT relative_path, fact_blob_key FROM file_fact_bindings
       WHERE repository_id = ? AND generation_id = ? AND relative_path IN (${paths.map(() => "?").join(", ")})`,
    ).all(repositoryId, generationId, ...paths) as Array<{ relative_path: string; fact_blob_key: FactBlobKey }>;
    const result = new Map<string, ParsedFactsBlob>();
    for (const row of rows) {
      const payload = this.getFactBlob(row.fact_blob_key);
      if (!payload) continue;
      try { result.set(row.relative_path, JSON.parse(payload) as ParsedFactsBlob); }
      catch { /* A missing or corrupt proof fails closed when the callable is validated. */ }
    }
    return result;
  }

  writeCandidateFramework(generationId: string, materialization: FrameworkMaterialization): {
    entitiesInserted: number;
    relationshipsInserted: number;
    classificationsInserted: number;
    diagnosticsInserted: number;
    coverageInserted: number;
    stateRowsWritten: number;
    transactions: number;
    transactionCommitMs: number;
  } {
    if (this.readOnly) throw new Error("AtlasStore is read-only");
    let counts: {
      entitiesInserted: number;
      relationshipsInserted: number;
      classificationsInserted: number;
      diagnosticsInserted: number;
      coverageInserted: number;
      stateRowsWritten: number;
      transactions: number;
    } | undefined;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const generation = this.generationRepository(generationId);
      const languageNodeRows = this.database.prepare(
        "SELECT id, type, name, qualified_name, file_path FROM generation_symbols WHERE repository_id = ? AND generation_id = ?",
      ).all(generation.repository_id, generationId) as Array<{ id: string; type: string; name: string; qualified_name: string | null; file_path: string }>;
      const languageNodes = new Map(languageNodeRows.map((row) => [row.id, { type: row.type, name: row.name, qualifiedName: row.qualified_name, file: row.file_path }]));
      const sourceFacts = this.loadMessageSourceFacts(generation.repository_id, generationId, messageConsumerFiles(materialization.entities));
      const normalized = normalizeMaterialization(materialization, languageNodes, generation.repository_id, sourceFacts);
      counts = {
        entitiesInserted: normalized.entities.length,
        relationshipsInserted: normalized.relationships.length,
        classificationsInserted: normalized.classifications.length,
        diagnosticsInserted: normalized.diagnostics.length,
        coverageInserted: normalized.coverage.length,
        stateRowsWritten: 1,
        transactions: 1,
      };

      for (const table of [
        "generation_framework_entities",
        "generation_framework_relationships",
        "generation_framework_classifications",
        "generation_framework_diagnostics",
        "generation_framework_coverage",
        "generation_framework_state",
      ]) {
        this.database.prepare(`DELETE FROM ${table} WHERE repository_id = ? AND generation_id = ?`).run(generation.repository_id, generationId);
      }

      const insertEntity = this.database.prepare(
        `INSERT INTO generation_framework_entities
         (repository_id, generation_id, entity_key, framework, kind, logical_key, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entity of normalized.entities) {
        const entityKey = frameworkEntityKey(entity.ref);
        insertEntity.run(generation.repository_id, generationId, entityKey, entity.ref.framework, entity.ref.kind, entity.ref.logicalKey, stableJson(entity));
      }

      const insertRelationship = this.database.prepare(
        `INSERT INTO generation_framework_relationships
         (repository_id, generation_id, output_key, payload_json)
         VALUES (?, ?, ?, ?)`,
      );
      for (const relationship of normalized.relationships) {
        insertRelationship.run(generation.repository_id, generationId, stableJson([frameworkSubjectKey(relationship.source), frameworkSubjectKey(relationship.target), relationship.relationKind]), stableJson(relationship));
      }

      const insertClassification = this.database.prepare(
        `INSERT INTO generation_framework_classifications
         (repository_id, generation_id, subject_key, classification_kind, payload_json)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const classification of normalized.classifications) {
        insertClassification.run(generation.repository_id, generationId, frameworkSubjectKey(classification.subject), classification.classificationKind, stableJson(classification));
      }

      const insertDiagnostic = this.database.prepare(
        `INSERT INTO generation_framework_diagnostics
         (repository_id, generation_id, diagnostic_key, payload_json)
         VALUES (?, ?, ?, ?)`,
      );
      for (const diagnostic of normalized.diagnostics) {
        insertDiagnostic.run(generation.repository_id, generationId, frameworkDiagnosticKey(diagnostic), stableJson(diagnostic));
      }

      const insertCoverage = this.database.prepare(
        `INSERT INTO generation_framework_coverage
         (repository_id, generation_id, dimension_key, payload_json)
         VALUES (?, ?, ?, ?)`,
      );
      for (const coverage of normalized.coverage) {
        insertCoverage.run(generation.repository_id, generationId, stableJson([coverage.framework, coverage.capability, coverage.relativePath, coverage.strategy, coverage.outputKind, coverage.kind]), stableJson(coverage));
      }

      this.database.prepare(
        `INSERT INTO generation_framework_state
         (repository_id, generation_id, framework_resolution_version, config_json, detections_json, dependencies_json, complete)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        generation.repository_id,
        generationId,
        normalized.frameworkResolutionVersion,
        stableJson(normalized.config, MAX_FRAMEWORK_STATE_JSON_LENGTH),
        stableJson(normalized.detections, MAX_FRAMEWORK_STATE_JSON_LENGTH),
        serializeDependencyState(normalized.dependencies),
        normalized.complete ? 1 : 0,
      );
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    if (!counts) throw new Error("Framework write counters are unavailable");
    return { ...counts, transactionCommitMs };
  }

  stageReliabilityContributions(generationId: string, contributions: readonly ReliabilityContribution[]): {
    contributionsInserted: number;
    contributionsDeleted: number;
    transactions: number;
    transactionCommitMs: number;
    } {
    if (this.readOnly) throw new Error("AtlasStore is read-only");
    let contributionsInserted = 0;
    let contributionsDeleted: number;
    let transactionCommitMs: number;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const generation = this.generationRepository(generationId);
      const rows = new Map<string, ReliabilityContribution>();
      for (const contribution of contributions) {
        const contributionKey = JSON.stringify([contribution.scope.scopeKey, contribution.outputKey, contribution.ownerKey]);
        const existing = rows.get(contributionKey);
        if (existing && stableJson(existing) !== stableJson(contribution)) {
          throw new TypeError("Conflicting duplicate reliability contribution");
        }
        rows.set(contributionKey, contribution);
      }

      const deleted = this.database.prepare(
        "DELETE FROM generation_reliability_contributions WHERE repository_id = ? AND generation_id = ?",
      ).run(generation.repository_id, generationId);
      contributionsDeleted = Number(deleted.changes);
      const insert = this.database.prepare(
        `INSERT INTO generation_reliability_contributions
         (repository_id, generation_id, contribution_key, owner_key, scope_key, output_key, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const [contributionKey, contribution] of rows) {
        insert.run(
          generation.repository_id,
          generationId,
          contributionKey,
          contribution.ownerKey,
          contribution.scope.scopeKey,
          contribution.outputKey,
          stableJson(contribution),
        );
        contributionsInserted += 1;
      }
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      transactionCommitMs = performance.now() - transactionCommitStartedAt;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
    return { contributionsInserted, contributionsDeleted, transactions: 1, transactionCommitMs };
  }

  loadReliabilityContributions(repositoryId: string, generationId?: string): readonly ReliabilityContribution[] {
    const selectedGenerationId = generationId ?? this.getActiveGenerationId(repositoryId);
    if (!selectedGenerationId || !this.hasTable("generation_reliability_contributions")) return [];
    const rows = this.database.prepare(
      `SELECT contribution_key, owner_key, scope_key, output_key, payload_json
       FROM generation_reliability_contributions
       WHERE repository_id = ? AND generation_id = ?
       ORDER BY contribution_key`,
    ).all(repositoryId, selectedGenerationId) as Array<{ contribution_key: string; owner_key: string; scope_key: string; output_key: string; payload_json: string }>;
    return rows.map((row) => {
      const contribution = JSON.parse(row.payload_json) as ReliabilityContribution;
      const expectedKey = JSON.stringify([contribution.scope.scopeKey, contribution.outputKey, contribution.ownerKey]);
      if (expectedKey !== row.contribution_key || contribution.ownerKey !== row.owner_key || contribution.scope.scopeKey !== row.scope_key || contribution.outputKey !== row.output_key) {
        throw new TypeError("Corrupt reliability contribution key");
      }
      return contribution;
    });
  }

  loadReliabilityInputs(repositoryId: string): readonly ReliabilityContribution[] {
    return this.loadReliabilityContributions(repositoryId);
  }

  assertCandidateFrameworkComplete(repositoryId: string, generationId: string, expectedVersion: string): void {
    this.assertFrameworkSnapshotComplete(repositoryId, generationId, expectedVersion, this.loadFrameworkInternal(repositoryId, generationId));
  }

  private assertFrameworkSnapshotComplete(repositoryId: string, generationId: string, expectedVersion: string, snapshot: FrameworkSnapshot | undefined): void {
    const frameworkState = this.database.prepare(
      "SELECT framework_resolution_version, complete FROM generation_framework_state WHERE repository_id = ? AND generation_id = ?",
    ).get(repositoryId, generationId) as { framework_resolution_version: string; complete: number } | undefined;
    const unresolvedJsx = snapshot?.diagnostics.filter((item) => item.framework === "react"
      && item.capability === "react.component_usage" && item.strategy === "jsx-component-usage") ?? [];
    const resolvedJsx = snapshot?.relationships.filter((item) => item.provenance.framework === "react"
      && item.provenance.capability === "react.component_usage" && item.provenance.strategy === "jsx-component-usage") ?? [];
    const sourceFacts = this.loadMessageSourceFacts(repositoryId, generationId, [...new Set([
      ...unresolvedJsx.map((item) => item.relativePath),
      ...resolvedJsx.flatMap((item) => item.provenance.refs.map((ref) => ref.relativePath)),
    ])]);
    const validJsxSites = unresolvedJsx.every((item) => {
      const facts = sourceFacts.get(item.relativePath);
      const ref = item.refs[0];
      const site = facts?.frameworkSyntax?.nodes.find((node) => node.id === ref?.localId);
      return facts?.frameworkSyntax?.complete === true && site?.kind === "jsx"
        && Boolean(site.name && !/^[a-z]/.test(site.name)) && ref?.range !== undefined && stableJson(site.range) === stableJson(ref.range)
        && item.evidenceIds[0] === `react-jsx:${item.relativePath}:${site.id}`;
    });
    const validResolvedJsxSites = resolvedJsx.every((item) => item.provenance.evidenceIds.every((id) => item.provenance.refs.some((ref) => {
      const facts = sourceFacts.get(ref.relativePath);
      const site = facts?.frameworkSyntax?.nodes.find((node) => id === `react-jsx:${ref.relativePath}:${node.id}`);
      // v1.6.1 accepted output refs may be file-only; their site IDs still require persisted syntax proof.
      return facts?.frameworkSyntax?.complete === true && site?.kind === "jsx"
        && Boolean(site.name && !/^[a-z]/.test(site.name)) && ref.inputKey === `facts:${ref.relativePath}`
        && (ref.localId === undefined || ref.localId === site.id) && (ref.range === undefined || stableJson(ref.range) === stableJson(site.range));
    })));
    if (!frameworkState || frameworkState.framework_resolution_version !== expectedVersion || !snapshot || !canPublishFramework(snapshot) || !validJsxSites || !validResolvedJsxSites) {
      throw new Error(`Candidate framework materialization is incomplete: ${incompleteFrameworkContext(snapshot)}`);
    }
  }

  getTerminalDependencies(repositoryId: string): TerminalDependency[] | undefined {
    const row = this.database.prepare("SELECT active_provenance_metadata FROM repository_index_state WHERE repository_id = ?")
      .get(repositoryId) as { active_provenance_metadata: string } | undefined;
    if (!row) return undefined;
    try { return decodeTerminalDependencies((JSON.parse(row.active_provenance_metadata) as { terminalDependencies?: unknown }).terminalDependencies); }
    catch { return undefined; }
  }

  publishCandidateGeneration(generationId: string, options: {
    requireGraph?: boolean;
    requireLexical?: boolean;
    semanticEnabled?: boolean;
    terminalDependencies?: TerminalDependency[];
    graphStaged?: boolean;
    frameworkStaged?: boolean;
    lexicalStaged?: boolean;
    semanticStaged?: boolean;
    reliabilityStaged?: boolean;
    deletedFiles?: string[];
    fileStates?: Array<{ file: string; capability: AtlasCapability; input: FileCapabilityStateInput }>;
    versions?: Partial<Record<AtlasIndexAxis, string>>;
  } = {}): {
    metadataFileStatesMs: number;
    generationPublishMs: number;
    transactionCommitMs: number;
    metadataRowsUpdated: number;
    metadataRowsDeleted: number;
    transactions: number;
  } {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const generation = this.database.prepare(
        "SELECT repository_id, parent_generation_id, status, versions_json FROM index_generations WHERE id = ?",
      ).get(generationId) as { repository_id: string; parent_generation_id: string | null; status: string; versions_json: string } | undefined;
      if (!generation || generation.status !== "candidate") throw new Error("Candidate generation is missing or already published");
      const activeGenerationId = this.getActiveGenerationId(generation.repository_id) ?? null;
      if (generation.parent_generation_id !== activeGenerationId) {
        throw new Error("Candidate parent generation is no longer active");
      }
      if (!this.database.prepare("SELECT 1 FROM index_manifests WHERE generation_id = ?").get(generationId)) throw new Error("Candidate manifest is missing");
      if (options.requireGraph && !options.graphStaged && !this.database.prepare("SELECT 1 FROM generation_symbols WHERE generation_id = ? LIMIT 1").get(generationId)) throw new Error("Candidate graph is incomplete");
      if (options.requireLexical && !options.lexicalStaged && !this.database.prepare("SELECT 1 FROM generation_lexical_documents WHERE generation_id = ? LIMIT 1").get(generationId)) throw new Error("Candidate lexical index is incomplete");
      if (options.semanticEnabled && !options.semanticStaged && !this.database.prepare("SELECT 1 FROM generation_semantic_vectors WHERE generation_id = ? LIMIT 1").get(generationId)) throw new Error("Candidate semantic index is incomplete");
      const versions = JSON.parse(generation.versions_json) as IndexVersionDomains;
      if (versions.frameworkResolutionVersion) {
        if (options.frameworkStaged !== true) throw new Error("Candidate framework materialization is missing");
        this.assertCandidateFrameworkComplete(generation.repository_id, generationId, versions.frameworkResolutionVersion);
      }
      if (versions.reliabilityVersion && options.reliabilityStaged !== true && options.frameworkStaged !== true) {
        throw new Error("Candidate reliability contributions are missing");
      }
      const metadataStartedAt = performance.now();
      let metadataRowsUpdated = 0;
      let metadataRowsDeleted = 0;
      for (const file of options.deletedFiles ?? []) {
        for (const capability of ["graph", "lexical", "semantic"] as const) {
          metadataRowsDeleted += this.deleteCapabilityState(generation.repository_id, file, capability);
        }
        metadataRowsDeleted += this.deleteOrphanFile(generation.repository_id, file);
      }
      for (const state of options.fileStates ?? []) {
        metadataRowsUpdated += this.upsertCapabilityState(generation.repository_id, state.file, state.capability, state.input);
      }
      const updatedAt = new Date().toISOString();
      for (const [axis, version] of Object.entries(options.versions ?? {})) {
        if (version) metadataRowsUpdated += this.setVersionRow(generation.repository_id, axis as AtlasIndexAxis, version, updatedAt);
      }
      const metadataFileStatesMs = performance.now() - metadataStartedAt;
      const generationPublishStartedAt = performance.now();
      this.database.prepare("UPDATE index_generations SET status = 'committed' WHERE id = ?").run(generationId);
      this.database.prepare(
        `INSERT INTO repository_index_state
         (repository_id, active_generation_id, active_schema_version, active_facts_version,
          active_facts_schema_version, active_framework_resolution_version, active_resolution_version,
          active_derived_version, active_provenance_metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repository_id) DO UPDATE SET active_generation_id = excluded.active_generation_id,
           active_schema_version = excluded.active_schema_version, active_facts_version = excluded.active_facts_version,
           active_facts_schema_version = excluded.active_facts_schema_version,
           active_framework_resolution_version = excluded.active_framework_resolution_version,
           active_resolution_version = excluded.active_resolution_version, active_derived_version = excluded.active_derived_version,
           active_provenance_metadata = excluded.active_provenance_metadata`,
      ).run(generation.repository_id, generationId, versions.schemaVersion, versions.factsVersion, versions.factsSchemaVersion ?? null, versions.frameworkResolutionVersion ?? null, versions.resolutionVersion, versions.derivedVersion, JSON.stringify({ semanticEnabled: options.semanticEnabled ?? false, terminalDependencies: options.terminalDependencies }));
      const generationPublishMs = performance.now() - generationPublishStartedAt;
      const transactionCommitStartedAt = performance.now();
      this.database.exec("COMMIT;");
      const transactionCommitMs = performance.now() - transactionCommitStartedAt;
      if (options.semanticEnabled) this.refreshSemanticSidecar(generation.repository_id, generationId);
      return {
        metadataFileStatesMs,
        generationPublishMs,
        transactionCommitMs,
        metadataRowsUpdated,
        metadataRowsDeleted,
        transactions: 1,
      };
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  replaceLexicalDocuments(
    repoId: string,
    updates: LexicalFileUpdate[],
    deletedFiles: string[],
    lexicalVersion: string,
  ): void {
    this.ensureRepositoryId(repoId);
    this.database.exec("BEGIN IMMEDIATE;");

    try {
      for (const file of deletedFiles) {
        this.deleteLexicalFile(repoId, file);
        this.deleteCapabilityState(repoId, file, "lexical");
      }

      for (const update of updates) {
        this.deleteLexicalFile(repoId, update.file);
        this.deleteCapabilityState(repoId, update.file, "lexical");
        this.upsertFile(update.file, repoId, update.fileHash);

        for (const document of update.documents) {
          this.database
            .prepare(
              `INSERT INTO lexical_documents
               (repository_id, document_id, file, symbol_name, qualified_name,
                symbol_type, content, start_line, end_line)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              repoId,
              document.documentId,
              document.file,
              document.symbolName ?? null,
              document.qualifiedName ?? null,
              document.symbolType ?? null,
              document.content,
              document.startLine ?? null,
              document.endLine ?? null,
            );
        }

        this.upsertCapabilityState(repoId, update.file, "lexical", {
          fileHash: update.fileHash,
          version: lexicalVersion,
          state: "ready",
          itemCount: update.documents.length,
        });
      }

      for (const file of deletedFiles) {
        this.deleteOrphanFile(repoId, file);
      }

      this.setVersionRow(
        repoId,
        "lexical",
        lexicalVersion,
        new Date().toISOString(),
      );
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  searchLexical(
    repoId: string,
    matchQuery: string,
    limit: number,
    filePrefix?: string,
    bareIdentifier?: string,
    ownerContextNames: readonly string[] = [],
  ): LexicalSearchRow[] {
    if (limit <= 0 || !matchQuery.trim()) {
      return [];
    }

    const indexState = this.getRepositoryIndexState(repoId);
    if (indexState) {
      if (!indexState.activeGenerationId) return [];
      const activeGenerationId = indexState.activeGenerationId;
      const terms = [...new Set(matchQuery.split(/\s+OR\s+|\s+AND\s+|[()]/).map((term) => term.replace(/\*/g, "").trim()).filter(Boolean))];
      const patterns = terms.map((term) => `%${term.replace(/[\\%_]/g, "\\$&")}%`);
      const normalizedTerms = terms.map((term) => term.toLowerCase());
      // Read-only access to an old schema-3 index must not require a write.
      const assignedNameColumn = this.readOnly && !this.hasColumn("generation_lexical_documents", "assigned_name") ? "NULL" : "assigned_name";
      const assignedName = `lower(replace(COALESCE(${assignedNameColumn}, ''), '$', ''))`;
      const match = terms.length > 0
        ? terms.map(() => `(content LIKE ? OR file LIKE ? OR COALESCE(symbol_name, '') LIKE ? OR COALESCE(qualified_name, '') LIKE ? OR ${assignedName} LIKE ? ESCAPE '\\')`).join(" OR ")
        : "0";
      const exactNameOrder = terms.length > 0
        ? `CASE WHEN lower(COALESCE(symbol_name, '')) IN (${terms.map(() => "?").join(", ")})
                 OR lower(COALESCE(qualified_name, '')) IN (${terms.map(() => "?").join(", ")})
                 OR ${assignedName} = ?
               THEN 1 ELSE 0 END`
        : "0";
      const coverageOrder = (columns: string[]): string => terms.length > 0
        ? `(${terms.map(() => `CASE WHEN ${columns.map((column) => `lower(COALESCE(${column}, '')) LIKE ?`).join(" OR ")} THEN 1 ELSE 0 END`).join(" + ")}) * 1.0 / ${terms.length}`
        : "0";
      const ownerMatch = ownerContextNames.length > 0
        ? "lower(substr(COALESCE(qualified_name, ''), 1, instr(COALESCE(qualified_name, ''), '.') - 1)) IN (SELECT value FROM owner_context)"
        : "0";
      const nameCoverageOrder = terms.length > 0
        ? `(${terms.map(() => `CASE WHEN lower(COALESCE(symbol_name, '')) LIKE ?
              OR (${ownerMatch} AND lower(COALESCE(qualified_name, '')) LIKE ?)
              OR ${assignedName} LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END`).join(" + ")}) * 1.0 / ${terms.length}`
        : "0";
      const fileCoverageOrder = coverageOrder(["file"]);
      const contentCoverageOrder = coverageOrder(["content"]);
      const ambiguousBareIdentifier = bareIdentifier
        ? countLogicalExactTargets(this.database.prepare(
          `SELECT file, symbol_name, qualified_name, ${assignedNameColumn} AS assigned_name, symbol_type, start_line, end_line
           FROM generation_lexical_documents
           WHERE repository_id = ? AND generation_id = ?
             AND (? IS NULL OR file LIKE ?)
             AND (
               lower(replace(COALESCE(symbol_name, ''), '$', '')) = ?
               OR instr(lower(replace(COALESCE(symbol_name, ''), '$', '')), ? || ' ') = 1
               OR lower(replace(COALESCE(qualified_name, ''), '$', '')) = ?
               OR instr(lower(replace(COALESCE(qualified_name, ''), '$', '')), ? || ' ') = 1
               OR ${assignedName} = ?
             )`,
        ).all(
          repoId,
          activeGenerationId,
          filePrefix ?? null,
          filePrefix ? `${filePrefix}%` : null,
          bareIdentifier,
          bareIdentifier,
          bareIdentifier,
          bareIdentifier,
          bareIdentifier,
        ) as ExactLexicalTargetRow[]) > 1
        : false;
      const orderBy = ambiguousBareIdentifier
        ? "file ASC, start_line ASC, document_id ASC"
        : "exact_name_match DESC, name_coverage DESC, file_coverage DESC, content_coverage DESC, file ASC, start_line ASC, document_id ASC";
      const rows = this.database.prepare(
        `WITH owner_context(value) AS (SELECT value FROM json_each(?))
         SELECT document_id, file, symbol_name, qualified_name, ${assignedNameColumn} AS assigned_name, symbol_type,
                content, start_line, end_line,
                ${exactNameOrder} AS exact_name_match,
                (${nameCoverageOrder}) AS name_coverage,
                (${fileCoverageOrder}) AS file_coverage,
                (${contentCoverageOrder}) AS content_coverage
         FROM generation_lexical_documents
         WHERE repository_id = ? AND generation_id = ?
           AND (? IS NULL OR file LIKE ?)
           AND (${match})
         ORDER BY ${orderBy}
         LIMIT ?`,
      ).all(
        JSON.stringify(ownerContextNames),
        ...normalizedTerms,
        ...normalizedTerms,
        ...(terms.length > 0 ? [bareIdentifier ?? null] : []),
        ...patterns.flatMap((pattern) => [pattern, pattern, pattern]),
        ...patterns,
        ...patterns,
        repoId,
        activeGenerationId,
        filePrefix ?? null,
        filePrefix ? `${filePrefix}%` : null,
        ...patterns.flatMap((pattern) => [pattern, pattern, pattern, pattern, pattern]),
        limit,
      ) as Array<{
        document_id: string; file: string; symbol_name: string | null; qualified_name: string | null; assigned_name: string | null;
        symbol_type: string | null; content: string; start_line: number | null; end_line: number | null;
        exact_name_match: number; name_coverage: number; file_coverage: number; content_coverage: number;
      }>;
      return rows.map((row) => ({
        documentId: row.document_id,
        file: row.file,
        symbolName: row.symbol_name ?? undefined,
        qualifiedName: row.qualified_name ?? undefined,
        ...(row.assigned_name === null ? {} : { assignedName: row.assigned_name }),
        symbolType: row.symbol_type ?? undefined,
        content: row.content,
        startLine: row.start_line ?? undefined,
        endLine: row.end_line ?? undefined,
        score: ambiguousBareIdentifier ? 0 : -(
          row.exact_name_match * GENERATED_LEXICAL_RELEVANCE.exactName
          + row.name_coverage * GENERATED_LEXICAL_RELEVANCE.nameCoverage
          + row.file_coverage * GENERATED_LEXICAL_RELEVANCE.fileCoverage
          + row.content_coverage * GENERATED_LEXICAL_RELEVANCE.contentCoverage
        ),
        snippet: row.content,
        ...(ambiguousBareIdentifier && bareIdentifier && matchesBareIdentifier(row, bareIdentifier)
          ? { lexicalRankGroup: `bare-exact:${bareIdentifier}` }
          : {}),
      }));
    }

    const rows = this.database
      .prepare(
        `SELECT d.document_id, d.file, d.symbol_name, d.qualified_name,
                d.symbol_type, d.content, d.start_line, d.end_line,
                bm25(lexical_documents, 1.5, 4.0, 3.0, 1.0, 1.0) AS score,
                snippet(lexical_documents, 6, '[', ']', '…', 18) AS snippet
         FROM lexical_documents d
         JOIN file_capability_state c
           ON c.repository_id = d.repository_id
          AND c.file_path = d.file
          AND c.capability = 'lexical'
          AND c.state = 'ready'
         WHERE d.repository_id = ?
           AND lexical_documents MATCH ?
           AND (? IS NULL OR d.file LIKE ?)
         ORDER BY score ASC, d.file ASC, d.start_line ASC, d.document_id ASC
         LIMIT ?`,
      )
      .all(repoId, matchQuery, filePrefix ?? null, filePrefix ? `${filePrefix}%` : null, limit) as Array<{
      document_id: string;
      file: string;
      symbol_name: string | null;
      qualified_name: string | null;
      symbol_type: string | null;
      content: string;
      start_line: number | null;
      end_line: number | null;
      score: number;
      snippet: string;
    }>;

    return rows.map((row) => ({
      documentId: row.document_id,
      file: row.file,
      symbolName: row.symbol_name ?? undefined,
      qualifiedName: row.qualified_name ?? undefined,
      symbolType: row.symbol_type ?? undefined,
      content: row.content,
      startLine: row.start_line ?? undefined,
      endLine: row.end_line ?? undefined,
      score: row.score,
      snippet: row.snippet,
    }));
  }

  ensureSemanticVectorDimensions(dimensions: number): void {
    if (!Number.isInteger(dimensions) || dimensions <= 0) {
      throw new Error("Vector dimensions must be a positive integer");
    }

    const row = this.database
      .prepare("SELECT dimensions FROM semantic_vector_config WHERE id = 1")
      .get() as { dimensions: number } | undefined;

    if (row && row.dimensions !== dimensions) {
      throw new Error(
        `Vector dimensions changed from ${row.dimensions} to ${dimensions}`,
      );
    }

    if (!row) {
      this.database
        .prepare("INSERT INTO semantic_vector_config (id, dimensions) VALUES (1, ?)")
        .run(dimensions);
    }
  }

  getActiveSemanticPoints(repositoryId: string, paths: readonly string[]): VectorPoint[] {
    const activeGenerationId = this.getActiveGenerationId(repositoryId);
    if (!activeGenerationId || paths.length === 0) return [];

    const uniquePaths = [...new Set(paths)];
    const points: VectorPoint[] = [];
    for (let offset = 0; offset < uniquePaths.length; offset += 400) {
      const chunk = uniquePaths.slice(offset, offset + 400);
      const rows = this.database.prepare(
        `SELECT point_id, vector, payload_json
         FROM generation_semantic_vectors
         WHERE repository_id = ? AND generation_id = ? AND file_path IN (${chunk.map(() => "?").join(", ")})
         ORDER BY file_path ASC, point_id ASC`,
      ).all(repositoryId, activeGenerationId, ...chunk) as Array<{ point_id: string; vector: Uint8Array; payload_json: string }>;
      for (const row of rows) {
        const values = new Float32Array(
          row.vector.buffer,
          row.vector.byteOffset,
          row.vector.byteLength / Float32Array.BYTES_PER_ELEMENT,
        );
        points.push({ id: row.point_id, vector: Array.from(values), payload: JSON.parse(row.payload_json) as Record<string, unknown> });
      }
    }
    return points;
  }

  refreshSemanticSidecar(repoId: string, generationId: string): void {
    if (!this.readOnly) buildVectorSidecar(this.database, this.databasePath, repoId, generationId);
  }

  searchSemanticVectors(
    repoId: string,
    vector: number[],
    limit: number,
  ): VectorSearchResult[] {
    if (limit <= 0 || vector.length === 0) {
      return [];
    }

    const queryNorm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));

    if (queryNorm === 0) {
      return [];
    }

    const cached = searchVectorSidecar(this.database, this.databasePath, repoId, vector, queryNorm, limit);
    if (cached !== undefined) return cached;
    const indexState = this.getRepositoryIndexState(repoId);
    const rows: Array<{ point_id: string; vector: Uint8Array; payload_json: string }> = indexState
      ? (indexState.activeGenerationId
        ? this.database.prepare(
          `SELECT point_id, vector, payload_json
           FROM generation_semantic_vectors
           WHERE repository_id = ? AND generation_id = ?`,
        ).all(repoId, indexState.activeGenerationId) as Array<{ point_id: string; vector: Uint8Array; payload_json: string }>
        : [])
      : this.database.prepare(
        `SELECT point_id, vector, payload_json
         FROM semantic_vectors
         WHERE repository_id = ?
           ${this.hasTable("index_generations") ? LEGACY_SEMANTIC_VECTOR_FILTER : ""}`,
      ).all(repoId) as Array<{ point_id: string; vector: Uint8Array; payload_json: string }>;
    const results: Array<VectorSearchResult & { pointId: string }> = [];

    // ponytail: O(n) scan keeps the built-in backend dependency-free; replace behind VectorStore if repository scale requires ANN.
    for (const row of rows) {
      const candidate = new Float32Array(
        row.vector.buffer,
        row.vector.byteOffset,
        row.vector.byteLength / Float32Array.BYTES_PER_ELEMENT,
      );

      if (candidate.length !== vector.length) {
        continue;
      }

      let dot = 0;
      let candidateNormSquared = 0;

      for (let index = 0; index < vector.length; index += 1) {
        const value = candidate[index] ?? 0;
        dot += (vector[index] ?? 0) * value;
        candidateNormSquared += value * value;
      }

      if (candidateNormSquared === 0) {
        continue;
      }

      results.push({
        pointId: row.point_id,
        score: dot / (queryNorm * Math.sqrt(candidateNormSquared)),
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      });
    }

    return results
      .sort((left, right) => right.score - left.score || left.pointId.localeCompare(right.pointId))
      .slice(0, limit)
      .map(({ pointId: _pointId, ...result }) => result);
  }

  countSemanticVectors(repoId: string): number {
    const indexState = this.getRepositoryIndexState(repoId);
    const row: { count: number } = indexState
      ? (indexState.activeGenerationId
        ? this.database.prepare("SELECT count(*) AS count FROM generation_semantic_vectors WHERE repository_id = ? AND generation_id = ?").get(repoId, indexState.activeGenerationId) as { count: number }
        : { count: 0 })
      : this.database.prepare(`SELECT count(*) AS count FROM semantic_vectors WHERE repository_id = ?
        ${this.hasTable("index_generations") ? LEGACY_SEMANTIC_VECTOR_FILTER : ""}`).get(repoId) as { count: number };

    return row.count;
  }

  getSemanticIndexedFileStates(repoId: string): Map<string, IndexedFileState> {
    const indexState = this.getRepositoryIndexState(repoId);
    const rows: Array<{ point_id: string; file_path: string; file_hash: string }> = indexState
      ? (indexState.activeGenerationId
        ? this.database.prepare(
          `SELECT point_id, file_path, file_hash
           FROM generation_semantic_vectors
           WHERE repository_id = ? AND generation_id = ?
           ORDER BY file_path ASC, point_id ASC`,
        ).all(repoId, indexState.activeGenerationId) as Array<{ point_id: string; file_path: string; file_hash: string }>
        : [])
      : this.database.prepare(
        `SELECT point_id, file_path, file_hash
         FROM semantic_vectors
         WHERE repository_id = ?
           ${this.hasTable("index_generations") ? LEGACY_SEMANTIC_VECTOR_FILTER : ""}
         ORDER BY file_path ASC, point_id ASC`,
      ).all(repoId) as Array<{ point_id: string; file_path: string; file_hash: string }>;
    const states = new Map<string, IndexedFileState>();

    for (const row of rows) {
      const existing = states.get(row.file_path);

      if (existing) {
        existing.pointIds.push(row.point_id);
      } else {
        states.set(row.file_path, {
          fileHash: row.file_hash,
          pointIds: [row.point_id],
        });
      }
    }

    return states;
  }

  upsertSemanticVectors(points: VectorPoint[]): void {
    if (points.length === 0) {
      return;
    }

    const config = this.database
      .prepare("SELECT dimensions FROM semantic_vector_config WHERE id = 1")
      .get() as { dimensions: number } | undefined;

    if (!config) {
      throw new Error("Vector dimensions must be configured before upsert");
    }

    this.database.exec("BEGIN IMMEDIATE;");

    try {
      const statement = this.database.prepare(
        `INSERT INTO semantic_vectors
         (repository_id, point_id, vector, file_path, file_hash, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, point_id)
         DO UPDATE SET vector = excluded.vector,
                       file_path = excluded.file_path,
                       file_hash = excluded.file_hash,
                       payload_json = excluded.payload_json`,
      );

      for (const point of points) {
        const repositoryId = point.payload.repoId;
        const file = point.payload.file;
        const fileHash = point.payload.fileHash;

        if (
          typeof repositoryId !== "string" ||
          typeof file !== "string" ||
          typeof fileHash !== "string"
        ) {
          throw new Error("Semantic vector payload must include repoId, file, and fileHash");
        }

        if (point.vector.length !== config.dimensions) {
          throw new Error(
            `Vector dimensions mismatch: expected ${config.dimensions}, received ${point.vector.length}`,
          );
        }

        const vector = Float32Array.from(point.vector);
        statement.run(
          repositoryId,
          String(point.id),
          Buffer.from(vector.buffer),
          file,
          fileHash,
          JSON.stringify(point.payload),
        );
      }

      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  deleteSemanticVectorIds(pointIds: Array<string | number>): void {
    if (pointIds.length === 0) {
      return;
    }

    this.database.exec("BEGIN IMMEDIATE;");

    try {
      const placeholders = pointIds.map(() => "?").join(", ");
      this.database
        .prepare(`DELETE FROM semantic_vectors WHERE point_id IN (${placeholders})`)
        .run(...pointIds.map(String));
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  deleteSemanticFile(repoId: string, file: string): void {
    this.database
      .prepare("DELETE FROM semantic_vectors WHERE repository_id = ? AND file_path = ?")
      .run(repoId, file);
  }

  deleteSemanticIndex(repoId: string): { vectors: number; files: number } {
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const legacyVectors = this.database
        .prepare("DELETE FROM semantic_vectors WHERE repository_id = ?")
        .run(repoId).changes;
      const generationVectors = this.database
        .prepare("DELETE FROM generation_semantic_vectors WHERE repository_id = ?")
        .run(repoId).changes;
      const files = this.database
        .prepare("DELETE FROM file_capability_state WHERE repository_id = ? AND capability = 'semantic'")
        .run(repoId).changes;
      this.database
        .prepare("DELETE FROM index_versions WHERE repository_id = ? AND axis = 'semantic'")
        .run(repoId);
      const indexState = this.database.prepare(
        "SELECT active_provenance_metadata FROM repository_index_state WHERE repository_id = ?",
      ).get(repoId) as { active_provenance_metadata: string } | undefined;
      if (indexState) {
        const provenance = JSON.parse(indexState.active_provenance_metadata) as Record<string, unknown>;
        this.database.prepare(
          "UPDATE repository_index_state SET active_provenance_metadata = ? WHERE repository_id = ?",
        ).run(JSON.stringify({ ...provenance, semanticEnabled: false }), repoId);
      }
      const hasVectors = this.database.prepare(
        "SELECT 1 FROM semantic_vectors UNION ALL SELECT 1 FROM generation_semantic_vectors LIMIT 1",
      ).get();
      if (!hasVectors) this.database.prepare("DELETE FROM semantic_vector_config").run();
      this.database.exec("COMMIT;");
      return { vectors: Number(legacyVectors) + Number(generationVectors), files: Number(files) };
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  getVersion(repoId: string, axis: AtlasIndexAxis): string | undefined {
    return this.getMetadata(repoId, axis)?.version;
  }

  getMetadata(repoId: string, axis: AtlasIndexAxis): IndexMetadata | undefined {
    const row = this.database
      .prepare(
        `SELECT version, updated_at FROM index_versions
         WHERE repository_id = ? AND axis = ?`,
      )
      .get(repoId, axis) as { version: string; updated_at: string } | undefined;

    return row ? { version: row.version, updatedAt: row.updated_at } : undefined;
  }

  setVersion(repoId: string, axis: AtlasIndexAxis, version: string): void {
    this.ensureRepositoryId(repoId);
    this.setVersionRow(repoId, axis, version, new Date().toISOString());
  }

  getFileCapabilityStates(
    repoId: string,
    capability: AtlasCapability,
  ): Map<string, AtlasFileCapabilityState> {
    const rows = this.database
      .prepare(
         `SELECT c.repository_id, c.file_path, c.file_hash, c.capability,
                c.version, c.state, c.generation, c.provider_identity, c.item_count,
                c.last_error, c.updated_at
         FROM file_capability_state c
         WHERE c.repository_id = ? AND c.capability = ?`,
      )
      .all(repoId, capability) as CapabilityStateRow[];

    return new Map(rows.map((row) => [row.file_path, this.capabilityStateFromRow(row)]));
  }

  getFileCapabilityState(
    repoId: string,
    file: string,
    capability: AtlasCapability,
  ): AtlasFileCapabilityState | undefined {
    return this.getFileCapabilityStates(repoId, capability).get(file);
  }

  getFactBlob(key: FactBlobKey): string | undefined {
    const row = this.database
      .prepare("SELECT * FROM fact_blobs WHERE fact_blob_key = ?")
      .get(key) as AtlasFactBlobRow | undefined;
    if (!row) return undefined;

    try {
      const lookup = decodeFacts(row.payload_json, {
        key: row.fact_blob_key,
        contentHash: row.content_hash,
        language: row.language,
        parserIdentity: JSON.parse(row.parser_identity_json) as ParserIdentity,
        factsVersion: row.facts_version,
        factsSchemaVersion: row.facts_schema_version,
      });
      return lookup.kind === "hit" ? row.payload_json : undefined;
    } catch {
      return undefined;
    }
  }

  putFactBlob(key: FactBlobKey, facts: ParsedFactsBlob): void {
    if (factBlobKey(facts) !== key) {
      throw new Error("Fact blob key does not match facts provenance");
    }

    const payload = encodeFacts(facts);
    const parserIdentity = JSON.stringify(facts.parserIdentity);

    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.database
        .prepare("SELECT * FROM fact_blobs WHERE fact_blob_key = ?")
        .get(key) as AtlasFactBlobRow | undefined;

      if (existing) {
        let valid = false;
        try {
          valid = decodeFacts(existing.payload_json, {
            key: existing.fact_blob_key,
            contentHash: existing.content_hash,
            language: existing.language,
            parserIdentity: JSON.parse(existing.parser_identity_json) as ParserIdentity,
            factsVersion: existing.facts_version,
            factsSchemaVersion: existing.facts_schema_version,
          }).kind === "hit";
        } catch {
          valid = false;
        }
        if (valid) {
          this.database.exec("COMMIT;");
          return;
        }
      }

      this.database
        .prepare(
          `INSERT INTO fact_blobs
           (fact_blob_key, content_hash, language, parser_identity_json,
            facts_version, facts_schema_version, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(fact_blob_key) DO UPDATE SET
             content_hash = excluded.content_hash,
             language = excluded.language,
             parser_identity_json = excluded.parser_identity_json,
             facts_version = excluded.facts_version,
             facts_schema_version = excluded.facts_schema_version,
             payload_json = excluded.payload_json`,
        )
        .run(
          key,
          facts.contentHash,
          facts.language,
          parserIdentity,
          facts.factsVersion,
          facts.factsSchemaVersion,
          payload,
        );
      this.database.exec("COMMIT;");
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    }
  }

  setFileCapabilityState(
    repoId: string,
    file: string,
    capability: AtlasCapability,
    input: FileCapabilityStateInput,
  ): void {
    this.ensureRepositoryId(repoId);
    this.upsertCapabilityState(repoId, file, capability, input);
  }

  deleteFileCapabilityState(
    repoId: string,
    file: string,
    capability: AtlasCapability,
  ): void {
    this.ensureRepositoryId(repoId);
    this.deleteCapabilityState(repoId, file, capability);
    this.deleteOrphanFile(repoId, file);
  }

  private capabilityStateFromRow(row: CapabilityStateRow): AtlasFileCapabilityState {
    return {
      repositoryId: row.repository_id,
      file: row.file_path,
      fileHash: row.file_hash ?? undefined,
      capability: row.capability,
      version: row.version,
      state: row.state,
      generation: row.generation ?? undefined,
      providerIdentity: row.provider_identity ?? undefined,
      itemCount: row.item_count,
      lastError: row.last_error ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  private upsertFile(file: string, repoId: string, fileHash: string): number {
    const result = this.database
      .prepare(
        `INSERT INTO files
         (repository_id, path, file_hash, indexed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (repository_id, path)
         DO UPDATE SET file_hash = excluded.file_hash, indexed_at = excluded.indexed_at`,
      )
      .run(repoId, file, fileHash, new Date().toISOString());
    return Number(result.changes);
  }

  private upsertCapabilityState(
    repoId: string,
    file: string,
    capability: AtlasCapability,
    input: FileCapabilityStateInput,
  ): number {
    let rowsChanged = 0;
    if (input.fileHash !== undefined) {
      rowsChanged += this.upsertFile(file, repoId, input.fileHash);
    }

    const result = this.database
      .prepare(
        `INSERT INTO file_capability_state
         (repository_id, file_path, capability, file_hash, version, state,
          generation, provider_identity, item_count, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, file_path, capability)
         DO UPDATE SET file_hash = excluded.file_hash,
                       version = excluded.version,
                       state = excluded.state,
                       generation = excluded.generation,
                       provider_identity = excluded.provider_identity,
                       item_count = excluded.item_count,
                       last_error = excluded.last_error,
                       updated_at = excluded.updated_at`,
      )
      .run(
        repoId,
        file,
        capability,
        input.fileHash ?? null,
        input.version,
        input.state,
        input.generation ?? null,
        input.providerIdentity ?? null,
        input.itemCount,
        input.lastError ?? null,
        new Date().toISOString(),
      );
    return rowsChanged + Number(result.changes);
  }

  private deleteCapabilityStates(repoId: string, capability: AtlasCapability): void {
    this.database
      .prepare(
        "DELETE FROM file_capability_state WHERE repository_id = ? AND capability = ?",
      )
      .run(repoId, capability);
  }

  private deleteCapabilityState(
    repoId: string,
    file: string,
    capability: AtlasCapability,
  ): number {
    const result = this.database
      .prepare(
        `DELETE FROM file_capability_state
         WHERE repository_id = ? AND file_path = ? AND capability = ?`,
      )
      .run(repoId, file, capability);
    return Number(result.changes);
  }

  private deleteLexicalFile(repoId: string, file: string): void {
    this.database
      .prepare(
        "DELETE FROM lexical_documents WHERE repository_id = ? AND file = ?",
      )
      .run(repoId, file);
  }

  private deleteOrphanFiles(repoId: string): void {
    this.database
      .prepare(
        `DELETE FROM files
         WHERE repository_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM file_capability_state c
             WHERE c.repository_id = files.repository_id
               AND c.file_path = files.path
           )`,
      )
      .run(repoId);
  }

  private deleteOrphanFile(repoId: string, file: string): number {
    const result = this.database
      .prepare(
        `DELETE FROM files
         WHERE repository_id = ? AND path = ?
           AND NOT EXISTS (
             SELECT 1 FROM file_capability_state c
             WHERE c.repository_id = files.repository_id
               AND c.file_path = files.path
           )`,
      )
      .run(repoId, file);
    return Number(result.changes);
  }

  private setVersionRow(
    repoId: string,
    axis: AtlasIndexAxis,
    version: string,
    updatedAt: string,
  ): number {
    const result = this.database
      .prepare(
        `INSERT INTO index_versions (repository_id, axis, version, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (repository_id, axis)
         DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run(repoId, axis, version, updatedAt);
    return Number(result.changes);
  }

  private createInsertNodeStatement() {
    return this.database.prepare(
      `INSERT INTO symbols
       (id, repository_id, type, name, qualified_name, file_path, start_line, end_line)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  private createInsertEdgeStatement() {
    return this.database.prepare(
      `INSERT INTO edges
       (repository_id, owner_file, from_symbol_id, to_symbol_id, type,
        resolution_method, evidence_kind, confidence, resolution_file,
        resolution_line, resolution_strategy, resolution_confidence,
        resolution_evidence_json, resolution_version, resolution_source_identity,
        resolution_target_identity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  private insertNode(
    statement: ReturnType<DatabaseSync["prepare"]>,
    repoId: string,
    node: GraphNode,
  ): void {
    statement.run(
      node.id,
      repoId,
      node.type,
      node.name,
      node.qualifiedName ?? node.name,
      node.file,
      node.startLine ?? null,
      node.endLine ?? null,
    );
  }

  private insertEdge(
    statement: ReturnType<DatabaseSync["prepare"]>,
    repoId: string,
    ownerFile: string,
    edge: GraphEdge,
  ): void {
    statement.run(
      repoId,
      ownerFile,
      edge.from,
      edge.to,
      edge.type,
      edge.resolutionMethod ?? null,
      edge.evidenceKind ?? null,
      edge.confidence ?? null,
      edge.resolutionSource?.file ?? null,
      edge.resolutionSource?.line ?? null,
      ...resolutionColumns(edge),
    );
  }

  private upsertGraphResolutionFile(
    repoId: string,
    file: string,
    resolution: GraphResolutionFile,
  ): void {
    const coverage = resolution.coverage;
    const diagnostics = resolution.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      ...(diagnostic.kind === "ambiguous" ? { candidates: [...diagnostic.candidates].sort() } : { unsupportedDynamic: diagnostic.unsupportedDynamic ?? false }),
    }));
    this.database
      .prepare(
        `INSERT INTO graph_resolution_files
         (repository_id, file_path, calls, resolved_calls, unresolved_calls,
          ambiguous_calls, extends_count, resolved_extends, unresolved_extends,
          ambiguous_extends, parser_errors, unsupported_dynamic,
          may_be_incomplete, diagnostics_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, file_path)
         DO UPDATE SET calls = excluded.calls,
                       resolved_calls = excluded.resolved_calls,
                       unresolved_calls = excluded.unresolved_calls,
                       ambiguous_calls = excluded.ambiguous_calls,
                       extends_count = excluded.extends_count,
                       resolved_extends = excluded.resolved_extends,
                       unresolved_extends = excluded.unresolved_extends,
                       ambiguous_extends = excluded.ambiguous_extends,
                       parser_errors = excluded.parser_errors,
                       unsupported_dynamic = excluded.unsupported_dynamic,
                       may_be_incomplete = excluded.may_be_incomplete,
                       diagnostics_json = excluded.diagnostics_json,
                       updated_at = excluded.updated_at`,
      )
      .run(
        repoId,
        file,
        coverage.calls,
        coverage.resolvedCalls,
        coverage.unresolvedCalls,
        coverage.ambiguousCalls,
        coverage.extends,
        coverage.resolvedExtends,
        coverage.unresolvedExtends,
        coverage.ambiguousExtends,
        coverage.parserErrors,
        coverage.unsupportedDynamic,
        coverage.mayBeIncomplete ? 1 : 0,
        JSON.stringify(diagnostics),
        new Date().toISOString(),
      );
  }

  private upsertGenerationGraphResolutionFile(
    repoId: string,
    generationId: string,
    file: string,
    resolution: GraphResolutionFile,
  ): void {
    const coverage = resolution.coverage;
    const diagnostics = resolution.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      ...(diagnostic.kind === "ambiguous" ? { candidates: [...diagnostic.candidates].sort() } : { unsupportedDynamic: diagnostic.unsupportedDynamic ?? false }),
    }));
    this.database
      .prepare(
        `INSERT INTO generation_graph_resolution_files
         (repository_id, generation_id, file_path, calls, resolved_calls, unresolved_calls,
          ambiguous_calls, extends_count, resolved_extends, unresolved_extends,
          ambiguous_extends, parser_errors, unsupported_dynamic,
          may_be_incomplete, diagnostics_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository_id, generation_id, file_path)
         DO UPDATE SET calls = excluded.calls,
                       resolved_calls = excluded.resolved_calls,
                       unresolved_calls = excluded.unresolved_calls,
                       ambiguous_calls = excluded.ambiguous_calls,
                       extends_count = excluded.extends_count,
                       resolved_extends = excluded.resolved_extends,
                       unresolved_extends = excluded.unresolved_extends,
                       ambiguous_extends = excluded.ambiguous_extends,
                       parser_errors = excluded.parser_errors,
                       unsupported_dynamic = excluded.unsupported_dynamic,
                       may_be_incomplete = excluded.may_be_incomplete,
                       diagnostics_json = excluded.diagnostics_json,
                       updated_at = excluded.updated_at`,
      )
      .run(
        repoId,
        generationId,
        file,
        coverage.calls,
        coverage.resolvedCalls,
        coverage.unresolvedCalls,
        coverage.ambiguousCalls,
        coverage.extends,
        coverage.resolvedExtends,
        coverage.unresolvedExtends,
        coverage.ambiguousExtends,
        coverage.parserErrors,
        coverage.unsupportedDynamic,
        coverage.mayBeIncomplete ? 1 : 0,
        JSON.stringify(diagnostics),
        new Date().toISOString(),
      );
  }

  private deleteGraphResolutionFile(repoId: string, file: string): void {
    this.database
      .prepare("DELETE FROM graph_resolution_files WHERE repository_id = ? AND file_path = ?")
      .run(repoId, file);
  }

  private hasTable(name: string): boolean {
    return Boolean(this.database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(name));
  }

  private hasColumn(table: string, column: string): boolean {
    return (this.database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((item) => item.name === column);
  }

  private edgeResolutionSelect(table: "edges" | "generation_edges"): string {
    return this.hasColumn(table, "resolution_strategy")
      ? "resolution_strategy, resolution_confidence, resolution_evidence_json, resolution_version, resolution_source_identity, resolution_target_identity"
      : "NULL AS resolution_strategy, NULL AS resolution_confidence, NULL AS resolution_evidence_json, NULL AS resolution_version, NULL AS resolution_source_identity, NULL AS resolution_target_identity";
  }

  private getRepositoryIndexState(repositoryId: string): { activeGenerationId: string | undefined } | undefined {
    if (!this.hasTable("repository_index_state")) return undefined;
    const row = this.database.prepare(
      "SELECT active_generation_id FROM repository_index_state WHERE repository_id = ?",
    ).get(repositoryId) as { active_generation_id: string | null } | undefined;
    if (!row) return undefined;
    return { activeGenerationId: row.active_generation_id ?? undefined };
  }

  private generationRepository(generationId: string): { repository_id: string } {
    const row = this.database.prepare(
      "SELECT repository_id FROM index_generations WHERE id = ? AND status = 'candidate'",
    ).get(generationId) as { repository_id: string } | undefined;
    if (!row) throw new Error("Candidate generation is missing or already published");
    return row;
  }

  private getGenerationManifestById(generationId: string): IndexManifest | undefined {
    if (!this.hasTable("index_manifests")) return undefined;
    const row = this.database.prepare(
      "SELECT repository_id, versions_json, created_at FROM index_manifests WHERE generation_id = ?",
    ).get(generationId) as { repository_id: string; versions_json: string; created_at: string } | undefined;
    if (!row) return undefined;
    const files = this.database.prepare(
      `SELECT repository_id, relative_path, generation_id, fact_blob_key, content_hash, language
       FROM file_fact_bindings WHERE generation_id = ? ORDER BY relative_path`,
    ).all(generationId) as Array<{
      repository_id: string;
      relative_path: string;
      generation_id: string;
      fact_blob_key: FactBlobKey;
      content_hash: string;
      language: FileFactBinding["language"];
    }>;
    return {
      generationId,
      files: files.map((file) => ({ repositoryId: file.repository_id, relativePath: file.relative_path, generationId: file.generation_id, factBlobKey: file.fact_blob_key, contentHash: file.content_hash, language: file.language })),
      createdAt: row.created_at,
      versions: JSON.parse(row.versions_json) as IndexVersionDomains,
    };
  }

  private loadGenerationGraph(repoId: string, generationId: string): CodeGraph {
    const nodes = this.database.prepare(
      `SELECT id, type, name, qualified_name, file_path, start_line, end_line
       FROM generation_symbols WHERE repository_id = ? AND generation_id = ?`,
    ).all(repoId, generationId) as Array<{ id: string; type: string; name: string; qualified_name: string | null; file_path: string; start_line: number | null; end_line: number | null }>;
    const edges = this.database.prepare(
      `SELECT from_symbol_id, to_symbol_id, type, resolution_method, evidence_kind,
              confidence, resolution_file, resolution_line,
              ${this.edgeResolutionSelect("generation_edges")}
       FROM generation_edges WHERE repository_id = ? AND generation_id = ?`,
    ).all(repoId, generationId) as Array<{ from_symbol_id: string; to_symbol_id: string; type: string; resolution_method: string | null; evidence_kind: "EXTRACTED" | "INFERRED" | "AMBIGUOUS" | null; confidence: number | null; resolution_file: string | null; resolution_line: number | null } & StoredResolution>;
    return {
      nodes: nodes.map((row) => ({ id: row.id, type: row.type as GraphNodeType, name: row.name, qualifiedName: row.qualified_name ?? undefined, file: row.file_path, startLine: row.start_line ?? undefined, endLine: row.end_line ?? undefined })),
      edges: edges.map((row) => ({ from: row.from_symbol_id, to: row.to_symbol_id, type: row.type as GraphEdgeType, ...(row.resolution_method ? { resolutionMethod: row.resolution_method as GraphEdge["resolutionMethod"] } : {}), ...(row.evidence_kind ? { evidenceKind: row.evidence_kind } : {}), ...(row.confidence !== null ? { confidence: row.confidence } : {}), ...(row.resolution_file && row.resolution_line !== null ? { resolutionSource: { file: row.resolution_file, line: row.resolution_line } } : {}), ...(restoreResolution(row) ? { resolution: restoreResolution(row) } : {}) })),
    };
  }

  private loadFrameworkInternal(repositoryId: string, requestedGenerationId?: string): FrameworkSnapshot | undefined {
    const frameworkTables = [
      "generation_framework_entities",
      "generation_framework_relationships",
      "generation_framework_classifications",
      "generation_framework_diagnostics",
      "generation_framework_coverage",
      "generation_framework_state",
    ];
    if (frameworkTables.some((table) => !this.hasTable(table))) return undefined;
    const generationId = requestedGenerationId ?? this.getActiveGenerationId(repositoryId);
    if (!generationId) return undefined;
    const generation = this.database.prepare(
      "SELECT id FROM index_generations WHERE id = ? AND repository_id = ?",
    ).get(generationId, repositoryId) as { id: string } | undefined;
    if (!generation) return undefined;
    try {
      // Inspect sizes and the dependency array count inside SQLite before
      // materializing any JSON cell or row into the JavaScript heap.
      const stateUsage = this.database.prepare(
        `SELECT length(CAST(config_json AS BLOB)) AS config_bytes,
                length(CAST(detections_json AS BLOB)) AS detection_bytes,
                length(CAST(dependencies_json AS BLOB)) AS dependency_bytes,
                CASE WHEN length(CAST(dependencies_json AS BLOB)) <= ? THEN
                  CASE WHEN json_valid(dependencies_json) THEN
                    CASE WHEN json_type(dependencies_json) = 'array' THEN json_array_length(dependencies_json) ELSE -1 END
                  ELSE -1 END
                ELSE -1 END AS dependency_count
         FROM generation_framework_state WHERE repository_id = ? AND generation_id = ?
           AND typeof(config_json) = 'text' AND typeof(detections_json) = 'text' AND typeof(dependencies_json) = 'text'`,
      ).get(MAX_FRAMEWORK_DEPENDENCY_STATE_BYTES, repositoryId, generationId) as { config_bytes: number; detection_bytes: number; dependency_bytes: number; dependency_count: number } | undefined;
      if (!stateUsage || stateUsage.config_bytes > MAX_FRAMEWORK_STATE_JSON_BYTES
        || stateUsage.detection_bytes > MAX_FRAMEWORK_STATE_JSON_BYTES
        || stateUsage.dependency_bytes > MAX_FRAMEWORK_DEPENDENCY_STATE_BYTES
        || stateUsage.dependency_count < 0 || stateUsage.dependency_count > MAX_FRAMEWORK_ITEMS) return undefined;
      let payloadBytes = stateUsage.config_bytes + stateUsage.detection_bytes + stateUsage.dependency_bytes;
      for (const table of frameworkTables.slice(0, -1)) {
        const usage = this.database.prepare(
          `SELECT count(*) AS count, coalesce(sum(length(CAST(payload_json AS BLOB))), 0) AS bytes,
                  coalesce(max(length(CAST(payload_json AS BLOB))), 0) AS max_record_bytes
           FROM ${table} WHERE repository_id = ? AND generation_id = ?`,
        ).get(repositoryId, generationId) as { count: number; bytes: number; max_record_bytes: number };
        payloadBytes += usage.bytes;
        if (usage.count > MAX_FRAMEWORK_ITEMS || usage.max_record_bytes > MAX_FRAMEWORK_RECORD_JSON_BYTES
          || payloadBytes > MAX_FRAMEWORK_PAYLOAD_BYTES) return undefined;
      }
      const state = this.database.prepare(
        `SELECT framework_resolution_version, config_json, detections_json, dependencies_json, complete
         FROM generation_framework_state WHERE repository_id = ? AND generation_id = ?`,
      ).get(repositoryId, generationId) as { framework_resolution_version: string; config_json: string; detections_json: string; dependencies_json: string; complete: number } | undefined;
      if (!state || !isBoundedString(state.framework_resolution_version)) return undefined;
      const generationVersions = this.database.prepare("SELECT versions_json FROM index_generations WHERE id = ?").get(generationId) as { versions_json: string } | undefined;
      const expectedFrameworkVersion = generationVersions ? (JSON.parse(generationVersions.versions_json) as IndexVersionDomains).frameworkResolutionVersion : undefined;

      const entityRows = this.database.prepare(
        `SELECT entity_key, payload_json FROM generation_framework_entities
         WHERE repository_id = ? AND generation_id = ? ORDER BY entity_key`,
      ).all(repositoryId, generationId) as Array<{ entity_key: string; payload_json: string }>;
      const relationshipRows = this.database.prepare(
        `SELECT output_key, payload_json FROM generation_framework_relationships
         WHERE repository_id = ? AND generation_id = ? ORDER BY output_key`,
      ).all(repositoryId, generationId) as Array<{ output_key: string; payload_json: string }>;
      const classificationRows = this.database.prepare(
        `SELECT subject_key, classification_kind, payload_json FROM generation_framework_classifications
         WHERE repository_id = ? AND generation_id = ? ORDER BY subject_key, classification_kind`,
      ).all(repositoryId, generationId) as Array<{ subject_key: string; classification_kind: string; payload_json: string }>;
      const diagnosticRows = this.database.prepare(
        `SELECT diagnostic_key, payload_json FROM generation_framework_diagnostics
         WHERE repository_id = ? AND generation_id = ? ORDER BY diagnostic_key`,
      ).all(repositoryId, generationId) as Array<{ diagnostic_key: string; payload_json: string }>;
      const coverageRows = this.database.prepare(
        `SELECT dimension_key, payload_json FROM generation_framework_coverage
         WHERE repository_id = ? AND generation_id = ? ORDER BY dimension_key`,
      ).all(repositoryId, generationId) as Array<{ dimension_key: string; payload_json: string }>;

      const entities = entityRows.map((row) => {
        const entity = normalizeEntity(parseJson(row.payload_json));
        if (frameworkEntityKey(entity.ref) !== row.entity_key) throw new TypeError("Corrupt framework entity key");
        return entity;
      });
      const relationships = relationshipRows.map((row) => {
        const relationship = normalizeAcceptedOutput(parseJson(row.payload_json));
        if (relationship.outputKind !== "relationship") throw new TypeError("Corrupt framework relationship payload");
        const key = stableJson([frameworkSubjectKey(relationship.source), frameworkSubjectKey(relationship.target), relationship.relationKind]);
        if (key !== row.output_key) throw new TypeError("Corrupt framework relationship key");
        return relationship;
      });
      const classifications = classificationRows.map((row) => {
        const classification = normalizeAcceptedOutput(parseJson(row.payload_json));
        if (classification.outputKind !== "classification") throw new TypeError("Corrupt framework classification payload");
        if (frameworkSubjectKey(classification.subject) !== row.subject_key || classification.classificationKind !== row.classification_kind) throw new TypeError("Corrupt framework classification key");
        return classification;
      });
      const diagnostics = diagnosticRows.map((row) => {
        const diagnostic = normalizeDiagnostic(parseJson(row.payload_json));
        if (frameworkDiagnosticKey(diagnostic) !== row.diagnostic_key) throw new TypeError("Corrupt framework diagnostic key");
        return diagnostic;
      });
      const coverage = coverageRows.map((row) => {
        const item = normalizeCoverage(parseJson(row.payload_json));
        if (stableJson([item.framework, item.capability, item.relativePath, item.strategy, item.outputKind, item.kind]) !== row.dimension_key) throw new TypeError("Corrupt framework coverage key");
        return item;
      });
      const config = parseJson(state.config_json, MAX_FRAMEWORK_STATE_JSON_LENGTH);
      const detections = parseJson(state.detections_json, MAX_FRAMEWORK_STATE_JSON_LENGTH);
      assertDependencyStateBytes(Buffer.byteLength(state.dependencies_json));
      const dependencies = parseJson(state.dependencies_json, MAX_FRAMEWORK_DEPENDENCY_STATE_BYTES);
      const languageNodes = new Map((this.database.prepare(
        "SELECT id, type, name, qualified_name, file_path FROM generation_symbols WHERE repository_id = ? AND generation_id = ?",
      ).all(repositoryId, generationId) as Array<{ id: string; type: string; name: string; qualified_name: string | null; file_path: string }>).map((row) => [row.id, { type: row.type, name: row.name, qualifiedName: row.qualified_name, file: row.file_path }]));
      const sourceFacts = this.loadMessageSourceFacts(repositoryId, generationId, messageConsumerFiles(entities));
      const normalized = normalizeMaterialization({ frameworkResolutionVersion: state.framework_resolution_version, entities, relationships, classifications, diagnostics, coverage, config, detections, dependencies, complete: state.complete === 1 && (!expectedFrameworkVersion || expectedFrameworkVersion === state.framework_resolution_version) }, languageNodes, repositoryId, sourceFacts);
      return { repositoryId, generationId, ...normalized };
    } catch {
      return undefined;
    }
  }

  private readTransaction<T>(read: () => T): T {
    this.database.exec("BEGIN;");
    try {
      const result = read();
      this.database.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK;");
      } catch {
        // Preserve the original read/decode error.
      }
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }
}

// Read-only compact messaging readers share the persisted C-D validators.
export function decodeMessageConsumerRecord(payload: string, key: string): FrameworkEntity {
  const entity = normalizeEntity(parseJson(payload));
  if (entity.ref.kind !== "message_consumer" || frameworkEntityKey(entity.ref) !== key) throw new TypeError("Corrupt message consumer key");
  return entity;
}

export function decodeMessageRelationshipRecord(payload: string, key: string): FrameworkRelationship {
  const output = normalizeAcceptedOutput(parseJson(payload));
  if (output.outputKind !== "relationship" || stableJson([frameworkSubjectKey(output.source), frameworkSubjectKey(output.target), output.relationKind]) !== key) throw new TypeError("Corrupt framework relationship key");
  return output;
}

export function validateMessageConsumerSlice(repositoryId: string, frameworkResolutionVersion: string,
  entities: FrameworkEntity[], relationships: FrameworkRelationship[], nodes: GraphNode[], detections: unknown[], sourceFacts: ReadonlyMap<string, ParsedFactsBlob>): FrameworkMaterialization {
  return normalizeMaterialization({ frameworkResolutionVersion, entities, relationships, classifications: [], diagnostics: [], coverage: [], config: [], detections, dependencies: [], complete: false },
    new Map(nodes.map(node => [node.id, { type: node.type, name: node.name, qualifiedName: node.qualifiedName ?? null, file: node.file }])), repositoryId, sourceFacts);
}
