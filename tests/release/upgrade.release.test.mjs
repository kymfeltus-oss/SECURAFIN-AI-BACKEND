// In-place upgrade across the RLS performance migrations (0017, 0018), in a disposable production-mode
// environment. The environment starts at migration 0016 with members of every role, rows and files owned by
// different members, and a project backup. It is then upgraded the way an operator would (new migrations, the
// migration command, a service restart), and the test checks that:
//   * the upgrade applies exactly the new migrations and converts the existing model table's policies;
//   * every member sees and may change exactly what they could before the upgrade;
//   * the project backup taken before the upgrade still restores (its archive records the earlier policies);
//   * a backup taken after the upgrade restores too.
//
//   node --test --test-concurrency=1 tests/release/upgrade.release.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { addMigrationsToCodeVolume, createEnvironment, createRun, migrationCount, repositoryRoot } from "./rc-environment.mjs";
import { createClient, sha256 } from "./rc-client.mjs";

const FROM = "0016";
const evidence = [];
const note = entry => evidence.push(entry);
let run;
let env;
let client;
const state = {};

before(async () => {
  run = await createRun({ migrationsThrough: FROM });
  env = await createEnvironment({ label: "upgrade", runId: run.runId });
});

after(async () => {
  if (process.env.RC_EVIDENCE_FILE) await fs.writeFile(process.env.RC_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
  await run?.cleanup();
});

const ROLES = ["owner", "admin", "editor", "viewer", "outsider"];

async function reads() {
  const result = {};
  for (const label of ROLES) {
    const actor = state.people[label];
    const rows = await client.request(`/api/projects/${state.project.id}/data/items?limit=500&order=title.asc`, { token: actor.token });
    const files = await client.request(`/api/projects/${state.project.id}/storage/documents?limit=100`, { token: actor.token });
    const ownerFile = await client.download(actor.token, state.project.id, "documents", "owner/plan.txt");
    const editorFile = await client.download(actor.token, state.project.id, "documents", "editor/notes.txt");
    result[label] = {
      rows: rows.status,
      visible_rows: rows.status === 200 ? rows.payload.data.map(row => row.title).sort() : null,
      files: files.status,
      visible_files: files.status === 200 ? files.payload.objects.map(object => object.object_key).sort() : null,
      owner_file: ownerFile.status,
      editor_file: editorFile.status
    };
  }
  return result;
}

async function writes(phase) {
  const result = {};
  for (const label of ROLES) {
    const actor = state.people[label];
    const base = `/api/projects/${state.project.id}/data/items`;
    const insert = await client.request(base, { method: "POST", token: actor.token, body: { title: `${phase} insert by ${label}`, n: 1 } });
    const updateOwners = await client.request(`${base}?id=${state.rowIds.owner}`, { method: "PATCH", token: actor.token, body: { n: 2 } });
    const updateOwn = state.rowIds[label] ? await client.request(`${base}?id=${state.rowIds[label]}`, { method: "PATCH", token: actor.token, body: { n: 3 } }) : { status: null };
    const deleteEditors = label === "editor" || label === "owner" || label === "admin" ? { status: "skipped" } : await client.request(`${base}?id=${state.rowIds.editor}`, { method: "DELETE", token: actor.token });
    const upload = await client.upload(actor, state.project.id, "documents", `${phase}/${label}.txt`, Buffer.from(`${phase} ${label}`), "text/plain");
    result[label] = { insert: insert.status, update_owners_row: updateOwners.status, update_own_row: updateOwn.status, delete_editors_row: deleteEditors.status, upload: upload.status };
  }
  return result;
}

const modelPolicies = (schema, table) => env.psql(`SELECT string_agg(policyname || ': ' || coalesce(qual, '') || ' / ' || coalesce(with_check, ''), E'\\n' ORDER BY policyname) FROM pg_policies WHERE schemaname = '${schema}' AND tablename = '${table}'`);

test(`an environment at migration ${FROM} holds members of every role, rows, files and a project backup`, async () => {
  const migrated = await env.operator(["scripts/migrate.mjs"]);
  const expected = await migrationCount({ through: FROM });
  assert.match(migrated.stdout, new RegExp(`Migrations complete: ${expected} applied\\.`));
  await env.startApp();
  client = createClient(env.url, { mailApi: env.mailApi });
  state.people = {};
  for (const label of ROLES) state.people[label] = await client.account(`upgrade-${label}`);
  const { owner } = state.people;
  state.project = await client.project(owner, "Upgrade tenant");
  for (const label of ["admin", "editor", "viewer"]) {
    const added = await client.request(`/api/projects/${state.project.id}/members`, { method: "POST", token: owner.token, body: { email: state.people[label].email, role: label } });
    assert.equal(added.status, 201);
  }
  const model = await client.model(owner, state.project.id, "items", [{ name: "title", type: "text", nullable: false }, { name: "n", type: "integer", nullable: true }]);
  state.schema = model.schema_name;
  state.table = model.table_name;
  await client.bucket(owner, state.project.id, "documents");
  state.rowIds = {};
  for (const [label, count] of [["owner", 4], ["admin", 3], ["editor", 2]]) {
    const inserted = await client.request(`/api/projects/${state.project.id}/data/items`, {
      method: "POST", token: state.people[label].token, body: { rows: Array.from({ length: count }, (_, index) => ({ title: `${label} row ${index}`, n: index })) }
    });
    assert.equal(inserted.status, 201);
    state.rowIds[label] = inserted.payload.data[0].id;
  }
  state.files = { "owner/plan.txt": Buffer.from(`owner plan ${crypto.randomUUID()}`), "editor/notes.txt": Buffer.from(`editor notes ${crypto.randomUUID()}`) };
  assert.equal((await client.upload(owner, state.project.id, "documents", "owner/plan.txt", state.files["owner/plan.txt"], "text/plain")).status, 201);
  assert.equal((await client.upload(state.people.editor, state.project.id, "documents", "editor/notes.txt", state.files["editor/notes.txt"], "text/plain")).status, 201);

  const backup = await client.request(`/api/projects/${state.project.id}/backups`, { method: "POST", token: owner.token });
  assert.equal(backup.status, 201, JSON.stringify(backup.payload));
  state.preUpgradeBackup = backup.payload.backup.id;
  state.preUpgradeRows = (await client.request(`/api/projects/${state.project.id}/data/items?limit=500`, { token: owner.token })).payload.data.length;

  state.writesBefore = await writes("before");
  state.readsBefore = await reads();
  state.policiesBefore = await modelPolicies(state.schema, state.table);
  assert.match(state.policiesBefore, /has_project_role\(project_id/, "the 0016 model table checks the role per row");
  note({ step: "populated at 0016", members: ROLES.length, rows_at_backup: state.preUpgradeRows, files: 2, pre_upgrade_backup: state.preUpgradeBackup });
});

test("the in-place upgrade applies only the new migrations and converts existing model tables", async () => {
  const all = (await fs.readdir(path.join(repositoryRoot, "migrations"))).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const added = all.filter(name => name.slice(0, 4) > FROM);
  assert.ok(added.includes("0017_statement_level_project_role.sql") && added.includes("0018_cached_project_role_lookup.sql"));
  await env.stopApp();
  await addMigrationsToCodeVolume(run.runId, added);
  const migrated = await env.operator(["scripts/migrate.mjs"]);
  assert.match(migrated.stdout, new RegExp(`Migrations complete: ${added.length} applied\\.`));
  await env.restartStoppedApp();
  client = createClient(env.url, { mailApi: env.mailApi });
  const policies = await modelPolicies(state.schema, state.table);
  assert.doesNotMatch(policies, /has_project_role\(/, "the existing model table no longer checks the role per row");
  assert.equal((policies.match(/current_project_role\(\)/g) || []).length >= 4, true);
  const language = await env.psql("SELECT l.lanname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.proname = 'current_project_role'");
  assert.equal(language, "plpgsql");
  note({ step: "upgrade", migrations_applied: added, service_restarted: true, existing_model_table_converted: true });
});

test("after the upgrade every member sees and may change exactly what they could before", async () => {
  const readsAfter = await reads();
  assert.deepEqual(readsAfter, state.readsBefore);
  const writesAfter = await writes("after");
  assert.deepEqual(writesAfter, state.writesBefore);
  // The role semantics themselves (not only "unchanged"): spot checks against the documented matrix.
  assert.equal(writesAfter.viewer.insert, 403);
  assert.equal(writesAfter.outsider.insert, 404);
  assert.equal(writesAfter.editor.update_owners_row, 404);
  assert.equal(writesAfter.admin.update_owners_row, 403);
  assert.equal(writesAfter.owner.update_own_row, 200);
  assert.equal(state.readsBefore.viewer.visible_rows.length, 0, "a viewer sees only rows they own");
  assert.equal(state.readsBefore.editor.owner_file, 404, "an editor cannot read another member's file");
  note({ step: "authorization unchanged", reads: readsAfter, writes: writesAfter });
});

test("a project backup taken before the upgrade restores after it, with the current policies", async () => {
  const { owner } = state.people;
  const restored = await client.request(`/api/project-backups/${state.preUpgradeBackup}/restore`, { method: "POST", token: owner.token, body: { mode: "new_project", name: "Upgrade tenant (restored)" } });
  assert.equal(restored.status, 201, JSON.stringify(restored.payload));
  const projectId = restored.payload.restore.project_id;
  const rows = await client.request(`/api/projects/${projectId}/data/items?limit=500`, { token: owner.token });
  assert.equal(rows.status, 200);
  assert.equal(rows.payload.data.length, state.preUpgradeRows);
  for (const [key, content] of Object.entries(state.files)) {
    const file = await client.download(owner.token, projectId, "documents", key);
    assert.equal(file.status, 200);
    assert.equal(file.sha256, sha256(content));
  }
  const schema = `feltus_p_${projectId.replaceAll("-", "")}`;
  const policies = await modelPolicies(schema, state.table);
  assert.doesNotMatch(policies, /has_project_role\(/);
  const outsider = await client.request(`/api/projects/${projectId}/data/items`, { token: state.people.outsider.token });
  assert.notEqual(outsider.status, 200, "the restored project is not readable by non-members");
  note({ step: "pre-upgrade archive restored", project_id: projectId, rows: rows.payload.data.length, files_verified: 2 });

  const fresh = await client.request(`/api/projects/${state.project.id}/backups`, { method: "POST", token: owner.token });
  assert.equal(fresh.status, 201);
  const freshRestore = await client.request(`/api/project-backups/${fresh.payload.backup.id}/restore`, { method: "POST", token: owner.token, body: { mode: "new_project", name: "Upgrade tenant (post-upgrade backup)" } });
  assert.equal(freshRestore.status, 201, JSON.stringify(freshRestore.payload));
  note({ step: "post-upgrade archive restored", project_id: freshRestore.payload.restore.project_id });
});
