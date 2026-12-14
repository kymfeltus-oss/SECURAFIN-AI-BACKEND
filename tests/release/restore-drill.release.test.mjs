// Disaster-recovery drill (release candidate). Builds source environment A in production mode, loads two tenants
// with relational rows, files, members, an API key and a project backup, takes an encrypted platform backup with
// the operator CLI, transfers only the archive (and, separately, the project-backup directory) out of A, and then
// DESTROYS environment A. Environment B is a separate Docker network, PostgreSQL cluster, data volume and SMTP
// server with its own administrator role name and database passwords; only the application secrets (service-key
// pepper, storage signing secret, backup encryption key) are carried over, as the runbook requires.
//
// B is restored with the operator CLI, the application is started against the restored database and storage,
// and checksums, migrations, startup, authentication, tenant isolation, storage, API keys and project recovery are
// verified. Both environments run on this workstation's Docker host: this is an isolated-environment restore,
// not a restore onto separate physical hardware.
//
//   node --test --test-concurrency=1 tests/release/restore-drill.release.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { createEnvironment, createRun, generateSecrets, migrationCount, repositoryRoot } from "./rc-environment.mjs";
import { createClient, sha256 } from "./rc-client.mjs";

let run;
let source;
let target;
let transferDir;
const evidence = [];
const state = {};
const RESTORED_DB = "feltus_base_restored";
const RESTORED_STORAGE = "/var/lib/feltus-base/storage-restored";

function note(entry) {
  evidence.push(entry);
}

async function snapshot(client, owner, projectId, models) {
  const rows = {};
  for (const model of models) {
    const result = await client.request(`/api/projects/${projectId}/data/${model}?order=id.asc&limit=500`, { token: owner.token });
    assert.equal(result.status, 200);
    rows[model] = result.payload.data;
  }
  return { rows, sha256: sha256(JSON.stringify(rows)) };
}

before(async () => {
  run = await createRun();
  transferDir = path.join(repositoryRoot, ".feltus-runtime", `rc-${run.runId}-transfer`);
  await fs.mkdir(transferDir, { recursive: true });
});

