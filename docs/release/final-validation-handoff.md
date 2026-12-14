# Final release validation handoff — RC-1

Updated: 2026-12-12. This document prepares the remaining release evidence; it does not claim capacity, off-host
recovery, independent security assessment, pilot deployment or General Availability approval.

## Frozen application baseline

| Item | Recorded baseline |
|---|---|
| Working branch | `feltus-base-native-core` |
| Verified application source commit at handoff start | `843a713e0fadc79afe1946b7e07dae1b5c7e262b` |
| Release candidate | `RC-1`; package version `0.1.0` |
| Highest migration in the release | `0020_revert_no_gain_role_policy.sql` (20 migrations) |
| Accepted RLS shape | Migration 0020 restores the verified 0018 policy expressions; do not change without a new reproducible defect. |
| Production target migration level | Unknown; no production database was inspected. |

The release directive began with a clean tree at the recorded source commit. This follow-up changes only release-test
code and documentation; it does not change `src/`, migrations, credentials, deployment configuration or the accepted
RLS implementation. Capacity runs must record both the source revision and the test-harness revision used.

The repository's prior readiness matrix records 97.1% technical completion and 88.9% evidence readiness. The
current release directive supplies newer approximate tracker values of 99% and 94%, respectively. The percentages
use different snapshots or scoring rules and are not reconciled here; recalculate the final matrix after the
remaining evidence is collected. Commercial launch readiness is not currently scored.

## Configuration requirements

The complete variable-by-variable contract is in [environment-variables.md](environment-variables.md) and
[production-configuration.md](production-configuration.md). For the production service, configure:

- `NODE_ENV=production`, an explicit HTTPS `BASE_PUBLIC_URL`, exact HTTPS origins in `BASE_ALLOWED_ORIGINS`,
  and a TLS-terminating reverse proxy. The service itself serves HTTP on its private network.
- PostgreSQL host, database and restricted runtime login (`BASE_POSTGRES_HOST`, `BASE_POSTGRES_DB`,
  `BASE_RUNTIME_DB_USER`, `BASE_RUNTIME_DB_PASSWORD`); `BASE_DATABASE_SSL=true` and the trusted CA through
  `NODE_EXTRA_CA_CERTS`. Keep `BASE_POSTGRES_USER` and `BASE_POSTGRES_PASSWORD` with the operator only.
- At least 32 characters for `BASE_SERVICE_KEY_PEPPER`; at least 32 bytes for
  `BASE_STORAGE_SIGNING_SECRET`; persistent, private `BASE_STORAGE_ROOT` and `BASE_BACKUP_ROOT` paths.
- For backup and recovery, a `BASE_BACKUP_ENCRYPTION_KEY` encoding exactly 32 random bytes, escrowed separately
  from the archive. Keep PostgreSQL 17 client tools (`pg_dump`, `pg_restore`, `psql`) available to the operator.
- For signup and password recovery email, configure SMTP host, port, username, password and bare sender address;
  SMTP authentication and TLS certificate validation are required. Set `UV_THREADPOOL_SIZE` to 8–16 as described
  in the configuration guide. Keep pool size at the tested default of 10 until capacity evidence supports a change.

`BASE_SESSION_SECRET` appears in `.env.example` but is unused by the application; do not count it as an active
security control. The release-test harness generates isolated disposable secrets and does not need production
credentials or the deployment `.env` file.

## Dedicated capacity-test lab

The numbers below are **provisional test-lab starting allocations**, not application requirements, safe capacity,
or production sizing. They separate the application, database and load generator so each saturation signal can be
attributed. Recheck host headroom before every run.

| Component | Starting allocation and requirements |
|---|---|
| Dedicated test VM | Linux, 16 vCPU and 32 GiB RAM, with no unrelated workloads. This is a whole-lab starting floor, not per-process reservation or product capacity. |
| PostgreSQL | PostgreSQL 17 (`postgres:17-alpine`, last recorded server 17.12); plan an 8-vCPU/16-GiB resource budget within the test VM; persistent SSD volume with at least 100 GiB; TLS only, SCRAM authentication, and `max_connections=200` to match the existing release environment. The harness does not enforce a database cgroup quota, so this is a provisioning budget, not a measured allocation; record actual CPU/memory, storage latency and IOPS. |
| Node service and generator | Node image `node:22-alpine` (last recorded runtime was Node 22.23.4); one production-mode service instance, pool 10; the load generator also runs as a container on the same local Docker Engine and isolated bridge network. |
| Host/runtime | Local Docker Engine with container networking, named volumes, `docker stats`, `inspect` and labeled-resource cleanup. The staged harness requires a local Unix-socket Docker endpoint so host pressure samples correspond to the Docker host. OpenSSL is required to generate ephemeral PostgreSQL TLS certificates. Record kernel, Docker and image digests; do not update images or application code between stages. |
| Storage | At least 50 GiB free on the VM and 100 GiB persistent SSD for the database. The fixture contains 10,000 rows and 200 seeded 64-KiB objects (about 12.5 MiB before database/index/archive overhead). Production and recovery storage must instead be sized from the actual source data and archive. |

