# FELTUS BASE

FELTUS BASE is the standalone backend product being extracted from FELTUS. FELTUS remains an independent application platform with its existing integrated database and backend capabilities; this repository is a copy-and-adapt track and has no runtime dependency on the FELTUS application.

## Current checkpoint

FELTUS BASE runs as a native Node.js service on its own PostgreSQL 17 database: accounts and sessions, projects and memberships, scoped API keys, models and relationships, a typed data API, realtime change streams, local file storage, project exports, and full-platform backup/restore. Tenant access is enforced by row-level security under a restricted database role. See [production readiness](docs/production-readiness.md) for tested behavior and remaining deployment work.

Four reusable FELTUS modules remain copied unchanged in `src/compat/feltus/` as references. The source FELTUS worktree had pre-existing uncommitted changes when inspected; it has not been modified by this extraction.

## Local setup

Requirements: Docker Desktop with Docker Compose and Node.js 20.6 or newer. `npm run test:api:smtp` also uses the locally cached Mailpit image and OpenSSL (Git for Windows includes OpenSSL).

1. `node scripts/init-local-env.mjs` creates `.env` once with fresh local-only secrets. It never overwrites an existing file; it only adds missing secret entries.
2. `docker compose up -d postgres` starts PostgreSQL on `127.0.0.1:55432` (named persistent volume; the init script creates the restricted runtime login on first start).
3. `npm ci` installs the pinned `pg` driver exactly as locked.
4. `npm run db:migrate` applies pending migrations. Rerunning it is safe.
5. `npm run start:local` serves the API on `BASE_HOST:BASE_PORT` (default `127.0.0.1:4310`) using `.env`. In hosted environments such as Render, use `npm start`; the platform supplies environment variables directly. Signup needs SMTP settings (`BASE_SMTP_*`) to send verification email.

Do not use `docker compose down -v` for routine shutdown; it deletes the database volume.

## Tests

- `npm run test:integration` — real PostgreSQL and HTTP: tenant isolation and RLS, bounded/replay-safe sessions, cross-instance rate limits, storage listing, project deletion and purge, full and project backup/restore, plus real isolated Mailpit STARTTLS and implicit TLS. Each test removes its local test data and containers.
- `npm run test:unit` — fake-backed unit tests (changefeed reconnect logic, FELTUS compatibility copy). These do not count as verification of native behavior.
- Individual suites: `test:database:core`, `test:database:recovery`, `test:database:migrations`, `test:api:integration`, `test:api:hardening`, `test:api:rate-limit`, `test:api:storage-list`, `test:api:project-deletion`, `test:api:smtp`, `test:backup:project`, `test:backup:platform`, and `test:api:entrypoint`.

On Docker Desktop for Windows, opening new connections to the published port can take several seconds; the pool retries connection establishment and keeps connections warm.

## Source extraction

Run `npm run verify:extraction -- --source-root "C:\path\to\FELTUS"` to compare copied compatibility modules with their original files. This development-only check reads the original tree and does not make FELTUS a runtime dependency.

## Documentation

- [Production readiness](docs/production-readiness.md)
- [Architecture](docs/architecture.md)
- [Extraction manifest](docs/source-extraction-manifest.md)
- [Capability registry](docs/capability-registry.md)
- [Parity matrix](docs/parity-matrix.md)
- [Standalone acceptance](docs/standalone-acceptance.md)

Capability details: [database](docs/database.md), [auth](docs/auth.md), [API](docs/api.md), [realtime](docs/realtime.md), [storage](docs/storage.md), [security](docs/security.md), and [backup/recovery](docs/backup-recovery.md).