after(async () => {
  if (process.env.RC_EVIDENCE_FILE) await fs.writeFile(process.env.RC_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
  await run?.cleanup();
});

test("source environment A is populated with two tenants, relations, files, keys and a project backup", async () => {
  const sharedSecrets = generateSecrets();
  state.applicationSecrets = {
    BASE_SERVICE_KEY_PEPPER: sharedSecrets.BASE_SERVICE_KEY_PEPPER,
    BASE_STORAGE_SIGNING_SECRET: sharedSecrets.BASE_STORAGE_SIGNING_SECRET,
    BASE_BACKUP_ENCRYPTION_KEY: sharedSecrets.BASE_BACKUP_ENCRYPTION_KEY
  };
  source = await createEnvironment({ label: "a", runId: run.runId, secrets: sharedSecrets });
  assert.match((await source.operator(["scripts/migrate.mjs"])).stdout, new RegExp(`Migrations complete: ${await migrationCount()} applied\\.`));
  await source.startApp();
  const client = createClient(source.url, { mailApi: source.mailApi });
  const ownerA = await client.account("owner-a");
  const ownerB = await client.account("owner-b");
  const viewer = await client.account("viewer");
  const projectA = await client.project(ownerA, "DR tenant A");
  const projectB = await client.project(ownerB, "DR tenant B");
  assert.equal((await client.request(`/api/projects/${projectA.id}/members`, { method: "POST", token: ownerA.token, body: { email: viewer.email, role: "viewer" } })).status, 201);

  for (const [owner, project] of [[ownerA, projectA], [ownerB, projectB]]) {
    const customers = await client.model(owner, project.id, "customers", [
      { name: "name", type: "text", nullable: false },
      { name: "credit", type: "numeric", nullable: true },
      { name: "joined", type: "timestamptz", nullable: true },
      { name: "profile", type: "jsonb", nullable: true }
    ]);
    const orders = await client.model(owner, project.id, "orders", [
      { name: "customer_id", type: "uuid", nullable: false },
      { name: "total", type: "numeric", nullable: false },
      { name: "paid", type: "boolean", nullable: false }
    ]);
    assert.equal((await client.request(`/api/projects/${project.id}/relationships`, { method: "POST", token: owner.token,
      body: { source_model_id: orders.model_id, source_column: "customer_id", target_model_id: customers.model_id, relation_type: "many_to_one" } })).status, 201);
    const people = await client.request(`/api/projects/${project.id}/data/customers`, { method: "POST", token: owner.token, body: { rows: Array.from({ length: 60 }, (_, index) => ({
      name: `${project.name} customer ${index}`, credit: `${index}.${String(index * 7).padStart(2, "0")}`, joined: new Date(Date.UTC(2026, index % 12, 1 + (index % 27), 12, 30)).toISOString(),
      profile: { tier: index % 3, tags: ["dr", project.name], nested: { index } }
    })) } });
    assert.equal(people.status, 201);
    const orderRows = people.payload.data.flatMap((customer, index) => [{ customer_id: customer.id, total: `${index * 3}.50`, paid: index % 2 === 0 }]);
    assert.equal((await client.request(`/api/projects/${project.id}/data/orders`, { method: "POST", token: owner.token, body: { rows: orderRows } })).status, 201);
    await client.bucket(owner, project.id, "documents", { maxFileBytes: 4 * 1024 * 1024 });
  }
  const files = [];
  for (const [index, size] of [1, 1024, 300 * 1024, 2 * 1024 * 1024].entries()) {
    const content = crypto.randomBytes(size);
    const key = `contracts/${index}/file-${size}.bin`;
    assert.equal((await client.upload(ownerA, projectA.id, "documents", key, content)).status, 201);
    files.push({ project: projectA.id, key, sha256: sha256(content), bytes: size });
  }
  const bContent = Buffer.from(`tenant B private file ${crypto.randomUUID()}`);
  assert.equal((await client.upload(ownerB, projectB.id, "documents", "private/b.txt", bContent, "text/plain")).status, 201);
  files.push({ project: projectB.id, key: "private/b.txt", sha256: sha256(bContent), bytes: bContent.length });
  const key = await client.request(`/api/projects/${projectA.id}/api-keys`, { method: "POST", token: ownerA.token, body: { key_type: "service", name: "dr read", scopes: ["data:read"] } });
  assert.equal(key.status, 201);
  const projectBackup = await client.request(`/api/projects/${projectA.id}/backups`, { method: "POST", token: ownerA.token });
  assert.equal(projectBackup.status, 201);

  Object.assign(state, {
    ownerA, ownerB, viewer, projectA, projectB, files, apiKey: key.payload.secret, projectBackupId: projectBackup.payload.backup.id,
    snapshotA: await snapshot(client, ownerA, projectA.id, ["customers", "orders"]),
    snapshotB: await snapshot(client, ownerB, projectB.id, ["customers", "orders"]),
    auditCount: Number(await source.psql("SELECT count(*) FROM feltus_base.audit_events")),
    userCount: Number(await source.psql("SELECT count(*) FROM feltus_base.users"))
  });
  note({ step: "source populated", tenants: 2, users: state.userCount, rows_per_tenant: 120, files: files.length, file_bytes: files.reduce((sum, file) => sum + file.bytes, 0), audit_events: state.auditCount });
});

test("an encrypted platform backup is created and transferred out of A, then A is destroyed", async () => {
  const created = await source.operator(["scripts/backup.mjs", "platform", "create"]);
  const summary = JSON.parse(created.stdout);
  state.archiveName = summary.created;
  const archive = path.join(transferDir, state.archiveName);
  await source.copyFromData(`/var/lib/feltus-base/backups/platform/${state.archiveName}`, archive);
  await source.copyFromData(`/var/lib/feltus-base/backups/platform/${state.archiveName}.json`, `${archive}.json`);
  await source.copyFromData("/var/lib/feltus-base/backups/projects", path.join(transferDir, "projects"));
  const bytes = await fs.readFile(archive);
  const sidecar = JSON.parse(await fs.readFile(`${archive}.json`, "utf8"));
  state.archiveSha256 = sha256(bytes);
  assert.equal(bytes.subarray(0, 6).toString("latin1"), "FBENC1");
  assert.equal(JSON.stringify(sidecar).includes(state.archiveSha256), true, "the transferred archive matches the checksum recorded at creation");
  note({ step: "platform backup", archive: state.archiveName, bytes: bytes.length, sha256: state.archiveSha256, summary: summary.summary });
  await source.destroy();
  source = null;
  note({ step: "source destroyed", detail: "environment A containers, network and volumes removed before restore" });
});

test("separate environment B restores, verifies checksums and migrations, and starts on the restored data", async () => {
  const targetSecrets = { ...generateSecrets(), ...state.applicationSecrets };
  target = await createEnvironment({ label: "b", runId: run.runId, secrets: targetSecrets, adminUser: "feltus_dr_admin" });
  const archivePath = `/var/lib/feltus-base/backups/platform/${state.archiveName}`;
  await target.dataShell("mkdir -p /var/lib/feltus-base/backups/platform && chmod 700 /var/lib/feltus-base/backups/platform");
  await target.copyToData(path.join(transferDir, state.archiveName), archivePath);
  const verify = JSON.parse((await target.operator(["scripts/backup.mjs", "platform", "verify", archivePath])).stdout);
  assert.equal(verify.verified, true);
  assert.equal(verify.dump_toc_checked, true);
  const started = performance.now();
  const restored = await target.operator(["scripts/backup.mjs", "platform", "restore", archivePath, "--target-database", RESTORED_DB, "--target-storage-root", RESTORED_STORAGE], { allowFailure: true });
  const restoreSeconds = Math.round((performance.now() - started) / 100) / 10;
  assert.equal(restored.code, 0, `restore failed: ${restored.stderr}`);
  const report = JSON.parse(restored.stdout);
  assert.equal(report.status, "verified");
  const migrate = await target.operator(["scripts/migrate.mjs"], { env: { BASE_POSTGRES_DB: RESTORED_DB } });
  assert.match(migrate.stdout, /Migrations complete: 0 applied\./, "the restored schema is at the current migration head");
  await target.startApp({ overrides: { BASE_POSTGRES_DB: RESTORED_DB, BASE_STORAGE_ROOT: RESTORED_STORAGE } });
  const health = await createClient(target.url).request("/health");
  assert.equal(health.status, 200);
  assert.equal(Number(await target.psql("SELECT count(*) FROM feltus_base.audit_events", { db: RESTORED_DB })), state.auditCount, "audit history is preserved");
  note({ step: "restore", target_admin_role: "feltus_dr_admin", restore_seconds: restoreSeconds, verify: { dump_toc_checked: verify.dump_toc_checked, tables: verify.database.tables, objects: verify.storage.object_count }, report, migrations_after_restore: "0 applied", audit_events: state.auditCount });
});

test("restored authentication, sessions and tenant isolation behave as in the source", async () => {
  const client = createClient(target.url);
  for (const account of [state.ownerA, state.ownerB, state.viewer]) {
    const login = await client.login(account.email, account.password);
    assert.equal(login.status, 200, "original credentials sign in");
    account.restoredToken = login.payload.session_token;
  }
  const oldSession = await client.request("/api/auth/session", { token: state.ownerA.token });
  const ownerA = { token: state.ownerA.restoredToken };
  const ownerB = { token: state.ownerB.restoredToken };
  const viewer = { token: state.viewer.restoredToken };
  const crossRead = await client.request(`/api/projects/${state.projectA.id}/data/customers`, { token: ownerB.token });
  assert.ok([403, 404].includes(crossRead.status), "tenant B cannot read tenant A");
  const crossRead2 = await client.request(`/api/projects/${state.projectB.id}/data/customers`, { token: ownerA.token });
  assert.ok([403, 404].includes(crossRead2.status), "tenant A cannot read tenant B");
  const viewerRead = await client.request(`/api/projects/${state.projectA.id}/data/customers?limit=1`, { token: viewer.token });
  assert.equal(viewerRead.status, 200);
  const viewerWrite = await client.request(`/api/projects/${state.projectA.id}/data/customers`, { method: "POST", token: viewer.token, body: { name: "should fail" } });
  assert.equal(viewerWrite.status, 403, "restored viewer membership stays read-only");
  const keyRead = await client.request(`/api/projects/${state.projectA.id}/data/orders?limit=1`, { key: state.apiKey });
  assert.equal(keyRead.status, 200, "API keys survive restore with the carried-over pepper");
  const keyCross = await client.request(`/api/projects/${state.projectB.id}/data/orders?limit=1`, { key: state.apiKey });
  assert.ok([401, 403].includes(keyCross.status), "the key stays bound to its project");
  const keyWrite = await client.request(`/api/projects/${state.projectA.id}/data/orders`, { method: "POST", key: state.apiKey, body: { customer_id: crypto.randomUUID(), total: "1", paid: true } });
  assert.equal(keyWrite.status, 403, "the key keeps its read-only scope");
  note({ step: "auth and isolation", logins: 3, session_issued_in_source_valid_after_restore: oldSession.payload?.authenticated === true, cross_tenant_reads: [crossRead.status, crossRead2.status], viewer_write: viewerWrite.status, api_key: { own_project: keyRead.status, other_project: keyCross.status, write: keyWrite.status } });
});

test("restored rows and files match the source checksums, and signed URLs still work", async () => {
  const client = createClient(target.url);
  const ownerA = { token: state.ownerA.restoredToken };
  const ownerB = { token: state.ownerB.restoredToken };
  const restoredA = await snapshot(client, ownerA, state.projectA.id, ["customers", "orders"]);
  const restoredB = await snapshot(client, ownerB, state.projectB.id, ["customers", "orders"]);
  assert.equal(restoredA.sha256, state.snapshotA.sha256, "tenant A rows are identical");
  assert.equal(restoredB.sha256, state.snapshotB.sha256, "tenant B rows are identical");
  const joined = await client.request(`/api/projects/${state.projectA.id}/data/orders?include=customer_id&limit=5&order=total.desc`, { token: ownerA.token });
  assert.equal(joined.status, 200);
  assert.ok(joined.payload.data.every(row => typeof row.customer_id?.name === "string"), "relationships resolve after restore");
  for (const file of state.files) {
    const owner = file.project === state.projectA.id ? ownerA : ownerB;
    const downloaded = await client.download(owner.token, file.project, "documents", file.key);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.sha256, file.sha256, `file ${file.key} is intact`);
  }
  const crossFile = await client.download(ownerB.token, state.projectA.id, "documents", state.files[0].key);
  assert.ok([403, 404].includes(crossFile.status), "tenant B cannot download tenant A files");
  const signed = await client.request(`/api/projects/${state.projectA.id}/storage/signed-url`, { method: "POST", token: ownerA.token, body: { bucket: "documents", object_key: state.files[2].key, expires_in_seconds: 60 } });
  assert.equal(signed.status, 201);
  const signedResponse = await fetch(`${target.url}${new URL(signed.payload.signed_url).pathname}`);
  assert.equal(sha256(Buffer.from(await signedResponse.arrayBuffer())), state.files[2].sha256);
  const write = await client.request(`/api/projects/${state.projectA.id}/data/customers`, { method: "POST", token: ownerA.token, body: { name: "written after restore" } });
  assert.equal(write.status, 201, "the restored platform accepts writes");
  note({ step: "data integrity", tenant_a_rows_sha256: restoredA.sha256, tenant_b_rows_sha256: restoredB.sha256, files_verified: state.files.length, signed_url: "valid", cross_tenant_file: crossFile.status, writes_after_restore: "accepted" });
});

