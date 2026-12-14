# Backup and recovery

FELTUS BASE supports two independently verified backup tracks: a full-platform recovery archive and a
project-scoped encrypted export. Both use a versioned authenticated container, SHA-256 record checksums, strict
archive entry paths and the local `BASE_BACKUP_ENCRYPTION_KEY`. The key is never placed in an archive or log.
Keep the key and backup files in separate protected locations; losing the key makes the archives unrecoverable.

## Full-platform backup

The administrator CLI is local-only and uses the PostgreSQL administrator connection. It runs `pg_dump` from the
configured host, Compose service or named container while passing the database password through the child
process environment. The archive includes a custom-format database dump and every storage object in the
snapshot. A storage advisory fence protects files while they are copied; each file is checked against its
database SHA-256 before the archive is finalized. The encrypted archive is then decrypted and verified, and
`pg_restore --list` checks its database dump table of contents.

```powershell
node --env-file=.env scripts/backup.mjs platform create
node --env-file=.env scripts/backup.mjs platform list
node --env-file=.env scripts/backup.mjs platform verify .\backups\<archive>.fbbak
node --env-file=.env scripts/backup.mjs platform prune --dry-run
```

Platform restores require a new database name and a new storage directory. Restoring over the live database is
refused. The restore is staged, migration history and checksums are checked, row counts and storage checksums
are compared, and interrupted stages can be cleaned using `platform cleanup-restores --confirm`.

```powershell
node --env-file=.env scripts/backup.mjs platform restore .\backups\<archive>.fbbak `
  --target-database feltus_base_restore_check --target-storage-root .\.feltus-runtime\restore-check
```

The test `npm run test:backup:platform` creates an archive using the real PostgreSQL 17.12 tools in the local
Compose container, restores it into a new disposable database and storage root, checks row/file integrity and
retained audit records, and removes its own targets.

## Project export, import and restore

Project archives use a repeatable-read database snapshot and include project settings, model schema and
relationships, model rows, buckets, storage files, membership metadata, API-key metadata and role definitions.
Passwords, sessions, verification/reset tokens, API-key secrets and hashes, credentials, peppers and encryption
keys, other projects, and platform administration are explicitly excluded. Imported data is validated against
strict metadata allowlists and the current schema before it is registered.

Owners and administrators can create/list project backups at `POST` and `GET /api/projects/:id/backups` and
download them at `GET /api/projects/:id/backups/:backupId/download`. A signed-in user can import an archive at
`POST /api/project-backups/import` and restore it at `POST /api/project-backups/:backupId/restore`. Restore as a
new project is the default. Restoring into an empty project requires explicit confirmation. Replacing a
project requires an exact target id and name plus a verified pre-restore archive. Merging is not supported.
Membership restore is opt-in and never activates archived suspended or invited members.

`npm run test:backup:project` exercises live HTTP backup/download/import/restore, tenant denial, excluded
secrets, checksum validation, archive corruption, crafted traversal/absolute/backslash path rejection, replace
fences and conflicts, storage/model integrity, and membership restore rules against isolated local PostgreSQL.

## Project deletion and purge

`DELETE /api/projects/:id` requires an authenticated owner and an exact project-name confirmation. It drains
in-flight project transactions, freezes tenant access, then creates a verified encrypted `pre_delete` backup.
If backup creation fails, the service reopens the project and records the cancellation. A deleting project stops
serving tenant API reads and writes; its former owner can list, download and restore the recovery archive during
the retention window.

Permanent removal is an explicit administrator action. The default retention is 30 days and can be set with
`BASE_PROJECT_DELETE_RETENTION_DAYS` (1–3650). First run a dry-run with the exact id and name:

```powershell
node --env-file=.env scripts/backup.mjs project purge `
  --project-id <project-uuid> --confirm-name "Exact project name" --dry-run
```

After the command confirms eligibility, repeat without `--dry-run`. It rechecks the name, status and retention,
fully decrypts/verifies the pre-delete archive and compares its checksum with the registry, refuses active
backup/restore work, holds the storage fence, removes only the validated project storage directory and schema,
and deletes the project row in one database transaction. The backup registry entry and audit events survive;
the user who owned the project can find retained archives at `GET /api/project-backups/deleted` and restore one
as a new project. This recovery endpoint also lists archives while the project is still in its deleting retention
period.

Replacement restores place an operation fence on the target before creating the required `pre_restore` backup.
Normal tenant requests remain blocked until the verified replacement transaction commits or recovery marks the
interrupted restore failed. If a process stops after deletion is frozen but before a backup job is registered,
run `node --env-file=.env scripts/backup.mjs project recover --confirm` after the request has been stale for five
minutes. Recovery marks abandoned jobs failed, clears their operation fences and reopens stale deletions that have
no verified pre-delete archive. Deletions with a current verified archive remain frozen and recoverable.

## Retention and storage maintenance

`BASE_BACKUP_RETAIN_COUNT` and `BASE_BACKUP_RETAIN_DAYS` control platform archive retention. Project backups
use `BASE_PROJECT_BACKUP_RETAIN_COUNT`. Pre-delete and pre-restore archives are protected from routine manual
backup retention.

The storage sweep is also operator-triggered and fenced:

```powershell
node --env-file=.env scripts/backup.mjs storage sweep --dry-run
node --env-file=.env scripts/backup.mjs storage sweep
```

It reclaims stale orphan objects, deferred deletes, expired temporary stages and directories from already
purged projects. A running backup prevents a conflicting sweep or purge.

## Local verification

`npm run test:api:smtp` starts pinned Mailpit test instances bound to loopback, requires authenticated STARTTLS
and implicit TLS, verifies captured verification and reset email contents, checks bad-password and anonymous
implicit-TLS rejection, and removes the containers plus temporary certificates and credentials. It has no relay configuration and cannot
deliver to external recipients. `npm run test:integration` includes both backup suites and the SMTP test.

No production deployment, production restore or destructive production operation was performed.