A dedicated VM starting allocation is 16 vCPU and 32 GiB RAM, plus host/OS overhead. The current harness co-locates
app, database and load generator on that VM; its result characterizes the single-host Docker bridge topology, not
a split-host production network. Run with no unrelated workloads, unattended updates, backup jobs or other load
tests. The historical Windows host did not meet this gate; the staged profiles require Linux, Docker-assigned
resources of at least 8 vCPU/16 GiB, at least
4 GiB host memory available, and mean idle CPU below 80% over the preflight sample. During a stage, the harness
stops the load generator if host available memory falls below 2 GiB or 15% for two samples, or total host CPU is
at least 95% for five samples. Keep an operator watching host/kernel and Docker events as well.

### Workload and staged procedure

Each stage creates a fresh isolated PostgreSQL 17 and production-mode service, applies migrations through 0020,
and seeds the same profile: 10 projects, 5 users per project (one owner, one admin, three editors), 1,000 rows per
project, 20 64-KiB objects per project, and 200 realtime streams. The mixed request weights are list rows 45%,
insert 20%, project lookup 10%, session lookup 10%, row update 5%, file download 4%, upload 2%, object listing 2%,
and storage usage 2%. Each measured window follows a 20-second 50-request/s warm-up.

The updated [load harness](../../tests/release/load-test.mjs) records scheduled and completed requests, achieved
requests/s, p50/p95/p99, errors and timeouts, application/PostgreSQL/host CPU, application/PostgreSQL memory,
connection-pool utilization and waiting clients, PostgreSQL active connections and wait events, host free memory
and disk space, and per-container disk/network byte counters. It samples at about 1 Hz. Stage 3 also records
recovery after runtime-backend termination and a PostgreSQL restart under load.

Use the same clean source baseline, locked dependencies, Docker image digests and default pool configuration for
all stages. Do not run `RC_LOAD_QUICK` or `RC_LOAD_MODE` with staged modes.

```sh
npm ci
mkdir -p .feltus-runtime

RC_LOAD_STAGE=stage1 RC_LOAD_RESULTS=.feltus-runtime/capacity-stage1.json \
  node tests/release/load-test.mjs

RC_LOAD_STAGE=stage2 \
  RC_LOAD_STAGE1_RESULTS=.feltus-runtime/capacity-stage1.json \
  RC_LOAD_RESULTS=.feltus-runtime/capacity-stage2.json \
  node tests/release/load-test.mjs

RC_LOAD_STAGE=stage3 \
  RC_LOAD_STAGE1_RESULTS=.feltus-runtime/capacity-stage1.json \
  RC_LOAD_STAGE2_RESULTS=.feltus-runtime/capacity-stage2.json \
  RC_LOAD_RESULTS=.feltus-runtime/capacity-stage3.json \
  node tests/release/load-test.mjs
```

Stage 1 runs the representative mix for 300 seconds at 100 scheduled requests/s (30,000 scheduled requests).
Stage 2 runs the same mix for 900 seconds at 100 requests/s (90,000 scheduled requests). Stage 2 refuses to start
without a clean Stage 1 result. Both stages use the existing release gates: error rate at most 0.1%, p95 at most
250 ms, p99 at most 1,000 ms, 100% realtime delivery, and realtime p95 at most 1,000 ms. They also require no
sustained resource pressure: host CPU at least 85% for five samples, Node container CPU at least 90% of one core
for five samples, PostgreSQL CPU at least 85% of Docker's assigned CPU capacity for five samples, pool waiters
for three samples, or pool use at least 90% for five samples.

Stage 3 begins at 100 requests/s and increases by no more than 25% at each 180-second step (default steps:
100, 120, 144, 173, 207, 249, 299, 359, 431, 517, 620, 744, 893, 1,072). It stops at the first performance
threshold or sustained resource-pressure point. Resource pressure is reported separately from latency/error
degradation so the first database, Node, host or pool limit can be identified. The last clean rate is reported
separately from the highest tested/observed rate. A completed Stage 3
then terminates runtime PostgreSQL backends at 20 seconds and restarts its isolated PostgreSQL container at
45 seconds during a 90-second run at the last clean rate. Stage 3 requires clean Stage 1 and Stage 2 result files.

After Stage 1–3 complete without a host safety stop and Stage 3's recovery checks pass, the harness permits the
45-minute Stage 4 at the last clean Stage 3 rate. It is a separate command and is **not run in this turn**:

