import fs from "node:fs/promises";
import path from "node:path";

// Backups take a database snapshot and then copy the files that snapshot references. A file deleted after the
// snapshot must still be readable until the copy finishes, so physical removal is fenced: backups hold this
// advisory lock in shared mode, and anything that removes stored files first takes it exclusively without
// waiting. When a backup is running the removal is deferred and the storage sweep finishes it later.
export const STORAGE_FENCE_KEY = 0x4642_4653; // "FBFS"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRASH = /^\.trash-([0-9a-f-]{36})-[0-9a-f-]{36}$/i;
const DEFAULT_GRACE = Object.freeze({ orphanMs: 60 * 60 * 1000, trashRepairMs: 5 * 60 * 1000, tempMs: 6 * 60 * 60 * 1000 });

export function trashName(objectId, nonce) {
  return `.trash-${objectId}-${nonce}`;
}

export function trashedObjectId(name) {
  const match = TRASH.exec(name);
  return match && UUID.test(match[1]) ? match[1].toLowerCase() : null;
}

/** Runs remove() only if no backup holds the fence. Returns true when the removal ran. */
export function databaseFence(database) {
  return () => database.holdAdvisoryLock(STORAGE_FENCE_KEY, { shared: false, wait: false });
}

export async function removeWhenUnfenced(database, remove) {
  const fence = await database.holdAdvisoryLock(STORAGE_FENCE_KEY, { shared: false, wait: false });
  if (!fence) return false;
  try {
    await remove();
    return true;
  } finally {
    await fence.release();
  }
}

async function entries(directory) {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function ageMs(target, now) {
  try {
    const stat = await fs.lstat(target);
    return { age: now - stat.mtimeMs, isFile: stat.isFile(), isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink() };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Reconciles the storage root with the database. catalog supplies:
 *   objects(ids) -> Map(objectId -> { project_id, bucket_id }) for objects that still exist
 *   projects(ids) -> Set(projectId) for projects that still exist (any status)
 * Removes orphaned live files and staging files older than the grace periods, removes deleted files whose
 * removal was deferred by a backup, restores files left in trash by interrupted deletes, and removes the
 * directories of purged projects. Runs only while holding the fence exclusively; returns a report.
 */
export async function sweepStorage({ root, acquireFence, catalog, now = Date.now(), grace = DEFAULT_GRACE, dryRun = false, logger = console }) {
  const report = { skipped: false, removedOrphans: 0, removedTrash: 0, restoredTrash: 0, removedTemp: 0, removedProjects: 0, unexpected: 0 };
  if (typeof acquireFence !== "function") throw new TypeError("sweepStorage requires a storage fence.");
  const fence = await acquireFence();
  if (!fence) return { ...report, skipped: true, reason: "backup_in_progress" };
  const act = async operation => { if (!dryRun) await operation(); };
  try {
    const resolvedRoot = path.resolve(root);
    for (const entry of await entries(path.join(resolvedRoot, ".tmp"))) {
      const target = path.join(resolvedRoot, ".tmp", entry.name);
      const restore = /^restore-([0-9a-f-]{36})$/.exec(entry.name);
      // A running restore's staging directory is never removed, however long the restore takes.
      if (restore && typeof catalog.restoreActive === "function" && await catalog.restoreActive(restore[1])) continue;
      const info = await ageMs(target, now);
      if (info && !info.isSymbolicLink && info.age > grace.tempMs) {
        await act(() => fs.rm(target, { recursive: true, force: true }));
        report.removedTemp++;
      }
    }

    const objectsRoot = path.join(resolvedRoot, "objects");
    const projectDirs = (await entries(objectsRoot)).filter(entry => entry.isDirectory() && UUID.test(entry.name));
    report.unexpected += (await entries(objectsRoot)).length - projectDirs.length;
    const liveProjects = await catalog.projects(projectDirs.map(entry => entry.name.toLowerCase()));
    for (const projectDir of projectDirs) {
      const projectId = projectDir.name.toLowerCase();
      const projectPath = path.join(objectsRoot, projectDir.name);
      if (!liveProjects.has(projectId)) {
        // A restore places files under its new project before the project row commits, so only directories
        // that have been quiet for the orphan grace period are treated as purged.
        const info = await ageMs(projectPath, now);
        if (info && info.isDirectory && info.age > grace.orphanMs) {
          await act(() => fs.rm(projectPath, { recursive: true, force: true }));
          report.removedProjects++;
        }
        continue;
      }
      for (const bucketDir of await entries(projectPath)) {
        if (!bucketDir.isDirectory() || !UUID.test(bucketDir.name)) { report.unexpected++; continue; }
        const bucketPath = path.join(projectPath, bucketDir.name);
        const files = (await entries(bucketPath)).filter(entry => entry.isFile());
        const ids = new Set();
        for (const file of files) {
          const id = UUID.test(file.name) ? file.name.toLowerCase() : trashedObjectId(file.name);
          if (id) ids.add(id);
        }
        const existing = ids.size ? await catalog.objects([...ids]) : new Map();
        const liveNames = new Set(files.filter(file => UUID.test(file.name)).map(file => file.name.toLowerCase()));
        for (const file of files) {
          const target = path.join(bucketPath, file.name);
          const info = await ageMs(target, now);
          if (!info) continue;
          if (UUID.test(file.name)) {
            if (!existing.has(file.name.toLowerCase()) && info.age > grace.orphanMs) {
              await act(() => fs.rm(target, { force: true }));
              report.removedOrphans++;
            }
            continue;
          }
          const objectId = trashedObjectId(file.name);
          if (!objectId) { report.unexpected++; continue; }
          if (!existing.has(objectId)) {
            await act(() => fs.rm(target, { force: true }));
            report.removedTrash++;
          } else if (!liveNames.has(objectId) && info.age > grace.trashRepairMs) {
            // The row still exists but its file was moved to trash: an interrupted delete. Put it back.
            await act(() => fs.rename(target, path.join(bucketPath, objectId)));
            liveNames.add(objectId);
            report.restoredTrash++;
          }
        }
      }
    }
  } finally {
    await fence.release();
  }
  if (report.removedOrphans || report.removedTrash || report.restoredTrash || report.removedProjects) {
    logger.info?.("FELTUS BASE storage sweep reconciled files.", { ...report, dry_run: dryRun });
  }
  return report;
}
