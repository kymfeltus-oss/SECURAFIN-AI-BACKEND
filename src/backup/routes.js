import { bearerToken, readJson, sendEmpty, sendJson } from "../api/http.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_IMPORT_BYTES = 64 * 1024 ** 3;

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function attachmentName(value) {
  const name = `${String(value || "project-backup")}.fbproj`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120);
  return `attachment; filename="${name}"`;
}

export function createProjectBackupRoutes({ backupService, authService }) {
  async function authenticate(req) {
    const user = await authService.authenticate(bearerToken(req));
    if (!user) throw fail(401, "AUTH_REQUIRED", "Sign in is required.");
    return user;
  }

  return async function handleProjectBackupRoute(req, res, url) {
    const method = req.method || "GET";
    const projectBackups = /^\/api\/projects\/([0-9a-f-]{36})\/backups$/.exec(url.pathname);
    if (projectBackups && ["GET", "POST"].includes(method)) {
      const projectId = projectBackups[1];
      if (!UUID.test(projectId)) throw fail(404, "PROJECT_NOT_FOUND", "Project not found.");
      const actor = await authenticate(req);
      if (method === "GET") return sendJson(res, 200, { backups: await backupService.listBackups({ actorId: actor.id, projectId }) });
      const created = await backupService.createBackup({ actorId: actor.id, projectId, kind: "manual" });
      return sendJson(res, 201, { backup: created });
    }

    const projectBackupFile = /^\/api\/projects\/([0-9a-f-]{36})\/backups\/([0-9a-f-]{36})\/download$/.exec(url.pathname);
    if (projectBackupFile && method === "GET") {
      const [, projectId, backupId] = projectBackupFile;
      if (!UUID.test(projectId) || !UUID.test(backupId)) throw fail(404, "BACKUP_NOT_FOUND", "Backup not found.");
      const actor = await authenticate(req);
      const opened = await backupService.openArchive({ actorId: actor.id, backupId });
      if (!opened || opened.backup.project_id !== projectId) throw fail(404, "BACKUP_NOT_FOUND", "Backup not found.");
      res.writeHead(200, {
        "Content-Type": "application/vnd.feltus-base.project-backup",
        "Content-Length": String(opened.size),
        "Content-Disposition": attachmentName(backupId),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff"
      });
      opened.stream.on("error", () => res.destroy());
      req.on("aborted", () => opened.stream.destroy());
      opened.stream.pipe(res);
      return true;
    }

    if (url.pathname === "/api/project-backups/import" && method === "POST") {
      const actor = await authenticate(req);
      const rawLength = req.headers["content-length"];
      const declaredLength = rawLength === undefined ? null : Number(rawLength);
      if (declaredLength !== null && (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > MAX_IMPORT_BYTES)) {
        throw fail(413, "BACKUP_ARCHIVE_TOO_LARGE", "The backup archive exceeds the allowed size.");
      }
      const imported = await backupService.importArchive({ actorId: actor.id, source: req, declaredLength });
      return sendJson(res, 201, { backup: imported });
    }

    const deletedBackups = /^\/api\/project-backups\/deleted$/.test(url.pathname);
    if (deletedBackups && method === "GET") {
      const actor = await authenticate(req);
      return sendJson(res, 200, { backups: await backupService.listDeletedProjectBackups({ actorId: actor.id }) });
    }

    const restoreBackup = /^\/api\/project-backups\/([0-9a-f-]{36})\/restore$/.exec(url.pathname);
    if (restoreBackup && method === "POST") {
      const backupId = restoreBackup[1];
      if (!UUID.test(backupId)) throw fail(404, "BACKUP_NOT_FOUND", "Backup not found.");
      const actor = await authenticate(req);
      const body = await readJson(req, { maxBytes: 16 * 1024 });
      const restored = await backupService.restore({
        actorId: actor.id,
        backupId,
        mode: body.mode ?? "new_project",
        targetProjectId: body.target_project_id ?? null,
        name: body.name ?? null,
        confirmTargetProjectId: body.confirm_target_project_id ?? null,
        confirmProjectName: body.confirm_project_name ?? null,
        replaceExistingData: body.replace_existing_data === true,
        restoreMembers: body.restore_members === true
      });
      return sendJson(res, 201, { restore: restored });
    }

    const restoreStatus = /^\/api\/project-restores\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (restoreStatus && method === "GET") {
      const restoreId = restoreStatus[1];
      if (!UUID.test(restoreId)) throw fail(404, "RESTORE_NOT_FOUND", "Restore not found.");
      const actor = await authenticate(req);
      const result = await backupService.getRestore({ actorId: actor.id, restoreId });
      if (!result) throw fail(404, "RESTORE_NOT_FOUND", "Restore not found.");
      return sendJson(res, 200, { restore: result });
    }

    if (url.pathname.includes("/backups") || url.pathname.startsWith("/api/project-backups/") || url.pathname.startsWith("/api/project-restores/")) {
      return sendEmpty(res, 405, { Allow: "GET, POST" });
    }
    return false;
  };
}
