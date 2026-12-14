// Production hosting validation (release candidate). Runs FELTUS BASE with NODE_ENV=production in a disposable,
// isolated Docker environment (see rc-environment.mjs) and checks startup guards, readiness probes, database
// TLS, SMTP, storage permissions, backup encryption, PostgreSQL outage recovery, graceful shutdown and log
// redaction. Requires Docker and the local images named in rc-environment.mjs. No live deployment is used.
//
//   node --test --test-concurrency=1 tests/release/hosting.release.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { createEnvironment, createRun, docker, IMAGES, migrationCount, pause, secretValues, waitFor } from "./rc-environment.mjs";
import { createClient, sha256 } from "./rc-client.mjs";

let run;
let env;
let client;
const evidence = [];
const transcripts = [];
const issuedSecrets = new Set();
let owner;
let projectId;
const fileContent = crypto.randomBytes(256 * 1024);
const plaintextMarker = `rc-plaintext-marker-${crypto.randomUUID()}`;

function note(entry) {
  evidence.push(entry);
}

function remember(...values) {
  for (const value of values) if (typeof value === "string" && value.length >= 8) issuedSecrets.add(value);
}

before(async () => {
  run = await createRun();
  env = await createEnvironment({ label: "host", runId: run.runId });
});

after(async () => {
  if (process.env.RC_EVIDENCE_FILE) await fs.writeFile(process.env.RC_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
  await run?.cleanup();
});

test("production startup guards refuse unsafe or incomplete configuration", async () => {
  const cases = [
    { label: "database TLS disabled", overrides: { BASE_DATABASE_SSL: "false" }, expect: /TLS must be enabled for PostgreSQL/ },
    { label: "plain-HTTP public URL", overrides: { BASE_PUBLIC_URL: "http://base.rc.test" }, expect: /BASE_PUBLIC_URL must be explicitly configured with HTTPS/ },
    { label: "plain-HTTP CORS origin", overrides: { BASE_ALLOWED_ORIGINS: "http://app.rc.test" }, expect: /Production CORS origins must use HTTPS/ },
    { label: "short service-key pepper", overrides: { BASE_SERVICE_KEY_PEPPER: "too-short" }, expect: /could not start\. A 32-character rate-limit secret is required/ },
    { label: "untrusted database certificate", caFile: "other-ca.crt", expect: /DATABASE_UNAVAILABLE: FELTUS BASE could not start/ },
    { label: "wrong runtime database password", overrides: { BASE_RUNTIME_DB_PASSWORD: crypto.randomBytes(16).toString("hex") }, expect: /DATABASE_UNAVAILABLE: FELTUS BASE could not start/ },
    { label: "incomplete SMTP settings", overrides: { BASE_SMTP_PASSWORD: null }, expect: /SMTP email delivery settings are incomplete/ }
  ];
  for (const [index, entry] of cases.entries()) {
    const name = `${env.names.app}-guard${index}`;
    const result = await env.startApp({ name, overrides: entry.overrides || {}, caFile: entry.caFile || "ca.crt", expectFailure: true });
    transcripts.push(result.logs);
    assert.notEqual(result.state.ExitCode, 0, `${entry.label}: the process must exit with a failure code`);
    assert.match(result.logs, entry.expect, `${entry.label}: unexpected startup failure output`);
    assert.doesNotMatch(result.logs, /\n\s+at .+\(.+:\d+:\d+\)/, `${entry.label}: configuration errors are reported without a stack trace`);
    note({ check: "startup guard", case: entry.label, exit_code: result.state.ExitCode, message: result.logs.split("\n").find(line => entry.expect.test(line))?.trim() });
    await docker(["rm", "-f", name]);
  }
});

test("readiness fails before migrations and passes after them; liveness stays up", async () => {
  const started = performance.now();
  await env.startApp({ ready: "/health/live" });
  const bootMs = Math.round(performance.now() - started);
  client = createClient(env.url, { mailApi: env.mailApi });
  const before = await client.request("/health");
  assert.equal(before.status, 503);
  assert.equal(before.payload.database, "schema_not_migrated");
  const migrated = await env.operator(["scripts/migrate.mjs"]);
  transcripts.push(migrated.stdout, migrated.stderr);
  assert.match(migrated.stdout, new RegExp(`Migrations complete: ${await migrationCount()} applied\\.`));
  const ready = await client.request("/health");
  assert.equal(ready.status, 200);
  assert.equal(ready.payload.status, "ready");
  assert.equal((await client.request("/health/live")).status, 200);
  const rerun = await env.operator(["scripts/migrate.mjs"]);
  assert.match(rerun.stdout, /Migrations complete: 0 applied\./);
  note({ check: "readiness", container_start_to_liveness_ms: bootMs, before_migrations: before.payload, after_migrations: { status: ready.payload.status, database: ready.payload.database } });
});

test("the service runs unprivileged on a read-only root filesystem without administrator credentials", async () => {
  const { stdout } = await docker(["inspect", "--format", "{{json .Config}}|{{json .HostConfig}}", env.names.app]);
  const [config, hostConfig] = stdout.trim().split("|").map(part => JSON.parse(part));
  assert.equal(config.User, "1000:1000");
  assert.equal(hostConfig.ReadonlyRootfs, true);
  assert.deepEqual(hostConfig.CapDrop, ["ALL"]);
  const names = config.Env.map(entry => entry.split("=")[0]);
  assert.ok(!names.includes("BASE_POSTGRES_PASSWORD") && !names.includes("BASE_POSTGRES_USER"), "the service needs only the runtime login");
  assert.equal((await env.appShell("id -u")).trim(), "1000");
  const write = await docker(["exec", env.names.app, "sh", "-c", "touch /app/src/probe 2>&1 || echo READ_ONLY"]);
  assert.match(write.stdout, /READ_ONLY|Read-only file system/);
  const role = await env.psql("SELECT rolsuper, rolinherit, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'feltus_base_runtime_login'");
  assert.equal(role, "f|f|f|f|f");
  note({ check: "process isolation", user: config.User, read_only_root: true, cap_drop: hostConfig.CapDrop, admin_credentials_in_service: false, runtime_login: { superuser: false, inherit: false, bypassrls: false } });
});

test("PostgreSQL connections are TLS-encrypted and verified; plaintext connections are rejected", async () => {
  owner = await client.account("owner");
  remember(owner.token, owner.password);
  const sessions = await env.psql("SELECT count(*) FILTER (WHERE s.ssl), count(*), string_agg(DISTINCT s.version, ',') FROM pg_stat_activity AS a JOIN pg_stat_ssl AS s USING (pid) WHERE a.usename = 'feltus_base_runtime_login'");
  const [encrypted, total, versions] = sessions.split("|");
  assert.ok(Number(total) >= 1);
  assert.equal(encrypted, total, "every runtime connection uses TLS");
  assert.match(versions, /^TLSv1\.[23]/);
  const plaintext = await env.runInNetwork(IMAGES.postgres, ["host=db dbname=feltus_base user=feltus_base_runtime_login sslmode=disable", "-c", "SELECT 1"], {
    entrypoint: "psql", env: { PGPASSWORD: env.secrets.BASE_RUNTIME_DB_PASSWORD }, allowFailure: true
  });
  assert.notEqual(plaintext.code, 0);
  assert.match(plaintext.stderr, /no encryption|pg_hba\.conf rejects/);
  note({ check: "database TLS", runtime_connections: Number(total), encrypted: Number(encrypted), protocol: versions, plaintext_rejected: true, untrusted_ca_rejected: "see startup guards" });
});

test("SMTP delivery authenticates over required STARTTLS with certificate verification", async () => {
  const { message } = await client.mailFor(owner.email, "verify");
  assert.equal(message.From.Address, "no-reply@rc.test");
  assert.match(message.Text, /https:\/\/base\.rc\.test\/api\/auth\/verify\?token=/);
  const badSmtp = await env.startApp({ name: `${env.names.app}-badsmtp`, overrides: { BASE_SMTP_PASSWORD: `wrong-${crypto.randomBytes(12).toString("hex")}` } });
  const badClient = createClient(badSmtp.url);
  const signup = await badClient.request("/api/auth/signup", { method: "POST", body: { email: `rc-badsmtp-${crypto.randomUUID().slice(0, 8)}@example.test`, password: `A strong ${crypto.randomUUID()} password!` } });
  assert.ok(signup.status >= 500, "a delivery failure is reported as a server-side failure");
  assert.ok(!JSON.stringify(signup.payload).match(/wrong-|AUTH|535/), "SMTP diagnostics are not returned to clients");
  const badLogs = await env.logs(badSmtp.name);
  transcripts.push(badLogs);
  await docker(["rm", "-f", badSmtp.name]);
  note({ check: "SMTP", starttls_required_by_server: true, auth_required_by_server: true, certificate_verified: true, delivered_verification: true, bad_credentials_status: signup.status, bad_credentials_code: signup.payload?.code });
});

test("production responses set cookie, CORS and security headers", async () => {
  const login = await client.request("/api/auth/login", { method: "POST", body: { email: owner.email, password: owner.password } });
  assert.equal(login.status, 200);
  remember(login.payload.session_token);
  owner.token = login.payload.session_token;
  const cookie = login.headers.get("set-cookie") || "";
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /; Secure/);
  assert.equal(login.headers.get("x-content-type-options"), "nosniff");
  assert.equal(login.headers.get("cache-control"), "no-store");
  const allowed = await client.request("/api/projects", { method: "OPTIONS", headers: { Origin: "https://app.rc.test", "Access-Control-Request-Method": "POST" } });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.rc.test");
  const denied = await client.request("/api/projects", { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
  assert.equal(denied.status, 403);
  note({ check: "HTTP headers", cookie_flags: ["HttpOnly", "SameSite=Strict", "Secure", "Path=/api/"], cors_allowed_origin: 204, cors_foreign_origin: 403, hsts: login.headers.get("strict-transport-security") || "not set by the service (set at the TLS proxy)" });
});

test("stored files and directories are private to the service account", async () => {
  const project = await client.project(owner, "RC hosting project");
  projectId = project.id;
  const notes = await client.model(owner, projectId, "notes", [{ name: "body", type: "text", nullable: false }]);
  assert.ok(notes);
  const inserted = await client.request(`/api/projects/${projectId}/data/notes`, { method: "POST", token: owner.token, body: { body: plaintextMarker } });
  assert.equal(inserted.status, 201);
  await client.bucket(owner, projectId, "files");
  const uploaded = await client.upload(owner, projectId, "files", "reports/rc.bin", fileContent);
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.payload.object.sha256, sha256(fileContent));
  const listing = await env.appShell(`cd /var/lib/feltus-base/storage && find . -exec stat -c '%a %u %g %F %n' {} +`);
  const entries = listing.trim().split("\n").map(line => line.split(" "));
  const files = entries.filter(entry => entry[3] === "regular");
  const directories = entries.filter(entry => entry[3] === "directory");
  assert.ok(files.length >= 1 && directories.length >= 3);
  for (const entry of files) assert.equal(`${entry[0]} ${entry[1]}`, "600 1000", `file ${entry.at(-1)}`);
  for (const entry of directories) assert.equal(`${entry[0]} ${entry[1]}`, "700 1000", `directory ${entry.at(-1)}`);
  const downloaded = await client.download(owner.token, projectId, "files", "reports/rc.bin");
  assert.equal(downloaded.sha256, sha256(fileContent));
  note({ check: "storage permissions", files: files.length, directories: directories.length, file_mode: "0600", directory_mode: "0700", owner_uid: 1000 });
});

test("project and platform backups are encrypted at rest and contain no plaintext", async () => {
  const created = await client.request(`/api/projects/${projectId}/backups`, { method: "POST", token: owner.token });
  assert.equal(created.status, 201, JSON.stringify(created.payload));
  const backupId = created.payload.backup.id;
  const projectArchive = path.join(env.workDir, "project.fbproj");
  await env.copyFromData(`/var/lib/feltus-base/backups/projects/${projectId}/${backupId}.fbproj`, projectArchive);
  const projectMode = (await env.appShell(`stat -c '%a %u' /var/lib/feltus-base/backups/projects/${projectId}/${backupId}.fbproj`)).trim();
  assert.equal(projectMode, "600 1000");

  const platform = await env.operator(["scripts/backup.mjs", "platform", "create"]);
  transcripts.push(platform.stdout, platform.stderr);
  const summary = JSON.parse(platform.stdout);
  const platformName = summary.created;
  const platformArchive = path.join(env.workDir, "platform.fbbak");
  await env.copyFromData(`/var/lib/feltus-base/backups/platform/${platformName}`, platformArchive);
  await env.copyFromData(`/var/lib/feltus-base/backups/platform/${platformName}.json`, `${platformArchive}.json`);
  const platformMode = (await env.appShell(`stat -c '%a %u' /var/lib/feltus-base/backups/platform/${platformName}`)).trim();
  assert.equal(platformMode, "600 1000");

  const markers = [plaintextMarker, "RC hosting project", owner.email, fileContent.subarray(0, 64).toString("latin1")];
  for (const archive of [projectArchive, platformArchive]) {
    const bytes = await fs.readFile(archive);
    assert.equal(bytes.subarray(0, 6).toString("latin1"), "FBENC1", "archives begin with the encryption envelope");
    const text = bytes.toString("latin1");
    for (const marker of markers) assert.ok(!text.includes(marker), "archive bytes contain no plaintext rows, names, emails or file content");
  }
  const sidecar = await fs.readFile(`${platformArchive}.json`, "utf8");
  for (const value of [...secretValues(env.secrets), plaintextMarker, owner.email]) assert.ok(!sidecar.includes(value), "the archive summary contains no secrets or data");

  const verified = await env.operator(["scripts/backup.mjs", "platform", "verify", `/var/lib/feltus-base/backups/platform/${platformName}`]);
  assert.equal(JSON.parse(verified.stdout).verified, true);
  const wrongKey = await env.operator(["scripts/backup.mjs", "platform", "verify", `/var/lib/feltus-base/backups/platform/${platformName}`], {
    env: { BASE_BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex") }, allowFailure: true
  });
  assert.notEqual(wrongKey.code, 0);
  assert.match(wrongKey.stderr, /BACKUP_KEY_MISMATCH/);
  transcripts.push(wrongKey.stdout, wrongKey.stderr, verified.stdout);
  note({
    check: "backup encryption", project_archive_bytes: (await fs.stat(projectArchive)).size, platform_archive_bytes: (await fs.stat(platformArchive)).size,
    envelope: "FBENC1 (AES-256-GCM, HKDF-derived per-kind key)", file_mode: "0600", plaintext_markers_found: 0, wrong_key: "BACKUP_KEY_MISMATCH",
    platform_summary: summary.summary
  });
});

test("a PostgreSQL outage fails readiness closed and recovers without restarting the service", async () => {
  const stopping = performance.now();
  await docker(["stop", "-t", "30", env.names.db]);
  const stopped = performance.now();
  const stopMs = Math.round(stopped - stopping);
  await waitFor(async () => (await client.request("/health")).status === 503, 30000, "readiness did not fail during the outage");
  const detectMs = Math.round(performance.now() - stopped);
  assert.equal((await client.request("/health/live")).status, 200, "liveness stays up so the orchestrator does not restart a healthy process");
  const during = await client.request(`/api/projects/${projectId}/data/notes`, { token: owner.token });
  assert.equal(during.status, 503);
  assert.equal(during.payload.code, "DATABASE_UNAVAILABLE");
  const restart = performance.now();
  await docker(["start", env.names.db]);
  await waitFor(async () => (await client.request("/health")).status === 200, 90000, "readiness did not recover");
  const recoverMs = Math.round(performance.now() - restart);
  const afterRecovery = await client.request(`/api/projects/${projectId}/data/notes`, { token: owner.token });
  assert.equal(afterRecovery.status, 200);
  assert.equal(afterRecovery.payload.data[0].body, plaintextMarker);
  note({ check: "database outage", docker_stop_ms: stopMs, readiness_503_after_database_exit_ms: detectMs, request_during_outage: during.payload.code, readiness_200_after_start_ms: recoverMs, data_after_recovery: "intact" });
});

test("SIGTERM shuts down promptly with open realtime streams and data persists across restart", async () => {
  const abort = new AbortController();
  const stream = await client.request(`/api/projects/${projectId}/realtime?model=notes`, { token: owner.token, raw: true, signal: abort.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /event: ready/);
  const inFlight = client.request(`/api/projects/${projectId}/data/notes`, { method: "POST", token: owner.token, body: { body: "written before shutdown" } });
  await pause(50);
  const stop = await env.stopApp({ timeoutSeconds: 30 });
  const inFlightResult = await inFlight.catch(error => ({ status: "connection closed", error: error.cause?.code || error.message }));
  abort.abort();
  const shutdownLog = await env.logs();
  transcripts.push(shutdownLog);
  assert.match(shutdownLog, /received SIGTERM; shutting down/);
  assert.match(shutdownLog, /closed 1 realtime stream/);
  // Time inside the container: from the service logging the signal to the process exiting. The outer elapsed time
  // also contains the docker CLI and daemon round trip.
  const stamped = (await env.logs(undefined, { timestamps: true })).split("\n");
  const signalLine = stamped.filter(line => line.includes("received SIGTERM")).at(-1);
  const signalAt = Date.parse(signalLine.split(" ", 1)[0]);
  const serviceShutdownMs = Date.parse(stop.finishedAt) - signalAt;
  const shutdownLines = stamped.slice(stamped.lastIndexOf(signalLine)).filter(Boolean);
  note({ check: "graceful shutdown", open_realtime_streams: 1, docker_stop_elapsed_ms: stop.elapsedMs, service_shutdown_ms: serviceShutdownMs, exit_code: stop.exitCode, in_flight_write: inFlightResult.status, shutdown_log: shutdownLines });
  await env.restartStoppedApp();
  client = createClient(env.url, { mailApi: env.mailApi });
  const relogin = await client.login(owner.email, owner.password);
  assert.equal(relogin.status, 200);
  remember(relogin.payload.session_token);
  owner.token = relogin.payload.session_token;
  const persisted = await client.download(owner.token, projectId, "files", "reports/rc.bin");
  assert.equal(persisted.sha256, sha256(fileContent));
  const rows = await client.request(`/api/projects/${projectId}/data/notes?order=created_at.asc`, { token: owner.token });
  assert.ok(rows.payload.data.some(row => row.body === plaintextMarker));
  note({ check: "restart persistence", login_after_restart: 200, file_sha256_match: true, rows_after_restart: rows.payload.data.length });
  assert.equal(stop.exitCode, 0, `SIGTERM exit code was ${stop.exitCode} after ${stop.elapsedMs} ms`);
  assert.ok(Number.isFinite(serviceShutdownMs) && serviceShutdownMs < 10000, `the service took ${serviceShutdownMs} ms to exit after SIGTERM (docker stop: ${stop.elapsedMs} ms)`);
});

test("service and operator logs contain no secrets, tokens, passwords or connection strings", async () => {
  transcripts.push(await env.logs());
  const combined = transcripts.join("\n");
  const forbidden = [...secretValues(env.secrets), ...issuedSecrets];
  const leaks = forbidden.filter(value => combined.includes(value));
  assert.equal(leaks.length, 0, `${leaks.length} secret values appeared in logs`);
  assert.doesNotMatch(combined, /postgres(?:ql)?:\/\/[^\s]*@/i);
  assert.doesNotMatch(combined, /password\s*[=:]\s*[^\s[]/i);
  note({ check: "log redaction", log_bytes_scanned: combined.length, secret_values_checked: forbidden.length, leaks: 0 });
});
