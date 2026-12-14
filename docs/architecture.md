# FELTUS BASE architecture

## Product boundary

FELTUS and FELTUS BASE are separate products. FELTUS keeps its current integrated platform, source files, migrations, services, and consumers. FELTUS BASE receives copies of reusable modules and will own its PostgreSQL runtime, projects, users, data APIs, storage, and administration. Neither product calls the other at runtime.

## Source architecture found

- FELTUS is a Node.js ES-module application with a large `src/server.js` HTTP router and focused modules under `src/lib/`.
- FELTUS data-model routes are implemented in `src/lib/feltus-data-model-api.js`; injected callbacks in the server connect them to FELTUS state, SQL RPCs, and Supabase REST requests.
- Generated-app auth and a compatibility SDK are implemented in `src/lib/feltus-generated-app-auth.js`. Auth and database operations currently call Supabase Auth and PostgREST endpoints. Its realtime transport is server-sent events backed by an in-memory hub. Per-user generated-app files are stored under a FELTUS-managed filesystem root.
- FELTUS project links and credential handling are implemented in `src/lib/feltus-supabase-connection.js`. Project secrets are encrypted and not part of the public connection record.
- The source `supabase/` tree has 44 historical migrations. They include FELTUS platform, app-builder, commercial, chat, and hosting schemas and are not a standalone baseline.
- Local development uses `supabase start`; production migration and backup scripts use PostgreSQL command-line utilities. Neither is a general-purpose standalone runtime API or connection pool.
- FELTUS has database and model-management flows in its product UI, but no separate FELTUS BASE Studio was found.

## Target standalone shape

```text
External app / FELTUS application
        │
        ├── Auth and project credentials
        ├── Generated REST/data API ── authorization / RLS context
        ├── Realtime subscriptions
        └── Storage API ── persistent project-scoped files
                        │
                FELTUS BASE service
                        │
             PostgreSQL + local storage
```

The standalone service will use project-scoped credentials and ownership checks at every API boundary. PostgreSQL RLS remains an independent enforcement layer. Supabase-derived compatibility endpoints are retained until native replacements pass parity; they are not evidence of a native replacement.

## Dependency decisions

PostgreSQL and Docker are approved foundations. FELTUS itself has no PostgreSQL client (it reaches data services through HTTP and uses `psql` for maintenance), so FELTUS BASE adopted `pg` (node-postgres) with owner approval, pinned to 8.23.1 with a committed lockfile ([npm package](https://www.npmjs.com/package/pg), [upstream repository](https://github.com/brianc/node-postgres)). Its resolved tree (`pg-pool`, `pg-protocol`, `pg-types`, `pg-connection-string`, `pgpass`, `pg-cloudflare`, `pg-int8`, `postgres-*`, `split2`, `xtend`) is MIT or ISC licensed. It is the only runtime dependency; everything else uses Node built-ins.

## Implemented service layout

| Path | Responsibility |
|---|---|
| `src/server.js` | HTTP composition root, security headers, CORS, error mapping, health endpoints |
| `src/database/pool.js` | The only connection factory: pool, recovery, tenant-scoped transactions |
| `src/auth/` | Password hashing, auth service, SMTP delivery |
| `src/api/` | Auth and project/model/data routes, HTTP helpers |
| `src/security/project-credentials.js` | Project API key issuance and verification |
| `src/realtime/` | PostgreSQL changefeed and SSE route |
| `src/storage/` | Bucket/object routes and the local filesystem store |
| `migrations/` | Forward-only schema, roles, functions and RLS policies |

## Isolation strategy

The FELTUS model uses app IDs, owner IDs, membership checks, generated physical table names, and database RLS. FELTUS BASE will define its project ownership and RLS contract in its own migrations. It will not copy FELTUS platform tables wholesale or reuse FELTUS's app IDs as standalone project identifiers.
