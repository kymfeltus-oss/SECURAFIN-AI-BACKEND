# Backup and recovery runbook

Release candidate RC-1. Commands run as the **operator** (administrator database credentials, the same
`BASE_BACKUP_ENCRYPTION_KEY` as the service). Background and guarantees are in
[backup and recovery](../backup-recovery.md); the evidence for the procedure below is in the
[restore drill report](restore-drill.md).

## What must be protected

| Item | Where | Needed for |
|---|---|---|
| Platform archives `*.fbbak` and their `*.fbbak.json` sidecars | `BASE_BACKUP_ROOT/platform/` | Whole-system recovery (database + all stored files). |
| Project archives | `BASE_BACKUP_ROOT/projects/<project-id>/` | Tenant self-service restores, pre-delete recovery. **Not contained in platform archives.** |
| `BASE_BACKUP_ENCRYPTION_KEY` | secret store / escrow | Reading any archive. Without it archives are unrecoverable. |
| `BASE_SERVICE_KEY_PEPPER` | secret store / escrow | Project API keys keep working after a restore only with the same pepper. |
| `BASE_STORAGE_SIGNING_SECRET` | secret store | Optional: only outstanding signed URLs depend on it. |

Keep the key escrow and the archive copies in different systems and accounts. Keep old encryption keys for as
long as archives written with them are retained.

## Routine backup (schedule daily or more often)

```powershell
node --env-file=.env scripts/backup.mjs platform create          # prints {"created": "<name>.fbbak", ...}
node --env-file=.env scripts/backup.mjs platform verify <BASE_BACKUP_ROOT>/platform/<name>.fbbak
node --env-file=.env scripts/backup.mjs platform list
```

1. `platform create` dumps PostgreSQL (`pg_dump` custom format), copies every stored file under the storage fence,
   checks each file against its recorded SHA-256, encrypts, then decrypts and verifies the archive before
   reporting success. It exits non-zero on any failure.
2. Copy **off the host**: the `.fbbak`, its `.fbbak.json` sidecar, and the whole `BASE_BACKUP_ROOT/projects/`
   directory. Use a transfer that preserves bytes exactly; afterwards compare the archive's SHA-256 with the
   `archive_sha256`/checksum recorded in the sidecar.
3. Apply retention with `platform prune --dry-run`, then `platform prune` (`BASE_BACKUP_RETAIN_COUNT` /
   `BASE_BACKUP_RETAIN_DAYS`; the newest complete archive is never removed). Apply the same policy to off-host
   copies.

## Full-platform recovery (blue/green)

A platform restore never overwrites the live database or storage: it requires a **new database name** and a
**new storage directory** and refuses targets that overlap the live ones. Recovery is therefore a cutover.

1. Provision the target PostgreSQL 17 server (TLS, same major version or newer) and the operator account. The
   administrator role name may differ from the source (validated with a different name).
2. Place the archive and sidecar in the target's `BASE_BACKUP_ROOT/platform/` and the transferred `projects/`
   directory in `BASE_BACKUP_ROOT/projects/`; files must be owned by the service account (`700`/`600`).
3. Verify, then restore:
   ```powershell
   node --env-file=.env scripts/backup.mjs platform verify <archive>
   node --env-file=.env scripts/backup.mjs platform restore <archive> `
     --target-database feltus_base_restored --target-storage-root <new storage directory>
   ```
   The restore stages the database, checks migration history and checksums, compares row counts and storage
   checksums with the archive, and reports the result as JSON. A failure leaves the live system untouched; clean
   interrupted stages with `platform cleanup-restores --confirm`.
4. Run `node --env-file=.env scripts/migrate.mjs` against the restored database (an archive from an older release
   is brought to the current schema; an up-to-date one reports `0 applied`).
5. Start the service with `BASE_POSTGRES_DB=<restored database>` and `BASE_STORAGE_ROOT=<new storage directory>`
   and the escrowed `BASE_SERVICE_KEY_PEPPER` and `BASE_BACKUP_ENCRYPTION_KEY`. The runtime login must exist on the
   target server (create it as in `docker/init-runtime-role.sh`).
6. Check `/health` returns `200`, sign in as a known user, read a known project's rows and files, and confirm that
   another tenant's data is not visible. Then move traffic to the restored instance.
7. Keep the old database and storage until the new instance has been accepted.

**Sessions are restored.** Sessions that were valid at backup time are valid again after the restore. If the
restore follows a compromise, revoke sessions (password resets, or deleting rows from `feltus_base.auth_sessions`
as the administrator) before opening traffic.

## Tenant (project) recovery

Owners and administrators create and download project backups through the API (`POST`/`GET
/api/projects/:id/backups`, `GET …/backups/:backupId/download`). A signed-in user restores one with `POST
/api/project-backups/:backupId/restore` (`mode`: `new_project` by default, `into_empty` with confirmation, or
`replace` with the exact target id and name plus an automatic verified `pre_restore` backup) or imports an
archive file with `POST /api/project-backups/import`. Project archives taken before migration 0017 restore
unchanged after an upgrade (validated by `tests/release/upgrade.release.test.mjs`).

After a platform recovery, project restores work only once the `projects/` archive directory has been
transferred: until then the restore API answers `410` for archives whose files are missing (validated).

## Deleted projects

A deleted project stays recoverable for `BASE_PROJECT_DELETE_RETENTION_DAYS` (default 30). Its former owner lists
retained archives with `GET /api/project-backups/deleted` and restores one as a new project. Permanent removal is
an operator action:

```powershell
node --env-file=.env scripts/backup.mjs project purge --project-id <uuid> --confirm-name "Exact name" --dry-run
node --env-file=.env scripts/backup.mjs project purge --project-id <uuid> --confirm-name "Exact name"
```

## Interrupted operations

If the service stopped during a project deletion or replacement restore, wait five minutes and run
`node --env-file=.env scripts/backup.mjs project recover --confirm`. It marks abandoned jobs failed, clears their
operation fences and reopens stale deletions that have no verified pre-delete archive; deletions with a verified
archive stay frozen and recoverable.

## Restore drill (schedule at least quarterly)

Run the full-platform recovery above into a separate environment from an off-host copy, and record: archive
size, transfer checksum match, restore duration, `migrate` result, `/health`, sign-in, a row and file checksum
comparison for a reference project, cross-tenant denial, and one project restore from a transferred project
archive. `tests/release/restore-drill.release.test.mjs` automates this sequence for two disposable environments
on one Docker host; a drill onto separate hardware or a separate cloud account has not been performed and remains
an operator requirement.
