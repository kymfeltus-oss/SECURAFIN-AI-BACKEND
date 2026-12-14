# SIR. Network provisioning

`scripts/provision-sir-network.mjs` provisions the SIR. Network application through the native FELTUS BASE HTTP
APIs. It does not use direct SQL, compatibility endpoints, or destructive operations.

From the FELTUS-BASE directory, with a verified owner account and the local service running:

```powershell
$env:SECURAFIN_ADMIN_EMAIL = "owner@example.com"
$env:SECURAFIN_ADMIN_PASSWORD = "<verified-owner-password>"
npm run provision:sir-network
```

The script is idempotent. It finds or creates the exact `SIR. Network` project, validates or creates the ten models,
sixteen model relationships, and the `sir-public-media` / `sir-private-drops` buckets. It refuses to silently alter an
existing model with incompatible columns or a bucket with the wrong visibility. It creates one active service key
named `SIR. Network Service` with the enforced native scopes (`data:read`, `data:write`, `schema:read`, `schema:write`,
`storage:read`, `storage:write`, and `project:admin`).

The first run prints:

```text
SECURAFIN_PROJECT_ID=<uuid>
SECURAFIN_API_KEY=fb_srv_<one-time-secret>
```

Paste those values into `SIR_Network_Application/.env`. The secret is never retrievable after the first creation. On
subsequent runs, set `SECURAFIN_API_KEY` if you want the existing key validated; the script will not create a duplicate.

The Connect App control in the workspace shows the active Base URL, Project ID, and server-side `.env`, curl, and
Node.js usage snippets. Keep service keys on the SIR. Network server only; do not expose them in browser code.
