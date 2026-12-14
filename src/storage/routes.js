import crypto from "node:crypto";
import path from "node:path";
import { bearerToken, readJson, sendJson } from "../api/http.js";
import { authenticateProjectCredential } from "../security/project-credentials.js";
import {
  commitStagedUpload,
  mimeTypeAllowed,
  moveObjectToTrash,
  objectReadStream,
  prepareStorageRoot,
  removeTrashedObject,
  resolveStorageRoot,
  restoreTrashedObject,
  rollbackObjectFile,
  stageUpload,
  storageErrorResponse,
  validateMimeType,
  validateObjectKey
} from "./local-store.js";
import { removeWhenUnfenced } from "./maintenance.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BUCKET = /^[a-z0-9_-]{1,40}$/;
const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]{0,126})$/;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function signToken(payload, secret) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function verifyToken(token, secret) {
  if (typeof token !== "string" || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return null;
  // Compare the canonical base64url text, not decoded bytes: decoding ignores the final character's
  // padding bits, which would let several spellings of one signature verify.
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(parts[0]).digest("base64url"), "ascii");
  const supplied = Buffer.from(parts[1], "ascii");
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (payload?.v !== 1 || !UUID.test(payload.projectId || "") || !UUID.test(payload.bucketId || "") ||
        !UUID.test(payload.objectId || "") || !UUID.test(payload.userId || "") ||
        !Number.isSafeInteger(payload.expiresAt) || payload.expiresAt <= Date.now()) return null;
    return payload;
  } catch { return null; }
}

function objectDisposition(objectKey) {
  const fileName = path.posix.basename(objectKey).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "download";
  return `attachment; filename="${fileName}"`;
}

function decodeObjectCursor(value) {
  if (typeof value !== "string" || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw fail(400, "STORAGE_CURSOR_INVALID", "The storage cursor is invalid.");
  }
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const createdAt = new Date(parsed?.created_at);
    if (!UUID.test(parsed?.id || "") || !Number.isFinite(createdAt.getTime())) throw new Error("Invalid cursor.");
    return { id: parsed.id, createdAt: createdAt.toISOString() };
  } catch {
    throw fail(400, "STORAGE_CURSOR_INVALID", "The storage cursor is invalid.");
  }
}

function encodeObjectCursor(row) {
  return Buffer.from(JSON.stringify({ id: row.id, created_at: new Date(row.created_at).toISOString() })).toString("base64url");
}

function storagePrefixPattern(value) {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 1024) throw fail(400, "STORAGE_PREFIX_INVALID", "The storage prefix is invalid.");
  const hasTrailingSlash = value.endsWith("/");
  const key = hasTrailingSlash ? value.slice(0, -1) : value;
  const normalized = validateObjectKey(key);
  return `${normalized.replace(/[\\%_]/g, "\\$&")}${hasTrailingSlash ? "/" : ""}%`;
}

function streamFile(req, res, file, { publicAccess = false } = {}) {
  res.writeHead(200, {
    "Content-Type": file.mime_type,
    "Content-Length": String(file.size_bytes),
    "Content-Disposition": objectDisposition(file.object_key),
    "Cache-Control": publicAccess ? "public, max-age=60" : "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox"
  });
  file.stream.on("error", () => {
    if (!res.headersSent) sendJson(res, 500, { error: "The stored file could not be read." });
    else res.destroy();
  });
  req.on("aborted", () => file.stream.destroy());
  file.stream.pipe(res);
}

