# Environment-variable reference

Release candidate RC-1, branch `feltus-base-native-core`. This list is generated from the variables the code
actually reads (`src/`, `scripts/`); `.env.example` is the template. Values are strings. "Service" means the API
process (`src/server.js`); "operator" means the administrator commands (`scripts/migrate.mjs`,
`scripts/backup.mjs`). Never give the service the administrator credentials.

## Process and HTTP

| Variable | Used by | Default | Production rule |
|---|---|---|---|
| `NODE_ENV` | service | unset | Set `production`. Enables the HTTPS checks below and the `Secure` session cookie. |
| `BASE_HOST` | service | `127.0.0.1` | Bind address. Use `0.0.0.0` only inside a container or private network behind the TLS proxy. |
| `BASE_PORT` (fallback `PORT`) | service | `4310` | Plain HTTP port for the reverse proxy. The service never terminates TLS. |
| `BASE_PUBLIC_URL` | service | `http://<host>:<port>` | **Required, must be `https://`** in production. Used in verification/reset links and signed file URLs. |
| `BASE_ALLOWED_ORIGINS` | service | empty (no browser origins) | Comma-separated exact origins (`https://app.example.com`). Must be `https://` in production. |
| `BASE_PUBLIC_SIGNUP` | service | `true` | `false` disables `POST /api/auth/signup`. |
| `BASE_RATE_LIMIT_NAMESPACE` | service | `default` | Separates rate-limit counters of independent deployments sharing one database. `[A-Za-z0-9._:-]{1,100}`. |
| `UV_THREADPOOL_SIZE` | service (Node.js) | `4` | Recommended `8`–`16`: password hashing (scrypt, 32 MiB each) shares this pool with file I/O. See the configuration guide. |

## PostgreSQL

| Variable | Used by | Default | Notes |
|---|---|---|---|
| `BASE_POSTGRES_HOST` | both | — (required) | Database host. |
| `BASE_POSTGRES_PORT` | both | `55432` | Set explicitly in production (normally `5432`). |
| `BASE_POSTGRES_DB` | both | — (required) | Database name. |
| `BASE_RUNTIME_DB_USER` | service | — (required) | Restricted login (member of `feltus_base_runtime`; no superuser, no `BYPASSRLS`, no `INHERIT` of other roles). |
| `BASE_RUNTIME_DB_PASSWORD` | service | — (required) | Secret. |
| `BASE_POSTGRES_USER` | operator | — (required for operator) | Administrator (schema owner). Migrations, backups, restores, purge. Never set on the service. |
| `BASE_POSTGRES_PASSWORD` | operator | — | Secret. Never set on the service. |
| `BASE_POSTGRES_MAINTENANCE_DB` | operator (restore) | `postgres` | Database used to create and drop restore targets. |
| `BASE_DATABASE_SSL` | both | `false` | **Must be `true` in production.** Enables TLS for PostgreSQL. |
| `BASE_DATABASE_SSL_VERIFY` | both | `true` | Set `false` only when the provider uses a private/self-signed internal certificate (for example, Render internal Postgres); TLS remains enabled. |
| `NODE_EXTRA_CA_CERTS` | both (Node.js) | unset | Path to the CA bundle that signed the PostgreSQL (and, if private, SMTP) certificate. |
| `BASE_DATABASE_POOL_MAX` | service | `10` | 1–100 connections per service instance. See the load report before raising it. |
| `BASE_DATABASE_CONNECT_TIMEOUT_MS` | both | `5000` | Also the longest a request waits for a pooled connection before `503 DATABASE_UNAVAILABLE` (max 30000). |
| `BASE_DATABASE_IDLE_TIMEOUT_MS` | service | `30000` | Idle connection lifetime (max 300000). |
| `BASE_DATABASE_MAX_LIFETIME_SECONDS` | service | `1800` | Connections are recycled after this many seconds (max 86400). |

The operator's PostgreSQL client tools (`pg_dump`, `pg_restore`, `psql`) do not receive `PG*` variables from the
caller's environment. With `BASE_DATABASE_SSL=true` and `BASE_BACKUP_PG_TOOLS=local`, libpq verifies the server
certificate against `~/.postgresql/root.crt` of the operator account (`sslmode=verify-full`).