```sh
RC_LOAD_STAGE=stage4 \
  RC_LOAD_STAGE1_RESULTS=.feltus-runtime/capacity-stage1.json \
  RC_LOAD_STAGE2_RESULTS=.feltus-runtime/capacity-stage2.json \
  RC_LOAD_STAGE3_RESULTS=.feltus-runtime/capacity-stage3.json \
  RC_LOAD_RESULTS=.feltus-runtime/capacity-stage4.json \
  node tests/release/load-test.mjs
```

Report the recommended safe operating range as the highest clean, fully observed step with its duration and
resource headroom. Report maximum observed throughput separately, including whether it crossed an acceptance
threshold. Record the first latency/error degradation point, PostgreSQL CPU/wait saturation, Node CPU/memory
saturation, first pool waiting/utilization pressure, and recovery times. Do not convert the query-plan improvement
or an unmeasured load target into a service capacity claim.

## Off-host recovery drill

Existing [restore-runbook](backup-recovery-runbook.md) commands and same-host automated evidence are not the final
off-host drill. Use a target on separate physical infrastructure or a separate cloud account and network, not
another container on the source host.

1. On the source, create and verify an encrypted platform archive. Transfer the `.fbbak`, its `.fbbak.json`
   sidecar, and the entire `BASE_BACKUP_ROOT/projects/` tree through an encrypted channel. Verify byte-for-byte
   SHA-256 checksums after transfer; keep the encryption key and service-key pepper in separate escrow.
2. Provision a separate PostgreSQL 17 TLS target, new database name, and new persistent storage root with enough
   free space for the archive, staged restore and restored data. Record the source and target host/account IDs.
3. Verify and restore the platform archive to the new database and storage root; run migrations and record
   migration head, restore duration, archive/checksum results and row counts.
4. Start the frozen RC-1 service on that target. Validate readiness, sign in with a test account, access a known
   project, read a reference row and file, compare file checksum, verify cross-project and cross-tenant denial,
   restore a project archive copied from `projects/`, then create and verify a new backup from the recovered
   system.
5. Preserve sanitized logs, commands, timings, checksums and outcomes. Do not test with external recipients or
   production data unless separately authorized.

This drill remains unperformed. The existing automated two-environment restore test runs on one Docker host and
does not satisfy this requirement.

## Independent security assessment handoff

The existing [security review](security-review.md) is explicitly internal; it is not a penetration test. Provide
an external assessor with the frozen source commit, architecture and threat boundaries, migration 0020, API and
backup specifications, test credentials/data in an isolated environment, and the following scope:

- Authentication, account verification/recovery, session lifetime, refresh rotation and replay revocation.
- Authorization, service keys/scopes, PostgreSQL RLS and restricted roles, tenant isolation, storage ownership,
  signed URLs, and realtime authorization/revocation.
- Project deletion/recovery fences, project/platform backup and restore, encryption, archive path parsing,
  malicious archives and rollback cleanup.
- Distributed rate limiting, SMTP/TLS behavior, secrets handling, logs/redaction, API input and transport security.

Request written scope and rules of engagement, methodology, severity-ranked findings with reproducible evidence,
remediation recommendations, retest results, and an assessor-issued final report. Keep internal automated suites
and the internal review labeled as internal evidence. No external provider has been selected or engaged; this
assessment remains blocked on that external engagement.

The internal review already records H-1 as a GA blocker: the service keys authentication rate limits on the TCP
peer, so a reverse proxy can collapse all users into one shared bucket. This baseline work does not add trusted
proxy behavior or change the security architecture. The pilot proxy topology must address the documented risk or
record an explicit owner risk acceptance; the external assessor should evaluate it.

## Controlled pilot and GA gate

The existing [deployment checklist](deployment-checklist.md) and
[production-configuration guide](production-configuration.md) are the pilot checklist. Execute them only after a
pilot environment and deployment authorization are provided. Record TLS and certificate checks, production
PostgreSQL/RLS role audit, persistent storage permissions, authenticated SMTP delivery, off-host backup schedule,
monitoring/alerts, health/readiness, restart recovery, migration/upgrade, rollback, and tenant-isolation smoke
tests. Keep the pilot limited to named users and do not broaden access until acceptance is recorded.

No production credentials, production host, selected independent assessor or dedicated capacity host are available
in this workspace. No pilot or live deployment was attempted. Current known blockers are post-fix capacity,
off-host restore, independent security assessment, the proxy rate-limit finding H-1, and pilot acceptance. The
General Availability decision and final commercial-readiness percentage remain open until those items have
evidence and the production-readiness matrix is reconciled.

## Local preparation validation

- `node --check tests/release/load-test.mjs` — passed (syntax only).
- `git diff --check` — passed.
- Benchmark, recovery drill, security assessment and pilot — not run; external infrastructure or engagement is
  required. No benchmark metrics are claimed here.
