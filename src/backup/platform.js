import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { connectAdminClient, databaseConnectionSettings } from "../database/pool.js";
import { migrationCompatibility } from "../database/migration-files.js";
import { resolveStorageRoot } from "../storage/local-store.js";
import { STORAGE_FENCE_KEY, trashedObjectId } from "../storage/maintenance.js";
import {
  assertManifestEntries,
  backupError,
  backupKeyId,
  createArchiveWriter,
  createDecryptStream,
  createEncryptStream,
  loadBackupKey,
  readArchive
} from "./archive.js";
import { pgToolsConfig, pgToolVersion, spawnPgTool } from "./pg-tools.js";
import { APPLICATION_VERSION, ensurePrivateDirectory, isInside, quoteIdentifier, resolveBackupRoot, timestampName, writeJsonAtomic } from "./common.js";

export const PLATFORM_FORMAT = "feltus-base.platform-backup";
export const PLATFORM_FORMAT_VERSION = 1;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID_PATTERN = new RegExp(`^${UUID}$`);
const PLATFORM_ALLOWLIST = Object.freeze([
  /^database\.dump$/,
  new RegExp(`^storage/objects/${UUID}/${UUID}/${UUID}$`)
]);
const DATABASE_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const RESERVED_DATABASES = new Set(["postgres", "template0", "template1"]);
const SNAPSHOT = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]{1,10}$/;

async function tableCounts(client) {
  const tables = await client.query(`
    SELECT namespace.nspname AS schema_name, class.relname AS table_name
      FROM pg_catalog.pg_class AS class
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = class.relnamespace
     WHERE class.relkind IN ('r', 'p')
       AND (namespace.nspname IN ('feltus_base', 'feltus_base_private') OR namespace.nspname ~ '^feltus_p_[0-9a-f]{32}$')
     ORDER BY 1, 2`);
  const counts = {};
  for (const { schema_name: schema, table_name: table } of tables.rows) {
    const result = await client.query(`SELECT count(*)::bigint AS count FROM ${quoteIdentifier(schema)}.${quoteIdentifier(table)}`);
    counts[`${schema}.${table}`] = Number(result.rows[0].count);
  }
  return counts;
}

