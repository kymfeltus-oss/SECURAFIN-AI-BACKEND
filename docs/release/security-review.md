# Internal security review — RC-1

**This is an internal engineering review, not an independent penetration test or third-party audit.** It was
performed on 2026-12-12 against branch `feltus-base-native-core` by reading the code and migrations, and by
running the automated suites and release validations named below against real PostgreSQL 17, real HTTP and
isolated containers. No production system was tested. An independent assessment remains a General Availability
requirement.

## Scope and method

Each area lists what was rechecked, the evidence, and the result. "Verified" means exercised by an automated test
against the real service or database in this release cycle, not only read.

| Area | What was rechecked | Evidence | Result |
|---|---|---|---|
| Authentication | Password hashing (scrypt N=32768, constant-time compare, dummy hash for unknown accounts); signup/verify/login/reset flows; enumeration via responses and timing | `test:api:integration`, `test:api:account-security`, code read of `src/auth/` | Verified. Two defects found and fixed (R-1, R-2). |
| Session rotation | Refresh rotates the token and revokes the previous one; 90-day family expiry | `test:database:core`, load-test refresh race | Verified. Under 8 concurrent refreshes of one token at most one wins. |
| Replay protection | Replaying a consumed refresh token revokes the whole family; verification/reset tokens single-use and superseded on reissue | `test:database:core`, load-test refresh race (descendants still valid after replay: 0) | Verified. |
| RLS | Every project-scoped policy; forced RLS; security-definer `search_path`; function ACLs; final 0017/0018 policy shape after the 0019 trial and 0020 revert | `test:database:migrations`, `test:database:rls` (row-level equivalence of every rewritten policy with the pre-0017 policy across 9 actors × 3 project contexts × 7 project states, plus enforcement as the runtime role); mutation check: removing one owner condition is detected; `test:release:plans` at heads 0016–0020 | Verified. Performance defect fixed (R-3) without changing any decision; 0019 was rejected for no material gain. |
| Tenant isolation | Cross-project reads and writes through data, storage, realtime, backups | `test:api:integration`, `test:api:hardening`, `test:api:storage-list`, `test:database:rls`, restore drill (cross-tenant denial after restore) | Verified. |
| Storage file handling | Descriptor ownership in the read path; concurrency of downloads with other file and socket I/O | Pre-fix capacity runs exposed R-6; post-fix `test:storage:descriptors` (real filesystem, 4,000 interleaved operations) passes. The post-fix sustained capacity run remains pending. | Critical defect found and fixed (R-6). |
| Storage authorization | Bucket/object policies by role and owner; MIME/size limits; key validation | `test:api:integration`, `test:api:hardening`, `test:api:storage-list`, upgrade test (viewer/editor/outsider file access unchanged across upgrade) | Verified. |
| Signed URLs | HMAC-SHA256 over the canonical payload, constant-time comparison of the canonical base64url text, expiry, binding to project/bucket/object/user; download re-checks RLS as the signing user | Code read of `src/storage/routes.js`; `test:api:integration`; restore drill (signed URL after restore) | Verified. Revoking a member also invalidates their outstanding signed links (RLS re-check). |
| Backup/restore | Encryption and authentication, key-mismatch detection, restore-target refusal (live database/storage), staged restore with checksum and count verification | `test:backup:platform`, `test:backup:project`, hosting validation (FBENC1 container, no plaintext markers, wrong key → `BACKUP_KEY_MISMATCH`), restore drill | Verified. Operational findings O-3, O-4. |
| Archive handling | Absolute, traversal, encoded, mixed-separator and symlink-style entry paths; duplicates; malformed manifests; size limits; schema/allowlist validation on import; policy-generation compatibility | `test:backup:project`, `test:unit` (archive path parser), upgrade test | Verified. The pre-0017 policy allowance accepts only the exact earlier generation (R-3). |
| Project operation fencing | Deletion drain/freeze, pre-delete backup requirement, replacement-restore fence, stale-operation recovery | `test:api:project-deletion`, `test:backup:project`, `test:database:rls` (fence states) | Verified; fence semantics unchanged by 0017/0020. |
| API authorization | Session vs. service-key paths, scopes, owner/admin/editor/viewer route checks, project-not-found vs. forbidden behavior | `test:api:integration`, upgrade test role matrix | Verified. Note I-2. |
| SMTP | TLS required (STARTTLS or implicit), authentication required, certificate verification, header-injection rejection, credential-safe errors | `test:api:smtp` (7 cases), hosting validation (STARTTLS delivery; bad password does not leak) | Verified. Finding L-3. |
| Secrets | Service never holds administrator credentials; secret length checks; secrets passed by environment only; `PG*` stripped for client tools | Hosting validation (container environment inspection), code read | Verified. Finding L-4. |
| Logs | No tokens, passwords, keys or connection strings in service or operator logs | Hosting validation scan for all 11 configured secret values: 0 occurrences | Verified. Finding L-2. |
| Rate limiting | Auth limits shared across instances; key derivation; behavior behind a proxy; general API limits | `test:api:rate-limit`, load-test rate-limit scenario (exactly 10 of 30 concurrent failed logins evaluated), code read | Mechanism verified; **open GA blocker H-1**. |

## Defects found and fixed in this release

