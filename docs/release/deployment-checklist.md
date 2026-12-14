# Production deployment checklist

Release candidate RC-1. Tick every item before opening traffic. Items marked **GA blocker** are open for this
release (see [known limitations](known-limitations.md)); a deployment that proceeds anyway must record an
explicit risk acceptance.

## Before deployment

- [ ] Release notes and known limitations read; GA blockers accepted or resolved.
- [ ] Hosting target chosen; one service instance planned (process-local realtime). **GA blocker** for horizontal scale.
- [ ] Reverse proxy terminates TLS, sets HSTS, limits body sizes, applies a general request rate limit, does not
      buffer `/api/projects/*/realtime`, idle timeout above 15 s.
- [ ] Authentication rate limiting decided for the proxy topology (the service sees the proxy's address).
      **GA blocker** until trusted-proxy support exists.
- [ ] PostgreSQL 17 with TLS only (`hostssl` + `scram-sha-256`, `hostnossl` rejected), CA available to service and
      operator, `max_connections` sized, CPU sized from the [load report](load-test-report.md), automated
      database-level backups/PITR configured by the database provider if available.
- [ ] Runtime login created (restricted role, as `docker/init-runtime-role.sh`); administrator credentials held only
      by the operator account.
- [ ] Secrets generated (32+ random bytes each) and stored in the secret manager: runtime DB password, service-key
      pepper, storage signing secret, backup encryption key, SMTP password. Backup key and pepper escrowed
      separately from backups.
- [ ] `NODE_ENV=production`, `BASE_PUBLIC_URL=https://…`, `BASE_ALLOWED_ORIGINS` exact `https://` origins,
      `BASE_DATABASE_SSL=true`, `NODE_EXTRA_CA_CERTS`, `UV_THREADPOOL_SIZE` 8–16.
- [ ] Storage and backup directories on persistent volumes, owned by the service account, not shared with other
      services; capacity monitoring in place.
- [ ] SMTP provider configured (STARTTLS on 587 or implicit TLS on 465, authentication), sender domain with
      SPF/DKIM/DMARC, bounce handling and delivery monitoring.
- [ ] Container/process runs unprivileged with a read-only root filesystem; only storage, backups and a temp dir
      writable.
- [ ] Probes: liveness `/health/live`, readiness `/health`; termination grace period ≥ 15 s.
- [ ] Log shipping configured; logs treated as internal data (paths include object keys).
- [ ] Process supervision restarts the service after an unexpected exit, and an alert fires on every restart.

## Deployment

- [ ] Operator: `scripts/migrate.mjs` reports `Migrations complete: N applied.` and a rerun reports `0 applied`.
- [ ] Service starts; `/health` returns `200`; the startup line `FELTUS BASE listening on …` is logged.
- [ ] Smoke test: signup + verification email received, login, project, model, insert/list rows, upload/download
      a file, a signed URL, a realtime subscription receiving an insert, logout.
- [ ] A second account cannot read the first account's project (403/404).
- [ ] `SIGTERM` stops the service cleanly (log shows `received SIGTERM; shutting down.` and exit code 0).

## After deployment

- [ ] First `platform create` succeeded and the archive, sidecar and `projects/` directory were copied off the host
      with a matching checksum.
- [ ] A restore drill into a separate environment has been completed from that off-host copy
      ([runbook](backup-recovery-runbook.md)). **GA blocker** until done on separate infrastructure.
- [ ] Backup schedule, retention (`platform prune`) and `storage sweep` scheduled; alerting on failures.
- [ ] Monitoring and alerts: readiness failures, pool `waiting > 0`, 5xx rate, p95 latency, PostgreSQL CPU, disk.
- [ ] Load matches the tested envelope; plan capacity work before traffic exceeds it.
- [ ] Independent security assessment / penetration test scheduled. **GA blocker.**
