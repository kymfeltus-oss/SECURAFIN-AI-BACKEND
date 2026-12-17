# FELTUS BASE RC-1 release notes

Release candidate 1 of the standalone FELTUS BASE backend (branch `feltus-base-native-core`). This candidate
contains no new features. It adds release-validation tooling, fixes the defects that validation found, and
improves RLS performance without changing any authorization decision. **It is not a General Availability
release.** See [known limitations](known-limitations.md) for the GA blockers.

## Upgrade notes

- Five forward-only migrations: `0016`–`0020`. `0017`, `0019` and `0020` rewrite RLS policies on existing model
  tables and take a brief exclusive lock on each; run migrations with the service stopped. Back up first.
  See the [upgrade guide](upgrade-migration.md).
- No configuration changes are required. New recommendation: `UV_THREADPOOL_SIZE` 8–16.
- No new dependencies (runtime dependency remains `pg` 8.23.1).
- Governance deployment adds forward-only migrations `0024`–`0026` because `0021`–`0023` are already occupied by
  Render/RLS compatibility migrations. Configure the separate `BASE_AGENT_KEY_PEPPER` before issuing scoped
  `fb_agt_...` coding-agent credentials.

## Security and reliability fixes

- **Critical — storage file descriptors.** Downloads closed their file descriptor twice. Under concurrency the
  second close could destroy another request's file or socket, causing `EBADF` errors, a process abort inside
  libuv, and reads from the wrong file (so a download could return a different stored object). Fixed; covered by
  `test:storage:descriptors`.
- **High — account pre-hijacking.** A signup for an address that is not yet verified now replaces the stored
  password (migration 0016), so registering someone else's address in advance no longer lets the registrant sign
  in after the owner verifies it. Signup always hashes the password, so its timing no longer reveals verified
  accounts.
- **High — RLS performance.** The filtered 1,000-row model list took a 159.1 ms median with migration 0016
  policies, versus 0.36 ms with RLS disabled in a rolled-back disposable transaction. Migrations 0017/0018
  reduced it to 0.55 ms and reduced recorded role-check calls from 1,000 to 2 per statement. The single-reference
  policy candidate in 0019 did not materially improve RLS-only execution time and migration 0020 restores the
  proven 0018 policy shape. The final policy decision matrix matches the earlier rules across roles, membership
  states, tenant contexts, deletion freezes and restore fences (`test:database:rls`). Project archives created
  before 0017 still restore.
- **Shutdown.** `SIGTERM` ends realtime streams (`event: shutdown`) and closes idle keep-alive connections, so the
  service exits with code 0 instead of waiting out the 10-second timeout.
- **Startup errors** print one line with the error code instead of a stack trace.

## Validation added

- `test:release:hosting`: production-mode containers with TLS PostgreSQL, STARTTLS SMTP, read-only filesystem,
  unprivileged user, configuration guards, probes, database outage and recovery, restart persistence, signal
  handling, file permissions, encrypted backups and log redaction.
- `test:release:load`: expected-load profile, stress steps, authentication bursts, refresh races and fault
  injection, with PostgreSQL/Node CPU and pool sampling. Results: [load report](load-test-report.md).
- `test:release:plans`: `EXPLAIN (ANALYZE, BUFFERS, VERBOSE)` capture of hot request queries with RLS enabled
  and disabled at migration heads 0016–0020; the report records the rejected 0019 candidate and final 0020 state.
- `test:release:upgrade`: in-place upgrade from 0016 with a role matrix and archive compatibility.
- `test:release:restore`: disaster-recovery drill into a second, independent environment.
- `test:database:rls`, `test:api:shutdown`, `test:api:account-security`, `test:storage:descriptors`.

## Documentation

Installation, production configuration, environment variables, backup/recovery runbook, upgrade/migration,
security architecture, administrator guide, developer quickstart, known limitations, deployment checklist,
internal security review, hosting validation, load report and restore drill, all in `docs/release/`.
