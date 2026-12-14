# Production readiness

Last updated: 2026-12-12, branch `feltus-base-native-core`.

**Environment boundary:** every result below is from local FELTUS BASE PostgreSQL 17 and isolated local test
services. No live deployment, production database, or production restore was used.

## Readiness matrix

| Area | Status | Evidence | Remaining before production |
|---|---|---|---|
| PostgreSQL pooling, parameterized queries and transactions | Verified | `test:database:core`, `test:database:recovery`, final `test:integration`; 0014 project fences also exercised by deletion/restore tests | Load testing at expected peak concurrency; tune pool size for the selected database plan. |
| Connection recovery | Verified | `test:database:recovery` (terminated idle and checked-out backends, connection reset/refusal, pool exhaustion and bounded retry) | Test restart/failover against the production hosting topology. |
| Migrations | Verified | Final `test:integration` (fresh disposable database, concurrent runners, idempotence, checksum tamper detection and privilege audit); local migration ledger includes 0020 | Document deployment migration scheduling and rollback policy. |
| Tenant isolation and row-level security | Verified | Final `test:integration`; `test:database:rls` evaluates 18 policies across 9 actors, 3 project contexts and 7 lifecycle/fence states; RLS-on/off query plans at 0016–0020 | Independent external production security review. |
| Restricted database roles | Verified | Final `test:database:core` and `test:database:migrations`, including private fence table privilege audit | Document runtime credential rotation for the chosen secrets manager. |
| Auth, session lifetime and refresh replay | Verified | `test:api:integration`, `test:database:core` (90-day absolute family expiry; consumed-token replay revokes descendants) | Confirm user-facing session lifetime for the product. |
| SMTP delivery | Verified against isolated Mailpit | Final `test:integration`: 7 cases for authenticated STARTTLS/implicit TLS, bad credentials, anonymous config, certificate rejection, invalid/header-injection recipients, timeout, and credential-safe errors in API logs | Configure the production SMTP provider, DNS, sender identity and delivery monitoring. |
| Distributed auth rate limits | Verified | `test:api:rate-limit` sends failed logins through two live server instances sharing PostgreSQL | Tune thresholds for production traffic and proxy address handling. |
| Project credentials and scopes | Verified | `test:api:integration` | `auth:signup` and `realtime:subscribe` scopes are accepted but not consumed by a route; public keys are limited to schema reads. |
| REST/data API and concurrency | Verified | `test:integration` (parallel writes and uniqueness races); final service-mode load not run | Large offset pagination can be costly; run the post-fix expected-load test before publishing capacity or sizing production. |
| Realtime | Verified for one process | `test:api:integration`, `test:api:hardening`, `test:database:recovery` | No replay for disconnect windows; delivery is not fanned out across server processes; revocation can lag up to the configured reauthorization interval. |
| Storage | Verified on local filesystem | `test:api:integration`, `test:api:hardening`, `test:api:storage-list`, `test:api:entrypoint` | No per-project quotas or S3-compatible adapter. Orphan and deferred-delete sweep is an operator command. |
| Project backup/export and restore | Verified | Final `test:integration`; crafted absolute/traversal/encoded/mixed-separator/symlink-style paths, duplicates, malformed manifests, checksum mismatch, incompatible migrations, failed-import cleanup, replacement fence and interrupted recovery | Keep encryption key separate from archives and practice owner/operator recovery procedures. |
| Full-platform backup and disaster restore | Verified in isolated target | Final `test:integration` used real PostgreSQL 17.12 tools; restored 20 migrations, 19 tables, 1,364 rows and one storage file | Configure off-host backup storage, retention and periodic restore drills. No cloud target has been exercised. |
| Project deletion and purge | Verified | Final `test:integration` covers in-flight writer drain, freeze-before-snapshot, backup-failure compensation, 30-day purge check, retention restore and interrupted-operation recovery | Schedule the explicit purge command if automatic cleanup is required; it is not run automatically. |
| Entrypoint, readiness and restart persistence | Verified | `test:api:entrypoint`, `test:api:shutdown`, release hosting (SIGTERM with open streams, restart persistence) | Graceful shutdown was exercised in the isolated Linux container; Windows process-signal behavior itself remains untested. |
| Audit trail | Partial | Project, membership, key, model, relationship, backup and deletion events are recorded | Logins, data writes and ordinary storage operations are not audited. |
| Admin Studio and metrics | Not started | — | These are outside the verified backend surface. |

