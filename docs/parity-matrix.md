# FELTUS / FELTUS BASE parity matrix

Parity is **Passed** only when a real standalone test passes against FELTUS BASE's own PostgreSQL and HTTP
service. Source mocks, unit tests with fakes, and documentation do not count. Details, defects and gaps are
in [production readiness](production-readiness.md).

| Capability | FELTUS source implementation | FELTUS BASE (native) | Parity | Evidence |
|---|---|---|---|---|
| PostgreSQL | Supabase-compatible local/linked runtime and PostgreSQL maintenance scripts | Compose PostgreSQL 17, `pg` pool, transaction-scoped tenant context, forward-only checksummed migrations | Passed | `test:database:core`, `test:database:recovery`, `test:database:migrations` |
| Auth | FELTUS sessions plus generated-app GoTrue-backed auth | Native scrypt accounts, email verification, hashed rotating sessions, password reset, profiles, 90-day family lifetime, replay revocation, shared PostgreSQL rate limits | Passed (isolated SMTP tested) | `test:api:integration`, `test:database:core`, `test:api:rate-limit`, `test:api:smtp` |
| RLS | FELTUS app/model RLS migrations and database identity functions | Forced RLS on every control-plane and model table; per-command policies by project role | Passed | `test:database:core`, `test:api:hardening`, `test:database:migrations` |
| REST/data API | FELTUS generated-app model API through PostgREST | Native models, relationships, filtered/sorted/paginated CRUD, atomic batch insert, typed validation | Passed | `test:api:integration`, `test:api:hardening` |
| Realtime | In-process SSE hub with per-event checks | PostgreSQL triggers + LISTEN/NOTIFY, SSE delivery, reconnect, periodic re-authorization | Passed (SSE-level, like the source; no replay) | `test:api:integration`, `test:api:hardening`, `test:database:recovery` |
| Storage | Local private generated-app files and Supabase Storage integration | Local project buckets/objects, MIME/size limits, public buckets, signed links, scoped keyset listing, RLS ownership and orphan sweep | Passed (local filesystem) | `test:api:integration`, `test:api:hardening`, `test:api:storage-list`, `test:api:entrypoint` |
| Backup/Restore | FELTUS app artifact and database/storage scripts | Encrypted full-platform backup/isolated restore plus secret-safe project export/import/restore | Passed (local isolated targets) | `test:backup:project`, `test:backup:platform` |
| Admin Studio | FELTUS model setup/editing inside the app platform | Not implemented | Pending | — |
| Project isolation | FELTUS app/owner/membership IDs with RLS | Per-project schemas, membership roles, project-bound credentials, cross-project denial | Passed | `test:database:core`, `test:api:integration`, `test:api:hardening` |

## Evidence policy

Record the exact command, isolated environment, result, and evidence location for each pass. Any mock-only or
source-inspection result stays Pending. An implementation gap or blocked dependency stays Blocked; no
capability is marked Passed because its source counterpart exists.

Latest run: 2026-12-11, local Docker Compose PostgreSQL 17, `npm run test:integration` — results recorded in
[production readiness](production-readiness.md). No live deployment checks were run.