| Id | Severity | Finding | Fix | Regression evidence |
|---|---|---|---|---|
| R-6 | **Critical** | **Storage downloads closed a file descriptor twice.** `objectReadStream` passed the FileHandle's descriptor number to a read stream that closed it, then closed the FileHandle as well. When the kernel had already reused the number, the second close destroyed another request's file or socket. Observed under load: `EBADF` failures in unrelated downloads and a process abort inside libuv (`Assertion failed: errno == EEXIST … uv__io_poll`, exit 139) at 100–200 requests/s. Reproduced outside the service: in 4,000 interleaved operations, 685 (Linux, Node 22) and 904 (Windows, Node 24) failed, and some reads **returned bytes from a different file**, so a download could have served another stored object, including one of another tenant. Present since the first storage implementation (c273b71). | The stream now owns the FileHandle (`handle.createReadStream()`), so the descriptor is closed exactly once. | `test:storage:descriptors` fails on the earlier code (685 and 904 failed operations) and passes after the fix (Windows once, Linux Node 22 twice). A capacity load run after the fix has not been completed yet (see the load report). |
| R-1 | High | **Account pre-hijacking.** Anyone could sign up with another person's address; the stored password was the registrant's, so when the real owner later verified the address (after signing up with their own password, which was ignored), the registrant could sign in. Present since migration 0001. | Migration 0016 `replace_unverified_password()`; a repeated signup for an unverified address replaces the password. | `test:api:account-security` fails before the fix and passes after it. |
| R-2 | Medium | Signup timing revealed verified accounts (hashing was skipped for them). | Always hash before the transaction. | Code review; `test:api:account-security`. |
| R-3 | High (availability) | **Per-row RLS role checks.** `has_project_role()` ran once or twice per row; the filtered 1,000-row model listing measured 159.091 ms with RLS and 0.358 ms with RLS disabled, while the query scanned the same rows. | Migrations 0017/0018 resolve the role through statement-level scalar subqueries and cache the membership query plan. The filtered list falls to 0.548 ms, 1,000 recorded role-check calls to 2, and 6,032 shared-buffer hits to 34. The 0019 one-call candidate did not materially improve execution delta and 0020 restores the 0018 policy shape. Decisions are proven identical. | Fresh `EXPLAIN (ANALYZE, BUFFERS, VERBOSE)` captures at 0016–0020; `test:database:rls`; 4 upgrade cases. No post-descriptor-fix service capacity result is claimed. |
| R-4 | Medium (availability) | `SIGTERM` waited for open realtime streams until the 10 s timeout and exited 1. | Streams are ended with `event: shutdown`; idle keep-alive connections are closed during shutdown. | `test:api:shutdown`; hosting validation. |
| R-5 | Low | Startup configuration errors printed an uncaught stack trace. | One-line `CODE: FELTUS BASE could not start. …` and exit 1. | Hosting validation (7 guard cases, no stack frames). |

## Open findings

| Id | Severity | Finding | Recommendation |
|---|---|---|---|
| H-1 | **High — GA blocker** | Authentication rate limits key on the TCP peer address. Behind a reverse proxy all clients share one bucket: one attacker can exhaust the global login budget (10 attempts per 10 minutes, successful logins included) and block every user's sign-in; conversely, per-client limiting is lost. | Add trusted-proxy configuration (explicit proxy address list; derive the client from `X-Forwarded-For` only from those peers). Needs an owner decision on header and topology. |
| M-1 | Medium | No per-account lockout or anomaly detection: distributed credential stuffing is limited only per address. | Per-account attempt counters with backoff; alerting. |
| M-2 | Medium | No general API rate limit or per-tenant quota in the service; costly queries (offsets up to 1,000,000, `LIKE`/`ILIKE` filters on unindexed columns) are bounded only by statement design. | Proxy rate limits now; per-tenant quotas and keyset pagination later. |
| L-1 | Low | `/health` is unauthenticated and reports pool and realtime counts. | Restrict to internal networks at the proxy. |
| L-2 | Low | Failure log lines include request paths (project ids, object keys). | Treat logs as internal data; optionally hash keys. |
| L-3 | Low | **Resolved:** SMTP delivery failures return `503 EMAIL_DELIVERY_FAILED` so clients can retry. | Fixed in the API error classification. |
| L-4 | Low | `BASE_SESSION_SECRET` is in `.env.example` but unused, which suggests a control that does not exist. | Remove from the template or document as unused (documented). |
| L-5 | Low | Realtime access changes take effect within the 15 s reauthorization interval; reauthorization errors close streams (fail closed). | Acceptable; document. |
| L-6 | Low | Readiness does not check that every migration is applied. | Compare the migration ledger with the release at startup. |
| O-1 | Operational | `BASE_SERVICE_KEY_PEPPER` keys both API keys and rate-limit HMACs (different inputs, so no cross-use). | Acceptable; rotate with awareness of both effects. |
| O-2 | Operational | scrypt runs on the libuv thread pool shared with file I/O; login bursts delay storage requests. | `UV_THREADPOOL_SIZE` 8–16. |
| O-3 | Operational | A platform restore brings back sessions that were valid at backup time. | Revoke sessions after restores that follow an incident (runbook). |
| O-4 | Operational | Platform archives do not contain project archives (`BASE_BACKUP_ROOT/projects/`). | Copy that directory off-host with each platform archive (runbook). |
| I-1 | Info | Admins can read and delete other members' rows but cannot update them (update `WITH CHECK` requires the row's owner to be the caller); editors and viewers see only their own rows. | Product decision; unchanged by this release. |
| I-2 | Info | Non-members receive `404` for project routes, members without the required role `403`. | Intended (no project enumeration). |

## Not covered

Independent penetration testing; dependency supply-chain review beyond `npm audit` (0 vulnerabilities) and license
inspection; denial-of-service testing beyond the measured load profile; hosting-provider controls (network
policies, WAF, secret manager, database provider); client applications.