## Local verification (2026-12-12)

**Final production-readiness evidence score: 88.9%** (16 of 18 areas fully verified; one area partial and one not
started). **Approved backend technical completion: 97.1%** (16.5 of 17 in-scope areas, counting the partial audit
surface as half complete; Admin Studio/metrics are outside this backend roadmap). These percentages describe the
documented capability matrix, not a production deployment. No production, staging or external email target was used.

| Command | Result |
|---|---|
| `npm run test:integration` (final run) | Pass: 23 real PostgreSQL/HTTP cases and 7 isolated Mailpit SMTP cases; 0 failed, 0 skipped. Includes the RLS equivalence matrix and storage descriptor concurrency test. |
| `npm run test:unit` | Pass: realtime reconnect test, archive traversal/path parser test and FELTUS compatibility-auth check. Compatibility coverage is not counted as native integration evidence. |
| `npm run test:database:rls` | Pass: 18 policy expressions, >10,000 equivalence decisions, 9 actors × 3 project contexts × 7 lifecycle/fence states, and runtime-role enforcement. |
| `npm run test:release:plans` | Pass: five isolated `EXPLAIN (ANALYZE, BUFFERS, VERBOSE)` captures at migration heads 0016–0020, 15 measured runs/case after warm-up; RLS enabled and rolled-back RLS-disabled comparison. |
| `npm run test:release:upgrade` | Pass: 4 cases, including in-place upgrade, role-equivalent behavior and pre-upgrade archive restore. |
| `npm run test:release:restore` | Pass: 7 cases across two isolated environments; encrypted platform and project restore, checksums, cross-tenant denial and restored signed URLs. |
| `npm run test:release:hosting` | Pass: 11 production-mode cases including TLS, auth SMTP, startup/readiness guards, outage recovery, restart, permissions, backup encryption and log redaction. |
| `npm run db:migrate` | Pass: migrations 0016–0020 applied locally; idempotent rerun reported `0 applied`. |
| `npm run verify:extraction -- --source-root "C:\Users\kymfe\OneDrive\Desktop\FELTUS"` | Pass: all four compatibility copies match their source hashes. Source tree was read only. |
| `npm ls --all` | Direct `pg@8.23.1` and its resolved dependency tree are installed; optional `pg-native` is not installed. |
| Local license inspection | All installed `pg` dependency packages report MIT or ISC licenses. |
| `npm audit --omit=dev` | Pass: `found 0 vulnerabilities`. |
| `git diff --check` | Pass; only Git line-ending normalization warnings on edited files. |

### Exact passing cases

The final `npm run test:integration` run passed these 23 PostgreSQL/HTTP cases:

1. A later signup for an unverified address replaces the earlier password and invalidates earlier links.
2. Production entrypoint starts from `.env`, reports readiness, and persists data across restarts.
3. Data API rejects invalid input with client errors and keeps batch writes atomic.
4. Read-only members and outsiders cannot write storage or rows, enforced by routes and RLS.
5. Concurrent writes keep counts exact and unique constraints race-safe.
6. Realtime streams close when membership or the session is revoked.
7. Project deletion is owner-confirmed and queues only after a verified pre-delete backup.
8. Project deletion reopens the project if the required backup cannot start.
9. Operator recovery reopens a deletion interrupted before its backup job started.
10. Authentication rate limits are shared across server instances.
11. Standalone HTTP auth, data API, scopes, realtime, storage and RLS.
12. Shutdown ends open realtime streams so the server can close promptly.
13. Storage listings are tenant and object-owner scoped with bounded keyset pagination.
14. Full-platform backup and isolated disaster restore verify database and storage integrity.
15. Project backups are encrypted, tenant-scoped, verifiable, importable and restorable.
16. PostgreSQL tenant context, RLS, roles, transactions, sessions and project model boundaries.
17. Migrations apply once under concurrency, are idempotent, detect tampering and leave a hardened schema.
18. Pooled transactions survive backend termination, roll back and recover without crashing.
19. Connection establishment retries are bounded and failures map to `DATABASE_UNAVAILABLE`.
20. Pool exhaustion fails fast with `DATABASE_UNAVAILABLE` instead of retrying.
21. Realtime changefeed reconnects after its LISTEN backend is terminated and delivers committed changes.
22. The 0017–0020 statement-level role policies grant exactly what the pre-0017 policies granted.
23. Storage downloads close only their own file descriptor under 4,000 interleaved operations.

