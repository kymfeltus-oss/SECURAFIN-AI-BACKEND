import fs from "node:fs/promises";
import path from "node:path";
import { connectAdminClient, createDatabase } from "../database/pool.js";
import { resolveStorageRoot } from "../storage/local-store.js";
import { STORAGE_FENCE_KEY } from "../storage/maintenance.js";
import { createProjectBackupService } from "./project.js";
import { isInside, quoteIdentifier } from "./common.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCHEMA = /^feltus_p_[a-f0-9]{32}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function retentionDays(env) {
  const raw = env.BASE_PROJECT_DELETE_RETENTION_DAYS;
  const value = raw == null || raw === "" ? 30 : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 3650) {
    throw Object.assign(new Error("Project deletion retention must be between 1 and 3650 days."), { code: "PROJECT_RETENTION_CONFIG_INVALID" });
  }
  return value;
}

function purgeError(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

/** Permanently removes one previously confirmed project after its retention period and backup are verified. */
export async function purgeDeletedProject({ env = process.env, projectId, confirmName, logger = console, now = () => Date.now(), dryRun = false } = {}) {
  if (!UUID.test(projectId || "") || typeof confirmName !== "string" || !confirmName.trim()) {
    throw purgeError("PROJECT_PURGE_CONFIRMATION_REQUIRED", 400, "A project id and exact project-name confirmation are required.");
  }
  const days = retentionDays(env);
  const database = createDatabase({ env, logger });
  const admin = await connectAdminClient({ env, applicationName: "feltus-base-project-purge" });
  const backupService = createProjectBackupService({ database, env, logger });
  let locked = false;
  try {
    const lock = await admin.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [STORAGE_FENCE_KEY]);
    if (lock.rows[0]?.acquired !== true) throw purgeError("PROJECT_PURGE_BACKUP_BUSY", 409, "A backup or storage maintenance job is running.");
    locked = true;

    const result = await admin.query(
      `SELECT project.id, project.name, project.schema_name, project.status, project.updated_at,
              backup.id AS backup_id, backup.archive_sha256, backup.created_at AS backup_created_at
         FROM feltus_base.projects AS project
         LEFT JOIN LATERAL (
           SELECT id, archive_sha256, created_at
             FROM feltus_base.backups
            WHERE project_id = project.id AND kind = 'pre_delete' AND status = 'verified'
            ORDER BY created_at DESC, id DESC LIMIT 1
         ) AS backup ON true
        WHERE project.id = $1`,
      [projectId]
    );
    const project = result.rows[0];
    if (!project) throw purgeError("PROJECT_NOT_FOUND", 404, "Project not found.");
    if (project.status !== "deleting") throw purgeError("PROJECT_PURGE_NOT_QUEUED", 409, "The project has not been confirmed for deletion.");
    if (project.name !== confirmName) throw purgeError("PROJECT_PURGE_CONFIRMATION_MISMATCH", 400, "The project-name confirmation does not match.");
    if (new Date(project.updated_at).getTime() > now() - days * DAY_MS) {
      throw purgeError("PROJECT_RETENTION_ACTIVE", 409, "The project is still within its recovery period.");
    }
    if (!project.backup_id || !project.archive_sha256 || new Date(project.backup_created_at).getTime() < new Date(project.updated_at).getTime()) {
      throw purgeError("PROJECT_PURGE_BACKUP_REQUIRED", 409, "A verified pre-deletion backup is required before permanent removal.");
    }
    if (!SCHEMA.test(project.schema_name || "") || project.schema_name !== `feltus_p_${projectId.replaceAll("-", "")}`) {
      throw purgeError("PROJECT_SCHEMA_INVALID", 500, "The project schema name failed validation.");
    }

    const activeJobs = await admin.query(
      "SELECT (SELECT count(*) FROM feltus_base.backups WHERE project_id = $1 AND status = 'running') + (SELECT count(*) FROM feltus_base.project_restores WHERE target_project_id = $1 AND status = 'running') AS count",
      [projectId]
    );
    if (Number(activeJobs.rows[0]?.count) > 0) throw purgeError("PROJECT_PURGE_JOB_ACTIVE", 409, "A project backup or restore is still running.");

    const archivePath = backupService.archivePath(projectId, project.backup_id);
    const backupsRoot = path.resolve(env.BASE_BACKUP_ROOT || "./backups", "projects", projectId);
    if (!isInside(backupsRoot, archivePath)) throw purgeError("PROJECT_BACKUP_PATH_INVALID", 500, "The pre-deletion backup path failed validation.");
    const verified = await backupService.verifyArchive({ archivePath });
    if (verified.id !== project.backup_id || verified.archive.sha256 !== String(project.archive_sha256).trim() ||
        verified.source.project_id !== projectId || verified.source.name !== project.name) {
      throw purgeError("PROJECT_PURGE_BACKUP_INVALID", 409, "The pre-deletion archive does not match its verified database record.");
    }
    if (dryRun) {
      return { eligible: true, project_id: projectId, backup_id: project.backup_id, archive_sha256: String(project.archive_sha256).trim(), retention_days: days };
    }

    const storageRoot = path.resolve(resolveStorageRoot(env));
    const objectsRoot = path.join(storageRoot, "objects");
    const projectFiles = path.join(objectsRoot, projectId);
    if (!isInside(objectsRoot, projectFiles)) throw purgeError("PROJECT_STORAGE_PATH_INVALID", 500, "The project storage path failed validation.");
    const storageStat = await fs.lstat(projectFiles).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
    if (storageStat && (!storageStat.isDirectory() || storageStat.isSymbolicLink())) {
      throw purgeError("PROJECT_STORAGE_PATH_INVALID", 500, "The project storage directory failed validation.");
    }
    if (storageStat) await fs.rm(projectFiles, { recursive: true, force: true });

    await admin.query("BEGIN");
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(project.schema_name)} CASCADE`);
      const deleted = await admin.query("DELETE FROM feltus_base.projects WHERE id = $1 AND status = 'deleting' RETURNING id", [projectId]);
      if (deleted.rowCount !== 1) throw purgeError("PROJECT_PURGE_STATE_CHANGED", 409, "The project deletion state changed during permanent removal.");
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK").catch(() => {});
      throw error;
    }
    logger.info?.("FELTUS BASE permanently removed a retained project after backup verification.", {
      project_id: projectId,
      backup_id: project.backup_id,
      archive_sha256: String(project.archive_sha256).trim()
    });
    return { purged: true, project_id: projectId, backup_id: project.backup_id, archive_sha256: String(project.archive_sha256).trim() };
  } finally {
    if (locked) await admin.query("SELECT pg_advisory_unlock($1::bigint)", [STORAGE_FENCE_KEY]).catch(() => {});
    await Promise.all([admin.end().catch(() => {}), database.close()]);
  }
}
