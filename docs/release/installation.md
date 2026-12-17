# Installation guide

Release candidate RC-1 (branch `feltus-base-native-core`). This installs FELTUS BASE for a production-like
environment. For a local development setup see the [developer quickstart](developer-quickstart.md). Settings are
explained in the [production configuration guide](production-configuration.md) and the
[environment-variable reference](environment-variables.md).

## Requirements

| Component | Version / note |
|---|---|
| Node.js | 20.6 or newer; validated on 22.23.4 (service) and 24.18.0 (tests). |
| PostgreSQL | 17 (validated on 17.12), TLS enabled. |
| PostgreSQL client tools | `pg_dump`, `pg_restore`, `psql` of major version 17 or newer on the operator host. |
| npm dependency | `pg` 8.23.1 only (`npm ci --omit=dev`; `package-lock.json` pins the tree; `npm audit --omit=dev`: 0 vulnerabilities at release). |
| Reverse proxy | Any HTTPS proxy/load balancer that supports server-sent events. |
| SMTP | A provider supporting STARTTLS (587) or implicit TLS (465) with authentication. |

## 1. Install the application

```sh
git clone <repository> feltus-base && cd feltus-base && git checkout <release tag or commit>
npm ci --omit=dev
```

The runtime needs `src/`, `scripts/`, `migrations/`, `node_modules/`, `package.json` and `package-lock.json`.
Install it read-only (owned by root, mode 755/644), with the service running as a separate unprivileged account.
The hosting validation ran exactly this layout in a `node:22-alpine` container.

## 2. Prepare PostgreSQL

1. Create the database and an administrator role that owns it (used only by the operator).
2. Create the runtime login with the SQL in `docker/init-runtime-role.sh` (run it as the administrator with
   `BASE_RUNTIME_DB_USER` and `BASE_RUNTIME_DB_PASSWORD` set): it creates the `feltus_base_runtime` group role if it
   does not exist (`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`) and a login with the same
   restrictions that is a member of it. The migrations grant privileges to the group role only.
3. Enable TLS (`ssl=on`, minimum TLS 1.2) and use a `pg_hba.conf` that only accepts `hostssl … scram-sha-256` for
   both logins.

## 3. Configure the operator and apply migrations

Create the operator environment (administrator credentials plus the settings in the reference), then:

```sh
node --env-file=operator.env scripts/migrate.mjs     # Migrations complete: 18 applied.
node --env-file=operator.env scripts/migrate.mjs     # Migrations complete: 0 applied.
```

## 4. Configure and start the service

Create the service environment (no administrator credentials), with at least: `NODE_ENV=production`,
`BASE_HOST`, `BASE_PORT`, `BASE_PUBLIC_URL=https://…`, `BASE_ALLOWED_ORIGINS`, `BASE_POSTGRES_HOST`,
`BASE_POSTGRES_PORT`, `BASE_POSTGRES_DB`, `BASE_RUNTIME_DB_USER`, `BASE_RUNTIME_DB_PASSWORD`,
`BASE_DATABASE_SSL=true`, `NODE_EXTRA_CA_CERTS`, `BASE_SERVICE_KEY_PEPPER`, `BASE_STORAGE_SIGNING_SECRET`,
`BASE_AGENT_KEY_PEPPER` when governance agents are enabled,
`BASE_BACKUP_ENCRYPTION_KEY`, `BASE_STORAGE_ROOT`, `BASE_BACKUP_ROOT`, the four `BASE_SMTP_*` values and
`UV_THREADPOOL_SIZE`.

```sh
node src/server.js        # with the variables provided by the process manager or secret store
```

A configuration error stops the process with exit code 1 and one line such as
`CONFIG_INVALID: FELTUS BASE could not start. …`; no stack trace or secret is printed. On success the service
logs `FELTUS BASE listening on <host>:<port>.` and `/health` returns `200`.

Run it under a supervisor (systemd, a container orchestrator) that restarts it on exit, sends `SIGTERM` to stop
it, and allows at least 15 s before killing it.

## 5. Verify

Follow the "Deployment" section of the [deployment checklist](deployment-checklist.md).