## Secrets and storage

| Variable | Used by | Default | Notes |
|---|---|---|---|
| `BASE_SERVICE_KEY_PEPPER` | service | — (required) | At least 32 characters. HMAC pepper for project API keys and for rate-limit keys. Changing it invalidates every API key. |
| `BASE_AGENT_KEY_PEPPER` | service | — (required for governance agent issuance/authentication) | At least 32 characters. Separate HMAC pepper for scoped `fb_agt_` coding-agent credentials. Changing it invalidates every governance agent credential. |
| `BASE_STORAGE_SIGNING_SECRET` | service | — (required) | At least 32 bytes. Signs time-limited file URLs. Changing it invalidates outstanding signed URLs only. |
| `BASE_BACKUP_ENCRYPTION_KEY` | both | — (required for backups) | Exactly 32 random bytes, as 64 hex characters or base64/base64url. Losing it makes every archive unrecoverable; escrow it separately from the archives. |
| `BASE_STORAGE_ROOT` | both | `./storage` | File storage directory. Private to the service account (directories `700`, files `600`). |
| `BASE_BACKUP_ROOT` | both | `./backups` | Archive directory: `platform/` (operator archives) and `projects/` (project archives created through the API). |
| `BASE_SESSION_SECRET` | — | — | **Not read by any code.** Present in `.env.example` for compatibility; it has no effect. |

## Backups, retention and deletion

| Variable | Used by | Default | Notes |
|---|---|---|---|
| `BASE_BACKUP_PG_TOOLS` | operator | `local` (`.env.example`: `compose`) | `local` (tools on `PATH` or in `BASE_BACKUP_PG_BIN_DIR`), `compose` (run in a Compose service) or `container` (`docker exec`). Production: `local`. |
| `BASE_BACKUP_PG_BIN_DIR` | operator | `PATH` | Directory with PostgreSQL 17 client tools. |
| `BASE_BACKUP_COMPOSE_SERVICE` | operator | `postgres` | For `compose` mode. |
| `BASE_BACKUP_COMPOSE_FILE` | operator | repository `docker-compose.yml` | For `compose` mode. |
| `BASE_BACKUP_PG_CONTAINER` | operator | — | For `container` mode. |
| `BASE_BACKUP_RETAIN_COUNT` | operator | unset | Platform archives kept by `platform prune` (1–10000). |
| `BASE_BACKUP_RETAIN_DAYS` | operator | unset | Platform archive age limit (1–36500). The newest complete archive is never pruned. |
| `BASE_PROJECT_BACKUP_RETAIN_COUNT` | service | `10` | Manual project backups kept per project (1–1000). Pre-delete and pre-restore archives are protected. |
| `BASE_PROJECT_ARCHIVE_MAX_BYTES` | service | `1073741824` | Largest accepted project-archive import (1 KiB – 64 GiB). |
| `BASE_PROJECT_DELETE_RETENTION_DAYS` | operator | `30` | Days a deleted project stays recoverable before `project purge` may remove it (1–3650). |

## SMTP

All of host, username, password and sender must be set together, or none (then signup and password reset
cannot send mail). Authentication is always required.

| Variable | Default | Notes |
|---|---|---|
| `BASE_SMTP_HOST` | — | Provider host name (must match its certificate). |
| `BASE_SMTP_PORT` | `587` | `587` with STARTTLS, or `465` with `BASE_SMTP_SECURE=true`. |
| `BASE_SMTP_SECURE` | `false` | `true` = implicit TLS; `false` = STARTTLS, which is required (plaintext is refused). |
| `BASE_SMTP_USERNAME` / `BASE_SMTP_PASSWORD` | — | Secret password. |
| `BASE_SMTP_FROM` | — | A bare address (`no-reply@example.com`), not `Name <address>`. |

## Release-test variables (not for deployment)

`RC_EVIDENCE_FILE`, `RC_LOAD_RESULTS`, `RC_LOAD_MODE`, `RC_LOAD_QUICK`, `RC_MIGRATIONS_THROUGH`, `RC_PLAN_RESULTS`,
`RC_PLAN_RUNS`, `RC_TARGET_URL` and `RC_WORK_DIR` are read only by `tests/release/`.