The same integration command then passed all 7 isolated Mailpit SMTP cases: authenticated STARTTLS delivery
and verification-message capture; authenticated implicit-TLS delivery and reset-message capture; anonymous
implicit-TLS rejection; malformed-recipient and header-injection rejection before connecting; timeout handling
without credential exposure; untrusted-certificate rejection; and API-log credential/recipient redaction after
authentication failure. `npm run test:unit` also passed its realtime reconnect test, archive-path parser test,
and FELTUS compatibility-auth check. The compatibility check is recorded as such, not as native integration
evidence.

### Headless application-workspace acceptance (2026-12-12)

`node .feltus-runtime/ui-walkthrough.mjs` passed once from a fresh isolated PostgreSQL 17/Mailpit stack using
headless Chromium. The run created and verified a real account through SMTP (both GET and POST verification
paths), loaded and updated the profile, created a project/model/records, received a PostgreSQL `NOTIFY` change
through authenticated SSE, uploaded a private file, matched its PostgreSQL SHA-256 metadata, downloaded it
through a signed URL, and verified the bytes. It also exercised a second tenant, session refresh/rotation,
cross-tenant denial, member invite/removal, API-key create/show-once/revoke, project backup download/import,
project restore, owner deletion recovery, and sign-out. Restored projects contained both database rows and the
original storage checksum.

The responsive acceptance measured all nine widths `320, 390, 768, 1024, 1279, 1280, 1520, 1920, 2560` with
zero horizontal overflow. Mobile dialogs had 16px inputs and all visible controls were at least 44px. The final
run reported `errors: []`, `requests: []`, and successful cleanup of every labeled container, network, volume,
and run directory.

Expected negative requests were registered before execution and filtered only after exact method/URL/status
matches and their explicit security assertions passed:

| Request | Expected result | Assertion |
|---|---:|---|
| `GET /api/projects/00000000-0000-4000-8000-000000000099` | 404 | Unknown-project access denied in the UI |
| `GET /api/projects/<real second-tenant project>` | 404 | Cross-tenant project access denied in the UI |

The browser's 404 console entries for those exact matched requests were classified as expected negative-test
artifacts. No global 404 or console-error suppression is used. This acceptance is recorded as **PASS**; it does
not change the open capacity, off-host recovery, independent security assessment, or production-pilot blockers.

### First-impression UX audit (2026-12-12)

The signed-out entry point was audited from a fresh browser context against the live local server at 390×844 and
1440×900. Before this pass, account creation was only reachable from the sign-in flow, the top-level auth group did
not expose both actions immediately, and the mobile header could retain hidden signed-in controls in the flex layout.

The following changes are now in the application shell:

| Surface | Verified placement and measurement |
|---|---|
| Signed-out top navigation | `Sign In` and `Create Account` are side-by-side in `#topAuthActions`; both are visible before any click and measure 44px high. At 390px: 53×44 and 92×44; at 1440px: 63×44 and 110×44. |
| Signed-out prompt | The auth prompt also renders both CTAs at the top level; it is not the only path to account creation. |
| Auth forms | `Create Account` opens directly on the first click. Both forms expose a prominent switcher; the live audit measured 217×46 and 242×46 at both tested widths. |
| Signed-in header | `#workspacePrimaryActions` contains the project switcher and `＋ New Project`; the `hidden` state is now enforced with an author-level rule so it cannot create mobile overflow. |
| Signed-in view headings | The live application code places `＋ New Data Model`/`＋ Add Record`, `＋ Create Bucket`/`Upload File`, and `＋ Invite Member` directly in the Models, Storage, and Members headings. Empty states retain their primary action cards. |
| Extensionless entry | `GET /` and `GET /app` returned 200 HTML; `GET /app.html` returned 308 with `Location: /app`. |

The focused Chromium run passed at both widths with zero unexpected console errors, zero unexpected failed network
requests, no horizontal overflow, and no form controls below 16px. The mobile audit also confirmed that the top-level
auth buttons and form switchers meet the 44px touch-target requirement. The broader headless workspace acceptance
above remains the evidence for authenticated project, data, storage, member, recovery, and responsive flows.

