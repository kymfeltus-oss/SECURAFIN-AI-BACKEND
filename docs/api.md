# REST and generated API

FELTUS has model and relationship route handlers in `src/lib/feltus-data-model-api.js`. The server injects model metadata, PostgREST access, RPC, authorization, and realtime publisher callbacks. Generated apps use a zero-dependency browser SDK emitted by `src/lib/feltus-generated-app-auth.js`; it exposes data operations, auth, file operations, declarative functions, and `postgres_changes` subscriptions.

## FELTUS BASE implementation

All routes return JSON with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`
and an `X-Request-Id`. Authenticate with `Authorization: Bearer <session token>` (or the session cookie) or with
`X-Feltus-Key: <project key>`. Cross-origin requests are allowed only from exact `BASE_ALLOWED_ORIGINS`.

| Method and path | Access |
|---|---|
| `GET /health/live`, `GET /health`, `GET /api/auth/health` | Public liveness and readiness (readiness includes pool and realtime status) |
| `GET, POST /api/projects` | Session |
| `GET /api/projects/:id` | Member session |
| `DELETE /api/projects/:id` | Owner session with exact project-name confirmation; drains project transactions, freezes tenant access, then creates a verified encrypted pre-delete backup |
| `GET, POST /api/projects/:id/members`; `DELETE …/members/:userId` | Owner/admin session, or service key with `project:admin` |
| `GET, POST /api/projects/:id/api-keys`; `DELETE …/api-keys/:keyId` | Owner/admin session |
| `GET, POST /api/projects/:id/models` | Member session or key with `schema:read` / `schema:write` |
| `GET, POST /api/projects/:id/relationships`; `DELETE …/relationships/:id` | As models |
| Governance agent routes under `/api/projects/:id/governance` | Trusted `fb_srv_...` service key for administration; scoped `fb_agt_...` credential for bootstrap, intents, validation, manifest, and self-activity |
| `GET, POST, PATCH, DELETE /api/projects/:id/data/:model` | Member session or service key with `data:read` / `data:write` |
| `GET /api/projects/:id/realtime?model=:model` | Member session (Server-Sent Events) |
| `GET, POST /api/projects/:id/backups`; `GET …/backups/:backupId/download` | Owner/admin for listing and manual backup; owner/admin as recorded by the backup registry |
| `POST /api/project-backups/import`; `POST /api/project-backups/:backupId/restore`; `GET /api/project-restores/:restoreId` | Session; restored project access is revalidated during restore |
| `GET /api/project-backups/deleted` | Former project owner; lists verified archives during deletion retention and after purge |
| Storage routes | See [storage](storage.md) |

**Data queries.** `GET …/data/:model` accepts `select=a,b`, `order=field.asc|desc`, `limit` (default 100,
max 500), `offset`, `include=<relationship column>[,…]` (joins the related row), and filters
`field=op.value` with `eq, neq, gt, gte, lt, lte, like, ilike`. Field names are allowlisted against model
metadata; every value is a bound parameter.

**Writes.** `POST` accepts one object or `{ "rows": [...] }` (1–100 rows, one transaction: any failing row
rolls back the batch). `PATCH` and `DELETE` require `?id=<uuid>`. Values must match the column type: objects
and arrays are accepted only for `jsonb` columns, which store them as JSON.

**Errors.** `{ "error": "<message>", "code": "<CODE>" }`. Invalid values, missing required fields, range,
date and encoding errors are 400; access denials 403; missing resources 404; unique or reference conflicts 409;
database unavailability, lock or statement timeouts 503. Database messages and SQLSTATEs are never returned.

**Not implemented.** Model or column alteration and declarative functions. The governance routes in
[openapi.json](../openapi.json) have native handlers and clean-clone test coverage; production readiness still
requires deployment, migration, and live acceptance.