/** Opens a stored object, falling back to a trash copy whose removal a running backup deferred. */
async function openStoredObject(storageRoot, { project_id: projectId, bucket_id: bucketId, id: objectId }) {
  const bucketDirectory = path.join(storageRoot, "objects", projectId, bucketId);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await fs.open(path.join(bucketDirectory, objectId), "r");
      return handle.createReadStream();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    let names = [];
    try { names = await fs.readdir(bucketDirectory); } catch (error) { if (error.code !== "ENOENT") throw error; }
    for (const name of names) {
      if (trashedObjectId(name) !== objectId) continue;
      try {
        const handle = await fs.open(path.join(bucketDirectory, name), "r");
        return handle.createReadStream();
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  throw Object.assign(backupError("STORAGE_FILE_MISSING", "A stored file referenced by the database is missing.", 500), { objectId });
}

async function fsyncFile(filePath) {
  const handle = await fs.open(filePath, "r+");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** A sink that streams one archive entry into a child process's stdin with backpressure. */
function childStdinSink(processHandle) {
  let exited = false;
  processHandle.done.then(() => { exited = true; }, () => { exited = true; });
  processHandle.child.stdin.on("error", () => {});
  return {
    async write(chunk) {
      if (exited || processHandle.child.stdin.destroyed) return;
      if (!processHandle.child.stdin.write(chunk)) {
        await new Promise(resolve => {
          const finish = () => { processHandle.child.stdin.off("drain", finish); processHandle.child.stdin.off("close", finish); resolve(); };
          processHandle.child.stdin.once("drain", finish);
          processHandle.child.stdin.once("close", finish);
        });
      }
    },
    async close() {
      processHandle.child.stdin.end();
      await processHandle.done;
    },
    async abort() {
      processHandle.child.kill();
      await processHandle.done.catch(() => {});
    }
  };
}

/** A sink that writes one archive entry to a new file under a staging directory. */
async function fileSink(stagingRoot, segments) {
  const target = path.join(stagingRoot, ...segments);
  if (!isInside(stagingRoot, target)) throw backupError("BACKUP_ARCHIVE_PATH_INVALID", "The backup archive contains an unsafe path.");
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const handle = await fs.open(target, "wx", 0o600);
  let open = true;
  return {
    async write(chunk) {
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
        offset += bytesWritten;
      }
    },
    async close() {
      if (!open) return;
      open = false;
      await handle.sync();
      await handle.close();
    },
    async abort() {
      if (open) { open = false; await handle.close().catch(() => {}); }
      await fs.rm(target, { force: true });
    }
  };
}

function hashingReader(filePath) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  const source = createReadStream(filePath);
  const tap = new PassThrough();
  source.on("data", chunk => { hash.update(chunk); size += chunk.length; });
  source.on("error", error => tap.destroy(error));
  source.pipe(tap);
  return { stream: tap, result: () => ({ sha256: hash.digest("hex"), size }) };
}

function validatePlatformManifest(manifest) {
  if (manifest.format !== PLATFORM_FORMAT) throw backupError("BACKUP_ARCHIVE_FORMAT", "The archive is not a FELTUS BASE platform backup.");
  if (manifest.format_version !== PLATFORM_FORMAT_VERSION) {
    throw backupError("BACKUP_FORMAT_UNSUPPORTED", "The platform backup uses an unsupported format version.");
  }
  if (!UUID_PATTERN.test(manifest.backup_id || "") || !Array.isArray(manifest.database?.migrations) ||
      !manifest.database?.table_counts || typeof manifest.database.table_counts !== "object" ||
      !Array.isArray(manifest.storage?.objects)) {
    throw backupError("BACKUP_ARCHIVE_CORRUPT", "The backup archive is corrupted or was modified.");
  }
}

async function readSidecar(archivePath) {
  try {
    return JSON.parse(await fs.readFile(`${archivePath}.json`, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw backupError("BACKUP_SIDECAR_INVALID", "The backup summary file is unreadable.");
  }
}

/**
 * Decrypts and validates a platform archive end to end: every record's authentication tag, every entry's
 * checksum, the manifest, the summary file (when present) and, by default, the dump's table of contents.
 */
export async function verifyPlatformBackup({ env = process.env, archivePath, checkDump = true } = {}) {
  const key = loadBackupKey(env);
  const resolved = path.resolve(archivePath);
  const sidecar = await readSidecar(resolved);
  const tools = checkDump ? pgToolsConfig(env) : null;
  const reader = hashingReader(resolved);
  let listing = null;
  const { records, manifest } = await readArchive(reader.stream.pipe(createDecryptStream({ masterKey: key, kind: "platform" })), {
    allowlist: PLATFORM_ALLOWLIST,
    openEntry: async entryPath => {
      if (entryPath !== "database.dump" || !checkDump) return null;
      listing = spawnPgTool(tools, "pg_restore", ["--list"], { stdin: true, env });
      return childStdinSink(listing);
    }
  });
  validatePlatformManifest(manifest);
  assertManifestEntries(manifest, records);
  if (!records.has("database.dump")) throw backupError("BACKUP_ARCHIVE_CORRUPT", "The backup archive is corrupted or was modified.");
  for (const object of manifest.storage.objects) {
    const record = records.get(object.entry);
    if (!record || record.sha256 !== object.sha256 || record.size !== object.size_bytes) {
      throw backupError("BACKUP_ARCHIVE_CORRUPT", "The backup archive is corrupted or was modified.");
    }
  }
  const archive = reader.result();
  if (sidecar && (sidecar.archive?.sha256 !== archive.sha256 || sidecar.archive?.size_bytes !== archive.size || sidecar.backup_id !== manifest.backup_id)) {
    throw backupError("BACKUP_ARCHIVE_CORRUPT", "The backup archive does not match its summary file.");
  }
  return { manifest, archive, sidecar, dumpChecked: Boolean(listing) };
}

/**
 * Creates a consistent, encrypted full-platform backup in <destination>/platform. The database dump and the
 * list of stored files come from one exported snapshot; files are copied while the storage fence is held so
 * concurrent deletes cannot remove them first. The archive is verified before it is marked complete.
 */
export async function createPlatformBackup({ env = process.env, destination = resolveBackupRoot(env), logger = console, now = () => new Date() } = {}) {
  const key = loadBackupKey(env);
  const tools = pgToolsConfig(env);
  const storageRoot = resolveStorageRoot(env);
  const directory = await ensurePrivateDirectory(path.join(path.resolve(destination), "platform"));
  const backupId = crypto.randomUUID();
  const startedAt = now();
  const baseName = `feltus-base-platform-${timestampName(startedAt)}-${backupId.slice(0, 8)}`;
  const partialPath = path.join(directory, `${baseName}.fbbak.partial`);
  const finalPath = path.join(directory, `${baseName}.fbbak`);
  const connection = databaseConnectionSettings(env, "admin");
  const dumpVersion = await pgToolVersion(tools, "pg_dump", { env });

  let fenceClient = null;
  let snapshotClient = null;
  let fenceHeld = false;
  let fileDone = null;
  let encrypt = null;
  let completed = false;
  try {
    fenceClient = await connectAdminClient({ env, applicationName: "feltus-base-backup-fence" });
    snapshotClient = await connectAdminClient({ env, applicationName: "feltus-base-backup" });
    await fenceClient.query("SELECT pg_advisory_lock_shared($1::bigint)", [STORAGE_FENCE_KEY]);
    fenceHeld = true;

    await snapshotClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = (await snapshotClient.query(`
      SELECT pg_export_snapshot() AS id, current_setting('server_version') AS server_version,
             current_setting('server_version_num')::integer AS server_version_num,
             current_database() AS database_name, now() AS snapshot_at`)).rows[0];
    if (!SNAPSHOT.test(snapshot.id)) throw backupError("BACKUP_SNAPSHOT_FAILED", "The database snapshot could not be exported.", 500);
    if (dumpVersion.major < Math.floor(snapshot.server_version_num / 10000)) {
      throw backupError("PG_TOOL_VERSION_UNSUPPORTED", "pg_dump is older than the PostgreSQL server.", 500);
    }
    const migrations = (await snapshotClient.query("SELECT name, checksum FROM feltus_base_private.schema_migrations ORDER BY name")).rows
      .map(row => ({ name: row.name, checksum: row.checksum.trim() }));
    const counts = await tableCounts(snapshotClient);
    const objects = (await snapshotClient.query(
      "SELECT project_id, bucket_id, id, size_bytes, sha256 FROM feltus_base.storage_objects ORDER BY project_id, bucket_id, id"
    )).rows;

    encrypt = createEncryptStream({ masterKey: key, kind: "platform" });
    fileDone = pipeline(encrypt, createWriteStream(partialPath, { flags: "wx", mode: 0o600 }));
    fileDone.catch(() => {});
    const writer = createArchiveWriter(encrypt, { allowlist: PLATFORM_ALLOWLIST });

    const dump = spawnPgTool(tools, "pg_dump", ["--format=custom", "--compress=6", `--snapshot=${snapshot.id}`], {
      connection, password: env.BASE_POSTGRES_PASSWORD, env
    });
    dump.done.catch(() => {});
    await Promise.all([writer.addStream("database.dump", dump.child.stdout), dump.done]);
    await snapshotClient.query("COMMIT");

    const storageObjects = [];
    let totalBytes = 0;
    for (const object of objects) {
      const entry = `storage/objects/${object.project_id}/${object.bucket_id}/${object.id}`;
      const record = await writer.addStream(entry, await openStoredObject(storageRoot, object));
      if (record.size !== Number(object.size_bytes) || record.sha256 !== object.sha256.trim()) {
        throw Object.assign(backupError("STORAGE_INTEGRITY_FAILURE", "A stored file does not match its recorded checksum.", 500), { objectId: object.id });
      }
      totalBytes += record.size;
      storageObjects.push({ project_id: object.project_id, bucket_id: object.bucket_id, object_id: object.id, size_bytes: record.size, sha256: record.sha256, entry });
    }
    await fenceClient.query("SELECT pg_advisory_unlock_shared($1::bigint)", [STORAGE_FENCE_KEY]);
    fenceHeld = false;

    const manifest = {
      format: PLATFORM_FORMAT,
      format_version: PLATFORM_FORMAT_VERSION,
      backup_id: backupId,
      created_at: startedAt.toISOString(),
      completed_at: now().toISOString(),
      application: { name: "feltus-base", version: APPLICATION_VERSION },
      database: {
        name: snapshot.database_name,
        server_version: snapshot.server_version,
        server_version_num: snapshot.server_version_num,
        pg_dump_version: dumpVersion.text,
        snapshot_at: new Date(snapshot.snapshot_at).toISOString(),
        migrations,
        migration_head: migrations.at(-1)?.name || null,
        table_counts: counts
      },
      storage: { object_count: storageObjects.length, total_bytes: totalBytes, objects: storageObjects },
      compatibility: { reader_format_versions: [PLATFORM_FORMAT_VERSION], requires_roles: ["feltus_base_runtime"], restore_tool: "pg_restore" },
      encryption: { scheme: "FBENC1 AES-256-GCM, 64 KiB authenticated records", key_id: backupKeyId(key).toString("hex") },
      entries: writer.entries()
    };
    await writer.finish(manifest);
    encrypt.end();
    await fileDone;
    await fsyncFile(partialPath);

    const verified = await verifyPlatformBackup({ env, archivePath: partialPath });
    const summary = {
      format: PLATFORM_FORMAT,
      format_version: PLATFORM_FORMAT_VERSION,
      status: "verified",
      backup_id: backupId,
      created_at: manifest.created_at,
      completed_at: manifest.completed_at,
      verified_at: now().toISOString(),
      archive: { file: path.basename(finalPath), size_bytes: verified.archive.size, sha256: verified.archive.sha256 },
      key_id: manifest.encryption.key_id,
      database: { server_version: snapshot.server_version, migration_head: manifest.database.migration_head, migration_count: migrations.length },
      storage: { object_count: storageObjects.length, total_bytes: totalBytes }
    };
    // The archive is renamed into place first and the summary written last: a complete backup is an archive
    // with a summary whose checksum matches. Anything else is reported as incomplete.
    await fs.rename(partialPath, finalPath);
    await writeJsonAtomic(`${finalPath}.json`, summary);
    completed = true;
    logger.info?.("FELTUS BASE platform backup verified.", { backup_id: backupId, objects: storageObjects.length, bytes: verified.archive.size });
    return { path: finalPath, summary };
  } catch (error) {
    encrypt?.destroy();
    await fileDone?.catch(() => {});
    throw error;
  } finally {
    if (!completed) await fs.rm(partialPath, { force: true }).catch(() => {});
    if (snapshotClient) await snapshotClient.end().catch(() => {});
    if (fenceClient) {
      if (fenceHeld) await fenceClient.query("SELECT pg_advisory_unlock_shared($1::bigint)", [STORAGE_FENCE_KEY]).catch(() => {});
      await fenceClient.end().catch(() => {});
    }
  }
}

/** Lists complete and incomplete platform backups in <destination>/platform, newest first. */
export async function listPlatformBackups({ env = process.env, destination = resolveBackupRoot(env), now = Date.now() } = {}) {
  const directory = path.join(path.resolve(destination), "platform");
  let names = [];
  try { names = await fs.readdir(directory); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const backups = [];
  for (const name of names) {
    const filePath = path.join(directory, name);
    if (name.endsWith(".fbbak.partial")) {
      const stat = await fs.stat(filePath);
      backups.push({ file: name, status: "incomplete", reason: "partial", size_bytes: stat.size, age_ms: now - stat.mtimeMs, modified_at: stat.mtime.toISOString() });
    } else if (name.endsWith(".fbbak")) {
      const stat = await fs.stat(filePath);
      const sidecar = await readSidecar(filePath).catch(() => null);
      if (sidecar?.status === "verified" && sidecar.archive?.size_bytes === stat.size) {
        backups.push({ file: name, status: "complete", backup_id: sidecar.backup_id, created_at: sidecar.created_at, size_bytes: stat.size, sha256: sidecar.archive.sha256, age_ms: now - Date.parse(sidecar.created_at) });
      } else {
        backups.push({ file: name, status: "incomplete", reason: sidecar ? "summary_mismatch" : "missing_summary", size_bytes: stat.size, age_ms: now - stat.mtimeMs, modified_at: stat.mtime.toISOString() });
      }
    }
  }
  return backups.sort((a, b) => (a.age_ms ?? 0) - (b.age_ms ?? 0));
}

export function retentionPolicy(env = process.env) {
  const count = env.BASE_BACKUP_RETAIN_COUNT ? Number.parseInt(env.BASE_BACKUP_RETAIN_COUNT, 10) : null;
  const days = env.BASE_BACKUP_RETAIN_DAYS ? Number.parseInt(env.BASE_BACKUP_RETAIN_DAYS, 10) : null;
  if ((count !== null && (!Number.isInteger(count) || count < 1 || count > 10000)) || (days !== null && (!Number.isInteger(days) || days < 1 || days > 36500))) {
    throw backupError("BACKUP_RETENTION_INVALID", "BASE_BACKUP_RETAIN_COUNT must be 1-10000 and BASE_BACKUP_RETAIN_DAYS 1-36500.", 500);
  }
  return { count, days, configured: count !== null || days !== null };
}

/**
 * Applies the retention policy. A complete backup is removed only when it is outside the newest
 * BASE_BACKUP_RETAIN_COUNT backups and (if BASE_BACKUP_RETAIN_DAYS is set) older than that many days; the newest
 * complete backup is never removed. Incomplete files untouched for abandonedMs are removed as abandoned.
 */
export async function prunePlatformBackups({ env = process.env, destination = resolveBackupRoot(env), dryRun = false, abandonedMs = 60 * 60 * 1000, now = Date.now() } = {}) {
  const policy = retentionPolicy(env);
  const backups = await listPlatformBackups({ env, destination, now });
  const directory = path.join(path.resolve(destination), "platform");
  const removed = [];
  const complete = backups.filter(backup => backup.status === "complete");
  if (policy.configured) {
    complete.forEach((backup, index) => {
      if (index === 0) return;
      const beyondCount = policy.count === null || index >= policy.count;
      const beyondAge = policy.days === null || backup.age_ms > policy.days * 24 * 60 * 60 * 1000;
      if (beyondCount && beyondAge) removed.push({ file: backup.file, reason: "retention" });
    });
  }
  for (const backup of backups) {
    if (backup.status === "incomplete" && backup.age_ms > abandonedMs) removed.push({ file: backup.file, reason: `abandoned_${backup.reason}` });
  }
  if (!dryRun) {
    for (const entry of removed) {
      await fs.rm(path.join(directory, entry.file), { force: true });
      if (entry.file.endsWith(".fbbak")) await fs.rm(path.join(directory, `${entry.file}.json`), { force: true });
    }
  }
  return { policy, removed, dryRun };
}

function sameCluster(a, b) {
  return a.host === b.host && a.port === b.port;
}

async function restoreState(destination, restoreId, state) {
  const directory = await ensurePrivateDirectory(path.join(path.resolve(destination), "restores"));
  await writeJsonAtomic(path.join(directory, `${restoreId}.json`), state);
}

async function dropDatabase(client, name) {
  if (!DATABASE_NAME.test(name) || RESERVED_DATABASES.has(name)) return;
  await client.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`);
}

async function verifyRestoredDatabase({ targetEnv, targetDatabase, targetStorageRoot, manifest }) {
  const client = await connectAdminClient({ env: targetEnv, database: targetDatabase, applicationName: "feltus-base-restore-verify" });
  try {
    const migrations = (await client.query("SELECT name, checksum FROM feltus_base_private.schema_migrations ORDER BY name")).rows
      .map(row => ({ name: row.name, checksum: row.checksum.trim() }));
    if (JSON.stringify(migrations) !== JSON.stringify(manifest.database.migrations)) {
      throw backupError("RESTORE_VERIFICATION_FAILED", "Restored migration history does not match the backup.", 500);
    }
    const counts = await tableCounts(client);
    const expected = manifest.database.table_counts;
    const mismatched = [...new Set([...Object.keys(counts), ...Object.keys(expected)])].filter(name => counts[name] !== expected[name]);
    if (mismatched.length) throw Object.assign(backupError("RESTORE_VERIFICATION_FAILED", "Restored row counts do not match the backup.", 500), { tables: mismatched.length });
    const unforced = await client.query(`
      SELECT count(*)::integer AS count FROM pg_catalog.pg_class AS class
        JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = class.relnamespace
       WHERE namespace.nspname = 'feltus_base' AND class.relkind = 'r' AND NOT (class.relrowsecurity AND class.relforcerowsecurity)`);
    if (unforced.rows[0].count !== 0) throw backupError("RESTORE_VERIFICATION_FAILED", "Row-level security is not enforced on every restored table.", 500);
    const objects = (await client.query("SELECT project_id, bucket_id, id, size_bytes, sha256 FROM feltus_base.storage_objects")).rows;
    for (const object of objects) {
      const filePath = path.join(targetStorageRoot, "objects", object.project_id, object.bucket_id, object.id);
      const hash = crypto.createHash("sha256");
      let size = 0;
      try {
        for await (const chunk of createReadStream(filePath)) { hash.update(chunk); size += chunk.length; }
      } catch {
        throw backupError("RESTORE_VERIFICATION_FAILED", "A restored file is missing.", 500);
      }
      if (size !== Number(object.size_bytes) || hash.digest("hex") !== object.sha256.trim()) {
        throw backupError("RESTORE_VERIFICATION_FAILED", "A restored file does not match its recorded checksum.", 500);
      }
    }
    return { migrations: migrations.length, tables: Object.keys(counts).length, rows: Object.values(counts).reduce((sum, value) => sum + value, 0), files: objects.length };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Restores a platform backup into a NEW database and a NEW storage directory (an isolated environment), then
 * verifies migration history, every table's row count, forced RLS and every file's checksum. It never writes to
 * an existing database or storage directory. Promoting a verified restore to production is an operator cutover
 * (see docs/backup-recovery.md), not an in-place overwrite.
 */
export async function restorePlatformBackup({ env = process.env, targetEnv = env, archivePath, targetDatabase, targetStorageRoot, destination = resolveBackupRoot(env), logger = console } = {}) {
  if (!DATABASE_NAME.test(targetDatabase || "") || RESERVED_DATABASES.has(targetDatabase)) {
    throw backupError("RESTORE_TARGET_INVALID", "The target database name must be a new lowercase SQL identifier.");
  }
  const live = databaseConnectionSettings(env, "admin");
  const target = databaseConnectionSettings(targetEnv, "admin");
  if (sameCluster(live, target) && targetDatabase === live.database) {
    throw backupError("RESTORE_TARGET_IS_LIVE", "Restores never overwrite the live database; choose a new target database.");
  }
  const storageTarget = path.resolve(targetStorageRoot || "");
  const liveStorage = resolveStorageRoot(env);
  if (!targetStorageRoot || isInside(liveStorage, storageTarget) || isInside(storageTarget, liveStorage)) {
    throw backupError("RESTORE_TARGET_IS_LIVE", "The target storage directory must be separate from live storage.");
  }
  const key = loadBackupKey(env);
  const tools = pgToolsConfig(targetEnv);
  const restoreId = crypto.randomUUID();
  const state = {
    restore_id: restoreId, kind: "platform", status: "running", started_at: new Date().toISOString(),
    archive: path.basename(archivePath), target: { host: target.host, port: target.port, database: targetDatabase, storage_root: storageTarget },
    created_database: false, created_storage_root: false
  };
  await restoreState(destination, restoreId, state);

  let maintenance = null;
  try {
    const existingStorage = await fs.readdir(storageTarget).catch(error => (error.code === "ENOENT" ? null : Promise.reject(error)));
    if (existingStorage && existingStorage.length) throw backupError("RESTORE_TARGET_EXISTS", "The target storage directory is not empty.");
    maintenance = await connectAdminClient({ env: targetEnv, database: targetEnv.BASE_POSTGRES_MAINTENANCE_DB || "postgres", applicationName: "feltus-base-restore" });
    const exists = await maintenance.query("SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1", [targetDatabase]);
    if (exists.rowCount) throw backupError("RESTORE_TARGET_EXISTS", "The target database already exists; restores only create new databases.");
    await maintenance.query(`CREATE DATABASE ${quoteIdentifier(targetDatabase)}`);
    state.created_database = true;
    await restoreState(destination, restoreId, state);
    await maintenance.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'feltus_base_runtime') THEN
        CREATE ROLE feltus_base_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
      END IF; END $$`);

    await fs.mkdir(storageTarget, { recursive: true, mode: 0o700 });
    state.created_storage_root = true;
    await fs.writeFile(path.join(storageTarget, ".feltus-restore"), `${restoreId}\n`, { flag: "wx", mode: 0o600 });
    await restoreState(destination, restoreId, state);
    const staging = path.join(storageTarget, ".restore-staging");
    await fs.mkdir(staging, { mode: 0o700 });

    const sidecar = await readSidecar(path.resolve(archivePath));
    const reader = hashingReader(path.resolve(archivePath));
    let restoreProcess = null;
    const { records, manifest } = await readArchive(reader.stream.pipe(createDecryptStream({ masterKey: key, kind: "platform" })), {
      allowlist: PLATFORM_ALLOWLIST,
      openEntry: async (entryPath, segments) => {
        if (entryPath === "database.dump") {
          restoreProcess = spawnPgTool(tools, "pg_restore", ["--no-owner", "--exit-on-error", "--single-transaction"], {
            connection: { ...target, database: targetDatabase }, password: targetEnv.BASE_POSTGRES_PASSWORD, env: targetEnv, stdin: true
          });
          return childStdinSink(restoreProcess);
        }
        return fileSink(staging, segments.slice(1));
      }
    });
    validatePlatformManifest(manifest);
    assertManifestEntries(manifest, records);
    const archive = reader.result();
    if (sidecar && sidecar.archive?.sha256 !== archive.sha256) throw backupError("BACKUP_ARCHIVE_CORRUPT", "The backup archive does not match its summary file.");
    if (!restoreProcess) throw backupError("BACKUP_ARCHIVE_CORRUPT", "The backup archive is corrupted or was modified.");

    await fs.rename(path.join(staging, "objects"), path.join(storageTarget, "objects")).catch(async error => {
      if (error.code !== "ENOENT") throw error;
      await fs.mkdir(path.join(storageTarget, "objects"), { mode: 0o700 });
    });
    await fs.rm(staging, { recursive: true, force: true });
    await fs.mkdir(path.join(storageTarget, ".tmp"), { mode: 0o700 });

    const verification = await verifyRestoredDatabase({ targetEnv, targetDatabase, targetStorageRoot: storageTarget, manifest });
    const compatibility = await migrationCompatibility(manifest.database.migrations);
    Object.assign(state, {
      status: "verified",
      completed_at: new Date().toISOString(),
      backup_id: manifest.backup_id,
      backup_created_at: manifest.created_at,
      verification,
      compatibility: { compatible: compatibility.compatible, pending_migrations: compatibility.pending, unknown_migrations: compatibility.unknown, changed_migrations: compatibility.changed }
    });
    await restoreState(destination, restoreId, state);
    await fs.rm(path.join(storageTarget, ".feltus-restore"), { force: true });
    logger.info?.("FELTUS BASE platform restore verified.", { restore_id: restoreId, ...verification });
    return state;
  } catch (error) {
    state.status = "failed";
    state.error_code = typeof error?.code === "string" ? error.code : "RESTORE_FAILED";
    state.failed_at = new Date().toISOString();
    if (state.created_database && maintenance) {
      await dropDatabase(maintenance, targetDatabase).then(() => { state.created_database = false; }, () => {});
    }
    if (state.created_storage_root) {
      await fs.rm(storageTarget, { recursive: true, force: true }).then(() => { state.created_storage_root = false; }, () => {});
    }
    await restoreState(destination, restoreId, state).catch(() => {});
    throw error;
  } finally {
    await maintenance?.end().catch(() => {});
  }
}

/**
 * Cleans up after restores that were interrupted (state still "running"): drops the database and removes the
 * storage directory that the interrupted restore itself created and recorded. Requires confirm: true.
 */
export async function cleanupInterruptedRestores({ env = process.env, destination = resolveBackupRoot(env), confirm = false, olderThanMs = 0, now = Date.now() } = {}) {
  const directory = path.join(path.resolve(destination), "restores");
  let names = [];
  try { names = await fs.readdir(directory); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const live = databaseConnectionSettings(env, "admin");
  const results = [];
  let maintenance = null;
  try {
    for (const name of names.filter(entry => /^[0-9a-f-]{36}\.json$/.test(entry))) {
      const statePath = path.join(directory, name);
      const state = JSON.parse(await fs.readFile(statePath, "utf8"));
      if (state.status !== "running" || now - Date.parse(state.started_at) < olderThanMs) continue;
      const result = { restore_id: state.restore_id, database: state.target?.database, actions: [] };
      results.push(result);
      if (!sameCluster(live, state.target || {})) { result.actions.push("skipped_other_cluster"); continue; }
      if (!confirm) { result.actions.push("would_clean"); continue; }
      if (state.created_database && DATABASE_NAME.test(state.target.database) && state.target.database !== live.database) {
        maintenance ??= await connectAdminClient({ env, database: env.BASE_POSTGRES_MAINTENANCE_DB || "postgres", applicationName: "feltus-base-restore-cleanup" });
        await dropDatabase(maintenance, state.target.database);
        result.actions.push("dropped_database");
      }
      if (state.created_storage_root) {
        const marker = await fs.readFile(path.join(state.target.storage_root, ".feltus-restore"), "utf8").catch(() => "");
        if (marker.trim() === state.restore_id) {
          await fs.rm(state.target.storage_root, { recursive: true, force: true });
          result.actions.push("removed_storage");
        } else {
          result.actions.push("storage_marker_missing");
        }
      }
      Object.assign(state, { status: "failed", error_code: "RESTORE_INTERRUPTED", cleaned_at: new Date(now).toISOString() });
      await writeJsonAtomic(statePath, state);
    }
  } finally {
    await maintenance?.end().catch(() => {});
  }
  return results;
}
