# Known limitations — RC-1

Release candidate RC-1. Items marked **GA blocker** must be resolved, or explicitly accepted by the owner, before
General Availability. Security findings are detailed in the [internal security review](security-review.md).

## GA blockers

| Limitation | Impact | Path to resolution |
|---|---|---|
| **No trusted-proxy support for rate limiting.** The service uses the TCP peer address. | Behind a proxy, all clients share one authentication rate-limit bucket (one client can block everyone's login; per-client limits are lost). | Owner decision on proxy topology and header, then an explicit trusted-proxy setting. |
| **Off-host restore not performed.** The restore drill used a second, independent Docker environment on the same physical machine. | Recovery from loss of the machine or its storage is unproven. | Restore an off-host archive copy on separate infrastructure ([runbook](backup-recovery-runbook.md)). Externally blocked: no second host is available to this validation. |
| **No production hosting target validated.** Hosting validation ran production-mode containers locally. | Provider-specific behavior (load balancer, managed PostgreSQL, volumes, secret manager) is untested. | Deploy to a staging environment on the chosen provider and rerun the hosting and load validations there. Requires the owner's authorization and infrastructure. |
| **No independent security assessment.** | Only an internal review was performed. | Third-party penetration test of the deployed staging environment. |
| **Single instance.** Realtime fan-out is process-local. | No horizontal scaling or zero-downtime rolling deploys. | Shared change distribution (out of scope for this release). |

## Capacity

- No post-fix capacity figure is established. The earlier ~30 requests/s observation was made before the RLS
  optimization and is not a capacity result; pre-descriptor-fix load numbers are not valid sizing data. Stage 1
  did not start because host preflight found less than 1.1 GiB available memory and 70.8–92.8 % CPU use; see the
  [load report](load-test-report.md). The 45-minute comparison remains unrun after the earlier Windows `0x1A`
  host bugcheck, and no dedicated runner is available in this environment.
- Each project request makes several database round trips (fence lock, transaction, role, identity, query,
  commit, unlock) plus a separate session lookup. Pool and Node event-loop limits are possible after the RLS fix,
  but remain unconfirmed until capacity testing completes.
- Login and signup are CPU-bound by scrypt (32 MiB of memory per hash) on the libuv thread pool, which defaults
  to four threads unless `UV_THREADPOOL_SIZE` is set.

## Functional limits

- Admins cannot update rows other members own (they can read and delete them); editors and viewers see only their
  own rows. Unchanged from earlier releases.
- Realtime: revocation takes effect within 15 seconds; a stream whose socket buffer is full is closed; change
  notifications over 7,000 bytes omit the row data (`truncated: true`); one changefeed connection per instance.
- Pagination is offset-based (maximum offset 1,000,000); large offsets are slow.
- Storage is a local filesystem directory; no object-store backend, no CDN, no resumable uploads.
- No per-account lockout, general API rate limits or per-tenant quotas in the service.
- `/health` readiness does not verify that every migration has been applied.
- Platform archives do not include `BASE_BACKUP_ROOT/projects/`; copy that directory separately.
- A platform restore brings back sessions valid at backup time.
- Migrations are forward-only; rollback means restoring a backup.
- SMTP failures return `500 EMAIL_DELIVERY_FAILED`.
- `BASE_SESSION_SECRET` in `.env.example` is not used.

## Validation scope

- All automated suites run against real PostgreSQL 17, real HTTP and real SMTP (Mailpit) on one development
  machine. Fake-backed unit tests are not counted as verification.
- Hosting, upgrade and restore validations passed in isolated production-mode containers on the same machine.
  Earlier load runs were pre-fix or interrupted; the post-fix capacity comparison has not run.
- The project name in the release directive ("SecuraFin-AI Backend") does not appear in this repository; this
  release candidate is FELTUS BASE.
