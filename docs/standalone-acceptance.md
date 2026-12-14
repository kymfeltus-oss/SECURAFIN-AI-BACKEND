# Standalone acceptance

The acceptance sequence is database-backed and independent of the FELTUS server. Tests run against the local
Compose PostgreSQL service and create disposable accounts, projects, schemas, storage roots and (for
migrations) a disposable database, all removed afterwards. Do not use any FELTUS production, staging, or
development database for these tests.

| Step | Status (2026-12-11) | Evidence |
|---|---|---|
| 1. Start the BASE PostgreSQL Compose service and BASE server from this repository | Passed | `test:api:entrypoint` starts `node --env-file=.env src/server.js` |
| 2. Create an owner project and project-scoped public/server credentials | Passed | `test:api:integration` |
| 3. Register a user, verify/sign in, renew and revoke a session | Passed, including refresh-family replay and absolute lifetime; SMTP tested against isolated Mailpit in both TLS modes | `test:api:integration`, `test:database:core`, `test:api:smtp` |
| 4. Create a table and RLS policy through the approved API path | Passed (models API; Studio not built) | `test:api:integration`, `test:api:hardening` |
| 5. Authorized CRUD, relationships, filters, pagination, transactions, rejected cross-project/unauthorized operations | Passed | `test:api:integration`, `test:api:hardening` |
| 6. Realtime INSERT/UPDATE/DELETE, rejected unauthorized/cross-project subscriptions, reconnect | Passed | `test:api:integration`, `test:api:hardening`, `test:database:recovery` |
| 7. Bucket, scoped listing, upload/download/delete, signed URL expiry, MIME/size limits, cross-project denial | Passed | `test:api:integration`, `test:api:hardening`, `test:api:storage-list` |
| 8. Run migrations twice; verify checksums/history and idempotent reporting | Passed | `test:database:migrations` |
| 9. Back up database, storage and safe configuration; restore into an isolated target; verify checksums | Passed — final run verifies 15 migrations, 19 tables, data and storage; archive/path and deletion/restore fences pass | `test:backup:platform`, `test:backup:project`, `test:api:project-deletion` |
| 10. Restart BASE and verify persistence; FELTUS source regressions unaffected | Passed for BASE restart; FELTUS copies verified unchanged by `verify:extraction` | `test:api:entrypoint`, `verify:extraction` |

Run everything with `npm run test:integration` (real database) and `npm run test:unit` (fakes only).