The final post-change rerun of `node .feltus-runtime/ui-walkthrough.mjs` also passed all 14 phases: signed-out
bootstrap, SMTP signup/verification/login, profile update, project/model/record creation, storage hash and signed
download, authenticated SSE, tenant isolation, session rotation, member invite/removal, API-key lifecycle, project
backup/import, project restore, deletion recovery, and sign-out. It reported `errors: []`, `requests: []`, successful
cleanup, 20 migrations, and zero overflow at all nine responsive widths. The two deliberate 404 responses remained
registered exact negative requests with passing security assertions; their two console entries were recorded as
expected negative-test artifacts only. Earlier reruns stopped on stale harness assumptions (`/app.html`, old action
labels, or global text locators); those were test-harness defects and were corrected without changing API behavior.

### SIR. Network integration validation (2026-12-12)

The native provisioner is available as `npm run provision:sir-network` and is documented in
[SIR. Network provisioning](sir-network-provisioning.md). A disposable real-API check ran it twice against isolated
PostgreSQL 17/Mailpit: the first run created one `SIR. Network` project, 10 models, 16 relationships, 2 buckets, and
one scoped service key; the second run created no duplicates. The check reported `pass: true` and cleaned all labeled
containers, networks, volumes, and run files. Production provisioning still requires an owner-supplied verified
account/session and must be run against the intended local or deployment URL.

**Failed tests:** none (0). **Skipped tests:** none (0). **Environment-blocked completed validations:** none. The
initial sandbox network restriction was overcome with the already authorized access to the isolated local
PostgreSQL service; no source changes were made to work around networking. Node's native TLS exercised SMTP,
while local OpenSSL generated ephemeral test certificates. The post-fix sustained capacity comparison is not a
failed or skipped test: it remains paused pending owner approval after Windows reported a `0x1A` memory-management
bugcheck and reboot during the prior 45-minute run. Docker Desktop was down after reboot and has since recovered.
The bugcheck's cause is undetermined and is not attributed to application code.

Final automated failures/skips: none. Earlier runs had two resolved integration-run issues: one disposable migration
connection ended unexpectedly under the full-suite load (isolated and final reruns passed), and the standalone
HTTP test reused its default shared rate-limit namespace (changed to a test-specific namespace; final rerun passed).
A malformed-recipient SMTP assertion was also corrected to expect the mailer's direct `TypeError`. Initial sandbox
network denial was resolved by using the already approved local-network test execution; Docker Desktop was down
after the Windows bugcheck reboot and has since recovered. The application defects (per-row RLS cost and storage
descriptor double-close) were fixed and covered by PostgreSQL plans and regression tests. No completed validation
remains environment-blocked. The post-fix sustained capacity comparison is paused pending owner approval; live
deployment, production failover and off-host restore drills remain unrun.

## Final release validation checkpoint (2026-12-12)

The application baseline is frozen at commit `843a713e0fadc79afe1946b7e07dae1b5c7e262b` on
`feltus-base-native-core`, release candidate RC-1 / package `0.1.0`, migration head 0020. The verified RLS shape
and passing security behavior remain unchanged. Follow-up edits after this baseline are limited to the release
load harness and validation documentation; they must be committed before staged runs, and every stage must use
the same clean source commit, container image IDs, migration head and pool size.

The release owner reports approximately 99% technical completion and 94% production-readiness evidence for the
current tracker. Those are owner-supplied approximate figures, not a recalculation of the matrix above: its last
explicit scoring method remains 97.1% technical completion and 88.9% evidence readiness. Reconcile the rubric and
recalculate after collecting the remaining release evidence. Commercial launch readiness remains unscored.

| Final validation area | Current state | Remaining evidence / blocker |
|---|---|---|
| Frozen application and RLS | Preserved; no production code or migration changes in this release-preparation follow-up | Record the final test-harness commit separately from the frozen application baseline. |
| Dedicated staged capacity | Not measured. The Stage 1 entry point was invoked on Windows and refused before Docker setup with `CAPACITY_PREFLIGHT_BLOCKED`; result has no environment or scenario data. The gated Linux runner/profile and stop checks are prepared in `tests/release/load-test.mjs`. | Run 5-minute, 15-minute and gradual capacity stages on a dedicated clean Linux host. Record safe range, first degradation, resource saturation and connection recovery. Do not infer from query plans. |
| 45-minute sustained capacity | Not run | Only after clean staged validation and recovery. Prefer a separate suitable host; report as externally blocked if none is available. |
| Off-host recovery | Same-host isolated restoration is verified; true off-host recovery remains unperformed. | Separate physical host or cloud account, verified transfer, database/storage restore, migration, service startup, auth, tenant denial, storage and post-recovery backup. |
| Independent security assessment | Internal review only; no independent provider engaged | External assessor and written scope/report/retest. Internal tests do not satisfy this item. |
| Controlled production pilot | Not deployed | Requires pilot target, credentials and deployment authorization; validate TLS, production PostgreSQL, persistent storage, SMTP, backups, monitoring, restart/recovery, upgrade and rollback. |
| General Availability | Not approved | Capacity, off-host recovery, independent assessment, proxy rate-limit blocker H-1 and pilot acceptance remain open. |

