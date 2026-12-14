import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolveStorageRoot, validateMimeType, validateObjectKey } from "../storage/local-store.js";
import { STORAGE_FENCE_KEY, removeWhenUnfenced, trashedObjectId } from "../storage/maintenance.js";
import {
  assertManifestEntries,
  backupError,
  createArchiveWriter,
  createDecryptStream,
  createEncryptStream,
  loadBackupKey,
  readArchive
} from "./archive.js";
import { APPLICATION_VERSION, ensurePrivateDirectory, isInside, quoteIdentifier, resolveBackupRoot } from "./common.js";

export const PROJECT_FORMAT = "feltus-base.project-backup";
export const PROJECT_FORMAT_VERSION = 1;
const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID = new RegExp(`^${UUID_SOURCE}$`);
const MODEL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const RESERVED_COLUMNS = new Set(["id", "project_id", "owner_user_id", "created_at", "updated_at"]);
const COLUMN_TYPES = new Set(["text", "integer", "bigint", "numeric", "boolean", "date", "timestamptz", "uuid", "jsonb"]);
const BUCKET = /^[a-z0-9_-]{1,40}$/;
const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]{0,126})$/;
const HEX64 = /^[a-f0-9]{64}$/;
const ROLE_DEFINITIONS = Object.freeze({
  owner: ["project:delete", "project:restore", "project:backup", "members:manage", "api_keys:manage", "schema:write", "data:write:any", "data:read:any", "storage:write:any", "storage:read:any"],
  admin: ["project:backup", "members:manage", "api_keys:manage", "schema:write", "data:write:any", "data:read:any", "storage:write:any", "storage:read:any"],
  editor: ["schema:write", "data:write:own", "data:read:own", "storage:write:own", "storage:read:own"],
  viewer: ["data:read:own", "storage:read:own"]
});
const PROJECT_ALLOWLIST = Object.freeze([
  /^project\.json$/,
  /^schema\/models\.json$/,
  /^schema\/relationships\.json$/,
  /^data\/[a-z][a-z0-9_]{0,39}\.ndjson$/,
  /^storage\/buckets\.json$/,
  /^storage\/objects\.json$/,
  new RegExp(`^storage/files/${UUID_SOURCE}$`),
  /^access\/memberships\.json$/,
  /^access\/api-keys\.json$/,
  /^access\/roles\.json$/
]);
const METADATA_ENTRIES = new Set(["project.json", "schema/models.json", "schema/relationships.json", "storage/buckets.json", "storage/objects.json", "access/memberships.json", "access/api-keys.json", "access/roles.json"]);
const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const ROW_BATCH = 500;
const ROW_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_ROW_LINE_BYTES = 16 * 1024 * 1024;
const JOB_LOCK_BASE = 2 ** 52;

/** Advisory lock key held by the worker of a running backup or restore (see migration 0011). */
export function jobLockKey(id) {
  return JOB_LOCK_BASE + Number.parseInt(id.replaceAll("-", "").slice(0, 13), 16);
}

function invalid(message = "The project backup is invalid.") {
  return backupError("PROJECT_ARCHIVE_INVALID", message);
}

const UUID_LITERAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function normalizeSql(text, schema) {
  return String(text ?? "").split(schema).join("{schema}").replace(/fb_rel_[0-9a-f]{32}/g, "fb_rel_{id}").replace(UUID_LITERAL, "{uuid}");
}

/**
 * The physical definition of a model table with project-specific names normalized, so a restored table can be
 * compared with the archived one: columns, defaults, indexes, constraints, RLS flags, policies and triggers.
 */
async function describeModelTable(client, schema, table) {
  const relation = `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
  const columns = await client.query(`SELECT attribute.attname AS name, format_type(attribute.atttypid, attribute.atttypmod) AS type, attribute.attnotnull AS not_null,
                         pg_get_expr(definition.adbin, definition.adrelid) AS default_expression
                    FROM pg_catalog.pg_attribute AS attribute
                    LEFT JOIN pg_catalog.pg_attrdef AS definition ON definition.adrelid = attribute.attrelid AND definition.adnum = attribute.attnum
                   WHERE attribute.attrelid = $1::regclass AND attribute.attnum > 0 AND NOT attribute.attisdropped
                   ORDER BY attribute.attnum`, [relation]);
  const indexes = await client.query("SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND tablename = $2", [schema, table]);
  const constraints = await client.query("SELECT contype, pg_get_constraintdef(oid) AS definition FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass", [relation]);
  const policies = await client.query("SELECT policyname, permissive, roles::text[] AS roles, cmd, qual, with_check FROM pg_catalog.pg_policies WHERE schemaname = $1 AND tablename = $2", [schema, table]);
  const triggers = await client.query("SELECT tgname, pg_get_triggerdef(oid) AS definition FROM pg_catalog.pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal", [relation]);
  const rls = await client.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = $1::regclass", [relation]);
  const sorted = values => values.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    columns: columns.rows.map(row => ({ name: row.name, type: row.type, not_null: row.not_null, default: normalizeSql(row.default_expression, schema) })),
    indexes: sorted(indexes.rows.map(row => normalizeSql(row.indexdef, schema))),
    constraints: sorted(constraints.rows.map(row => ({ type: row.contype, definition: normalizeSql(row.definition, schema) }))),
    policies: sorted(policies.rows.map(row => ({ name: row.policyname, permissive: row.permissive, roles: row.roles, command: row.cmd, using: normalizeSql(row.qual, schema), check: normalizeSql(row.with_check, schema) }))),
    triggers: sorted(triggers.rows.map(row => ({ name: row.tgname, definition: normalizeSql(row.definition, schema) }))),
    row_level_security: { enabled: rls.rows[0]?.relrowsecurity === true, forced: rls.rows[0]?.relforcerowsecurity === true }
  };
}

// Model-table policies that create_model wrote before migration 0017, as pg_policies deparses them. A project
// archive records its tables' policies, and restoring recreates the tables with the current create_model, so an
// archive taken before 0017 carries this earlier policy generation. 0017 grants exactly the same access (it
// evaluates the caller's project role once per statement instead of once per row), so those archives stay
// restorable. Any other difference in policies, or in anything else, is still a schema mismatch.
const PRE_0017_MODEL_POLICIES = Object.freeze([
  { name: "member_delete", permissive: "PERMISSIVE", roles: ["feltus_base_runtime"], command: "DELETE",
    using: "((project_id = feltus_base.current_project_id()) AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner'::text, 'admin'::text, 'editor'::text]) AND ((owner_user_id = feltus_base.current_user_id()) OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner'::text, 'admin'::text])))",
    check: "" },
  { name: "member_insert", permissive: "PERMISSIVE", roles: ["feltus_base_runtime"], command: "INSERT",
    using: "",
    check: "((project_id = feltus_base.current_project_id()) AND (owner_user_id = feltus_base.current_user_id()) AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner'::text, 'admin'::text, 'editor'::text]))" },
  { name: "member_select", permissive: "PERMISSIVE", roles: ["feltus_base_runtime"], command: "SELECT",
    using: "((project_id = feltus_base.current_project_id()) AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()) AND ((owner_user_id = feltus_base.current_user_id()) OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner'::text, 'admin'::text])))",
    check: "" },
  { name: "member_update", permissive: "PERMISSIVE", roles: ["feltus_base_runtime"], command: "UPDATE",
    using: "((project_id = feltus_base.current_project_id()) AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner'::text, 'admin'::text, 'editor'::text]) AND ((owner_user_id = feltus_base.current_user_id()) OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner'::text, 'admin'::text])))",
    check: "((project_id = feltus_base.current_project_id()) AND (owner_user_id = feltus_base.current_user_id()) AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner'::text, 'admin'::text, 'editor'::text]))" }
]);

// Policy sets compared independently of order and of whether the session's search_path printed the schema name.
function policyFingerprint(policies) {
  const text = value => String(value ?? "").replaceAll("feltus_base.", "");
  return policies.map(policy => [policy.name, policy.permissive, (policy.roles || []).join(","), policy.command, text(policy.using), text(policy.check)].join("\u0000"))
    .sort().join("\u0001");
}

/** Whether a restored table matches the archived definition; see PRE_0017_MODEL_POLICIES for the one allowance. */
function physicalMatches(restored, archived) {
  if (JSON.stringify(restored) === JSON.stringify(archived)) return true;
  const { policies: restoredPolicies, ...restoredRest } = restored;
  const { policies: archivedPolicies, ...archivedRest } = archived || {};
  return JSON.stringify(restoredRest) === JSON.stringify(archivedRest)
    && Array.isArray(archivedPolicies) && Array.isArray(restoredPolicies)
    && [policyFingerprint(restoredPolicies), policyFingerprint(PRE_0017_MODEL_POLICIES)].includes(policyFingerprint(archivedPolicies));
}

/**
 * Streams a model table in id order. onRow receives the row's archive line (all fields except project_id) and
 * its content form (also without owner_user_id), both as PostgreSQL's canonical jsonb text, so values such as
 * numeric and timestamptz are never re-encoded by JavaScript. Returns { count, contentSha256 }.
 */
async function scanModelRows(client, schema, table, onRow) {
  const relation = `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
  const hash = crypto.createHash("sha256");
  let count = 0;
  let after = null;
  while (true) {
    const result = await client.query(
      `SELECT base.id, (to_jsonb(base) - 'project_id')::text AS line, (to_jsonb(base) - 'project_id' - 'owner_user_id')::text AS content
         FROM ${relation} AS base WHERE ($1::uuid IS NULL OR base.id > $1::uuid) ORDER BY base.id LIMIT 1000`,
      [after]
    );
    for (const row of result.rows) {
      hash.update(count === 0 ? row.content : `\n${row.content}`);
      count++;
      if (onRow) await onRow(row.line);
    }
    if (result.rows.length < 1000) break;
    after = result.rows.at(-1).id;
  }
  return { count, contentSha256: hash.digest("hex") };
}

