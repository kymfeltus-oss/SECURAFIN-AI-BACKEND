import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createEncryptStream, sha256Hex } from "../../src/backup/archive.js";
import { createProjectBackupService } from "../../src/backup/project.js";

function frame(type, payload) {
  const frame = Buffer.alloc(5);
  frame[0] = type;
  frame.writeUInt32BE(payload.length, 1);
  return Buffer.concat([frame, payload]);
}

function begin(entryPath) {
  return frame(1, Buffer.from(JSON.stringify({ path: entryPath })));
}

function end(size, sha256) {
  return frame(3, Buffer.from(JSON.stringify({ size, sha256 })));
}

function encrypted(plaintext, masterKey) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const cipher = createEncryptStream({ masterKey, kind: "project" });
    cipher.on("data", chunk => chunks.push(Buffer.from(chunk)));
    cipher.once("error", reject);
    cipher.once("end", () => resolve(Buffer.concat(chunks)));
    cipher.end(Buffer.concat([Buffer.from("FBARCH1\n", "latin1"), plaintext]));
  });
}

test("project archive parser rejects crafted traversal and absolute entry paths", async () => {
  const workRoot = path.resolve(".feltus-runtime", `archive-path-${crypto.randomUUID()}`);
  const backupRoot = path.join(workRoot, "backups");
  await fs.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const masterKey = crypto.randomBytes(32);
  const service = createProjectBackupService({
    database: {},
    env: { BASE_BACKUP_ENCRYPTION_KEY: masterKey.toString("base64url") },
    storageRoot: path.join(workRoot, "storage"),
    backupRoot
  });
  try {
    for (const entryPath of ["../outside", "/absolute", "folder\\escape", "C:/outside", "folder/./file", "nul\0segment"]) {
      const archivePath = path.join(backupRoot, `${crypto.randomUUID()}.fbproj`);
      await fs.writeFile(archivePath, await encrypted(begin(entryPath), masterKey), { mode: 0o600 });
      await assert.rejects(
        service.verifyArchive({ archivePath }),
        error => error.code === "BACKUP_ARCHIVE_PATH_INVALID",
        `unsafe entry ${JSON.stringify(entryPath)} must be rejected before extraction`
      );
    }

    const duplicatePath = path.join(backupRoot, `${crypto.randomUUID()}.fbproj`);
    const duplicateFrames = Buffer.concat([
      begin("project.json"),
      end(0, sha256Hex(Buffer.alloc(0))),
      begin("project.json")
    ]);
    await fs.writeFile(duplicatePath, await encrypted(duplicateFrames, masterKey), { mode: 0o600 });
    await assert.rejects(service.verifyArchive({ archivePath: duplicatePath }), error => error.code === "BACKUP_ARCHIVE_PATH_INVALID", "duplicate names cannot target the same extraction path");

    const malformedManifestPath = path.join(backupRoot, `${crypto.randomUUID()}.fbproj`);
    const malformedManifest = Buffer.from("{not-json");
    const malformedManifestFrames = Buffer.concat([
      begin("manifest.json"),
      frame(2, malformedManifest),
      end(malformedManifest.length, sha256Hex(malformedManifest)),
      frame(4, Buffer.from(JSON.stringify({ entries: 1 })))
    ]);
    await fs.writeFile(malformedManifestPath, await encrypted(malformedManifestFrames, masterKey), { mode: 0o600 });
    await assert.rejects(service.verifyArchive({ archivePath: malformedManifestPath }), error => error.code === "BACKUP_ARCHIVE_CORRUPT", "malformed manifests are rejected");

    const checksumPath = path.join(backupRoot, `${crypto.randomUUID()}.fbproj`);
    const data = Buffer.from("entry bytes");
    const mismatchedChecksum = Buffer.concat([begin("project.json"), frame(2, data), end(data.length, "0".repeat(64))]);
    await fs.writeFile(checksumPath, await encrypted(mismatchedChecksum, masterKey), { mode: 0o600 });
    await assert.rejects(service.verifyArchive({ archivePath: checksumPath }), error => error.code === "BACKUP_ARCHIVE_CORRUPT", "entry checksum mismatches are rejected");
  } finally {
    await fs.rm(workRoot, { recursive: true, force: true });
  }
});
