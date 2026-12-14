import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { run as runBackupCommand } from "../../scripts/backup.mjs";
import { startHarness } from "../support/http-harness.mjs";

test("project deletion is owner-confirmed and queues only after a verified pre-delete backup", async () => {
  const harness = await startHarness();
  const { request, account, project, admin } = harness;
  try {
    const owner = await account("delete-owner");
    const member = await account("delete-member");
    const outsider = await account("delete-outsider");
    const currentProject = await project(owner, "Project awaiting deletion");
    assert.equal((await request(`/api/projects/${currentProject.id}/members`, {
      method: "POST", token: owner.token, body: { email: member.email, role: "viewer" }
    })).status, 201);
    const model = await request(`/api/projects/${currentProject.id}/models`, {
      method: "POST", token: owner.token, body: { name: "notes", columns: [{ name: "label", type: "text", nullable: false }] }
    });
    assert.equal(model.status, 201);
    assert.equal((await request(`/api/projects/${currentProject.id}/data/notes`, {
      method: "POST", token: owner.token, body: { label: "before deletion" }
    })).status, 201);
    assert.equal((await request(`/api/projects/${currentProject.id}/storage/buckets`, {
      method: "POST", token: owner.token, body: { name: "files" }
    })).status, 201);
    const uploaded = await fetch(`${harness.baseUrl}/api/projects/${currentProject.id}/storage/files/retained.txt`, {
      method: "PUT", headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "text/plain" }, body: "retained project storage"
    });
    assert.equal(uploaded.status, 201);

    const deletionPath = `/api/projects/${currentProject.id}`;
    assert.equal((await request(deletionPath, { method: "DELETE", token: outsider.token, body: { confirmation: currentProject.name } })).status, 404);
    assert.equal((await request(deletionPath, { method: "DELETE", token: member.token, body: { confirmation: currentProject.name } })).status, 403);
    assert.equal((await request(deletionPath, { method: "DELETE", token: owner.token, body: { confirmation: "wrong name" } })).status, 400);
    const beforeRequest = await admin.query("SELECT count(*)::integer AS count FROM feltus_base.backups WHERE project_id = $1", [currentProject.id]);
    assert.equal(beforeRequest.rows[0].count, 0, "rejected requests do not create a backup or change project state");

    const modelInfo = await admin.query("SELECT schema_name, table_name FROM feltus_base.models WHERE project_id = $1 AND name = 'notes'", [currentProject.id]);
    const { schema_name: schemaName, table_name: tableName } = modelInfo.rows[0];
    assert.match(schemaName, /^feltus_p_[a-f0-9]{32}$/);
    assert.match(tableName, /^m_notes$/);
    let releaseWriter;
    let enteredWriter;
    const writerGate = new Promise(resolve => { releaseWriter = resolve; });
    const writerEntered = new Promise(resolve => { enteredWriter = resolve; });
    const inFlightWrite = harness.app.database.withProjectTransaction({ userId: owner.id, projectId: currentProject.id }, async client => {
      await client.query(`INSERT INTO "${schemaName}"."${tableName}" (label, owner_user_id) VALUES ($1, $2)`, ["committed while deletion waits", owner.id]);
      enteredWriter();
      await writerGate;
    });
    await writerEntered;
    let deletionRequest;
    let accepted;
    try {
      deletionRequest = request(deletionPath, { method: "DELETE", token: owner.token, body: { confirmation: currentProject.name } });
      const waitUntil = Date.now() + 5000;
      let deletionWaiting = false;
      while (Date.now() < waitUntil) {
        const waiting = await admin.query(
          "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE application_name = 'feltus-base-runtime' AND wait_event_type = 'Lock' AND wait_event = 'advisory'"
        );
        if (waiting.rows[0].count > 0) { deletionWaiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(deletionWaiting, true, "the deletion fence waits for the in-flight project writer");
      const stillActive = await admin.query("SELECT status FROM feltus_base.projects WHERE id = $1", [currentProject.id]);
      assert.equal(stillActive.rows[0].status, "active", "deletion does not freeze before the in-flight writer commits");
    } finally {
      releaseWriter();
      await inFlightWrite;
    }
    accepted = await deletionRequest;
    assert.equal(accepted.status, 202);
    assert.equal(accepted.payload.deletion_requested, true);
    assert.ok(accepted.payload.backup.id);
    const backup = await admin.query("SELECT status, kind, archive_sha256, size_bytes FROM feltus_base.backups WHERE id = $1", [accepted.payload.backup.id]);
    assert.equal(backup.rows[0]?.status, "verified");
    assert.equal(backup.rows[0]?.kind, "pre_delete");
    assert.match(backup.rows[0]?.archive_sha256 || "", /^[a-f0-9]{64}$/);
    assert.ok(Number(backup.rows[0]?.size_bytes) > 0);
    const backupCounts = await admin.query("SELECT manifest->'counts'->>'rows' AS rows FROM feltus_base.backups WHERE id = $1", [accepted.payload.backup.id]);
    assert.equal(backupCounts.rows[0].rows, "2", "the pre-delete snapshot includes the write that was already in flight");

    const recoverable = await request("/api/project-backups/deleted", { token: owner.token });
    assert.equal(recoverable.status, 200);
    assert.ok(recoverable.payload.backups.some(item => item.id === accepted.payload.backup.id), "the owner can recover the archive during retention");
    const retainedDownload = await fetch(`${harness.baseUrl}/api/projects/${currentProject.id}/backups/${accepted.payload.backup.id}/download`, {
      headers: { Authorization: `Bearer ${owner.token}` }
    });
    assert.equal(retainedDownload.status, 200, "the pre-delete archive is downloadable before permanent purge");
    await retainedDownload.arrayBuffer();
    const recovered = await request(`/api/project-backups/${accepted.payload.backup.id}/restore`, { method: "POST", token: owner.token, body: {} });
    assert.equal(recovered.status, 201, JSON.stringify(recovered.payload));
    const recoveredId = recovered.payload.restore.project_id;
    harness.trackProject(recoveredId);
    const recoveredRows = await request(`/api/projects/${recoveredId}/data/notes`, { token: owner.token });
    assert.equal(recoveredRows.status, 200);
    assert.equal(recoveredRows.payload.data.length, 2, "the archive restores as a new project during retention");

    const activeProject = await request(deletionPath, { token: owner.token });
    assert.equal(activeProject.status, 404, "deleting projects stop serving tenant API reads");
    const rejectedPostFreezeWrite = await request(`/api/projects/${currentProject.id}/data/notes`, {
      method: "POST", token: owner.token, body: { label: "must not be written after the recovery point" }
    });
    assert.equal(rejectedPostFreezeWrite.status, 404, "tenant writes are denied after the deletion fence commits");
    const status = await admin.query("SELECT status FROM feltus_base.projects WHERE id = $1", [currentProject.id]);
    assert.equal(status.rows[0]?.status, "deleting");
    const schema = await admin.query("SELECT schema_name FROM feltus_base.projects WHERE id = $1", [currentProject.id]);
    assert.match(schema.rows[0].schema_name, /^feltus_p_[a-f0-9]{32}$/);
    assert.equal((await admin.query(`SELECT count(*)::integer AS count FROM "${schema.rows[0].schema_name}".m_notes`)).rows[0].count, 2);

    const purgeArgs = ["project", "purge", "--project-id", currentProject.id, "--confirm-name", currentProject.name, "--dry-run"];
    const purgeEnv = { ...process.env, BASE_STORAGE_ROOT: harness.storageRoot, BASE_BACKUP_ROOT: harness.backupRoot };
    await assert.rejects(
      runBackupCommand(purgeArgs, { env: purgeEnv }),
      error => error.code === "PROJECT_RETENTION_ACTIVE",
      "the permanent purge refuses a project before the recovery period expires"
    );
    await admin.query("UPDATE feltus_base.projects SET updated_at = now() - interval '30 days' WHERE id = $1", [currentProject.id]);
    await admin.query(
      "UPDATE feltus_base.backups SET created_at = (SELECT updated_at + interval '1 second' FROM feltus_base.projects WHERE id = $2) WHERE id = $1",
      [accepted.payload.backup.id, currentProject.id]
    );
    const eligible = await runBackupCommand(purgeArgs, { env: purgeEnv });
    assert.equal(eligible.eligible, true, "dry-run verifies eligibility and the full encrypted archive");
    const purged = await runBackupCommand(purgeArgs.slice(0, -1), { env: purgeEnv });
    assert.equal(purged.purged, true);

    const projectAfterPurge = await admin.query("SELECT id FROM feltus_base.projects WHERE id = $1", [currentProject.id]);
    assert.equal(projectAfterPurge.rowCount, 0);
    assert.equal((await admin.query("SELECT to_regnamespace($1) AS schema", [schema.rows[0].schema_name])).rows[0].schema, null);
    await assert.rejects(fs.access(path.join(harness.storageRoot, "objects", currentProject.id)), error => error.code === "ENOENT");
    const retainedBackup = await admin.query("SELECT status, kind FROM feltus_base.backups WHERE id = $1", [accepted.payload.backup.id]);
    assert.deepEqual(retainedBackup.rows[0], { status: "verified", kind: "pre_delete" }, "project backups remain available after the project row is removed");
    const audit = await admin.query(
      "SELECT count(*)::integer AS count FROM feltus_base.audit_events WHERE resource_id = $1 AND action = 'project.delete.request'",
      [currentProject.id]
    );
    assert.equal(audit.rows[0].count, 1, "the deletion request remains in the audit trail after purge");
  } finally {
    await harness.cleanup();
  }
});

test("project deletion reopens the project if the required backup cannot start", async () => {
  const harness = await startHarness({ serverOptions: { env: { BASE_BACKUP_ENCRYPTION_KEY: "" } } });
  try {
    const owner = await harness.account("delete-backup-failure");
    const currentProject = await harness.project(owner, "Deletion backup unavailable");
    const result = await harness.request(`/api/projects/${currentProject.id}`, {
      method: "DELETE", token: owner.token, body: { confirmation: currentProject.name }
    });
    assert.equal(result.status, 503);
    const state = await harness.admin.query("SELECT status FROM feltus_base.projects WHERE id = $1", [currentProject.id]);
    assert.equal(state.rows[0]?.status, "active", "a failed required backup does not strand the project in deleting state");
    const audits = await harness.admin.query(
      "SELECT action, count(*)::integer AS count FROM feltus_base.audit_events WHERE resource_id = $1 AND action IN ('project.delete.request', 'project.delete.cancel') GROUP BY action",
      [currentProject.id]
    );
    assert.deepEqual(Object.fromEntries(audits.rows.map(row => [row.action, row.count])), {
      "project.delete.request": 1,
      "project.delete.cancel": 1
    });
  } finally {
    await harness.cleanup();
  }
});

test("operator recovery reopens a deletion interrupted before its backup job started", async () => {
  const harness = await startHarness();
  try {
    const owner = await harness.account("delete-process-recovery");
    const currentProject = await harness.project(owner, "Interrupted deletion request");
    const queued = await harness.app.database.withUserTransaction({ userId: owner.id }, client =>
      client.query("SELECT feltus_base.request_project_deletion($1, $2) AS queued", [currentProject.id, currentProject.name])
    );
    assert.equal(queued.rows[0].queued, true);
    await harness.admin.query("UPDATE feltus_base.projects SET updated_at = now() - interval '10 minutes' WHERE id = $1", [currentProject.id]);

    const result = await runBackupCommand(["project", "recover", "--confirm"], {
      env: { ...process.env, BASE_STORAGE_ROOT: harness.storageRoot, BASE_BACKUP_ROOT: harness.backupRoot }
    });
    assert.ok(result.recovered.some(job => job.kind === "project_deletion" && job.id === currentProject.id));
    const state = await harness.admin.query("SELECT status FROM feltus_base.projects WHERE id = $1", [currentProject.id]);
    assert.equal(state.rows[0].status, "active", "a stale deletion without a verified recovery archive is reopened");
    const read = await harness.request(`/api/projects/${currentProject.id}`, { token: owner.token });
    assert.equal(read.status, 200, "the owner can resume project access after operator recovery");
    const audit = await harness.admin.query(
      "SELECT count(*)::integer AS count FROM feltus_base.audit_events WHERE project_id = $1 AND action = 'project.delete.recover' AND actor_kind = 'system'",
      [currentProject.id]
    );
    assert.equal(audit.rows[0].count, 1);
  } finally {
    await harness.cleanup();
  }
});
