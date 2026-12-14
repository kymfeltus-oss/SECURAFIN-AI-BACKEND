# Security architecture summary

Release candidate RC-1. This summarizes how FELTUS BASE protects tenants and data; details are in
[security](../security.md), [auth](../auth.md), [storage](../storage.md) and
[backup/recovery](../backup-recovery.md). The [internal security review](security-review.md) lists what was
rechecked for this release and the open findings. No independent penetration test has been performed.

## Trust boundaries

| Boundary | Control |
|---|---|
| Client ↔ proxy | TLS and HSTS at the proxy (the service is HTTP-only). CORS allows only exact configured origins; production requires `https://`. |
| Proxy ↔ service | Private network. The service trusts no forwarding headers (client address = TCP peer). |
| Service ↔ PostgreSQL | TLS with certificate verification; the service uses a restricted runtime login (no superuser, no `BYPASSRLS`). The administrator login is used only by operator commands. |
| Service ↔ SMTP | STARTTLS required or implicit TLS; authentication always required; certificate verified. |
| Service ↔ storage | Files under a directory private to the service account (`700`/`600`); object keys are validated and never used as filesystem paths directly. |
| Operator ↔ archives | Archives are encrypted and authenticated with `BASE_BACKUP_ENCRYPTION_KEY`; archive entry paths are strictly validated before extraction. |

## Identity and sessions

- Passwords: scrypt (N=32768, r=8, p=1, 32 MiB), constant-time comparison, a dummy hash for unknown accounts so
  timing does not reveal which addresses exist. Signup always hashes, including for existing verified addresses.
- Email verification and password reset use single-use, hashed, expiring tokens; issuing a new token consumes the
  previous one; a reset revokes the account's sessions.
- An unverified account's password is replaced by a repeated signup (migration 0016), so registering someone
  else's address in advance does not let the registrant sign in after the owner verifies it.
- Sessions: opaque random tokens stored as SHA-256; bearer header or `HttpOnly; SameSite=Strict; Secure` cookie.
  Refresh rotates the token; replaying a consumed token revokes the whole token family; families expire after
  90 days regardless of refresh.
- Project API keys: random secrets stored as an HMAC with `BASE_SERVICE_KEY_PEPPER`; scoped; public keys are
  limited to schema reads.
- Authentication rate limits (signup, login, recovery) are fixed windows in PostgreSQL keyed by an HMAC of the
  client address, shared by all instances (see known limitations for the proxy-address caveat).

## Tenant isolation

- Every project has its own PostgreSQL schema; model tables are created only by `create_model` with forced RLS.
- Each request runs in a transaction that sets `feltus_base.user_id` and `feltus_base.project_id` with
  `set_config(..., true)`; only the service sets them, from the authenticated identity and the requested project.
- RLS policies (forced, also for table owners) admit a row only if it belongs to the current project **and** the
  caller holds an active membership with a sufficient role in a project that is active (or, for the owner only,
  in a pre-deletion backup) and is not fenced by a replacement restore. Viewers read only rows and files they own;
  owners and admins read all; editors write their own rows; updates keep `owner_user_id` equal to the caller.
- `current_project_role()` (0017/0018) resolves access at statement level instead of per row. Policies with row
  ownership branches may reference it twice in the same statement; 0019 tested reducing that to one call but had
  no material query-time gain, so 0020 restores the 0018 expressions. The decision matches the earlier per-row
  `has_project_role()` check, proven by `tests/database/rls-equivalence.integration.test.mjs` across roles,
  membership statuses, tenant contexts and project lifecycle/fence states.
- Security-definer functions pin `search_path`; execute rights are revoked from `PUBLIC` and granted only to the
  runtime role (audited by `test:database:migrations`).

## Project operations

- Deletion: owner-only with exact name confirmation; in-flight project transactions are drained (advisory lock),
  the project is frozen, and a verified encrypted pre-delete archive is required before the deletion is accepted;
  purge is an explicit operator action after the retention period with archive re-verification.
- Replacement restore: a write fence blocks tenant access to the target until the verified restore commits or
  recovery marks it failed; a verified `pre_restore` archive is created first.
- Interrupted operations are recovered by `project recover --confirm`.

## Storage

- Buckets and objects are rows under the same RLS model; uploads check bucket MIME types and size limits.
- Signed URLs are HMAC-signed with `BASE_STORAGE_SIGNING_SECRET`, bound to project, bucket, object and user, and
  expire after 30 s – 24 h.

## Backups

- Archives: authenticated encryption (versioned container), SHA-256 per record, verified after writing; platform
  archives include a `pg_dump` and every stored file checked against its recorded checksum.
- Project archives exclude passwords, sessions, tokens, API-key secrets and hashes, peppers and keys.
- Restores never overwrite the live database or storage; imports are validated against allowlists and the
  current schema.

## Logging

Failed requests are logged with request id, method, path, error code, status and SQLSTATE; secrets, tokens,
passwords and connection strings are never logged (validated by scanning service and operator logs for every
configured secret). Paths can contain project ids and object keys.
