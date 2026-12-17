# Production configuration guide

Release candidate RC-1. Every setting named here is described in the
[environment-variable reference](environment-variables.md). The configuration below is the one the hosting
validation ran (`tests/release/hosting.release.test.mjs`); see [hosting validation](hosting-validation.md) for
the measured results. Nothing here has been deployed to a live production environment.

## Topology

```
clients ──HTTPS──▶ reverse proxy / load balancer (TLS, HSTS, request limits)
                       │ plain HTTP on a private network
                       ▼
                 FELTUS BASE service (Node.js 22+, NODE_ENV=production, unprivileged, read-only root)
                       │ TLS (verify-full)            │ STARTTLS / implicit TLS
                       ▼                              ▼
              PostgreSQL 17 (TLS only)          SMTP provider
                       ▲
                 operator account (migrations, backups, restores, purge) — separate credentials
```

Run **one service instance** per deployment until the realtime and rate-limit items in
[known limitations](known-limitations.md) are resolved: realtime delivery is process-local, and the per-address
authentication limiter sees the proxy's address unless the proxy is the only client (see "Rate limits").

## TLS

- The service speaks plain HTTP. Terminate TLS at the reverse proxy and only expose the proxy.
- Set `NODE_ENV=production`, `BASE_PUBLIC_URL=https://…` and `https://` origins in `BASE_ALLOWED_ORIGINS`;
  the service refuses to start otherwise (validated: exit 1 with a one-line `CONFIG_INVALID`-style message).
- The session cookie is `HttpOnly; SameSite=Strict; Path=/api/; Secure` in production. The service does **not**
  send `Strict-Transport-Security`; add HSTS at the proxy.
- Limit request bodies at the proxy to what you accept (the service enforces 1 MiB JSON inserts, 256 KiB updates,
  bucket file-size limits and `BASE_PROJECT_ARCHIVE_MAX_BYTES` for imports).
- Keep proxy idle timeouts above 15 seconds for `/api/projects/:id/realtime` (server-sent events; the service
  sends a heartbeat every 15 s) and disable response buffering for that path.

## PostgreSQL

- PostgreSQL 17, TLS only: `ssl=on`, a `pg_hba.conf` that accepts `hostssl` with `scram-sha-256` and rejects
  `hostnossl`. Validated: plaintext connections are refused and every runtime connection is TLS 1.3.
- `BASE_DATABASE_SSL=true`; give the CA that signed the server certificate through `NODE_EXTRA_CA_CERTS`
  (service and operator) and `~/.postgresql/root.crt` (operator client tools). An untrusted CA stops startup.
- Two logins: the administrator (schema owner; operator only) and the runtime login created like
  `docker/init-runtime-role.sh` (member of `feltus_base_runtime`, `NOSUPERUSER NOBYPASSRLS NOINHERIT`-style
  restrictions verified by `test:database:migrations` and the hosting validation).
- Size `max_connections` for `instances × BASE_DATABASE_POOL_MAX + 1 realtime listener per instance + operator
  sessions + headroom`. The validated configuration used a pool of 10 and `max_connections=200`.
- Apply migrations with the operator before starting a new version (see the [upgrade guide](upgrade-migration.md)).
  `/health` reports `503 schema_not_migrated` until they are applied.

## Secrets

| Secret | Holder | Rotation impact |
|---|---|---|
| `BASE_RUNTIME_DB_PASSWORD` | service | Change in PostgreSQL and the service together. |
| `BASE_POSTGRES_PASSWORD` | operator only | No service impact. |
| `BASE_SERVICE_KEY_PEPPER` | service | Invalidates every project API key and resets rate-limit counters. |
| `BASE_AGENT_KEY_PEPPER` | service | Invalidates every scoped coding-agent credential. Keep separate from `BASE_SERVICE_KEY_PEPPER`. |
| `BASE_STORAGE_SIGNING_SECRET` | service | Invalidates outstanding signed file URLs. |
| `BASE_BACKUP_ENCRYPTION_KEY` | service and operator | Archives are only readable with the key that wrote them; keep old keys escrowed for as long as their archives are retained. |
| `BASE_SMTP_PASSWORD` | service | Provider-side. |

