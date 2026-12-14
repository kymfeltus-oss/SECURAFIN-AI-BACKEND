# Storage

FELTUS uses more than one storage path: generated-app user files are written to a FELTUS-managed local filesystem root with path and size checks, while project assets and some app assets use Supabase Storage APIs and `storage.objects` policies. The source migration `20261128213000_feltus_project_scoped_storage.sql` depends on that Supabase schema and is not runnable on vanilla PostgreSQL. Existing chat attachments also use a private local storage root.

## FELTUS BASE implementation

**Layout.** Files live under `BASE_STORAGE_ROOT` (default `./storage`, git-ignored) at
`objects/<project>/<bucket>/<object uuid>`; client-supplied keys never become filesystem paths. Uploads are
streamed to `.tmp/`, hashed (SHA-256), fsynced, then renamed into place inside the database transaction that
records the row. Deletes move the file to a bucket-local trash name inside the transaction and remove it after
commit, restoring it if the transaction fails. Reads verify the stored size before streaming.

| Method and path | Access |
|---|---|
| `GET, POST /api/projects/:id/storage/buckets` | Members read; editors and above create |
| `DELETE /api/projects/:id/storage/buckets/:name` | Owner/admin; bucket must be empty |
| `GET /api/projects/:id/storage/:bucket?prefix=...&limit=50&cursor=...` | Members see only their own objects; owner/admin see all; limit 1–100, keyset cursor |
| `GET /api/projects/:id/storage/usage` | Members (counts only objects they can read) |
| `PUT, GET, DELETE /api/projects/:id/storage/:bucket/:key` | Editors and above write; members read their own files, owners/admins all files |
| `POST /api/projects/:id/storage/signed-url` | Members who can read the object; 30s–24h expiry |
| `GET /api/storage/signed/:token` | Anyone holding a valid, unexpired link (re-checked against the signer's access) |
| `GET /api/storage/public/:projectId/:bucket/:key` | Anyone, for objects in public buckets of active projects |

Service keys with `storage:read` / `storage:write` may be used instead of a session. Buckets enforce
`max_file_bytes` (up to 1 GiB) and an optional MIME allowlist (`type/*` wildcards allowed). Downloads are sent
as attachments with `Content-Security-Policy: default-src 'none'; sandbox`. Object keys are 1–1024 bytes of
`/`-separated segments matching `[A-Za-z0-9][A-Za-z0-9._-]*`.

**Verification.** `test:api:integration`, `test:api:hardening`, `test:api:storage-list`, `test:api:entrypoint`
(persistence across a restart), and `test:backup:project` (backup and restore file integrity).

**Not implemented.** Per-project quotas and an object-store (S3-compatible) adapter. `npm run backup:storage`
reconciles orphan files left by a crash between rename and database commit, deferred deletes, and purged-project
directories while holding the storage fence.