The runner requirements, staged commands, recovery procedure, independent assessment scope and pilot checklist are
in [final validation handoff](release/final-validation-handoff.md). No new service feature or architecture change
is authorized by this preparation.

The integration harness creates unique users, projects, schemas, storage roots and disposable databases. It
removes those test objects; audit rows are intentionally retained. The platform restore test drops only its
unique restore database and test storage root. The SMTP runner binds Mailpit to loopback, has no relay, and
removes its containers, temporary certificates and test credentials.

## Defects reproduced and fixed in this round

| Defect | Fix | Regression evidence |
|---|---|---|
| Refreshing sessions could extend indefinitely; replaying a rotated token left the newest token valid | Migration 0013 adds a 90-day family expiry and revokes descendants when a consumed token is replayed | `test:database:core` |
| Auth rate limits were per process and kept client addresses in an unbounded map | PostgreSQL fixed-window counter shared across instances; application HMACs address/action/namespace; expired rows are pruned in bounded batches | `test:api:rate-limit` |
| SMTP message framing lacked the blank header/body separator | Write the required CRLF blank line before the encoded body | `test:api:smtp` against Mailpit |
| Storage API lacked object listing | Added RLS-scoped prefix listing with a 1–100 item limit and keyset cursor | `test:api:storage-list` |
| Project deletion had no owner HTTP route or safe purge procedure | Owner name confirmation, verified pre-delete archive, 30-day recovery window, exact-name admin purge with archive verification and storage fence | `test:api:project-deletion` |
| Restoring a suspended/invited membership could reactivate it | Migration 0012 restores only source memberships that were active and rechecks enabled verified accounts | `test:backup:project` |
| Platform/project backups and restores were missing | Encrypted archives, checksums, safe restore targets, import/restore conflict policies, pg-tool runner, storage fence and operator CLI | `test:backup:project`, `test:backup:platform` |
| Project deletion or replacement restore could race with concurrent writes or strand an interrupted freeze | 0014 drains active project transactions and fences replacements; 0015 recovers stale deletions without a current verified archive and verifies the queued archive before returning success | `test:api:project-deletion`, `test:backup:project`, final `test:integration` |
| SMTP implicit TLS could be configured without authentication | SMTP authentication is required for both STARTTLS and implicit TLS modes | `test:api:smtp` |

Other previously fixed defects and their regression coverage remain in Git history, especially the RLS, pool
recovery, input validation, realtime revocation and `/health` fixes documented in earlier implementation commits.

## Remaining product defects and external prerequisites

### Product defects and scope gaps

- No Admin Studio, metrics exporter or production deployment has been implemented or exercised.
- Realtime uses process-local SSE subscribers and has no durable replay; multi-instance fan-out needs a hosting decision.
- Data API offset pagination and storage use have no per-project quotas.
- The app still acts as project owner for service-key RLS identity, constrained by key scopes.
- `auth:signup` and `realtime:subscribe` key scopes are accepted but have no consuming route; login, data writes and ordinary storage operations are not in the audit trail.

### External prerequisites and operational work

- Obtain an independent production security review and document runtime credential rotation for the chosen secrets manager.
- Configure production SMTP, sender identity, DNS and delivery monitoring.
- Expected-load testing, production failover drills, off-host backup configuration and scheduled purge operations remain operator work.
- The isolated SMTP test requires a local OpenSSL executable to create ephemeral TLS certificates; Git for Windows OpenSSL was used. It sends only to loopback Mailpit and has no relay.

The FELTUS Supabase containers share the Docker host, but BASE tests connect only to the Compose PostgreSQL
service published on `127.0.0.1:55432` and isolated loopback Mailpit containers.
