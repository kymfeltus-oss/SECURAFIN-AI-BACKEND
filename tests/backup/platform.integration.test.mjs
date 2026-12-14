import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { connectAdminClient } from "../../src/database/pool.js";
import { createPlatformBackup, restorePlatformBackup, verifyPlatformBackup } from "../../src/backup/platform.js";
import { startHarness } from "../support/http-harness.mjs";

const runtimeRoot = path.resolve(".feltus-runtime");
const safeName = value => {
  assert.match(value, /^fb_restore_[a-f0-9]{32}$/);
  return `"${value}"`;
};

test("full-platform backup and isolated disaster restore verify database and storage integrity", async () => {
  assert.ok(typeof process.env.BASE_BACKUP_ENCRYPTION_KEY === "string" && process.env.BASE_BACKUP_ENCRYPTION_KEY.length >= 32);
  const workRoot = path.join(runtimeRoot, `platform-backup-${crypto.randomUUID()}`);
  assert.ok(workRoot.startsWith(`${runtimeRoot}${path.sep}`));
  const destination = path.join(workRoot, "backups");
  const targetStorageRoot = path.join(workRoot, "restored-storage");
  const targetDatabase = `fb_restore_${crypto.randomUUID().replaceAll("-", "")}`;
  const env = { ...process.env, BASE_BACKUP_ROOT: destination, BASE_BACKUP_PG_TOOLS: "compose" };
  const harness = await startHarness({ serverOptions: { env } });
  const backupEnv = { ...env, BASE_STORAGE_ROOT: harness.storageRoot };
  let databaseCreated = false;
  try {
    const owner = await harness.account("platform-backup");
    const project = await harness.project(owner, "Platform backup smoke");
    const bucket = await harness.request(`/api/projects/${project.id}/storage/buckets`, {
      method: "POST", token: owner.token,
      body: { name: "platform-files", max_file_bytes: 1024, allowed_mime_types: ["text/plain"] }
    });
    assert.equal(bucket.status, 201);
    const filePath = `/api/projects/${project.id}/storage/platform-files/platform.txt`;
    const fileBytes = Buffer.from("full-platform snapshot file\n");
    const upload = await fetch(`${harness.baseUrl}${filePath}`, {
      method: "PUT", headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "text/plain" }, body: fileBytes
    });
    assert.equal(upload.status, 201);

    const created = await createPlatformBackup({ env: backupEnv, destination });
    assert.equal(created.summary.status, "verified");
    assert.equal(created.summary.storage.object_count, 1);
    const verification = await verifyPlatformBackup({ env: backupEnv, archivePath: created.path });
    assert.equal(verification.dumpChecked, true);
    assert.equal(verification.archive.sha256, created.summary.archive.sha256);
    assert.equal(verification.manifest.database.table_counts["feltus_base.audit_events"] >= 1, true);

    const wrongKey = { ...backupEnv, BASE_BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex") };
    await assert.rejects(verifyPlatformBackup({ env: wrongKey, archivePath: created.path, checkDump: false }), error => error.code === "BACKUP_KEY_MISMATCH");
    const truncatedPath = path.join(workRoot, "truncated.fbbak");
    await fs.copyFile(created.path, truncatedPath);
    const truncated = await fs.readFile(truncatedPath);
    await fs.writeFile(truncatedPath, truncated.subarray(0, Math.max(1, truncated.length - 19)));
    await assert.rejects(verifyPlatformBackup({ env: backupEnv, archivePath: truncatedPath, checkDump: false }), error => ["BACKUP_ARCHIVE_TRUNCATED", "BACKUP_ARCHIVE_CORRUPT"].includes(error.code));

    await assert.rejects(restorePlatformBackup({
      env: backupEnv, archivePath: created.path, targetDatabase: backupEnv.BASE_POSTGRES_DB, targetStorageRoot
    }), error => error.code === "RESTORE_TARGET_IS_LIVE");

    const maintenance = await connectAdminClient({ env: backupEnv, database: backupEnv.BASE_POSTGRES_MAINTENANCE_DB || "postgres", applicationName: "feltus-base-test-cleanup" });
    try {
      const existing = await maintenance.query("SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1", [targetDatabase]);
      assert.equal(existing.rowCount, 0, "isolated target database name is unused before restore");
    } finally {
      await maintenance.end();
    }

    const restored = await restorePlatformBackup({
      env: backupEnv, archivePath: created.path, targetDatabase, targetStorageRoot, destination
    });
    databaseCreated = true;
    assert.equal(restored.status, "verified");
    assert.ok(restored.verification.tables > 0);
    assert.ok(restored.verification.rows > 0);
    assert.equal(restored.verification.files, 1);
    const stored = path.join(targetStorageRoot, "objects", project.id, bucket.payload.bucket.id, (await upload.json()).object.id);
    assert.deepEqual(await fs.readFile(stored), fileBytes);

    const targetClient = await connectAdminClient({ env: backupEnv, database: targetDatabase, applicationName: "feltus-base-test-verify" });
    try {
      const targetCounts = await targetClient.query("SELECT count(*)::integer AS count FROM feltus_base.storage_objects");
      assert.equal(targetCounts.rows[0].count, 1);
      const audit = await targetClient.query("SELECT count(*)::integer AS count FROM feltus_base.audit_events");
      assert.ok(audit.rows[0].count >= 1, "retained audit rows are present in the restored snapshot");
    } finally {
      await targetClient.end();
    }
  } finally {
    await harness.cleanup();
    if (databaseCreated) {
      const maintenance = await connectAdminClient({ env: backupEnv, database: backupEnv.BASE_POSTGRES_MAINTENANCE_DB || "postgres", applicationName: "feltus-base-test-cleanup" });
      try { await maintenance.query(`DROP DATABASE IF EXISTS ${safeName(targetDatabase)} WITH (FORCE)`); }
      finally { await maintenance.end(); }
    }
    await fs.rm(workRoot, { recursive: true, force: true });
  }
});