async function openStoredObject(storageRoot, projectId, bucketId, objectId) {
  const bucketDirectory = path.join(storageRoot, "objects", projectId, bucketId);
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return (await fs.open(path.join(bucketDirectory, objectId), "r")).createReadStream(); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const names = await fs.readdir(bucketDirectory).catch(error => (error.code === "ENOENT" ? [] : Promise.reject(error)));
    for (const name of names) {
      if (trashedObjectId(name) !== objectId) continue;
      try { return (await fs.open(path.join(bucketDirectory, name), "r")).createReadStream(); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  throw backupError("STORAGE_FILE_MISSING", "A stored file referenced by the project is missing.", 500);
}

/** A per-process limit on concurrent backup/restore work. */
function createGate(limit) {
  let active = 0;
  return async function withSlot(operation) {
    if (active >= limit) {
      throw Object.assign(backupError("BACKUP_BUSY", "Too many backup or restore operations are running. Retry shortly.", 503), { retryAfterSeconds: 30 });
    }
    active++;
    try { return await operation(); }
    finally { active--; }
  };
}

function hashingFileReader(filePath) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  const tap = new PassThrough();
  const source = createReadStream(filePath);
  source.on("data", chunk => { hash.update(chunk); size += chunk.length; });
  source.on("error", error => tap.destroy(error));
  source.pipe(tap);
  return { stream: tap, result: () => ({ sha256: hash.digest("hex"), size }) };
}

function requireArray(value, maximum) {
  if (!Array.isArray(value) || value.length > maximum) throw invalid();
  return value;
}

function requireKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
  return value;
}

