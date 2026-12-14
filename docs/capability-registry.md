# Capability registry

Status describes inspected source behavior and native FELTUS BASE progress. "Verified" means a test passed
against BASE's own PostgreSQL and HTTP service; see [production readiness](production-readiness.md).

| Area | Existing FELTUS implementation | Current boundary | FELTUS BASE status |
|---|---|---|---|
| PostgreSQL runtime | Supabase local/linked database; migration and backup shell scripts also use PostgreSQL utilities. | No direct runtime connection pool in the FELTUS Node app. | Verified: `pg` pool, restricted roles, transaction-scoped tenant context, recovery, checksummed migrations. |
| Database/model admin | Model CRUD and schema APIs, relation metadata, restricted app SQL route. | Callbacks use FELTUS models and PostgREST/RPC; no independent Studio found. | Verified: model and relationship creation/listing over HTTP. No SQL console, column alter/drop, or Studio. |
| Auth | FELTUS owner login/session in server plus generated-app auth routes. | Generated users are provisioned through Supabase Auth; app/membership identity belongs to FELTUS. | Verified: signup, email delivery over real isolated SMTP STARTTLS/TLS, login, refresh family cap/replay revocation, logout, reset, profiles and shared rate limits. |
| Authorization/RLS | Workspace checks, generated table policies, database owner functions. | Depends on FELTUS app registry and Supabase roles/helpers. | Verified: owner/admin/editor/viewer roles, forced RLS everywhere, scoped project credentials. |
| REST/data API | Generated app SDK and `/api/apps/.../data/:model`, backed by PostgREST. | API filters and operations are constrained; physical model metadata belongs to FELTUS. | Verified: filtered, sorted, paginated CRUD with relationship includes and typed validation. |
| Realtime | In-process `createAppRealtimeHub`, authorization callback and SSE endpoint; events are published by FELTUS handlers/webhooks. | No Postgres logical decoding/CDC, WebSocket protocol, durable replay, presence, or cross-process bus found. | Verified: trigger + LISTEN/NOTIFY change source, SSE, reconnect, re-authorization. No replay, WebSocket or presence. |
| Storage | Generated-app private files on local disk plus linked Supabase Storage for project assets. | App/auth root and storage policies depend on FELTUS/Supabase. | Verified: buckets, objects, limits, public buckets, signed links, usage, owner-scoped keyset listing and orphan sweep. No quotas. |
| Functions | Declarative, allowlisted database functions in generated-app SDK. | SQL operations over FELTUS registered models, not arbitrary serverless JavaScript. | Not implemented. |
| Backup/recovery | FELTUS app snapshot artifacts, pg_dump/pg_restore scripts and file archives. | FELTUS deployment paths and DB schemas. | Verified: encrypted full-platform recovery into isolated database/storage and secret-safe project backup/import/restore. |
| Project deletion | FELTUS app project lifecycle. | Existing DB soft-delete request only. | Verified: owner confirmation, pre-delete archive, 30-day recovery window and explicit verified-backup purge; audit records persist. |
| Monitoring | Health/probes for FELTUS services and integrations. | Not a unified database/API/auth/realtime/storage metrics surface. | Liveness and readiness endpoints with pool and realtime status (verified). No metrics export. |
| Source preservation | Original source includes 44 migrations, tests and current consumers. | Source worktree was already dirty at inspection. | No source writes or moves performed; `verify:extraction` confirms copies match. |
