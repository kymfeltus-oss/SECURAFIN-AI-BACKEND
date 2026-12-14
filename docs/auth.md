# Authentication and authorization

## Source findings

The FELTUS server has its own owner login/session behavior. Generated applications use `src/lib/feltus-generated-app-auth.js`: it provisions and validates users through Supabase Auth endpoints, stores refreshable app sessions, and checks app membership through FELTUS REST/RPC data. The source test `scripts/generated-app-auth-tests.mjs` covers mock-backed registration, login, session, access, and client SDK flows.

FELTUS workspace authorization in `src/lib/feltus-authorization.js` is based on organizations, workspace roles, app ownership and resource capabilities. It cannot be reused directly as standalone project authorization.

## FELTUS BASE implementation

| Flow | Behavior |
|---|---|
| Signup `POST /api/auth/signup` | Disabled when `BASE_PUBLIC_SIGNUP=false`. Always answers 202 so account existence is not revealed. Sends a 24-hour verification link. |
| Verify `GET\|POST /api/auth/verify` | Single-use token; replay returns 400. |
| Login `POST /api/auth/login` | Verified, enabled accounts only. Unknown accounts still run a dummy scrypt hash. Returns a bearer token and sets an HttpOnly, SameSite=Strict cookie (Secure in production). |
| Session `GET /api/auth/session`, refresh `POST /api/auth/refresh` | Refresh rotates the token; each family expires after at most 90 days. Reuse of a consumed refresh token revokes the whole family. |
| Logout `POST /api/auth/logout` | Revokes the session. |
| Recovery `POST /api/auth/recover`, reset `POST /api/auth/password` | 20-minute single-use token; reset revokes every session of the account. |
| Profile `GET\|PATCH /api/auth/profile` | Display name and HTTPS avatar URL; RLS limits access to the owner. |

**Storage of secrets.** Passwords: scrypt (N=32768, r=8, p=1, 16-byte salt). Session, verification and reset
tokens: 32 random bytes, stored only as SHA-256. Project API keys: `fb_pub_`/`fb_srv_` + 24 random bytes, stored
only as HMAC-SHA256 with `BASE_SERVICE_KEY_PEPPER`; shown once at creation.

**Project roles.** owner, admin, editor, viewer. Admins manage members and keys; editors write rows, models and
storage; viewers read. Row and file reads are limited to the member's own records unless they are owner/admin.

**API keys.** Service keys act as the project owner within the granted scopes (`data:read`, `data:write`,
`schema:read`, `schema:write`, `storage:read`, `storage:write`, `project:admin`, or `*`). Public keys are
honored only for `schema:read`. Keys are bound to one project and can expire or be revoked.

**Rate limits.** Login 10 per 10 minutes, signup and recovery 5 per hour, per client address. PostgreSQL stores shared fixed-window counters keyed by an HMAC of the address, action and deployment namespace; raw addresses are not persisted. Expired buckets are pruned in bounded batches.

**SMTP verification.** `npm run test:api:smtp` starts isolated Mailpit containers bound to loopback, requires
SMTP authentication over both STARTTLS and implicit TLS, trusts a temporary OpenSSL certificate, verifies
captured verification/reset messages, checks wrong-password rejection, and removes the containers and temporary
keys. The Mailpit instances have no relay configuration. The test uses the locally cached pinned image
`public.ecr.aws/supabase/mailpit:v1.30.2`.

**Known gaps.** The `auth:signup` and `realtime:subscribe` key scopes are accepted but no route uses them.
