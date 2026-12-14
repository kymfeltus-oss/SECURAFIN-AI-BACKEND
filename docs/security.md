# Security

Source protections found include Supabase key validation and redaction, encrypted project secrets, service-role isolation from browser preview, SQL statement constraints for generated-app SQL, app membership checks, database RLS policies, storage path traversal/symlink checks, and request limits in the FELTUS server. Their enforcement depends on FELTUS wiring and Supabase roles/services.

## FELTUS BASE controls

| Control | Implementation | Evidence |
|---|---|---|
| Least-privilege database access | NOINHERIT login with no privileges; runtime role without BYPASSRLS; no direct access to users, sessions, tokens, keys or migration history | `test:database:core`, `test:database:migrations` |
| Tenant isolation | Transaction-local identity; forced RLS on every control-plane and model table; per-project schemas | `test:database:core`, `test:api:hardening` |
| SECURITY DEFINER hygiene | Every definer function pins `search_path`; PUBLIC has no EXECUTE on any function | `test:database:migrations` |
| SQL injection | All values are bound parameters; identifiers come from validated metadata and are allowlisted | `test:api:integration` |
| Credential storage | scrypt passwords; SHA-256 session/token hashes; HMAC-peppered API keys shown once | `test:api:integration` |
| Session revocation | Logout, password reset and refresh-token replay revoke sessions; refresh families have a 90-day absolute cap; open realtime streams are re-authorized | `test:database:core`, `test:api:integration`, `test:api:hardening` |
| Error hygiene | Database messages and SQLSTATEs are never returned to clients; logs record codes only | `test:api:hardening` |
| Storage safety | Server-generated file paths, no symlink following, size/MIME limits, sandboxed attachment downloads, canonical HMAC signed links | `test:api:integration` |
| Transport | Production refuses non-HTTPS public URLs and CORS origins and requires verified TLS to PostgreSQL | Configuration checks in `src/server.js`, `src/database/pool.js` (not covered by a test) |
| Abuse limits | PostgreSQL-shared per-address login/signup/recovery windows keyed by HMAC; body size limits; realtime subscription limits | `test:api:rate-limit`, `test:api:hardening` |
| SMTP transport | Authenticated STARTTLS or implicit TLS with certificate validation; isolated Mailpit test server requires encryption | `test:api:smtp` |
| Project deletion and replacement restore | Project transaction fences drain writes before deletion; failed pre-delete backup reopens the project; restore fences protect the pre-restore point; exact-name admin purge retains recovery archives and audit rows | Final `test:integration` |
| Audit | Project, membership, API key, model and relationship changes | Rows written during tests |

**Known gaps.** Logins, data writes and storage operations are not audited. Service keys act as the project
owner. Realtime revocation can lag by one re-authorization interval (15s). No external security audit has been
performed.

Never put secrets in source control; `.env` is ignored and created by `scripts/init-local-env.mjs`.