test("project-level recovery works in B once the project-backup directory is transferred", async () => {
  const client = createClient(target.url);
  const ownerA = { token: state.ownerA.restoredToken };
  const missing = await client.request(`/api/projects/${state.projectA.id}/backups/${state.projectBackupId}/download`, { token: ownerA.token, raw: true });
  const missingStatus = missing.status;
  await missing.body?.cancel();
  await target.copyToData(path.join(transferDir, "projects"), "/var/lib/feltus-base/backups/projects");
  const listed = await client.request(`/api/projects/${state.projectA.id}/backups`, { token: ownerA.token });
  assert.equal(listed.status, 200);
  assert.ok(listed.payload.backups.some(backup => backup.id === state.projectBackupId));
  const restore = await client.request(`/api/project-backups/${state.projectBackupId}/restore`, { method: "POST", token: ownerA.token, body: { mode: "new_project", name: "DR tenant A (recovered)" } });
  assert.equal(restore.status, 201, JSON.stringify(restore.payload));
  const recoveredId = restore.payload.restore.project_id;
  const recovered = await snapshot(client, ownerA, recoveredId, ["customers", "orders"]);
  assert.equal(recovered.rows.customers.length, state.snapshotA.rows.customers.length);
  assert.equal(recovered.rows.orders.length, state.snapshotA.rows.orders.length);
  for (const file of state.files.filter(entry => entry.project === state.projectA.id)) {
    const downloaded = await client.download(ownerA.token, recoveredId, "documents", file.key);
    assert.equal(downloaded.sha256, file.sha256);
  }
  const outsider = await client.request(`/api/project-backups/${state.projectBackupId}/restore`, { method: "POST", token: state.ownerB.restoredToken, body: { mode: "new_project" } });
  assert.ok([403, 404].includes(outsider.status), "another tenant cannot restore tenant A's backup");
  note({ step: "project recovery", archive_download_before_transfer: missingStatus, restored_project_rows: recovered.rows.customers.length + recovered.rows.orders.length, files_verified: state.files.filter(entry => entry.project === state.projectA.id).length, cross_tenant_restore: outsider.status });
});

test("the restored platform can itself be backed up", async () => {
  const created = await target.operator(["scripts/backup.mjs", "platform", "create"], { env: { BASE_POSTGRES_DB: RESTORED_DB, BASE_STORAGE_ROOT: RESTORED_STORAGE } });
  const summary = JSON.parse(created.stdout);
  assert.ok(summary.created.endsWith(".fbbak"));
  note({ step: "post-restore backup", summary: summary.summary });
});