/** Validates the archive's metadata against the formats this platform can restore. Never trusts archive SQL. */
function validateProjectContent(manifest, metadata, records) {
  if (manifest.format !== PROJECT_FORMAT) throw backupError("BACKUP_ARCHIVE_FORMAT", "The archive is not a FELTUS BASE project backup.");
  if (manifest.format_version !== PROJECT_FORMAT_VERSION) throw backupError("BACKUP_FORMAT_UNSUPPORTED", "The project backup uses an unsupported format version.");
  const project = metadata.get("project.json");
  if (!project || !UUID.test(project.source_project_id || "") || !UUID.test(project.source_owner_user_id || "") ||
      typeof project.name !== "string" || project.name.trim().length < 1 || project.name.length > 100 ||
      project.source_project_id !== manifest.source?.project_id) throw invalid();
  requireKeys(project, ["source_project_id", "source_owner_user_id", "name", "created_at"]);
  if (manifest.source?.owner_user_id !== project.source_owner_user_id || !UUID.test(manifest.created_by || "")) throw invalid();

  const models = requireArray(metadata.get("schema/models.json"), 1000);
  const modelNames = new Set();
  const modelColumns = new Map();
  for (const model of models) {
    if (!model || !MODEL_NAME.test(model.name || "") || RESERVED_COLUMNS.has(model.name) || modelNames.has(model.name) || model.table_name !== `m_${model.name}` ||
        !Number.isSafeInteger(model.row_count) || model.row_count < 0 || !HEX64.test(model.content_sha256 || "") || !model.physical || typeof model.physical !== "object") throw invalid();
    modelNames.add(model.name);
    const columns = requireArray(model.columns, 50);
    const seen = new Set();
    columns.forEach((column, index) => {
      if (!column || !MODEL_NAME.test(column.name || "") || RESERVED_COLUMNS.has(column.name) || seen.has(column.name) ||
          !COLUMN_TYPES.has(column.data_type) || typeof column.nullable !== "boolean" || column.ordinal !== index + 1) throw invalid();
      seen.add(column.name);
    });
    modelColumns.set(model.name, new Map(columns.map(column => [column.name, column])));
    const dataRecord = records.get(`data/${model.name}.ndjson`);
    if (!dataRecord || (model.row_count === 0) !== (dataRecord.size === 0)) throw invalid();
  }
  for (const record of records.keys()) {
    const match = /^data\/([a-z][a-z0-9_]{0,39})\.ndjson$/.exec(record);
    if (match && !modelNames.has(match[1])) throw invalid();
  }

  const relationships = requireArray(metadata.get("schema/relationships.json"), 5000);
  for (const relation of relationships) {
    const source = modelColumns.get(relation?.source_model);
    if (!source || !modelNames.has(relation.target_model) || source.get(relation.source_column)?.data_type !== "uuid" ||
        !["many_to_one", "one_to_one"].includes(relation.relation_type) || !["restrict", "cascade", "set_null"].includes(relation.on_delete)) throw invalid();
  }

  const buckets = requireArray(metadata.get("storage/buckets.json"), 1000);
  const bucketNames = new Set();
  for (const bucket of buckets) {
    if (!bucket || !BUCKET.test(bucket.name || "") || bucketNames.has(bucket.name) || typeof bucket.is_public !== "boolean" ||
        !Number.isSafeInteger(bucket.max_file_bytes) || bucket.max_file_bytes < 1 || bucket.max_file_bytes > 1024 * 1024 * 1024 ||
        !Array.isArray(bucket.allowed_mime_types) || bucket.allowed_mime_types.length > 64 ||
        bucket.allowed_mime_types.some(type => typeof type !== "string" || !MIME_PATTERN.test(type))) throw invalid();
    bucketNames.add(bucket.name);
  }

  const objects = requireArray(metadata.get("storage/objects.json"), 1_000_000);
  const objectIds = new Set();
  for (const object of objects) {
    if (!object || !UUID.test(object.source_object_id || "") || objectIds.has(object.source_object_id) || !bucketNames.has(object.bucket) ||
        !UUID.test(object.owner_user_id || "") || !Number.isSafeInteger(object.size_bytes) || object.size_bytes < 0 || !HEX64.test(object.sha256 || "") ||
        !object.metadata || typeof object.metadata !== "object" || Array.isArray(object.metadata)) throw invalid();
    try { validateObjectKey(object.object_key); validateMimeType(object.mime_type); }
    catch { throw invalid(); }
    if (validateMimeType(object.mime_type) !== object.mime_type) throw invalid();
    const file = records.get(`storage/files/${object.source_object_id}`);
    if (!file || file.size !== object.size_bytes || file.sha256 !== object.sha256) throw invalid();
    objectIds.add(object.source_object_id);
  }
  for (const record of records.keys()) {
    const match = /^storage\/files\/(.+)$/.exec(record);
    if (match && !objectIds.has(match[1])) throw invalid();
  }

  const members = requireArray(metadata.get("access/memberships.json"), 10000);
  const memberIds = new Set();
  for (const member of members) {
    if (!member || !UUID.test(member.user_id || "") || memberIds.has(member.user_id) ||
        !["owner", "admin", "editor", "viewer"].includes(member.role) ||
        !["active", "invited", "suspended"].includes(member.status) ||
        typeof member.email !== "string" || member.email.length > 254) throw invalid();
    requireKeys(member, ["user_id", "email", "role", "status", "created_at"]);
    memberIds.add(member.user_id);
  }
  if (!members.some(member => member.role === "owner" && member.user_id === project.source_owner_user_id)) throw invalid();

  const apiKeys = requireArray(metadata.get("access/api-keys.json"), 10000);
  const allowedScopes = new Set(["data:read", "data:write", "schema:read", "schema:write", "auth:signup", "storage:read", "storage:write", "realtime:subscribe", "project:admin", "*"]);
  for (const key of apiKeys) {
    if (!key || typeof key.name !== "string" || key.name.length < 1 || key.name.length > 100 ||
        !["public", "service"].includes(key.key_type) || !Array.isArray(key.scopes) || key.scopes.length > 12 ||
        key.scopes.some(scope => typeof scope !== "string" || !allowedScopes.has(scope))) throw invalid();
    requireKeys(key, ["name", "key_type", "scopes", "created_at", "expires_at", "revoked_at"]);
  }
  const roles = metadata.get("access/roles.json");
  if (JSON.stringify(roles) !== JSON.stringify(ROLE_DEFINITIONS)) throw invalid();
  const modelSummary = requireArray(manifest.models, 1000);
  if (modelSummary.length !== models.length || modelSummary.some((entry, index) =>
      !entry || entry.name !== models[index].name || entry.row_count !== models[index].row_count || entry.content_sha256 !== models[index].content_sha256)) throw invalid();
  const expectedCounts = {
    models: models.length,
    rows: models.reduce((sum, model) => sum + model.row_count, 0),
    relationships: relationships.length,
    buckets: buckets.length,
    objects: objects.length,
    object_bytes: objects.reduce((sum, object) => sum + object.size_bytes, 0),
    members: members.length,
    api_keys: apiKeys.length
  };
  if (!manifest.counts || Object.keys(expectedCounts).some(key => manifest.counts[key] !== expectedCounts[key]) ||
      Object.keys(manifest.counts).some(key => !Object.hasOwn(expectedCounts, key))) throw invalid();
  if (!Array.isArray(manifest.excluded) || !manifest.excluded.includes("account password hashes") ||
      !manifest.excluded.includes("sessions and refresh tokens") || !manifest.excluded.includes("API key secrets and hashes") ||
      !manifest.excluded.includes("SMTP and database connection settings")) throw invalid();
  return { project, models, relationships, buckets, objects, members, apiKeys };
}

async function* ndjsonBatches(filePath) {
  const lines = readline.createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
  let batch = [];
  let bytes = 0;
  for await (const line of lines) {
    if (!line) throw invalid();
    if (line.length > MAX_ROW_LINE_BYTES || line[0] !== "{") throw invalid();
    batch.push(line);
    bytes += line.length;
    if (batch.length >= ROW_BATCH || bytes >= ROW_BATCH_BYTES) {
      yield batch;
      batch = [];
      bytes = 0;
    }
  }
  if (batch.length) yield batch;
}

function sqlCode(error) {
  return typeof error?.code === "string" ? error.code : "";
}

