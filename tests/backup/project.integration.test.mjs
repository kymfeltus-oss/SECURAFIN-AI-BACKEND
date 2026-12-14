import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createArchiveWriter, createDecryptStream, createEncryptStream, loadBackupKey, readArchive } from "../../src/backup/archive.js";
import { run as runBackupCommand } from "../../scripts/backup.mjs";
import { startHarness } from "../support/http-harness.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function rawRequest(baseUrl, pathname, { method = "GET", token = null, body, contentType = "application/octet-stream" } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = contentType;
  return fetch(`${baseUrl}${pathname}`, { method, headers, body });
}

async function rewriteWithIncompatibleMigration(sourcePath, masterKey) {
  const contents = new Map();
  const parsed = await readArchive(createReadStream(sourcePath).pipe(createDecryptStream({ masterKey, kind: "project" })), {
    allowlist: [/^.+$/],
    openEntry: async entryPath => {
      const chunks = [];
      contents.set(entryPath, chunks);
      return { async write(chunk) { chunks.push(Buffer.from(chunk)); }, async close() {}, async abort() {} };
    }
  });
  const migrations = parsed.manifest.platform?.migrations;
  assert.ok(Array.isArray(migrations) && migrations.length, "the source archive records applied migrations");
  const incompatibleMigrations = migrations.map((migration, index) => index === 0
    ? { ...migration, checksum: migration.checksum === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) }
    : migration);
  const manifest = { ...parsed.manifest, platform: { ...parsed.manifest.platform, migrations: incompatibleMigrations } };
  const cipher = createEncryptStream({ masterKey, kind: "project" });
  const encryptedChunks = [];
  cipher.on("data", chunk => encryptedChunks.push(Buffer.from(chunk)));
  const finished = new Promise((resolve, reject) => {
    cipher.once("error", reject);
    cipher.once("end", resolve);
  });
  const writer = createArchiveWriter(cipher, { allowlist: [/^.+$/] });
  for (const record of parsed.records.values()) {
    if (record.path !== "manifest.json") await writer.addBuffer(record.path, Buffer.concat(contents.get(record.path) || []));
  }
  await writer.finish({ ...manifest, entries: writer.entries() });
  cipher.end();
  await finished;
  return Buffer.concat(encryptedChunks);
}

