// FELTUS BASE administrator backup tool. Runs with the administrator database credentials and direct access to
// the storage and backup directories; it is not reachable over HTTP. Output is JSON on stdout. Errors print a
// code and a safe message on stderr. Credentials and backup contents are never printed.
//
//   node --env-file=.env scripts/backup.mjs platform create [--destination DIR]
//   node --env-file=.env scripts/backup.mjs platform verify <archive>
//   node --env-file=.env scripts/backup.mjs platform list [--destination DIR]
//   node --env-file=.env scripts/backup.mjs platform prune [--destination DIR] [--dry-run]
//   node --env-file=.env scripts/backup.mjs platform restore <archive> --target-database NAME --target-storage-root DIR
//   node --env-file=.env scripts/backup.mjs platform cleanup-restores [--confirm]
//   node --env-file=.env scripts/backup.mjs storage sweep [--dry-run]
//   node --env-file=.env scripts/backup.mjs project purge --project-id ID --confirm-name NAME [--dry-run]
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupInterruptedRestores,
  createPlatformBackup,
  listPlatformBackups,
  prunePlatformBackups,
  restorePlatformBackup,
  retentionPolicy,
  verifyPlatformBackup
} from "../src/backup/platform.js";
import { sweepWithAdministrator } from "../src/backup/admin-maintenance.js";
import { resolveBackupRoot } from "../src/backup/common.js";
import { resolveStorageRoot } from "../src/storage/local-store.js";
import { createDatabase } from "../src/database/pool.js";
import { createProjectBackupService } from "../src/backup/project.js";
import { purgeDeletedProject } from "../src/backup/project-purge.js";

function parseArguments(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (!value.startsWith("--")) { positional.push(value); continue; }
    const name = value.slice(2);
    if (["dry-run", "confirm"].includes(name)) options[name] = true;
    else if (["destination", "target-database", "target-storage-root", "project-id", "confirm-name"].includes(name) && index + 1 < argv.length) options[name] = argv[++index];
    else throw Object.assign(new Error(`Unknown or incomplete option --${name}.`), { code: "USAGE" });
  }
  return { positional, options };
}

const quietLogger = { info() {}, error() {}, warn() {} };

export async function run(argv, { env = process.env, logger = quietLogger } = {}) {
  const { positional: [area, action, target], options } = parseArguments(argv);
  const destination = options.destination ? path.resolve(options.destination) : resolveBackupRoot(env);
  if (area === "platform" && action === "create") {
    const result = await createPlatformBackup({ env, destination, logger });
    let pruned = null;
    if (retentionPolicy(env).configured) pruned = await prunePlatformBackups({ env, destination });
    return { created: path.basename(result.path), summary: result.summary, pruned: pruned?.removed ?? [] };
  }
  if (area === "platform" && action === "verify" && target) {
    const { manifest, archive, dumpChecked } = await verifyPlatformBackup({ env, archivePath: target });
    return {
      verified: true, backup_id: manifest.backup_id, created_at: manifest.created_at, archive,
      database: { migration_head: manifest.database.migration_head, tables: Object.keys(manifest.database.table_counts).length },
      storage: { object_count: manifest.storage.object_count, total_bytes: manifest.storage.total_bytes },
      dump_toc_checked: dumpChecked
    };
  }
  if (area === "platform" && action === "list") return { backups: await listPlatformBackups({ env, destination }) };
  if (area === "platform" && action === "prune") return prunePlatformBackups({ env, destination, dryRun: options["dry-run"] === true });
  if (area === "platform" && action === "restore" && target) {
    return restorePlatformBackup({
      env, destination, archivePath: target,
      targetDatabase: options["target-database"],
      targetStorageRoot: options["target-storage-root"],
      logger
    });
  }
  if (area === "platform" && action === "cleanup-restores") {
    return { restores: await cleanupInterruptedRestores({ env, destination, confirm: options.confirm === true }) };
  }
  if (area === "storage" && action === "sweep") {
    return sweepWithAdministrator({ env, root: resolveStorageRoot(env), dryRun: options["dry-run"] === true, logger });
  }
  if (area === "project" && action === "purge") {
    if (!options["project-id"] || !options["confirm-name"]) throw Object.assign(new Error("Project purge requires --project-id and --confirm-name."), { code: "USAGE" });
    return purgeDeletedProject({
      env,
      projectId: options["project-id"],
      confirmName: options["confirm-name"],
      dryRun: options["dry-run"] === true,
      logger
    });
  }
  if (area === "project" && action === "recover") {
    if (options.confirm !== true) throw Object.assign(new Error("Project recovery requires --confirm."), { code: "USAGE" });
    const database = createDatabase({ env, logger });
    try {
      const service = createProjectBackupService({ database, env, logger });
      return { recovered: await service.recoverInterrupted() };
    } finally {
      await database.close();
    }
  }
  throw Object.assign(new Error("Usage: backup.mjs platform <create|verify|list|prune|restore|cleanup-restores> | storage sweep | project <purge --project-id ID --confirm-name NAME [--dry-run]|recover --confirm>"), { code: "USAGE" });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(result => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch(error => {
    const code = typeof error?.code === "string" && /^[A-Z0-9_]{2,64}$/.test(error.code) ? error.code : "BACKUP_COMMAND_FAILED";
    // FELTUS BASE errors carry safe messages. PostgreSQL and system errors can quote data or paths, so only
    // their code is printed.
    const message = Number.isInteger(error?.status) || error?.code === "USAGE" ? error.message : "The backup command failed.";
    process.stderr.write(`${code}: ${message}\n`);
    process.exitCode = 1;
  });
}