export function createProjectBackupService({ database, env = process.env, storageRoot = resolveStorageRoot(env), backupRoot = resolveBackupRoot(env), logger = console, maxConcurrent = 2, retainCount = null, maxImportBytes = null } = {}) {
  const projectsRoot = path.join(path.resolve(backupRoot), "projects");
  const withSlot = createGate(maxConcurrent);
  const retain = retainCount ?? Math.min(Math.max(Number.parseInt(env.BASE_PROJECT_BACKUP_RETAIN_COUNT || "10", 10) || 10, 1), 1000);
  const importLimit = maxImportBytes ?? Math.min(Math.max(Number.parseInt(env.BASE_PROJECT_ARCHIVE_MAX_BYTES || String(1024 ** 3), 10) || 1024 ** 3, 1024), 64 * 1024 ** 3);

  function masterKey() {
    return loadBackupKey(env);
  }

  function archivePath(projectId, backupId) {
    if (!UUID.test(projectId) || !UUID.test(backupId)) throw invalid();
    return path.join(projectsRoot, projectId, `${backupId}.fbproj`);
  }

  async function withJobLock(id, operation) {
    const lock = await database.holdAdvisoryLock(jobLockKey(id), { shared: false, wait: false });
    if (!lock) throw backupError("BACKUP_JOB_CONFLICT", "The backup job is already running.", 409);
    try { return await operation(); }
    finally { await lock.release(); }
  }

  /** Reads and validates an encrypted project archive into stagingRoot (metadata, data files, storage files). */
  async function stageArchive(filePath, stagingRoot, { keepFiles = true } = {}) {
    const key = masterKey();
    const reader = hashingFileReader(filePath);
    const metadataChunks = new Map();
    const { records, manifest } = await readArchive(reader.stream.pipe(createDecryptStream({ masterKey: key, kind: "project" })), {
      allowlist: PROJECT_ALLOWLIST,
      maxManifestBytes: MAX_METADATA_BYTES,
      openEntry: async (entryPath, segments) => {
        if (METADATA_ENTRIES.has(entryPath)) {
          const chunks = [];
          let bytes = 0;
          metadataChunks.set(entryPath, chunks);
          return {
            async write(chunk) {
              bytes += chunk.length;
              if (bytes > MAX_METADATA_BYTES) throw backupError("BACKUP_ARCHIVE_TOO_LARGE", "The backup archive exceeds the allowed size.", 413);
              chunks.push(Buffer.from(chunk));
            },
            async close() {},
            async abort() {}
          };
        }
        if (!keepFiles) return null;
        const target = path.join(stagingRoot, ...segments);
        if (!isInside(stagingRoot, target)) throw backupError("BACKUP_ARCHIVE_PATH_INVALID", "The backup archive contains an unsafe path.");
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        const handle = await fs.open(target, "wx", 0o600);
        let open = true;
        return {
          async write(chunk) {
            let offset = 0;
            while (offset < chunk.length) offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
          },
          async close() { if (open) { open = false; await handle.sync(); await handle.close(); } },
          async abort() { if (open) { open = false; await handle.close().catch(() => {}); } await fs.rm(target, { force: true }); }
        };
      }
    });
    assertManifestEntries(manifest, records);
    const metadata = new Map();
    for (const [entryPath, chunks] of metadataChunks) {
      try { metadata.set(entryPath, JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { throw invalid(); }
    }
    for (const required of ["project.json", "schema/models.json", "schema/relationships.json", "storage/buckets.json", "storage/objects.json", "access/memberships.json", "access/api-keys.json", "access/roles.json"]) {
      if (!metadata.has(required)) throw invalid();
    }
    const content = validateProjectContent(manifest, metadata, records);
    return { manifest, records, content, archive: reader.result() };
  }

  async function checkCompatibility(client, manifest) {
    const current = (await client.query("SELECT name, checksum FROM feltus_base.schema_version()")).rows;
    const known = new Map(current.map(row => [row.name, row.checksum]));
    const archived = Array.isArray(manifest.platform?.migrations) ? manifest.platform.migrations : null;
    if (!archived || archived.some(entry => !entry || known.get(entry.name) !== entry.checksum)) {
      throw backupError("BACKUP_SCHEMA_INCOMPATIBLE", "The project backup was created by an incompatible FELTUS BASE schema version.");
    }
  }

  async function createBackup({ actorId, projectId, kind = "manual" }) {
    return withSlot(() => createBackupUnlimited({ actorId, projectId, kind }));
  }

  async function createBackupUnlimited({ actorId, projectId, kind, restoreId = null }) {
    const key = masterKey();
    const backupId = crypto.randomUUID();
    return withJobLock(backupId, async () => {
      let begun;
      try {
        begun = await database.withProjectTransaction({ userId: actorId, projectId, deletionBackup: kind === "pre_delete", restoreId }, client =>
          client.query("SELECT * FROM feltus_base.begin_project_backup($1, $2, $3)", [backupId, projectId, kind]));
      } catch (error) {
        if (sqlCode(error) === "23505") throw backupError("BACKUP_IN_PROGRESS", "A backup of this project is already running.", 409);
        throw error;
      }
      const project = begun.rows[0];
      const directory = await ensurePrivateDirectory(path.join(projectsRoot, projectId));
      const finalPath = archivePath(projectId, backupId);
      const partialPath = `${finalPath}.partial`;
      let fence = null;
      let encrypt = null;
      let fileDone = null;
      let completed = false;
      try {
        fence = await database.holdAdvisoryLock(STORAGE_FENCE_KEY, { shared: true });
        encrypt = createEncryptStream({ masterKey: key, kind: "project" });
        fileDone = pipeline(encrypt, createWriteStream(partialPath, { flags: "wx", mode: 0o600 }));
        fileDone.catch(() => {});
        const writer = createArchiveWriter(encrypt, { allowlist: PROJECT_ALLOWLIST });
        const createdAt = new Date();

        const snapshot = await database.withProjectTransaction({ userId: actorId, projectId, isolation: "repeatable read", readOnly: true, deletionBackup: kind === "pre_delete", restoreId }, async client => {
          await client.query("SET LOCAL TimeZone = 'UTC'");
          await client.query("SET LOCAL statement_timeout = '120s'");
          const migrations = (await client.query("SELECT name, checksum FROM feltus_base.schema_version()")).rows;
          const projectRow = (await client.query("SELECT id, name, schema_name, created_at FROM feltus_base.projects WHERE id = $1", [projectId])).rows[0];
          if (!projectRow) throw backupError("PROJECT_NOT_FOUND", "Project not found.", 404);
          const modelRows = (await client.query(
            "SELECT model.id, model.name, model.table_name, model.created_at FROM feltus_base.models AS model WHERE model.project_id = $1 ORDER BY model.name", [projectId])).rows;
          const columnRows = (await client.query(
            "SELECT model_column.model_id, model_column.name, model_column.data_type, model_column.nullable, model_column.ordinal FROM feltus_base.model_columns AS model_column JOIN feltus_base.models AS model ON model.id = model_column.model_id WHERE model.project_id = $1 ORDER BY model_column.model_id, model_column.ordinal", [projectId])).rows;
          const relationshipRows = (await client.query(
            "SELECT source.name AS source_model, relation.source_column, target.name AS target_model, relation.relation_type, relation.on_delete FROM feltus_base.model_relationships AS relation JOIN feltus_base.models AS source ON source.id = relation.source_model_id JOIN feltus_base.models AS target ON target.id = relation.target_model_id WHERE relation.project_id = $1 ORDER BY source.name, relation.source_column", [projectId])).rows;
          const bucketRows = (await client.query(
            "SELECT id, name, is_public, max_file_bytes, allowed_mime_types, created_at FROM feltus_base.storage_buckets WHERE project_id = $1 ORDER BY name", [projectId])).rows;
          const objectRows = (await client.query(
            "SELECT object.id, object.bucket_id, bucket.name AS bucket, object.object_key, object.owner_user_id, object.mime_type, object.size_bytes, object.sha256, object.metadata, object.created_at, object.updated_at FROM feltus_base.storage_objects AS object JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id WHERE object.project_id = $1 ORDER BY bucket.name, object.object_key", [projectId])).rows;
          const memberRows = (await client.query("SELECT user_id, email, role, status, created_at FROM feltus_base.list_project_members($1)", [projectId])).rows;
          const keyRows = (await client.query("SELECT name, key_type, scopes, created_at, expires_at, revoked_at FROM feltus_base.list_api_keys($1)", [projectId])).rows;

          const models = [];
          for (const model of modelRows) {
            const physical = await describeModelTable(client, projectRow.schema_name, model.table_name);
            const lines = [];
            let pendingBytes = 0;
            const dataStream = new PassThrough();
            const entry = writer.addStream(`data/${model.name}.ndjson`, dataStream);
            entry.catch(() => {});
            let first = true;
            let scan;
            try {
              scan = await scanModelRows(client, projectRow.schema_name, model.table_name, async line => {
                lines.push(first ? line : `\n${line}`);
                first = false;
                pendingBytes += line.length;
                if (pendingBytes > 256 * 1024) {
                  if (!dataStream.write(lines.splice(0).join(""))) await new Promise(resolve => dataStream.once("drain", resolve));
                  pendingBytes = 0;
                }
              });
              if (lines.length) dataStream.write(lines.join(""));
              dataStream.end();
            } catch (error) {
              dataStream.destroy(error);
              throw error;
            }
            const record = await entry;
            models.push({
              name: model.name,
              table_name: model.table_name,
              created_at: model.created_at,
              columns: columnRows.filter(column => column.model_id === model.id).map(column => ({ name: column.name, data_type: column.data_type, nullable: column.nullable, ordinal: column.ordinal })),
              row_count: scan.count,
              content_sha256: scan.contentSha256,
              data_sha256: record.sha256,
              physical
            });
          }
          return { migrations, projectRow, models, relationshipRows, bucketRows, objectRows, memberRows, keyRows };
        });

        let objectBytes = 0;
        for (const object of snapshot.objectRows) {
          const record = await writer.addStream(`storage/files/${object.id}`, await openStoredObject(storageRoot, projectId, object.bucket_id, object.id));
          if (record.size !== Number(object.size_bytes) || record.sha256 !== object.sha256.trim()) {
            throw backupError("STORAGE_INTEGRITY_FAILURE", "A stored file does not match its recorded checksum.", 500);
          }
          objectBytes += record.size;
        }
        await fence.release();
        fence = null;

        const sourceOwner = project.owner_user_id;
        await writer.addBuffer("project.json", JSON.stringify({
          source_project_id: projectId, name: snapshot.projectRow.name, created_at: snapshot.projectRow.created_at, source_owner_user_id: sourceOwner
        }, null, 2));
        await writer.addBuffer("schema/models.json", JSON.stringify(snapshot.models, null, 2));
        await writer.addBuffer("schema/relationships.json", JSON.stringify(snapshot.relationshipRows, null, 2));
        await writer.addBuffer("storage/buckets.json", JSON.stringify(snapshot.bucketRows.map(bucket => ({
          name: bucket.name, is_public: bucket.is_public, max_file_bytes: Number(bucket.max_file_bytes), allowed_mime_types: bucket.allowed_mime_types, created_at: bucket.created_at
        })), null, 2));
        await writer.addBuffer("storage/objects.json", JSON.stringify(snapshot.objectRows.map(object => ({
          source_object_id: object.id, bucket: object.bucket, object_key: object.object_key, owner_user_id: object.owner_user_id,
          mime_type: object.mime_type, size_bytes: Number(object.size_bytes), sha256: object.sha256.trim(), metadata: object.metadata,
          created_at: object.created_at, updated_at: object.updated_at
        })), null, 2));
        await writer.addBuffer("access/memberships.json", JSON.stringify(snapshot.memberRows.map(member => ({
          user_id: member.user_id, email: member.email, role: member.role, status: member.status, created_at: member.created_at
        })), null, 2));
        await writer.addBuffer("access/api-keys.json", JSON.stringify(snapshot.keyRows.map(credential => ({
          name: credential.name, key_type: credential.key_type, scopes: credential.scopes, created_at: credential.created_at,
          expires_at: credential.expires_at, revoked_at: credential.revoked_at
        })), null, 2));
        await writer.addBuffer("access/roles.json", JSON.stringify(ROLE_DEFINITIONS, null, 2));

        const counts = {
          models: snapshot.models.length,
          rows: snapshot.models.reduce((sum, model) => sum + model.row_count, 0),
          relationships: snapshot.relationshipRows.length,
          buckets: snapshot.bucketRows.length,
          objects: snapshot.objectRows.length,
          object_bytes: objectBytes,
          members: snapshot.memberRows.length,
          api_keys: snapshot.keyRows.length
        };
        const manifest = {
          format: PROJECT_FORMAT,
          format_version: PROJECT_FORMAT_VERSION,
          backup_id: backupId,
          kind,
          created_at: createdAt.toISOString(),
          completed_at: new Date().toISOString(),
          created_by: actorId,
          source: { project_id: projectId, name: snapshot.projectRow.name, owner_user_id: sourceOwner },
          platform: { application: "feltus-base", application_version: APPLICATION_VERSION, migrations: snapshot.migrations, migration_head: snapshot.migrations.at(-1)?.name || null },
          counts,
          models: snapshot.models.map(model => ({ name: model.name, row_count: model.row_count, content_sha256: model.content_sha256 })),
          excluded: ["account password hashes", "sessions and refresh tokens", "email verification and reset tokens", "API key secrets and hashes",
            "platform credentials, peppers, signing and encryption keys", "SMTP and database connection settings", "other projects and platform administration"],
          entries: writer.entries()
        };
        await writer.finish(manifest);
        encrypt.end();
        await fileDone;
        const handle = await fs.open(partialPath, "r+");
        try { await handle.sync(); } finally { await handle.close(); }

        // Integrity verification: decrypt and check every record, entry and the manifest before marking complete.
        const verify = await stageArchive(partialPath, null, { keepFiles: false });
        if (verify.manifest.backup_id !== backupId) throw backupError("BACKUP_VERIFICATION_FAILED", "The backup failed verification.", 500);
        await fs.rename(partialPath, finalPath);
        const summary = { counts, models: manifest.models.length, migration_head: manifest.platform.migration_head };
        await database.withProjectTransaction({ userId: actorId, projectId, restoreId }, client => client.query(
          "SELECT feltus_base.complete_project_backup($1, $2, $3, $4, $5, $6::jsonb)",
          [backupId, path.basename(finalPath), verify.archive.sha256, verify.archive.size, PROJECT_FORMAT_VERSION, JSON.stringify(summary)]
        ));
        completed = true;
        if (kind === "manual" || kind === "pre_restore") await applyRetention({ actorId, projectId }).catch(() => {});
        void directory;
        return { id: backupId, project_id: projectId, kind, status: "verified", size_bytes: verify.archive.size, archive_sha256: verify.archive.sha256, counts };
      } catch (error) {
        encrypt?.destroy();
        await fileDone?.catch(() => {});
        await database.withProjectTransaction({ userId: actorId, projectId, restoreId }, client =>
          client.query("SELECT feltus_base.fail_project_backup($1, $2)", [backupId, sqlCode(error).replace(/[^A-Z0-9_]/g, "") || "BACKUP_FAILED"])
        ).catch(() => {});
        throw error;
      } finally {
        if (fence) await fence.release().catch(() => {});
        if (!completed) await fs.rm(partialPath, { force: true }).catch(() => {});
      }
    });
  }

  async function applyRetention({ actorId, projectId }) {
    const listed = await database.withProjectTransaction({ userId: actorId, projectId }, client =>
      client.query("SELECT id, kind, status FROM feltus_base.list_project_backups($1)", [projectId]));
    const eligible = listed.rows.filter(row => row.status === "verified" && (row.kind === "manual" || row.kind === "pre_restore"));
    for (const row of eligible.slice(retain)) {
      const expired = await database.withProjectTransaction({ userId: actorId, projectId }, client =>
        client.query("SELECT feltus_base.expire_project_backup($1) AS expired", [row.id]));
      if (expired.rows[0]?.expired === true) await fs.rm(archivePath(projectId, row.id), { force: true });
    }
  }

  async function listBackups({ actorId, projectId }) {
    const result = await database.withProjectTransaction({ userId: actorId, projectId }, client =>
      client.query("SELECT id, kind, status, size_bytes, archive_sha256, format_version, error_code, created_by, created_at, verified_at, manifest FROM feltus_base.list_project_backups($1)", [projectId]));
    return result.rows.map(row => ({ ...row, size_bytes: row.size_bytes === null ? null : Number(row.size_bytes), summary: row.manifest, manifest: undefined }));
  }

  async function listDeletedProjectBackups({ actorId }) {
    const result = await database.withUserTransaction({ userId: actorId }, client => client.query("SELECT * FROM feltus_base.list_deleted_project_backups()"));
    return result.rows.map(row => ({ ...row, size_bytes: row.size_bytes === null ? null : Number(row.size_bytes) }));
  }

  async function getBackup({ actorId, backupId }) {
    if (!UUID.test(backupId || "")) return null;
    const result = await database.withUserTransaction({ userId: actorId }, client =>
      client.query("SELECT * FROM feltus_base.get_accessible_backup($1)", [backupId]));
    return result.rows[0] || null;
  }

  async function openArchive({ actorId, backupId }) {
    const backup = await getBackup({ actorId, backupId });
    if (!backup) return null;
    const filePath = archivePath(backup.project_id, backup.id);
    const handle = await fs.open(filePath, "r").catch(error => {
      if (error.code === "ENOENT") throw backupError("BACKUP_ARCHIVE_MISSING", "The backup archive is no longer available.", 410);
      throw error;
    });
    const stat = await handle.stat();
    if (stat.size !== Number(backup.size_bytes)) {
      await handle.close();
      throw backupError("BACKUP_ARCHIVE_CORRUPT", "The stored backup archive does not match its record.", 500);
    }
    await handle.close();
    const hash = crypto.createHash("sha256");
    for await (const chunk of createReadStream(filePath)) hash.update(chunk);
    if (hash.digest("hex") !== String(backup.archive_sha256).trim()) {
      throw backupError("BACKUP_ARCHIVE_CORRUPT", "The stored backup archive does not match its record.", 500);
    }
    return { backup, size: stat.size, stream: createReadStream(filePath) };
  }

  async function verifyArchive({ archivePath: filePath }) {
    const resolvedPath = path.resolve(filePath || "");
    const stat = await fs.stat(resolvedPath).catch(error => {
      if (error.code === "ENOENT") throw backupError("BACKUP_ARCHIVE_MISSING", "The backup archive could not be found.", 404);
      throw error;
    });
    if (!stat.isFile() || stat.size > importLimit) throw backupError("BACKUP_ARCHIVE_TOO_LARGE", "The backup archive exceeds the allowed size.", 413);
    const staged = await stageArchive(resolvedPath, null, { keepFiles: false });
    await database.withTransaction({}, client => checkCompatibility(client, staged.manifest));
    return {
      verified: true,
      id: staged.manifest.backup_id,
      created_at: staged.manifest.created_at,
      source: { project_id: staged.content.project.source_project_id, name: staged.content.project.name },
      counts: staged.manifest.counts,
      excluded: staged.manifest.excluded,
      archive: staged.archive
    };
  }

  /** Accepts an uploaded archive, validates it completely, then registers it if the uploader may restore it. */
  async function importArchive({ actorId, source, declaredLength = null }) {
    return withSlot(async () => {
      if (declaredLength !== null && declaredLength > importLimit) throw backupError("BACKUP_ARCHIVE_TOO_LARGE", "The backup archive exceeds the allowed size.", 413);
      const incoming = await ensurePrivateDirectory(path.join(projectsRoot, ".incoming"));
      const uploadPath = path.join(incoming, `${crypto.randomUUID()}.upload`);
      let moved = null;
      try {
        const handle = await fs.open(uploadPath, "wx", 0o600);
        let size = 0;
        try {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > importLimit) throw backupError("BACKUP_ARCHIVE_TOO_LARGE", "The backup archive exceeds the allowed size.", 413);
            let offset = 0;
            while (offset < chunk.length) offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
          }
          await handle.sync();
        } finally {
          await handle.close();
        }
        const staged = await stageArchive(uploadPath, null, { keepFiles: false });
        await database.withUserTransaction({ userId: actorId }, client => checkCompatibility(client, staged.manifest));
        const backupId = crypto.randomUUID();
        const sourceProjectId = staged.content.project.source_project_id;
        await ensurePrivateDirectory(path.join(projectsRoot, sourceProjectId));
        moved = archivePath(sourceProjectId, backupId);
        await fs.rename(uploadPath, moved);
        const summary = { counts: staged.manifest.counts, models: staged.manifest.models?.length ?? 0, migration_head: staged.manifest.platform?.migration_head ?? null, original_backup_id: staged.manifest.backup_id };
        try {
          await database.withUserTransaction({ userId: actorId }, client => client.query(
            "SELECT feltus_base.register_imported_backup($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)",
            [backupId, sourceProjectId, staged.content.project.name.trim(), staged.content.project.source_owner_user_id,
              path.basename(moved), staged.archive.sha256, staged.archive.size, PROJECT_FORMAT_VERSION, JSON.stringify(summary)]
          ));
        } catch (error) {
          if (sqlCode(error) === "42501") throw backupError("BACKUP_IMPORT_DENIED", "You are not allowed to import this project backup.", 403);
          throw error;
        }
        moved = null;
        return { id: backupId, project_id: sourceProjectId, kind: "import", status: "verified", size_bytes: staged.archive.size, archive_sha256: staged.archive.sha256, counts: staged.manifest.counts };
      } finally {
        await fs.rm(uploadPath, { force: true }).catch(() => {});
        if (moved) await fs.rm(moved, { force: true }).catch(() => {});
      }
    });
  }

  async function restore({ actorId, backupId, mode = "new_project", targetProjectId = null, name = null, confirmTargetProjectId = null, confirmProjectName = null, replaceExistingData = false, restoreMembers = false }) {
    if (!["new_project", "into_empty", "replace"].includes(mode)) throw backupError("RESTORE_MODE_INVALID", "Restore mode must be new_project, into_empty or replace.");
    if (mode !== "new_project" && !UUID.test(targetProjectId || "")) throw backupError("RESTORE_TARGET_REQUIRED", "A target project is required for this restore mode.");
    if (mode === "new_project" && targetProjectId) throw backupError("RESTORE_TARGET_INVALID", "A new-project restore does not take a target project.");
    if (mode === "into_empty" && confirmTargetProjectId !== targetProjectId) {
      throw backupError("RESTORE_CONFIRMATION_REQUIRED", "Restoring into an existing project requires confirm_target_project_id to match the target.");
    }
    if (name !== null && (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 100)) throw backupError("PROJECT_INVALID", "Project name must contain 1 to 100 characters.");
    return withSlot(() => restoreUnlimited({ actorId, backupId, mode, targetProjectId, name, confirmProjectName, replaceExistingData, restoreMembers: restoreMembers === true }));
  }

  async function restoreUnlimited({ actorId, backupId, mode, targetProjectId, name, confirmProjectName, replaceExistingData, restoreMembers }) {
    const backup = await getBackup({ actorId, backupId });
    if (!backup) throw backupError("BACKUP_NOT_FOUND", "Backup not found.", 404);
    const restoreId = crypto.randomUUID();
    return withJobLock(restoreId, async () => {
      let begun;
      try {
        const beginRestore = client => client.query("SELECT * FROM feltus_base.begin_project_restore($1, $2, $3, $4)", [restoreId, backupId, mode, targetProjectId]);
        begun = mode === "new_project"
          ? await database.withUserTransaction({ userId: actorId }, beginRestore)
          : await database.withProjectTransaction({ userId: actorId, projectId: targetProjectId, projectLock: "exclusive", restoreId }, beginRestore);
      } catch (error) {
        if (sqlCode(error) === "23505") throw backupError("RESTORE_IN_PROGRESS", "A restore into this project is already running.", 409);
        throw error;
      }
      const targetName = begun.rows[0].target_project_name;
      const fail = async error => {
        await database.withUserTransaction({ userId: actorId }, client =>
          client.query("SELECT feltus_base.fail_project_restore($1, $2)", [restoreId, sqlCode(error).replace(/[^A-Z0-9_]/g, "") || "RESTORE_FAILED"])
        ).catch(() => {});
      };
      const staging = path.join(storageRoot, ".tmp", `restore-${restoreId}`);
      const placed = [];
      let oldFiles = [];
      let committedProjectId = null; // set immediately before COMMIT; files are then left to the sweep, never deleted
      try {
        if (mode === "replace" && (confirmProjectName !== targetName || replaceExistingData !== true)) {
          throw backupError("RESTORE_CONFIRMATION_REQUIRED", "Replacing a project requires confirm_project_name to match the target project's name and replace_existing_data: true.");
        }
        await fs.mkdir(path.join(storageRoot, ".tmp"), { recursive: true, mode: 0o700 });
        await fs.mkdir(staging, { mode: 0o700 });
        const staged = await stageArchive(archivePath(backup.project_id, backup.id), staging);
        if (staged.archive.sha256 !== backup.archive_sha256 || staged.archive.size !== Number(backup.size_bytes)) {
          throw backupError("BACKUP_ARCHIVE_CORRUPT", "The stored backup archive does not match its record.", 500);
        }
        await database.withUserTransaction({ userId: actorId }, client => checkCompatibility(client, staged.manifest));
        const { content, manifest } = staged;

        let preRestoreBackup = null;
        if (mode === "replace") {
          preRestoreBackup = await createBackupUnlimited({ actorId, projectId: targetProjectId, kind: "pre_restore", restoreId });
          await database.withProjectTransaction({ userId: actorId, projectId: targetProjectId, restoreId }, client =>
            client.query("SELECT feltus_base.restore_record_pre_backup($1, $2)", [restoreId, preRestoreBackup.id]));
        }

        const report = await database.withTransaction({ userId: actorId, projectId: mode === "new_project" ? null : targetProjectId, restoreId: mode === "new_project" ? null : restoreId, requireUser: true }, async client => {
          await client.query("SET LOCAL TimeZone = 'UTC'");
          await client.query("SET LOCAL statement_timeout = '120s'");
          let projectId = targetProjectId;
          if (mode === "new_project") {
            const projectName = (name ?? `${content.project.name} (restored)`).trim().slice(0, 100);
            projectId = (await client.query("SELECT * FROM feltus_base.create_project($1)", [projectName])).rows[0].project_id;
            await client.query("SELECT set_config('feltus_base.project_id', $1, true)", [projectId]);
            await client.query("SELECT feltus_base.restore_attach_target($1)", [restoreId]);
          }
          oldFiles = (await client.query("SELECT * FROM feltus_base.restore_prepare_target($1)", [restoreId])).rows;
          const schemaName = (await client.query("SELECT schema_name FROM feltus_base.projects WHERE id = $1", [projectId])).rows[0].schema_name;

          const created = new Map();
          for (const model of content.models) {
            const columns = model.columns.map(column => ({ name: column.name, type: column.data_type, nullable: column.nullable }));
            const row = (await client.query("SELECT * FROM feltus_base.create_model($1, $2::jsonb)", [model.name, JSON.stringify(columns)])).rows[0];
            created.set(model.name, row);
          }
          for (const model of content.models) {
            let inserted = 0;
            if (model.row_count > 0) {
              for await (const batch of ndjsonBatches(path.join(staging, "data", `${model.name}.ndjson`))) {
                const result = await client.query("SELECT feltus_base.restore_model_rows($1, $2, $3::jsonb) AS inserted", [restoreId, created.get(model.name).model_id, `[${batch.join(",")}]`]);
                inserted += result.rows[0].inserted;
              }
            }
            if (inserted !== model.row_count) throw backupError("RESTORE_VERIFICATION_FAILED", "Restored row counts do not match the backup.", 500);
          }
          for (const relation of content.relationships) {
            await client.query("SELECT * FROM feltus_base.create_relationship($1, $2, $3, $4, $5)", [
              created.get(relation.source_model).model_id, relation.source_column, created.get(relation.target_model).model_id, relation.relation_type, relation.on_delete
            ]);
          }
          for (const bucket of content.buckets) {
            await client.query(
              "INSERT INTO feltus_base.storage_buckets(project_id, name, is_public, max_file_bytes, allowed_mime_types, created_at) VALUES ($1, $2, $3, $4, $5::text[], COALESCE($6::timestamptz, now()))",
              [projectId, bucket.name, bucket.is_public, bucket.max_file_bytes, bucket.allowed_mime_types, bucket.created_at ?? null]
            );
          }
          for (let index = 0; index < content.objects.length; index += 500) {
            const slice = content.objects.slice(index, index + 500);
            const mapping = (await client.query("SELECT * FROM feltus_base.restore_storage_objects($1, $2::jsonb)", [restoreId, JSON.stringify(slice)])).rows;
            if (mapping.length !== slice.length) throw backupError("RESTORE_VERIFICATION_FAILED", "Restored file records do not match the backup.", 500);
            for (const entry of mapping) {
              const from = path.join(staging, "storage", "files", entry.source_object_id);
              const directory = path.join(storageRoot, "objects", projectId, entry.bucket_id);
              await fs.mkdir(directory, { recursive: true, mode: 0o700 });
              const to = path.join(directory, entry.object_id);
              await fs.rename(from, to);
              placed.push(to);
            }
          }
          let members = [];
          if (restoreMembers) {
            members = (await client.query("SELECT * FROM feltus_base.restore_project_members($1, $2::jsonb)", [restoreId, JSON.stringify(content.members.map(member => ({ user_id: member.user_id, role: member.role, status: member.status })))])).rows;
          }

          // Verify before commit: rows (count and canonical content), physical schema and storage records.
          for (const model of content.models) {
            const table = created.get(model.name).table_name;
            const scan = await scanModelRows(client, schemaName, table, null);
            if (scan.count !== model.row_count || scan.contentSha256 !== model.content_sha256) {
              throw backupError("RESTORE_VERIFICATION_FAILED", "Restored rows do not match the backup.", 500);
            }
            const physical = await describeModelTable(client, schemaName, table);
            if (!physicalMatches(physical, model.physical)) {
              throw backupError("RESTORE_SCHEMA_MISMATCH", "The restored schema does not match the backup's table definitions.", 409);
            }
          }
          const storageTotals = (await client.query(
            "SELECT count(*)::integer AS objects, COALESCE(sum(size_bytes), 0)::bigint AS bytes FROM feltus_base.storage_objects WHERE project_id = $1", [projectId])).rows[0];
          if (storageTotals.objects !== content.objects.length || Number(storageTotals.bytes) !== content.objects.reduce((sum, object) => sum + object.size_bytes, 0)) {
            throw backupError("RESTORE_VERIFICATION_FAILED", "Restored file records do not match the backup.", 500);
          }
          const summary = {
            project_id: projectId,
            mode,
            backup_id: backupId,
            pre_restore_backup_id: preRestoreBackup?.id ?? null,
            counts: { models: content.models.length, rows: content.models.reduce((sum, model) => sum + model.row_count, 0), relationships: content.relationships.length, buckets: content.buckets.length, objects: content.objects.length },
            members: restoreMembers ? { restored: members.filter(member => member.restored).length, skipped: members.filter(member => !member.restored).length } : { restored: 0, skipped: content.members.length, reason: "not_requested" },
            api_keys: "not_restored_reissue_required",
            source_backup_created_at: manifest.created_at
          };
          await client.query("SELECT feltus_base.complete_project_restore($1, $2::jsonb)", [restoreId, JSON.stringify(summary)]);
          committedProjectId = projectId;
          return summary;
        });

        // After commit: the replaced project's previous files are unreferenced. Remove them unless a backup holds the
        // storage fence, in which case the storage sweep removes them later.
        if (oldFiles.length) {
          await removeWhenUnfenced(database, async () => {
            for (const file of oldFiles) await fs.rm(path.join(storageRoot, "objects", file.project_id, file.bucket_id, file.object_id), { force: true });
          }).catch(() => logger.error?.("FELTUS BASE left replaced files for the storage sweep."));
        }
        logger.info?.("FELTUS BASE project restore completed.", { restore_id: restoreId, project_id: committedProjectId, mode });
        return { id: restoreId, status: "completed", ...report };
      } catch (error) {
        // Compensation: the database transaction rolled back, so files placed for it are unreferenced.
        if (!committedProjectId) for (const file of placed) await fs.rm(file, { force: true }).catch(() => {});
        await fail(error);
        throw error;
      } finally {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  async function getRestore({ actorId, restoreId }) {
    if (!UUID.test(restoreId || "")) return null;
    const result = await database.withUserTransaction({ userId: actorId }, client => client.query(
      "SELECT id, backup_id, mode, target_project_id, pre_restore_backup_id, status, error_code, report, created_at, completed_at FROM feltus_base.project_restores WHERE id = $1", [restoreId]));
    return result.rows[0] || null;
  }

  /**
   * Marks backups and restores whose worker has gone (its advisory lock is free) as failed and removes their
   * partial archives. Restore staging directories are removed by the storage sweep.
   */
  async function recoverInterrupted() {
    const running = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.list_running_backup_jobs()"));
    const recovered = [];
    for (const job of running.rows) {
      const lock = await database.holdAdvisoryLock(jobLockKey(job.id), { shared: false, wait: false });
      if (!lock) continue;
      try {
        const result = await database.withTransaction({}, client => client.query("SELECT feltus_base.fail_interrupted_backup_job($1, $2) AS failed", [job.kind, job.id]));
        if (result.rows[0]?.failed === true) {
          recovered.push({ kind: job.kind, id: job.id });
          if (job.kind === "backup" && UUID.test(job.project_id || "")) {
            await fs.rm(`${archivePath(job.project_id, job.id)}.partial`, { force: true }).catch(() => {});
            await fs.rm(archivePath(job.project_id, job.id), { force: true }).catch(() => {});
          }
          if (job.kind === "restore") await fs.rm(path.join(storageRoot, ".tmp", `restore-${job.id}`), { recursive: true, force: true }).catch(() => {});
        }
      } finally {
        await lock.release();
      }
    }
    const staleDeletions = await database.withTransaction({}, client => client.query("SELECT project_id FROM feltus_base.recover_stale_project_deletions()"));
    recovered.push(...staleDeletions.rows.map(row => ({ kind: "project_deletion", id: row.project_id })));
    return recovered;
  }

  return Object.freeze({ createBackup, listBackups, listDeletedProjectBackups, getBackup, openArchive, verifyArchive, importArchive, restore, getRestore, recoverInterrupted, archivePath });
}