test("project backups are encrypted, tenant-scoped, verifiable, importable and restorable", async () => {
  assert.ok(typeof process.env.BASE_BACKUP_ENCRYPTION_KEY === "string" && process.env.BASE_BACKUP_ENCRYPTION_KEY.length >= 32,
    "BASE_BACKUP_ENCRYPTION_KEY must be created in the ignored local .env");
  const harness = await startHarness();
  const { request, account, project, trackProject, app, backupRoot, storageRoot } = harness;
  const placedFiles = [];
  try {
    const owner = await account("backup-owner");
    const other = await account("backup-other");
    const activeMember = await account("backup-active-member");
    const source = await project(owner, `Backup Source ${crypto.randomUUID().slice(0, 8)}`);
    const suspendedMembership = await request(`/api/projects/${source.id}/members`, {
      method: "POST", token: owner.token, body: { email: other.email, role: "viewer" }
    });
    assert.equal(suspendedMembership.status, 201);
    await harness.admin.query(
      "UPDATE feltus_base.project_memberships SET status = 'suspended' WHERE project_id = $1 AND user_id = $2",
      [source.id, other.id]
    );
    const activeMembership = await request(`/api/projects/${source.id}/members`, {
      method: "POST", token: owner.token, body: { email: activeMember.email, role: "editor" }
    });
    assert.equal(activeMembership.status, 201);

    const makeModel = async (modelName, columns) => request(`/api/projects/${source.id}/models`, {
      method: "POST", token: owner.token, body: { name: modelName, columns }
    });
    const categoryModel = await makeModel("categories", [{ name: "name", type: "text", nullable: false }]);
    const recordModel = await makeModel("records", [
      { name: "label", type: "text", nullable: false },
      { name: "category_id", type: "uuid", nullable: true }
    ]);
    assert.equal(categoryModel.status, 201);
    assert.equal(recordModel.status, 201);
    const relation = await request(`/api/projects/${source.id}/relationships`, {
      method: "POST", token: owner.token,
      body: { source_model_id: recordModel.payload.model.model_id, source_column: "category_id", target_model_id: categoryModel.payload.model.model_id }
    });
    assert.equal(relation.status, 201);

    const category = await request(`/api/projects/${source.id}/data/categories`, {
      method: "POST", token: owner.token, body: { name: "backup category" }
    });
    const savedRow = await request(`/api/projects/${source.id}/data/records`, {
      method: "POST", token: owner.token, body: { label: "backup row", category_id: category.payload.data[0].id }
    });
    assert.equal(savedRow.status, 201);

    const bucket = await request(`/api/projects/${source.id}/storage/buckets`, {
      method: "POST", token: owner.token,
      body: { name: "backup-files", max_file_bytes: 1024, allowed_mime_types: ["text/plain"] }
    });
    assert.equal(bucket.status, 201);
    const fileBytes = Buffer.from("file contents from project backup\n");
    const fileKey = "folder/backup.txt";
    const upload = await rawRequest(harness.baseUrl, `/api/projects/${source.id}/storage/backup-files/${fileKey}`, {
      method: "PUT", token: owner.token, body: fileBytes, contentType: "text/plain"
    });
    assert.equal(upload.status, 201);

    const created = await request(`/api/projects/${source.id}/backups`, { method: "POST", token: owner.token, body: {} });
    assert.equal(created.status, 201, JSON.stringify(created.payload));
    const backup = created.payload.backup;
    assert.equal(backup.status, "verified");
    assert.deepEqual(backup.counts, { models: 2, rows: 2, relationships: 1, buckets: 1, objects: 1, object_bytes: fileBytes.length, members: 3, api_keys: 0 });

    const listed = await request(`/api/projects/${source.id}/backups`, { token: owner.token });
    assert.equal(listed.status, 200);
    assert.equal(listed.payload.backups.length, 1);
    assert.equal(listed.payload.backups[0].manifest, undefined, "the full manifest is not returned by the list API");

    const archiveResponse = await rawRequest(harness.baseUrl, `/api/projects/${source.id}/backups/${backup.id}/download`, { token: owner.token });
    assert.equal(archiveResponse.status, 200);
    const archiveBytes = Buffer.from(await archiveResponse.arrayBuffer());
    assert.equal(archiveBytes.length, backup.size_bytes);
    assert.equal(archiveBytes.subarray(0, 6).toString("latin1"), "FBENC1");
    assert.equal(archiveResponse.headers.get("cache-control"), "private, no-store");

    const localArchive = app.projectBackupService.archivePath(source.id, backup.id);
    const verified = await app.projectBackupService.verifyArchive({ archivePath: localArchive });
    assert.equal(verified.verified, true);
    assert.equal(verified.counts.objects, 1);
    assert.ok(verified.excluded.includes("account password hashes"));
    assert.ok(verified.excluded.includes("API key secrets and hashes"));

    const foreignDownload = await rawRequest(harness.baseUrl, `/api/projects/${source.id}/backups/${backup.id}/download`, { token: other.token });
    assert.equal(foreignDownload.status, 404, "another tenant cannot download the backup");
    const foreignRestore = await request(`/api/project-backups/${backup.id}/restore`, { method: "POST", token: other.token, body: {} });
    assert.equal(foreignRestore.status, 404, "another tenant cannot restore the backup");

    const foreignImport = await rawRequest(harness.baseUrl, "/api/project-backups/import", { method: "POST", token: other.token, body: archiveBytes });
    assert.equal(foreignImport.status, 403, "an authenticated user cannot register an export of another tenant's project");
    const backupsAfterForeignImport = await harness.admin.query("SELECT count(*)::integer AS count FROM feltus_base.backups WHERE project_id = $1", [source.id]);
    assert.equal(backupsAfterForeignImport.rows[0].count, 1, "a denied import leaves no database record");
    assert.deepEqual((await fs.readdir(path.join(backupRoot, "projects", source.id))).sort(), [`${backup.id}.fbproj`], "a denied import leaves no orphan archive");

    const importResponse = await rawRequest(harness.baseUrl, "/api/project-backups/import", { method: "POST", token: owner.token, body: archiveBytes });
    assert.equal(importResponse.status, 201);
    const imported = await importResponse.json();
    assert.equal(imported.backup.kind, "import");
    assert.equal(imported.backup.status, "verified");

    const incompatibleBytes = await rewriteWithIncompatibleMigration(localArchive, loadBackupKey());
    const incompatiblePath = path.join(backupRoot, "incompatible-migration.fbproj");
    await fs.writeFile(incompatiblePath, incompatibleBytes, { mode: 0o600 });
    const backupCountBeforeIncompatibleImport = await harness.admin.query("SELECT count(*)::integer AS count FROM feltus_base.backups WHERE project_id = $1", [source.id]);
    const filesBeforeIncompatibleImport = (await fs.readdir(path.join(backupRoot, "projects", source.id))).sort();
    const incompatibleImport = await rawRequest(harness.baseUrl, "/api/project-backups/import", {
      method: "POST", token: owner.token, body: incompatibleBytes
    });
    assert.equal(incompatibleImport.status, 400);
    assert.equal((await incompatibleImport.json()).code, "BACKUP_SCHEMA_INCOMPATIBLE", "archives with mismatched migration checksums are rejected");
    const backupCountAfterIncompatibleImport = await harness.admin.query("SELECT count(*)::integer AS count FROM feltus_base.backups WHERE project_id = $1", [source.id]);
    assert.equal(backupCountAfterIncompatibleImport.rows[0].count, backupCountBeforeIncompatibleImport.rows[0].count, "incompatible imports leave no database record");
    assert.deepEqual((await fs.readdir(path.join(backupRoot, "projects", source.id))).sort(), filesBeforeIncompatibleImport, "incompatible imports leave no stored archive");
    assert.deepEqual(await fs.readdir(path.join(backupRoot, "projects", ".incoming")), [], "failed imports remove their temporary upload files");

    const restored = await request(`/api/project-backups/${imported.backup.id}/restore`, { method: "POST", token: owner.token, body: { restore_members: true } });
    assert.equal(restored.status, 201, JSON.stringify(restored.payload));
    const restoredProjectId = restored.payload.restore.project_id;
    assert.match(restoredProjectId, UUID);
    trackProject(restoredProjectId);
    const restoredRows = await request(`/api/projects/${restoredProjectId}/data/records?include=category_id`, { token: owner.token });
    assert.equal(restoredRows.status, 200);
    assert.equal(restoredRows.payload.data.length, 1);
    assert.equal(restoredRows.payload.data[0].label, "backup row");
    assert.equal(restoredRows.payload.data[0].category_id.name, "backup category");
    const restoredMembers = await request(`/api/projects/${restoredProjectId}/members`, { token: owner.token });
    assert.equal(restoredMembers.status, 200);
    assert.ok(restoredMembers.payload.members.some(member => member.user_id === activeMember.id && member.role === "editor"));
    assert.ok(!restoredMembers.payload.members.some(member => member.user_id === other.id), "suspended source memberships are never reactivated by restore");
    const restoredFile = await rawRequest(harness.baseUrl, `/api/projects/${restoredProjectId}/storage/backup-files/${fileKey}`, { token: owner.token });
    assert.equal(restoredFile.status, 200);
    assert.deepEqual(Buffer.from(await restoredFile.arrayBuffer()), fileBytes);
    const restoredFilePath = path.join(storageRoot, "objects", restoredProjectId, bucket.payload.bucket.id);
    placedFiles.push(restoredFilePath);

    const emptyTarget = await project(owner, "Restore into empty target");
    const intoEmpty = await request(`/api/project-backups/${backup.id}/restore`, {
      method: "POST", token: owner.token,
      body: { mode: "into_empty", target_project_id: emptyTarget.id, confirm_target_project_id: emptyTarget.id }
    });
    assert.equal(intoEmpty.status, 201, JSON.stringify(intoEmpty.payload));
    const emptyRows = await request(`/api/projects/${emptyTarget.id}/data/records`, { token: owner.token });
    assert.equal(emptyRows.payload.data.length, 1);

    const replacementTarget = await project(owner, "Replace target");
    const targetModel = await request(`/api/projects/${replacementTarget.id}/models`, {
      method: "POST", token: owner.token,
      body: { name: "old_rows", columns: [{ name: "label", type: "text", nullable: false }] }
    });
    assert.equal(targetModel.status, 201);
    const conflict = await request(`/api/project-backups/${backup.id}/restore`, {
      method: "POST", token: owner.token,
      body: { mode: "into_empty", target_project_id: replacementTarget.id, confirm_target_project_id: replacementTarget.id }
    });
    assert.equal(conflict.status, 409, "into-empty refuses a non-empty target");
    const wrongConfirmation = await request(`/api/project-backups/${backup.id}/restore`, {
      method: "POST", token: owner.token,
      body: { mode: "replace", target_project_id: replacementTarget.id, confirm_project_name: "wrong name", replace_existing_data: true }
    });
    assert.equal(wrongConfirmation.status, 400, "replace requires the exact project name confirmation");

    const operationFenceId = crypto.randomUUID();
    await harness.admin.query(
      "INSERT INTO feltus_base.project_restores(id, backup_id, requested_by, mode, target_project_id, status) VALUES ($1, $2, $3, 'replace', $4, 'running')",
      [operationFenceId, backup.id, owner.id, replacementTarget.id]
    );
    await harness.admin.query("INSERT INTO feltus_base_private.project_write_fences(project_id, restore_id) VALUES ($1, $2)", [replacementTarget.id, operationFenceId]);
    const fencedWrite = await request(`/api/projects/${replacementTarget.id}/data/old_rows`, {
      method: "POST", token: owner.token, body: { label: "write during replacement fence" }
    });
    assert.equal(fencedWrite.status, 404, "normal tenant writes are denied while a replacement fence is active");
    const restoreScopedAccess = await app.database.withProjectTransaction(
      { userId: owner.id, projectId: replacementTarget.id, restoreId: operationFenceId },
      client => client.query("SELECT feltus_base.has_project_role($1, $2, ARRAY['owner']) AS allowed", [replacementTarget.id, owner.id])
    );
    assert.equal(restoreScopedAccess.rows[0].allowed, true, "the matching restore operation retains its narrowly scoped project access");
    const interrupted = await runBackupCommand(["project", "recover", "--confirm"], {
      env: { ...process.env, BASE_STORAGE_ROOT: storageRoot, BASE_BACKUP_ROOT: backupRoot }
    });
    assert.ok(interrupted.recovered.some(job => job.kind === "restore" && job.id === operationFenceId));
    const interruptedStatus = await harness.admin.query("SELECT status, error_code FROM feltus_base.project_restores WHERE id = $1", [operationFenceId]);
    assert.deepEqual(interruptedStatus.rows[0], { status: "failed", error_code: "INTERRUPTED" });
    const resumedWrite = await request(`/api/projects/${replacementTarget.id}/data/old_rows`, {
      method: "POST", token: owner.token, body: { label: "write after interrupted restore recovery" }
    });
    assert.equal(resumedWrite.status, 201, "recovery clears the stale restore fence and safely reopens tenant writes");

    const replace = await request(`/api/project-backups/${backup.id}/restore`, {
      method: "POST", token: owner.token,
      body: { mode: "replace", target_project_id: replacementTarget.id, confirm_project_name: replacementTarget.name, replace_existing_data: true }
    });
    assert.equal(replace.status, 201, JSON.stringify(replace.payload));
    const replacementRows = await request(`/api/projects/${replacementTarget.id}/data/records`, { token: owner.token });
    assert.equal(replacementRows.status, 200);
    assert.equal(replacementRows.payload.data.length, 1);
    assert.equal(replacementRows.payload.data[0].label, "backup row");
    const preRestoreBackups = await request(`/api/projects/${replacementTarget.id}/backups`, { token: owner.token });
    assert.ok(preRestoreBackups.payload.backups.some(item => item.kind === "pre_restore" && item.status === "verified"));

    const corruptPath = path.join(backupRoot, "corrupted.fbproj");
    await fs.copyFile(localArchive, corruptPath);
    const corruptBytes = await fs.readFile(corruptPath);
    corruptBytes[corruptBytes.length - 1] ^= 1;
    await fs.writeFile(corruptPath, corruptBytes);
    await assert.rejects(app.projectBackupService.verifyArchive({ archivePath: corruptPath }), error => error.code === "BACKUP_ARCHIVE_CORRUPT");

    for (const unsafeEntryPath of ["../outside", "/absolute", "folder\\escape", "C:/outside", "folder/./file", "%2e%2e/outside", "folder/%2e%2e/outside", "storage/files/link/../../outside"]) {
      const control = Buffer.from(JSON.stringify({ path: unsafeEntryPath }));
      const frame = Buffer.alloc(5);
      frame[0] = 1; // ENTRY_BEGIN
      frame.writeUInt32BE(control.length, 1);
      const plaintext = Buffer.concat([Buffer.from("FBARCH1\n", "latin1"), frame, control]);
      const encrypted = await new Promise((resolve, reject) => {
        const chunks = [];
        const cipher = createEncryptStream({ masterKey: loadBackupKey(), kind: "project" });
        cipher.on("data", chunk => chunks.push(Buffer.from(chunk)));
        cipher.once("error", reject);
        cipher.once("end", () => resolve(Buffer.concat(chunks)));
        cipher.end(plaintext);
      });
      const unsafeArchive = path.join(backupRoot, `unsafe-${crypto.randomUUID()}.fbproj`);
      await fs.writeFile(unsafeArchive, encrypted, { mode: 0o600 });
      await assert.rejects(
        app.projectBackupService.verifyArchive({ archivePath: unsafeArchive }),
        error => error.code === "BACKUP_ARCHIVE_PATH_INVALID",
        `crafted entry path ${JSON.stringify(unsafeEntryPath)} is rejected before staging`
      );
    }
  } finally {
    await harness.cleanup();
    for (const filePath of placedFiles) {
      if (path.resolve(filePath).startsWith(`${path.resolve(storageRoot)}${path.sep}`)) {
        await fs.rm(path.dirname(filePath), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
});
