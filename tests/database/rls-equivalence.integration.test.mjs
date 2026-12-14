// Migration 0017 rewrote the project-scoped RLS policies so the caller's project role is evaluated once per
// statement instead of once per row. This test proves the rewrite grants exactly what the earlier policies
// granted: every rewritten policy expression is evaluated beside the pre-0017 expression for every combination
// of actor, current project and project state (active, suspended, deleting, pre-deletion backup, replacement
// restore fence), over rows of the current project, another project and an unknown project, with every kind of
// row owner. It also checks enforcement as feltus_base_runtime (row visibility and inserts) in each state.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createDatabase, createMigrationPool } from "../../src/database/pool.js";
import { createFixtures, quietLogger, quoteIdentifier } from "../support/database-fixtures.mjs";

const CP = "feltus_base.current_project_id()";
const UID = "feltus_base.current_user_id()";
const ADMIN = ["owner", "admin"];
const WRITER = ["owner", "admin", "editor"];
const role = roles => roles ? `feltus_base.has_project_role(project_id, ${UID}, ARRAY[${roles.map(name => `'${name}'`).join(", ")}])` : `feltus_base.has_project_role(project_id, ${UID})`;

// The policies as migrations 0001-0016 defined them.
const BEFORE = {
  member: `(project_id = ${CP} AND ${role()})`,
  admin: `(project_id = ${CP} AND ${role(ADMIN)})`,
  writer: `(project_id = ${CP} AND ${role(WRITER)})`,
  ownedRead: `(project_id = ${CP} AND ${role()} AND (owner_user_id = ${UID} OR ${role(ADMIN)}))`,
  ownedWrite: `(project_id = ${CP} AND ${role(WRITER)} AND (owner_user_id = ${UID} OR ${role(ADMIN)}))`,
  ownedCheck: `(project_id = ${CP} AND owner_user_id = ${UID} AND ${role(WRITER)})`,
  columns: `(EXISTS (SELECT 1 FROM feltus_base.models AS model WHERE model.id = model_columns.model_id AND model.project_id = ${CP} AND feltus_base.has_project_role(model.project_id, ${UID})))`
};

const CONTROL_PLANE = [
  ["audit_events", "audit_events_member_read", { using: "member" }],
  ["backups", "backups_admin_read", { using: "admin" }],
  ["project_migrations", "project_migrations_admin_read", { using: "admin" }],
  ["models", "models_member_read", { using: "member" }],
  ["model_columns", "model_columns_member_read", { using: "columns" }],
  ["model_relationships", "model_relationships_member_read", { using: "member" }],
  ["storage_buckets", "storage_buckets_member_read", { using: "member" }],
  ["storage_buckets", "storage_buckets_writer_insert", { check: "writer" }],
  ["storage_buckets", "storage_buckets_writer_update", { using: "writer", check: "writer" }],
  ["storage_buckets", "storage_buckets_writer_delete", { using: "writer" }],
  ["storage_objects", "storage_objects_member_read", { using: "ownedRead" }],
  ["storage_objects", "storage_objects_writer_insert", { check: "ownedCheck" }],
  ["storage_objects", "storage_objects_writer_update", { using: "ownedWrite", check: "ownedCheck" }],
  ["storage_objects", "storage_objects_writer_delete", { using: "ownedWrite" }]
];
const MODEL_TABLE = [
  ["member_select", { using: "ownedRead" }],
  ["member_insert", { check: "ownedCheck" }],
  ["member_update", { using: "ownedWrite", check: "ownedCheck" }],
  ["member_delete", { using: "ownedWrite" }]
];

