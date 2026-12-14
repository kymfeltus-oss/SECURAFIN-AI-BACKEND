# Database

## Source findings

FELTUS keeps 44 timestamped Supabase migrations. Its local development startup is `supabase start`. The production migration script maintains a `feltus_internal.schema_migrations` ledger with checksums and runs files in name order using `psql`; backup scripts use `pg_dump` and `pg_restore`. Model metadata and SQL execution are routed through FELTUS APIs and Supabase/PostgREST RPCs. RLS policies use Supabase roles and FELTUS app/user helper functions.

These historical migrations cannot be applied wholesale to a plain standalone PostgreSQL database: they create FELTUS applications, builder, chat, commerce, and infrastructure tables and rely on Supabase `auth`, `storage`, roles, extensions, and helper functions. FELTUS BASE starts with a fresh schema and preserves the originals in FELTUS.

## FELTUS BASE implementation

**Runtime.** PostgreSQL 17 (`docker-compose.yml`, named volume, bound to 127.0.0.1) accessed through
`pg` 8.23.1 (MIT; full resolved tree is MIT/ISC). `src/database/pool.js` is the only place connections are
created.

**Roles.**

| Role | Purpose |
|---|---|
| `BASE_POSTGRES_USER` | Database owner/superuser. Used only by the migration runner and test cleanup. |
| `feltus_base_runtime` | NOLOGIN, NOINHERIT, NOBYPASSRLS. Holds every runtime privilege. |
| `BASE_RUNTIME_DB_USER` | The service login. NOINHERIT with no privileges of its own, CONNECTION LIMIT 50; created by `docker/init-runtime-role.sh`. |

Every request runs in `withTransaction`, which issues `SET LOCAL ROLE feltus_base_runtime` and sets
transaction-local `feltus_base.user_id` / `feltus_base.project_id` with `set_config(..., true)`. Policies
read them through `current_user_id()`, `current_project_id()` and, since 0017, `current_project_role()`, which
returns the caller's role in the current project when `has_project_role()` would admit it, and NULL otherwise.
Policies call it as a scalar subquery (`(SELECT feltus_base.current_project_role())`), so each reference is
evaluated once per statement instead of once per row. Migration 0018 changed its body to PL/pgSQL so PostgreSQL
caches the membership query plan. Some ownership policies still reference the role twice per statement; the
single-reference 0019 candidate did not materially improve plan timings and 0020 restores the 0018 policy shape.
`projects` and `project_memberships` keep `has_project_role()` because the project varies by row there.
`test:database:rls` proves the final policies grant exactly what the pre-0017 policies granted. The context cannot
leak to the next request on a pooled connection (verified by `test:database:core`). See [the load report](release/load-test-report.md).

**Pool behavior.** Configured by `BASE_DATABASE_POOL_MAX`, `BASE_DATABASE_CONNECT_TIMEOUT_MS`,
`BASE_DATABASE_IDLE_TIMEOUT_MS`, `BASE_DATABASE_MAX_LIFETIME_SECONDS` and `BASE_DATABASE_SSL` (TLS with
certificate verification is required when `NODE_ENV=production`). Each connection sets
`statement_timeout=15s`, `lock_timeout=3s` and `idle_in_transaction_session_timeout=30s`.

- Establishing a connection is retried twice with backoff for transient failures (timeouts, resets, refused,
  `57P0x`, `53300`). Pool exhaustion is not retried. Final failure is a coded `503 DATABASE_UNAVAILABLE`.
- Statements are retried only when the caller marks them idempotent (`retrySafe`) and the connection was lost.
  Transactions are never retried.
- Each checked-out client holds an error listener; a client whose connection is lost is discarded, never
  reused, and cannot crash the process.

**Migrations.** `npm run db:migrate` applies `migrations/NNNN_name.sql` in order, each in its own transaction,
under an advisory lock, recording a SHA-256 checksum in `feltus_base_private.schema_migrations`. A changed
applied migration stops the runner (`MIGRATION_CHECKSUM_MISMATCH`). Never edit an applied migration; add a new
one. `.gitattributes` pins `*.sql` to LF so checkouts cannot change checksums.

| Migration | Contents |
|---|---|
| 0001 | Control-plane tables, runtime role, identity helpers, auth/session functions, project creation, base RLS |
| 0002 | Model creation with generated per-project tables, four RLS policies each, change-notification trigger |
| 0003 | Profiles, RLS on auth tables, API key lifecycle and authentication |
| 0004 | Session rotation |
| 0005 | Per-command bucket policies; project status in role checks; soft-delete request |
| 0006 | Model relationships backed by real foreign keys |
| 0007 | Public storage object lookup |
| 0008 | Membership management functions |
| 0009 | Fix: membership upsert conflict target (0008 left unchanged) |
| 0010 | Fix: per-command storage object policies requiring a write role |
| 0011 | Project backup registry, export/import and restore jobs |
| 0012 | Restore re-adds members only if their accounts exist, are verified and are not disabled |
| 0013 | Absolute session-family lifetime, replay revocation, shared authentication rate limits |
| 0014 | Project operation fences: deletion freeze, replacement-restore write fence, owner recovery access during retention |
| 0015 | Recovery of interrupted deletion requests; archive ownership check before reporting success |
| 0016 | Repeated signup for an unverified address replaces the stored password (pre-hijacking fix) |
| 0017 | `current_project_role()`; project-scoped policies (control plane, storage, every model table) resolve role at statement level instead of per row; `apply_model_policies()` shared by `create_model` |
| 0018 | `current_project_role()` reimplemented in PL/pgSQL as one cached query with the same conditions as `has_project_role()` |
| 0019 | Experimental role-array ownership policy candidate; reduced helper call count but did not materially improve execution time |
| 0020 | Reverts the 0019 candidate to the proven 0018 policy expressions; preserves statement-level RLS optimization |

**Schema layout.** Control plane in `feltus_base`; migration history in `feltus_base_private` (no runtime
access); each project gets schema `feltus_p_<project uuid hex>`; each model is table `m_<name>` with system
columns `id`, `project_id`, `owner_user_id`, `created_at`, `updated_at`. Model column types:
text, integer, bigint, numeric, boolean, date, timestamptz, uuid, jsonb.

**Not implemented.** SQL console, schema introspection beyond model metadata, and altering or dropping model
columns/models. Project purge is an explicit operator action; automatic purge scheduling is not implemented.

Never use the source FELTUS database URL for BASE tests.