export function createStorageRoutes({ database, authService, serviceKeyPepper = "", signingSecret = "", storageRoot = resolveStorageRoot(), publicUrl = "http://127.0.0.1:4310", logger = console }) {
  if (typeof signingSecret !== "string" || Buffer.byteLength(signingSecret, "utf8") < 32) {
    throw fail(503, "STORAGE_SIGNING_SECRET_UNAVAILABLE", "Signed file access is not configured.");
  }

  async function authenticate(req, projectId, scope) {
    const session = await authService.authenticate(bearerToken(req));
    if (session) return { userId: session.id, session, key: null };
    const token = req.headers["x-feltus-key"];
    const key = await authenticateProjectCredential(database, {
      token,
      pepper: serviceKeyPepper,
      projectId,
      scope,
      allowService: true
    });
    if (!key) throw fail(401, "AUTH_REQUIRED", "Sign in or provide a valid project credential.");
    return { userId: key.owner_user_id, session: null, key };
  }

  async function sendDownload(req, res, root, row, { publicAccess = false } = {}) {
    if (!row) throw fail(404, "STORAGE_OBJECT_NOT_FOUND", "File not found.");
    const stream = await objectReadStream({
      root,
      projectId: row.project_id,
      bucketId: row.bucket_id,
      objectId: row.object_id,
      expectedSize: row.size_bytes
    });
    streamFile(req, res, { ...row, stream }, { publicAccess });
  }

  return async function handleStorageRoute(req, res, url) {
    const publicDownload = /^\/api\/storage\/public\/([0-9a-f-]{36})\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (publicDownload && req.method === "GET") {
      const [, projectId, bucketName, encodedKey] = publicDownload;
      if (!UUID.test(projectId) || !BUCKET.test(bucketName)) throw fail(404, "STORAGE_OBJECT_NOT_FOUND", "File not found.");
      let objectKey;
      try { objectKey = validateObjectKey(decodeURIComponent(encodedKey)); }
      catch { throw fail(404, "STORAGE_OBJECT_NOT_FOUND", "File not found."); }
      const result = await database.withTransaction({}, client => client.query(
        "SELECT * FROM feltus_base.get_public_storage_object($1, $2, $3)", [projectId, bucketName, objectKey]
      ));
      const row = result.rows[0] && {
        ...result.rows[0], object_id: result.rows[0].object_id,
        object_key: result.rows[0].object_key, size_bytes: Number(result.rows[0].size_bytes)
      };
      await sendDownload(req, res, storageRoot, row, { publicAccess: true });
      return true;
    }

    const signedDownload = /^\/api\/storage\/signed\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
    if (signedDownload && req.method === "GET") {
      const payload = verifyToken(signedDownload[1], signingSecret);
      if (!payload) throw fail(404, "SIGNED_URL_INVALID", "The signed file link is invalid or expired.");
      const result = await database.withProjectTransaction({ userId: payload.userId, projectId: payload.projectId }, client =>
        client.query(
          "SELECT object.project_id, object.bucket_id, object.id AS object_id, object.object_key, object.mime_type, object.size_bytes, object.sha256 FROM feltus_base.storage_objects AS object WHERE object.project_id = $1 AND object.bucket_id = $2 AND object.id = $3",
          [payload.projectId, payload.bucketId, payload.objectId]
        )
      );
      const row = result.rows[0] && { ...result.rows[0], size_bytes: Number(result.rows[0].size_bytes) };
      await sendDownload(req, res, storageRoot, row);
      return true;
    }

    const bucketCollection = /^\/api\/projects\/([0-9a-f-]{36})\/storage\/buckets$/.exec(url.pathname);
    if (bucketCollection && ["GET", "POST"].includes(req.method)) {
      const projectId = bucketCollection[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const scope = req.method === "GET" ? "storage:read" : "storage:write";
      const actor = await authenticate(req, projectId, scope);
      if (req.method === "GET") {
        const result = await database.withProjectTransaction({ userId: actor.userId, projectId }, client =>
          client.query("SELECT id, name, is_public, max_file_bytes, allowed_mime_types, created_at FROM feltus_base.storage_buckets WHERE project_id = $1 ORDER BY name", [projectId])
        );
        return sendJson(res, 200, { buckets: result.rows });
      }
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const maximum = body.max_file_bytes === undefined ? 10 * 1024 * 1024 : Number(body.max_file_bytes);
      const mimeTypes = body.allowed_mime_types === undefined ? [] : body.allowed_mime_types;
      if (!BUCKET.test(name) || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > MAX_FILE_BYTES ||
          typeof body.is_public !== "undefined" && typeof body.is_public !== "boolean" ||
          !Array.isArray(mimeTypes) || mimeTypes.length > 64 || mimeTypes.some(type => typeof type !== "string" || !MIME_PATTERN.test(type))) {
        throw fail(400, "STORAGE_BUCKET_INVALID", "Bucket settings are invalid.");
      }
      const result = await database.withProjectTransaction({ userId: actor.userId, projectId }, client => client.query(
        "INSERT INTO feltus_base.storage_buckets(project_id, name, is_public, max_file_bytes, allowed_mime_types) VALUES ($1, $2, $3, $4, $5::text[]) RETURNING id, name, is_public, max_file_bytes, allowed_mime_types, created_at",
        [projectId, name, body.is_public === true, maximum, mimeTypes.map(type => type.toLowerCase())]
      ));
      return sendJson(res, 201, { bucket: result.rows[0] });
    }

    const bucketItem = /^\/api\/projects\/([0-9a-f-]{36})\/storage\/buckets\/([^/]+)$/.exec(url.pathname);
    if (bucketItem && req.method === "DELETE") {
      const [, projectId, bucketName] = bucketItem;
      if (!UUID.test(projectId) || !BUCKET.test(bucketName)) throw fail(404, "STORAGE_BUCKET_NOT_FOUND", "Bucket not found.");
      const actor = await authenticate(req, projectId, "storage:write");
      const result = await database.withProjectTransaction({ userId: actor.userId, projectId }, async client => {
        const privilege = await client.query("SELECT feltus_base.has_project_role($1, $2, ARRAY['owner', 'admin']) AS can_manage", [projectId, actor.userId]);
        if (privilege.rows[0]?.can_manage !== true) throw fail(403, "ACCESS_DENIED", "Project administrator access is required to delete a bucket.");
        const bucket = await client.query("SELECT id FROM feltus_base.storage_buckets WHERE project_id = $1 AND name = $2 FOR UPDATE", [projectId, bucketName]);
        if (!bucket.rows[0]) return false;
        const count = await client.query("SELECT count(*)::integer AS count FROM feltus_base.storage_objects WHERE bucket_id = $1", [bucket.rows[0].id]);
        if (count.rows[0].count > 0) throw fail(409, "STORAGE_BUCKET_NOT_EMPTY", "Delete or move the bucket's files before deleting it.");
        const deleted = await client.query("DELETE FROM feltus_base.storage_buckets WHERE id = $1 RETURNING id", [bucket.rows[0].id]);
        return deleted.rowCount === 1;
      });
      if (!result) throw fail(404, "STORAGE_BUCKET_NOT_FOUND", "Bucket not found.");
      return sendJson(res, 200, { deleted: true });
    }

    const usageRoute = /^\/api\/projects\/([0-9a-f-]{36})\/storage\/usage$/.exec(url.pathname);
    if (usageRoute && req.method === "GET") {
      const projectId = usageRoute[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const actor = await authenticate(req, projectId, "storage:read");
      const result = await database.withProjectTransaction({ userId: actor.userId, projectId }, client => client.query(
        "SELECT count(*)::integer AS object_count, COALESCE(sum(size_bytes), 0)::bigint AS bytes_used FROM feltus_base.storage_objects WHERE project_id = $1",
        [projectId]
      ));
      return sendJson(res, 200, { usage: result.rows[0] });
    }

    const signedUrlRoute = /^\/api\/projects\/([0-9a-f-]{36})\/storage\/signed-url$/.exec(url.pathname);
    if (signedUrlRoute && req.method === "POST") {
      const projectId = signedUrlRoute[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const actor = await authenticate(req, projectId, "storage:read");
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      if (typeof body.bucket !== "string" || !BUCKET.test(body.bucket)) throw fail(400, "STORAGE_OBJECT_NOT_FOUND", "File not found.");
      const objectKey = validateObjectKey(body.object_key);
      const seconds = body.expires_in_seconds === undefined ? 300 : Number(body.expires_in_seconds);
      if (!Number.isInteger(seconds) || seconds < 30 || seconds > 86400) throw fail(400, "SIGNED_URL_DURATION_INVALID", "Signed file links must expire between 30 seconds and 24 hours.");
      const result = await database.withProjectTransaction({ userId: actor.userId, projectId }, client =>
        client.query(
          "SELECT object.bucket_id, object.id AS object_id FROM feltus_base.storage_objects AS object JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id WHERE object.project_id = $1 AND bucket.name = $2 AND object.object_key = $3",
          [projectId, body.bucket, objectKey]
        )
      );
      if (!result.rows[0]) throw fail(404, "STORAGE_OBJECT_NOT_FOUND", "File not found.");
      const expiresAt = Date.now() + seconds * 1000;
      const token = signToken({ v: 1, projectId, bucketId: result.rows[0].bucket_id, objectId: result.rows[0].object_id, userId: actor.userId, expiresAt }, signingSecret);
      const urlValue = new URL(`/api/storage/signed/${token}`, publicUrl).toString();
      return sendJson(res, 201, { signed_url: urlValue, expires_at: new Date(expiresAt).toISOString() });
    }

    const objectCollection = /^\/api\/projects\/([0-9a-f-]{36})\/storage\/([^/]+)$/.exec(url.pathname);
    if (objectCollection && req.method === "GET") {
      const [, projectId, bucketName] = objectCollection;
      if (!UUID.test(projectId) || !BUCKET.test(bucketName)) throw fail(404, "STORAGE_BUCKET_NOT_FOUND", "Bucket not found.");
      const actor = await authenticate(req, projectId, "storage:read");
      const requestedLimit = url.searchParams.get("limit");
      const limit = requestedLimit === null ? 50 : Number(requestedLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail(400, "STORAGE_LIMIT_INVALID", "Storage listing limits must be between 1 and 100.");
      const pattern = storagePrefixPattern(url.searchParams.get("prefix"));
      const cursorValue = url.searchParams.get("cursor");
      const cursor = cursorValue ? decodeObjectCursor(cursorValue) : null;
      const result = await database.withProjectTransaction({ userId: actor.userId, projectId }, client => client.query(
        `SELECT object.id, object.object_key, object.mime_type, object.size_bytes, object.sha256, object.created_at, object.updated_at
           FROM feltus_base.storage_objects AS object
           JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id AND bucket.project_id = object.project_id
          WHERE object.project_id = $1 AND bucket.name = $2
            AND ($3::text IS NULL OR object.object_key LIKE $3 ESCAPE chr(92))
            AND ($4::timestamptz IS NULL OR (object.created_at, object.id) < ($4::timestamptz, $5::uuid))
          ORDER BY object.created_at DESC, object.id DESC
          LIMIT $6`,
        [projectId, bucketName, pattern, cursor?.createdAt || null, cursor?.id || null, limit + 1]
      ));
      const hasMore = result.rows.length > limit;
      const rows = result.rows.slice(0, limit).map(row => ({ ...row, size_bytes: Number(row.size_bytes) }));
      const nextCursor = hasMore && rows.length ? encodeObjectCursor(rows.at(-1)) : null;
      return sendJson(res, 200, { objects: rows, next_cursor: nextCursor });
    }

    const objectRoute = /^\/api\/projects\/([0-9a-f-]{36})\/storage\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (objectRoute && ["PUT", "GET", "DELETE"].includes(req.method)) {
      const [, projectId, bucketName, encodedKey] = objectRoute;
      if (!UUID.test(projectId) || !BUCKET.test(bucketName)) throw fail(404, "STORAGE_OBJECT_NOT_FOUND", "File not found.");
      let objectKey;
      try { objectKey = validateObjectKey(decodeURIComponent(encodedKey)); }
      catch { throw fail(400, "STORAGE_PATH_INVALID", "The object path is invalid."); }
      const isWrite = req.method === "PUT" || req.method === "DELETE";
      const actor = await authenticate(req, projectId, isWrite ? "storage:write" : "storage:read");
      if (req.method === "PUT") {
        const bucketResult = await database.withProjectTransaction({ userId: actor.userId, projectId }, client =>
          client.query(
            "SELECT id, max_file_bytes, allowed_mime_types, feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']) AS can_write FROM feltus_base.storage_buckets WHERE project_id = $1 AND name = $2",
            [projectId, bucketName]
          )
        );
        const initialBucket = bucketResult.rows[0];
        if (!initialBucket) throw fail(404, "STORAGE_BUCKET_NOT_FOUND", "Bucket not found.");
        // Reject read-only members before any upload bytes are staged on disk; RLS remains the enforcing layer.
        if (initialBucket.can_write !== true) throw fail(403, "ACCESS_DENIED", "Project write access is required to upload files.");
        const mimeType = validateMimeType(req.headers["content-type"]);
        if (!mimeTypeAllowed(mimeType, initialBucket.allowed_mime_types)) throw fail(415, "STORAGE_MIME_NOT_ALLOWED", "This file type is not allowed in the bucket.");
        const length = Number(req.headers["content-length"] || 0);
        if (Number.isFinite(length) && length > Number(initialBucket.max_file_bytes)) throw fail(413, "STORAGE_FILE_TOO_LARGE", "The uploaded file exceeds this bucket's size limit.");
        const root = await prepareStorageRoot(storageRoot);
        const staged = await stageUpload(req, root, Number(initialBucket.max_file_bytes));
        const objectId = crypto.randomUUID();
        let committedFile = null;
        try {
          const saved = await database.withProjectTransaction({ userId: actor.userId, projectId }, async client => {
            const currentBucket = await client.query("SELECT id, max_file_bytes, allowed_mime_types FROM feltus_base.storage_buckets WHERE project_id = $1 AND name = $2 FOR SHARE", [projectId, bucketName]);
            const bucket = currentBucket.rows[0];
            if (!bucket) throw fail(404, "STORAGE_BUCKET_NOT_FOUND", "Bucket not found.");
            if (staged.sizeBytes > Number(bucket.max_file_bytes)) throw fail(413, "STORAGE_FILE_TOO_LARGE", "The uploaded file exceeds this bucket's size limit.");
            if (!mimeTypeAllowed(mimeType, bucket.allowed_mime_types)) throw fail(415, "STORAGE_MIME_NOT_ALLOWED", "This file type is not allowed in the bucket.");
            const inserted = await client.query(
              "INSERT INTO feltus_base.storage_objects(id, project_id, bucket_id, object_key, owner_user_id, mime_type, size_bytes, sha256) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, project_id, bucket_id, object_key, mime_type, size_bytes, sha256, created_at",
              [objectId, projectId, bucket.id, objectKey, actor.userId, mimeType, staged.sizeBytes, staged.sha256]
            );
            committedFile = await commitStagedUpload({ root, projectId, bucketId: bucket.id, objectId, tempPath: staged.tempPath });
            return inserted.rows[0];
          });
          return sendJson(res, 201, { object: saved });
        } catch (error) {
          await rollbackObjectFile(committedFile);
          await rollbackObjectFile(staged.tempPath);
          throw error;
        }
      }

      if (req.method === "GET") {
        const result = await database.withProjectTransaction({ userId: actor.userId, projectId }, client => client.query(
          "SELECT object.project_id, object.bucket_id, object.id AS object_id, object.object_key, object.mime_type, object.size_bytes, object.sha256 FROM feltus_base.storage_objects AS object JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id WHERE object.project_id = $1 AND bucket.name = $2 AND object.object_key = $3",
          [projectId, bucketName, objectKey]
        ));
        const row = result.rows[0] && { ...result.rows[0], size_bytes: Number(result.rows[0].size_bytes) };
        await sendDownload(req, res, storageRoot, row);
        return true;
      }

      let moved = null;
      try {
        const removed = await database.withProjectTransaction({ userId: actor.userId, projectId }, async client => {
          const privilege = await client.query("SELECT feltus_base.has_project_role($1, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']) AS can_write", [projectId]);
          if (privilege.rows[0]?.can_write !== true) throw fail(403, "ACCESS_DENIED", "Project write access is required to delete files.");
          const found = await client.query(
            "SELECT object.id AS object_id, object.bucket_id FROM feltus_base.storage_objects AS object JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id WHERE object.project_id = $1 AND bucket.name = $2 AND object.object_key = $3 FOR UPDATE OF object",
            [projectId, bucketName, objectKey]
          );
          if (!found.rows[0]) return null;
          const deleted = await client.query("DELETE FROM feltus_base.storage_objects WHERE id = $1 RETURNING id", [found.rows[0].object_id]);
          if (!deleted.rowCount) return null;
          moved = await moveObjectToTrash({ root: storageRoot, projectId, bucketId: found.rows[0].bucket_id, objectId: found.rows[0].object_id });
          return deleted.rows[0];
        });
        if (!removed) throw fail(404, "STORAGE_OBJECT_NOT_FOUND", "File not found.");
      } catch (error) {
        if (moved) await restoreTrashedObject(moved);
        throw error;
      }
      // While a backup is copying files, removal is deferred to the storage sweep (see maintenance.js).
      await removeWhenUnfenced(database, () => removeTrashedObject(moved.trashPath))
        .catch(() => logger.error?.("FELTUS BASE left a deleted file in its private cleanup area."));
      return sendJson(res, 200, { deleted: true });
    }

    if (url.pathname.startsWith("/api/storage/") || /\/storage(?:\/|$)/.test(url.pathname)) {
      const response = storageErrorResponse(fail(404, "STORAGE_ROUTE_NOT_FOUND", "Storage route not found."));
      sendJson(res, response.status, { error: response.message, code: response.code });
      return true;
    }
    return false;
  };
}
