import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { constants as fsConstants } from "node:fs";
import { trashName } from "./maintenance.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NOFOLLOW = fsConstants.O_NOFOLLOW || 0;

function storageError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function assertUuid(value) {
  if (!UUID.test(value || "")) throw storageError(400, "STORAGE_PATH_INVALID", "The storage path is invalid.");
}

async function requireDirectory(directory, { create = false } = {}) {
  if (create) await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw storageError(500, "STORAGE_ROOT_INVALID", "The configured storage path is unsafe.");
}

export function resolveStorageRoot(env = process.env) {
  const value = typeof env.BASE_STORAGE_ROOT === "string" && env.BASE_STORAGE_ROOT.trim() ? env.BASE_STORAGE_ROOT.trim() : "./storage";
  return path.resolve(value);
}

export async function prepareStorageRoot(root) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw storageError(500, "STORAGE_ROOT_INVALID", "The configured storage path is unsafe.");
  await requireDirectory(path.join(root, ".tmp"), { create: true });
  await requireDirectory(path.join(root, "objects"), { create: true });
  return fs.realpath(root);
}

export function objectPath(root, projectId, bucketId, objectId) {
  assertUuid(projectId);
  assertUuid(bucketId);
  assertUuid(objectId);
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, "objects", projectId, bucketId, objectId);
  const relative = path.relative(resolvedRoot, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw storageError(400, "STORAGE_PATH_INVALID", "The storage path is invalid.");
  }
  return target;
}

async function ensureObjectDirectories(root, projectId, bucketId) {
  const objects = path.join(root, "objects");
  await requireDirectory(objects);
  const project = path.join(objects, projectId);
  await requireDirectory(project, { create: true });
  const bucket = path.join(project, bucketId);
  await requireDirectory(bucket, { create: true });
  return bucket;
}

async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw storageError(500, "STORAGE_WRITE_FAILED", "The file could not be stored.");
    offset += bytesWritten;
  }
}

export async function stageUpload(req, root, maxBytes) {
  await prepareStorageRoot(root);
  const tempDirectory = path.join(root, ".tmp");
  await requireDirectory(tempDirectory);
  const tempPath = path.join(tempDirectory, crypto.randomUUID());
  const handle = await fs.open(tempPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW, 0o600);
  const digest = crypto.createHash("sha256");
  let sizeBytes = 0;
  try {
    for await (const chunk of req) {
      sizeBytes += chunk.length;
      if (sizeBytes > maxBytes) throw storageError(413, "STORAGE_FILE_TOO_LARGE", "The uploaded file exceeds this bucket's size limit.");
      digest.update(chunk);
      await writeAll(handle, chunk);
    }
    await handle.sync();
    return { tempPath, sizeBytes, sha256: digest.digest("hex") };
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(tempPath, { force: true });
    throw error;
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function commitStagedUpload({ root, projectId, bucketId, objectId, tempPath }) {
  const bucketDirectory = await ensureObjectDirectories(root, projectId, bucketId);
  const finalPath = objectPath(root, projectId, bucketId, objectId);
  await fs.rename(tempPath, finalPath);
  return finalPath;
}

export async function rollbackObjectFile(filePath) {
  await fs.rm(filePath, { force: true }).catch(() => {});
}

export async function moveObjectToTrash({ root, projectId, bucketId, objectId }) {
  const bucketDirectory = await ensureObjectDirectories(root, projectId, bucketId);
  const originalPath = objectPath(root, projectId, bucketId, objectId);
  // The object id is kept in the trash name so backups and the storage sweep can find a file whose
  // physical removal was deferred.
  const trashPath = path.join(bucketDirectory, trashName(objectId, crypto.randomUUID()));
  await fs.rename(originalPath, trashPath);
  return { originalPath, trashPath };
}

export async function restoreTrashedObject({ originalPath, trashPath }) {
  await fs.rename(trashPath, originalPath).catch(() => {});
}

export async function removeTrashedObject(trashPath) {
  await fs.rm(trashPath, { force: true });
}

export async function objectReadStream({ root, projectId, bucketId, objectId, expectedSize }) {
  const resolvedRoot = await prepareStorageRoot(root);
  const filePath = objectPath(resolvedRoot, projectId, bucketId, objectId);
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== Number(expectedSize)) {
      throw storageError(500, "STORAGE_INTEGRITY_FAILURE", "The stored file failed its integrity check.");
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  // The stream owns the FileHandle and closes it exactly once. Never pass handle.fd (a bare number) to a stream
  // and close the handle as well: the number is closed twice, and the second close can hit a descriptor the
  // kernel has meanwhile given to another file or socket.
  return handle.createReadStream({ autoClose: true });
}

export function validateObjectKey(value) {
  if (typeof value !== "string" || !value.length || Buffer.byteLength(value, "utf8") > 1024 || value.startsWith("/") || value.includes("\\") || value.includes("\0")) {
    throw storageError(400, "STORAGE_PATH_INVALID", "The object path is invalid.");
  }
  const segments = value.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === ".." || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(segment))) {
    throw storageError(400, "STORAGE_PATH_INVALID", "The object path is invalid.");
  }
  return value;
}

export function validateMimeType(value) {
  const mimeType = String(value || "application/octet-stream").split(";", 1)[0].trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(mimeType)) {
    throw storageError(400, "STORAGE_MIME_INVALID", "The file content type is invalid.");
  }
  return mimeType;
}

export function mimeTypeAllowed(mimeType, allowedTypes) {
  if (!Array.isArray(allowedTypes) || allowedTypes.length === 0) return true;
  return allowedTypes.some(pattern => {
    const escaped = String(pattern).toLowerCase().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(mimeType);
  });
}

export function storageErrorResponse(error) {
  return { status: error.status || 500, code: error.code || "STORAGE_ERROR", message: error.status ? error.message : "The storage operation could not be completed." };
}
