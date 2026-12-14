# Administrator guide

Release candidate RC-1. For operators running a FELTUS BASE deployment. Configuration is in the
[production configuration guide](production-configuration.md); backups are in the
[runbook](backup-recovery-runbook.md).

## Accounts and environments

Keep two environment files (or secret-store scopes):

- **Service:** runtime database login, peppers/secrets, storage and backup paths, SMTP. No administrator
  credentials.
- **Operator:** the same, plus `BASE_POSTGRES_USER` / `BASE_POSTGRES_PASSWORD` and the `BASE_BACKUP_PG_*` tool
  settings. Used only for the commands below, from a trusted host.

## Operator commands

| Command | Purpose |
|---|---|
| `node --env-file=<operator env> scripts/migrate.mjs` | Apply pending migrations (safe to rerun). |
| `scripts/backup.mjs platform create` | Encrypted full-platform archive (database + files), verified after writing. |
| `scripts/backup.mjs platform verify <archive>` | Decrypt and verify an archive without restoring. |
| `scripts/backup.mjs platform list` | List archives and their state. |
| `scripts/backup.mjs platform prune [--dry-run]` | Apply `BASE_BACKUP_RETAIN_COUNT` / `BASE_BACKUP_RETAIN_DAYS`. |
| `scripts/backup.mjs platform restore <archive> --target-database <new> --target-storage-root <new dir>` | Restore into a new database and storage directory (never the live ones). |
| `scripts/backup.mjs platform cleanup-restores --confirm` | Remove stages left by an interrupted restore. |
| `scripts/backup.mjs storage sweep [--dry-run]` | Reclaim orphan objects, deferred deletes and expired temporary stages (fenced). |
| `scripts/backup.mjs project purge --project-id <id> --confirm-name "<name>" [--dry-run]` | Permanently remove a deleted project after its retention period. |
| `scripts/backup.mjs project recover --confirm` | Recover deletions and replacement restores interrupted more than five minutes ago. |

All commands print JSON or one-line results and exit non-zero on failure; none prints secrets.

## Monitoring

- **Readiness** `GET /health`: `200 {"status":"ready","database":"connected",…}`; `503` with
  `"database":"schema_not_migrated"` when the schema does not exist, or `503` with code `DATABASE_UNAVAILABLE`
  when PostgreSQL cannot be reached. Also reports `connections` (`total`, `idle`, `waiting`), `realtime`
  (`connected`, `subscriptions`) and `uptime_seconds`. Readiness does not compare the applied migrations with the
  release's files; check `migrate.mjs` output during upgrades. Alert when `waiting` stays above 0 or readiness
  fails. Validated: readiness failed within 5.0 s of a database outage and recovered 6.1 s after the database
  returned, without restarting the service.
- **Liveness** `GET /health/live`: process only.
- **Logs:** alert on `request failed` lines with status `5xx`, on `SHUTDOWN_TIMEOUT`, and on the process exiting
  unexpectedly.
- **PostgreSQL:** CPU, `pg_stat_activity` for the runtime login, replication/backup status of the database service.
- **Disk:** `BASE_STORAGE_ROOT` and `BASE_BACKUP_ROOT` free space (archives contain full copies of every file).

## Routine tasks

| Frequency | Task |
|---|---|
| Daily | `platform create`, off-host copy of archive + sidecar + `projects/`, checksum comparison. |
| Daily/weekly | `platform prune`; `storage sweep --dry-run`, then `storage sweep`. |
| After a crash | `project recover --confirm` (after five minutes). |
| On request | `project purge` for deleted projects past retention (dry-run first). |
| Quarterly | Restore drill into a separate environment ([runbook](backup-recovery-runbook.md#restore-drill-schedule-at-least-quarterly)). |
| Per release | [Upgrade procedure](upgrade-migration.md). |

## Security operations

- **Revoke a user's access:** suspend or remove the membership through the project API (owners/admins); open
  realtime streams end within the 15-second reauthorization interval.
- **Force sign-out:** a password reset revokes the account's sessions. To revoke all sessions (for example after a
  restore following an incident), delete rows from `feltus_base.auth_sessions` as the administrator.
- **Disable signup:** `BASE_PUBLIC_SIGNUP=false`.
- **Rotate secrets:** see the impact table in the configuration guide. Rotating `BASE_SERVICE_KEY_PEPPER`
  invalidates every project API key.
- **Audit trail:** `feltus_base.audit_events` records project, membership, key, model, relationship, backup,
  restore and deletion events and is never deleted by the service (project deletion sets `project_id` to NULL).
  Logins, data writes and ordinary storage operations are not audited.

## Capacity

No post-fix capacity envelope is established; see the [load report](load-test-report.md). Do not size production
from the pre-descriptor-fix runs. Complete the post-fix load comparison before planning traffic or tuning
`BASE_DATABASE_POOL_MAX`.