test("0017–0020 statement-level project role policies grant exactly what the per-row policies granted", async () => {
  const database = createDatabase({ logger: quietLogger });
  const adminPool = createMigrationPool();
  const admin = await adminPool.connect();
  const fixtures = createFixtures(database, admin);
  try {
    const owner = await fixtures.user("rls-owner");
    const projectA = await fixtures.project(owner, "RLS equivalence A");
    const people = { owner };
    for (const label of ["admin", "editor", "viewer", "suspended", "invited", "outsider"]) people[label] = await fixtures.user(`rls-${label}`);
    const projectB = await fixtures.project(people.outsider, "RLS equivalence B");
    for (const [label, roleName, status] of [["admin", "admin", "active"], ["editor", "editor", "active"], ["viewer", "viewer", "active"], ["suspended", "editor", "suspended"], ["invited", "admin", "invited"]]) {
      await admin.query("INSERT INTO feltus_base.project_memberships(project_id, user_id, role, status) VALUES ($1, $2, $3, $4)", [projectA.id, people[label].id, roleName, status]);
    }
    const modelA = await fixtures.model(owner, projectA, "items", [{ name: "title", type: "text", nullable: false }]);
    const modelB = await fixtures.model(people.outsider, projectB, "items", [{ name: "title", type: "text", nullable: false }]);
    const tableA = `${quoteIdentifier(modelA.schema_name)}.${quoteIdentifier(modelA.table_name)}`;
    const tableB = `${quoteIdentifier(modelB.schema_name)}.${quoteIdentifier(modelB.table_name)}`;
    const unknown = crypto.randomUUID();
    for (const person of Object.values(people)) {
      await admin.query(`INSERT INTO ${tableA} (title, owner_user_id) VALUES ($1, $2)`, [`row of ${person.email}`, person.id]);
    }
    await admin.query(`INSERT INTO ${tableB} (title, owner_user_id) VALUES ('row of B', $1)`, [people.outsider.id]);

    // The rewritten policies, as PostgreSQL stores them.
    const stored = new Map();
    const policies = await admin.query(
      "SELECT schemaname, tablename, policyname, qual, with_check FROM pg_catalog.pg_policies WHERE (schemaname = 'feltus_base' AND tablename = ANY($1)) OR (schemaname = $2 AND tablename = $3)",
      [[...new Set(CONTROL_PLANE.map(([table]) => table))], modelA.schema_name, modelA.table_name]
    );
    for (const row of policies.rows) stored.set(`${row.schemaname}.${row.tablename}.${row.policyname}`, row);
    const cases = [
      ...CONTROL_PLANE.map(([table, name, fields]) => ({ key: `feltus_base.${table}.${name}`, table, fields })),
      ...MODEL_TABLE.map(([name, fields]) => ({ key: `${modelA.schema_name}.${modelA.table_name}.${name}`, table: "model", fields }))
    ];
    assert.equal(policies.rows.length, cases.length, "every project-scoped policy is covered and no policy was added or removed");
    for (const entry of cases) {
      const row = stored.get(entry.key);
      assert.ok(row, `${entry.key} exists`);
      for (const [field, column] of [["using", "qual"], ["check", "with_check"]]) {
        if (!entry.fields[field]) { assert.equal(row[column], null, `${entry.key} has no ${field} expression`); continue; }
        assert.match(row[column], /current_project_role\(\)/, `${entry.key} ${field} uses the statement-level role`);
        assert.doesNotMatch(row[column], /has_project_role\(/, `${entry.key} ${field} no longer calls the per-row check`);
        assert.ok((row[column].match(/current_project_role\(\)/g) || []).length <= 2,
          `${entry.key} ${field} keeps role checks statement-constant instead of per-row`);
      }
    }
    const unchanged = await admin.query("SELECT tablename, qual FROM pg_catalog.pg_policies WHERE schemaname = 'feltus_base' AND tablename IN ('projects', 'project_memberships') ORDER BY tablename");
    assert.deepEqual(unchanged.rows.map(row => row.tablename), ["project_memberships", "projects"]);
    for (const row of unchanged.rows) assert.match(row.qual, /has_project_role\(/, `${row.tablename} keeps its per-row check (the project varies by row)`);

    const ownerIds = [...Object.values(people).map(person => person.id), unknown];
    const rowValues = [projectA.id, projectB.id, unknown].flatMap(projectId => ownerIds.map(ownerId => `('${projectId}'::uuid, '${ownerId}'::uuid)`)).join(", ");
    const modelValues = [modelA.model_id, modelB.model_id, unknown].map(id => `('${id}'::uuid)`).join(", ");
    const roleSets = ["NULL::text[]", "ARRAY['owner']", "ARRAY['owner', 'admin']", "ARRAY['owner', 'admin', 'editor']", "ARRAY['viewer']", "ARRAY['owner', 'admin', 'editor', 'viewer']"];

    const backup = (await admin.query("INSERT INTO feltus_base.backups(project_id, status, created_by) VALUES ($1, 'verified', $2) RETURNING id", [projectA.id, owner.id])).rows[0].id;
    const restoreId = crypto.randomUUID();
    const STATES = [
      { name: "active", setup: [] },
      { name: "suspended", setup: [["UPDATE feltus_base.projects SET status = 'suspended' WHERE id = $1", [projectA.id]]] },
      { name: "deleting", setup: [["UPDATE feltus_base.projects SET status = 'deleting' WHERE id = $1", [projectA.id]]] },
      { name: "deleting, pre-deletion backup", deletionBackup: true, setup: [["UPDATE feltus_base.projects SET status = 'deleting' WHERE id = $1", [projectA.id]]] },
      { name: "restore fence, other transaction", setup: fence("running") },
      { name: "restore fence, the restore's own transaction", restoreId, setup: fence("running") },
      { name: "restore fence, finished restore", restoreId, setup: fence("completed") }
    ];
    function fence(status) {
      return [
        ["INSERT INTO feltus_base.project_restores(id, backup_id, requested_by, mode, target_project_id, status) VALUES ($1, $2, $3, 'replace', $4, $5)", [restoreId, backup, owner.id, projectA.id, status]],
        ["INSERT INTO feltus_base_private.project_write_fences(project_id, restore_id) VALUES ($1, $2)", [projectA.id, restoreId]]
      ];
    }
    const actors = [...Object.entries(people).map(([label, person]) => [label, person.id]), ["unknown user", unknown], ["no user", ""]];
    const contexts = [["project A", projectA.id], ["project B", projectB.id], ["no project", ""]];

    let evaluations = 0;
    let enforcementChecks = 0;
    const grants = new Map();
    await admin.query("BEGIN");
    try {
      for (const state of STATES) {
        await admin.query("SAVEPOINT state");
        for (const [sql, params] of state.setup) await admin.query(sql, params);
        for (const [actorLabel, actorId] of actors) {
          for (const [contextLabel, contextId] of contexts) {
            await admin.query(
              "SELECT set_config('feltus_base.user_id', $1, true), set_config('feltus_base.project_id', $2, true), set_config('feltus_base.deletion_backup', $3, true), set_config('feltus_base.restore_id', $4, true)",
              [actorId, contextId, state.deletionBackup ? "true" : "", state.restoreId || ""]
            );
            const where = `${state.name} / ${actorLabel} / ${contextLabel}`;

            // current_project_role() against has_project_role for every role set.
            const roles = await admin.query(`SELECT roles::text AS roles,
                COALESCE(feltus_base.has_project_role(${CP}, ${UID}, roles), false) AS before,
                COALESCE(CASE WHEN roles IS NULL THEN feltus_base.current_project_role() IS NOT NULL ELSE feltus_base.current_project_role() = ANY (roles) END, false) AS after
              FROM (VALUES ${roleSets.map(value => `(${value})`).join(", ")}) AS role_set(roles)`);
            for (const row of roles.rows) assert.equal(row.after, row.before, `role ${row.roles}: ${where}`);
            evaluations += roles.rows.length;

            // Every rewritten policy expression against its pre-0017 form.
            for (const entry of cases) {
              const row = stored.get(entry.key);
              for (const [field, column] of [["using", "qual"], ["check", "with_check"]]) {
                if (!entry.fields[field]) continue;
                const source = entry.table === "model_columns" ? `(VALUES ${modelValues}) AS model_columns(model_id)` : `(VALUES ${rowValues}) AS candidate(project_id, owner_user_id)`;
                const result = await admin.query(`SELECT COALESCE((${BEFORE[entry.fields[field]]}), false) AS before, COALESCE((${row[column]}), false) AS after FROM ${source}`);
                for (const [index, values] of result.rows.entries()) {
                  assert.equal(values.after, values.before, `${entry.key} ${field}, candidate ${index}: ${where}`);
                  if (values.after) grants.set(`${entry.key} ${field}`, (grants.get(`${entry.key} ${field}`) || 0) + 1);
                }
                evaluations += result.rows.length;
              }
            }

            // Enforcement as the service role: visible rows and an insert of an own row, in the current project.
            if (contextId === projectA.id) {
              const expected = (await admin.query(`SELECT id FROM ${tableA} WHERE COALESCE(${BEFORE.ownedRead}, false) ORDER BY id`)).rows.map(row => row.id);
              const mayInsert = (await admin.query(`SELECT COALESCE((SELECT ${BEFORE.ownedCheck} FROM (SELECT $1::uuid AS project_id, NULLIF($2, '')::uuid AS owner_user_id) AS candidate), false) AS allowed`, [projectA.id, actorId])).rows[0].allowed;
              await admin.query("SAVEPOINT enforcement");
              await admin.query("SET LOCAL ROLE feltus_base_runtime");
              const visible = (await admin.query(`SELECT id FROM ${tableA} ORDER BY id`)).rows.map(row => row.id);
              const crossProject = (await admin.query(`SELECT count(*)::integer AS count FROM ${tableB}`)).rows[0].count;
              let inserted = false;
              if (actorId && actorId !== unknown) {
                await admin.query("SAVEPOINT attempt");
                try {
                  await admin.query(`INSERT INTO ${tableA} (title, owner_user_id) VALUES ('probe', $1)`, [actorId]);
                  inserted = true;
                  await admin.query("RELEASE SAVEPOINT attempt");
                } catch (error) {
                  assert.equal(error.code, "42501", `insert refusal is an RLS violation: ${where}`);
                  await admin.query("ROLLBACK TO SAVEPOINT attempt");
                }
              }
              await admin.query("ROLLBACK TO SAVEPOINT enforcement");
              await admin.query("RESET ROLE");
              assert.deepEqual(visible, expected, `visible rows: ${where}`);
              assert.equal(crossProject, 0, `another project's rows stay hidden: ${where}`);
              if (actorId && actorId !== unknown) assert.equal(inserted, mayInsert, `insert allowed: ${where}`);
              enforcementChecks++;
            }
          }
        }
        await admin.query("ROLLBACK TO SAVEPOINT state");
      }
    } finally {
      await admin.query("ROLLBACK");
    }
    // The matrix exercises both outcomes for every policy (a test where nothing is ever granted proves little).
    for (const entry of cases) {
      for (const field of ["using", "check"]) if (entry.fields[field]) assert.ok(grants.get(`${entry.key} ${field}`) > 0, `${entry.key} ${field} grants access somewhere in the matrix`);
    }
    assert.ok(evaluations > 10000, `evaluated ${evaluations} policy decisions`);
    assert.equal(enforcementChecks, STATES.length * actors.length);
  } finally {
    await fixtures.cleanup().catch(() => {});
    admin.release();
    await adminPool.end();
    await database.close();
  }
});
