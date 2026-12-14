# Developer quickstart

Release candidate RC-1. Local development on Windows, macOS or Linux with Docker. Nothing here is a production
setting.

## Prerequisites

- Docker Desktop (or Docker Engine) with Compose.
- Node.js 20.6+ (the suite is run on Node 24; containers use Node 22).
- For the SMTP and release tests: the locally cached images `postgres:17-alpine`, `node:22-alpine` and Mailpit, and
  OpenSSL on `PATH` (Git for Windows includes it).

## First run

```powershell
node scripts/init-local-env.mjs      # creates .env with fresh local secrets; never overwrites an existing file
docker compose up -d postgres        # PostgreSQL 17 on 127.0.0.1:55432, persistent named volume
npm ci                               # installs the single pinned dependency, pg
npm run db:migrate                   # applies migrations; rerunning reports 0 applied
npm start                            # API on http://127.0.0.1:4310
```

Do not run `docker compose down -v` for routine shutdown: it deletes the database volume.

## A first project through the API

```powershell
$base = "http://127.0.0.1:4310"
# signup sends a verification email: configure BASE_SMTP_* (or use the Mailpit-based tests) to receive it
Invoke-RestMethod "$base/api/auth/signup" -Method Post -ContentType application/json -Body '{"email":"dev@example.test","password":"A long local password!"}'
# after opening the verification link:
$login = Invoke-RestMethod "$base/api/auth/login" -Method Post -ContentType application/json -Body '{"email":"dev@example.test","password":"A long local password!"}'
$h = @{ Authorization = "Bearer $($login.session_token)" }
$project = (Invoke-RestMethod "$base/api/projects" -Method Post -Headers $h -ContentType application/json -Body '{"name":"Demo"}').project
Invoke-RestMethod "$base/api/projects/$($project.id)/models" -Method Post -Headers $h -ContentType application/json -Body '{"name":"notes","columns":[{"name":"body","type":"text","nullable":false}]}'
Invoke-RestMethod "$base/api/projects/$($project.id)/data/notes" -Method Post -Headers $h -ContentType application/json -Body '{"body":"hello"}'
Invoke-RestMethod "$base/api/projects/$($project.id)/data/notes?order=created_at.desc&limit=20" -Headers $h
```

The full route list is in [API](../api.md); realtime streams in [realtime](../realtime.md); files in
[storage](../storage.md).

## Tests

| Command | What it runs |
|---|---|
| `npm run test:integration` | All PostgreSQL/HTTP integration suites (real database, real HTTP) and the isolated Mailpit SMTP cases. |
| `npm run test:unit` | Fake-backed unit tests; not counted as verification of native behavior. |
| `npm run test:database:migrations` | Fresh disposable database: concurrency, idempotence, checksum tampering, privileges. |
| `npm run test:database:rls` | Proof that the statement-level RLS policies grant exactly what the earlier per-row policies granted. |
| `npm run test:release:hosting` | Production-mode container validation (TLS, guards, probes, shutdown, permissions, backups, log redaction). |
| `npm run test:release:upgrade` | In-place upgrade from migration 0016 with authorization and archive compatibility checks. |
| `npm run test:release:restore` | Two-environment disaster-recovery drill from an encrypted platform archive. |
| `npm run test:release:load` | Expected-load profile, stress steps, authentication and fault scenarios (about 25 minutes). |
| `npm run test:release:plans` | `EXPLAIN (ANALYZE, BUFFERS, VERBOSE)` capture of the hot request queries, RLS on and off. |

Release tests create Docker resources labelled `feltus-base-rc=<run id>` and remove only those.

## Conventions

- Migrations are forward-only: add a new numbered file; never edit an applied one (checksums are enforced).
- Model tables are created only through `feltus_base.create_model`; their policies come from
  `feltus_base_private.apply_model_policies`.
- Every project query runs through `database.withProjectTransaction({ userId, projectId }, …)` so RLS sees the
  caller's identity; never use the administrator pool in request handling.
- Changes to authorization must keep `tests/database/rls-equivalence.integration.test.mjs` passing, or update its
  reference expressions deliberately in the same change with a security review note.
