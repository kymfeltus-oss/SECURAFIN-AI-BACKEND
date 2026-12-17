# Upgrade and migration guide

Release candidate RC-1. Migrations are forward-only SQL files in `migrations/`, applied in name order by
`scripts/migrate.mjs` with the administrator credentials. Each file runs in its own transaction and is recorded in
`feltus_base_private.schema_migrations` with its SHA-256; a changed checksum for an applied file stops the run.
Concurrent runners are serialized (validated by `test:database:migrations`). There are no down-migrations:
rollback means restoring a backup.

## Procedure

1. **Read the release notes** for migrations that lock tables or need a maintenance window.
2. **Back up:** `scripts/backup.mjs platform create`, then copy the archive, its sidecar and
   `BASE_BACKUP_ROOT/projects/` off the host ([runbook](backup-recovery-runbook.md)).
3. **Stop the service** (or drain it at the load balancer). Neither old code against a newer schema nor new code
   against an older schema is tested. Readiness does not protect against the second case: `/health` reports
   `503 schema_not_migrated` only when the schema does not exist at all, not when individual migrations are
   missing, so always migrate before starting the new release.
4. **Migrate** with the new release's files: `node --env-file=<operator env> scripts/migrate.mjs`. It prints one
   `APPLY` or `SKIP` line per file and `Migrations complete: N applied.`; a rerun reports `0 applied`.
5. **Start the new service** and wait for `/health` to return `200`.
6. **Verify:** sign in, read a known project's rows and files, check one realtime subscription, and review the
   service log for `request failed` lines.

If step 4 fails, the failing file's transaction is rolled back and earlier files stay applied; fix the cause
and rerun. If the new release must be abandoned after migrating, restore the step-2 backup into a new database
(blue/green, see the runbook) and run the previous release against it.

## RC-1 migrations

| Migration | Effect | Locking / duration |
|---|---|---|
| `0016_unverified_signup_password.sql` | Adds `replace_unverified_password()`: a repeated signup for an unverified address replaces the stored password, so an unverified pre-registration cannot be used to take over the account once the real owner verifies it. | Function only; instant. |
| `0017_statement_level_project_role.sql` | Adds `current_project_role()`; rewrites every project-scoped RLS policy (control-plane tables, storage, and **every existing model table**) to evaluate the caller's role at statement level instead of per row; `create_model` uses the same policy definitions. Authorization is unchanged (see the security review). | `ALTER POLICY` / `DROP`/`CREATE POLICY` take an `ACCESS EXCLUSIVE` lock on each table briefly, in one transaction. Run with the service stopped. Duration grows with the number of model tables, not rows. |
| `0018_cached_project_role_lookup.sql` | Reimplements `current_project_role()` in PL/pgSQL with one query, so its plan is cached per connection. | Function only; instant. |
| `0019_single_role_policy_lookup.sql` | Tested an owner-dependent role-array policy expression to reduce repeated role-function calls. | Brief policy rewrite and table locks; the candidate did not materially improve query time. |
| `0020_revert_no_gain_role_policy.sql` | Restores the 0018 policy expressions after the 0019 comparison; keeps the statement-level optimization. | Brief policy rewrite and table locks; run with the service stopped. |

## Governance migrations

The production branch already uses migrations `0021`–`0023` for Render/RLS compatibility. Deterministic agent
governance therefore uses the next available migration numbers:

| Migration | Effect | Locking / duration |
|---|---|---|
| `0024_governance.sql` | Adds project-scoped coding-agent credentials, protected components, change intents, decisions, governance policy state, immutable governance audit events, RLS, and restricted authentication functions. | Creates new tables and policies; run with the service stopped. |
| `0025_governance_agent_policy_read.sql` | Allows an authenticated governance agent to read its project policy and protected-component context during bootstrap while preserving admin-only writes. | Policy replacement on new governance tables; brief table locks. |
| `0026_revoke_governance_function_public_execute.sql` | Removes `PUBLIC` execution from governance security-definer functions and grants execution only to the runtime role. | Function ACL changes; instant. |

Project archives created before 0017 record the earlier policy text; restores accept that exact earlier
generation and recreate tables with the current policies (validated by `tests/release/upgrade.release.test.mjs`).

## Validated upgrade

`tests/release/upgrade.release.test.mjs` builds a production-mode environment at migration 0016 with owner, admin,
editor, viewer and non-member accounts, rows and files owned by different members, and a project backup; then
stops the service, adds 0017–0020, migrates (`4 applied`), restarts and checks that every member's reads and
writes return the same results as before, the existing model table was converted, the pre-upgrade project archive
restores, and a post-upgrade archive restores. All four upgrade tests passed; the full evidence is in
[production readiness](../production-readiness.md).

## Runtime and database versions

- Node.js: the service was validated on Node 22.23.4 (container `node:22-alpine`, libuv 1.51.0) and the test suite
  on Node 24.18.0. `package.json` requires Node 20.6 or newer for `--env-file`.
- PostgreSQL: 17.12. The operator's `pg_dump`/`pg_restore` must be the same major version as the server or newer.
- A PostgreSQL major-version upgrade is an operator procedure (dump/restore through a platform backup, or
  `pg_upgrade`); it has not been exercised with FELTUS BASE.