Supply them through the platform's secret store as environment variables; never bake them into images or files
inside the code tree. The hosting validation passed them to containers by name only and scanned service and
operator logs for every secret value (0 found). The administrator credentials must not be present in the service
environment (validated).

## Service process

- Run as an unprivileged account (validated as uid 1000 with a read-only root filesystem, all Linux capabilities
  dropped and `no-new-privileges`). Only `BASE_STORAGE_ROOT`, `BASE_BACKUP_ROOT` and a temporary directory need
  to be writable.
- `BASE_STORAGE_ROOT` and `BASE_BACKUP_ROOT` must belong to the service account; the service creates directories
  `700` and files `600` (validated).
- Set `UV_THREADPOOL_SIZE` to 8–16. Password hashing uses scrypt with N=32768 (32 MiB, ~100 ms per hash), which
  runs on the libuv thread pool shared with file I/O; with the default 4 threads a login burst delays storage
  requests. Budget 32 MiB × `UV_THREADPOOL_SIZE` of memory for concurrent hashing.
- Probes: liveness `GET /health/live` (process only; stays `200` while the database is down so the orchestrator
  does not restart a healthy process), readiness `GET /health` (`503` when the database is unreachable or not
  migrated). `/health` is public and reports pool and realtime counts; restrict it to the internal network at the
  proxy if those counts are sensitive.
- Shutdown: `SIGTERM` stops accepting requests, ends open realtime streams with an `event: shutdown` frame,
  drains in-flight requests and exits `0`; it exits `1` after 10 s if requests are still running. Give the
  orchestrator a termination grace period of at least 15 s. Measured shutdown times are in
  [hosting validation](hosting-validation.md).
- Logs: one line per failed request (request id, method, path, error code, status, SQLSTATE) and lifecycle lines,
  on stdout/stderr. They contain no tokens, passwords, keys or connection strings (validated by scan). Paths can
  include project ids and storage object keys; treat logs as internal data.

## Rate limits

Signup (5/hour), login (10 per 10 minutes, successful attempts included) and password recovery (5/hour) are
limited per client address, shared across instances through PostgreSQL. The address is the TCP peer of the
service. **Behind a reverse proxy every client has the proxy's address**, so one bucket is shared by all users.
This is a General Availability blocker (see [known limitations](known-limitations.md)); until trusted-proxy support
exists, either expose the service's authentication routes to clients directly over TLS or enforce equivalent
per-client limits at the proxy and accept the shared bucket as a global ceiling. There is no general API rate
limit in the service; apply one at the proxy.

## SMTP

Set all of `BASE_SMTP_HOST`, `BASE_SMTP_USERNAME`, `BASE_SMTP_PASSWORD`, `BASE_SMTP_FROM` (bare address) and either
port 587 (STARTTLS, required) or 465 with `BASE_SMTP_SECURE=true`. The provider certificate must be trusted
(private CA through `NODE_EXTRA_CA_CERTS`). Validated against an isolated Mailpit server with required STARTTLS
and authentication; a production provider, SPF/DKIM/DMARC and delivery monitoring remain to be configured.

## Backups

- Set `BASE_BACKUP_ENCRYPTION_KEY` (32 random bytes) on the service and the operator; escrow it separately.
- Schedule `scripts/backup.mjs platform create` (operator) and copy each archive **and its `.json` sidecar** off
  the host, together with `BASE_BACKUP_ROOT/projects/` (project archives are not inside platform archives).
- Follow the [backup and recovery runbook](backup-recovery-runbook.md) and run its restore drill regularly.

## Pool sizing

Post-fix service capacity has not been measured; the earlier load results predate the storage descriptor fix and
are not valid sizing data. Query plans confirm the RLS cost fell substantially, but they do not establish an
expected request rate. Run the approved post-fix comparison in the [load report](load-test-report.md) before
choosing `BASE_DATABASE_POOL_MAX` for production. Change pool size together with database CPU and
`max_connections`; a larger pool does not help when PostgreSQL CPU is saturated.
