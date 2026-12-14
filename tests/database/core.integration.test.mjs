import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createDatabase, createMigrationPool } from "../../src/database/pool.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeIdentifier = value => {
  assert.match(value, /^[a-z][a-z0-9_]{0,62}$/);
  return `"${value}"`;
};

function fakePasswordHash() {
  return `scrypt$16384$8$1$${crypto.randomBytes(16).toString("hex")}$${crypto.randomBytes(32).toString("hex")}`;
}

async function createVerifiedUser(database, sequence) {
  const email = `base-test-${sequence}-${crypto.randomUUID()}@example.test`;
  const passwordHash = fakePasswordHash();
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  return database.withTransaction({}, async client => {
    const inserted = await client.query("SELECT feltus_base.create_user($1, $2) AS id", [email, passwordHash]);
    const userId = inserted.rows[0].id;
    await client.query(
      "SELECT feltus_base.issue_auth_token($1, $2, $3, now() + interval '1 hour')",
      [userId, "email_verification", tokenHash]
    );
    const verified = await client.query("SELECT * FROM feltus_base.verify_email($1)", [tokenHash]);
    assert.equal(verified.rows[0]?.user_id, userId);
    return { id: userId, email, passwordHash };
  });
}

test("PostgreSQL tenant context, RLS, roles, transactions, sessions and project model boundaries", async () => {
  const database = createDatabase();
  const adminPool = createMigrationPool();
  const users = [];
  const projects = [];
  const schemas = [];
  try {
    assert.equal(await database.healthCheck(), true, "runtime pool must reach PostgreSQL");
    users.push(await createVerifiedUser(database, "a"));
    users.push(await createVerifiedUser(database, "b"));
    users.push(await createVerifiedUser(database, "outsider"));

    const sessionToken = crypto.randomBytes(32).toString("hex");
    const sessionHash = crypto.createHash("sha256").update(sessionToken).digest("hex");
    const session = await database.withTransaction({}, async client => {
      const created = await client.query(
        "SELECT * FROM feltus_base.create_session($1, $2, now() + interval '1 hour')",
        [users[0].id, sessionHash]
      );
      const read = await client.query("SELECT * FROM feltus_base.read_session($1)", [sessionHash]);
      assert.equal(read.rows[0]?.user_id, users[0].id);
      assert.equal(read.rows[0]?.email, users[0].email);
      return created.rows[0];
    });
    assert.ok(UUID.test(session.session_id));

    for (const [index, user] of users.slice(0, 2).entries()) {
      const project = await database.withUserTransaction({ userId: user.id }, async client => {
        const result = await client.query("SELECT * FROM feltus_base.create_project($1)", [`Project ${index === 0 ? "A" : "B"}`]);
        return { id: result.rows[0].project_id, name: result.rows[0].project_name };
      });
      projects.push(project);
      schemas.push(`feltus_p_${project.id.replaceAll("-", "")}`);
    }

    const model = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      async client => {
        const result = await client.query(
          "SELECT * FROM feltus_base.create_model($1, $2::jsonb)",
          ["records", JSON.stringify([
            { name: "label", type: "text", nullable: false },
            { name: "category_id", type: "uuid", nullable: true }
          ])]
        );
        return result.rows[0];
      }
    );
    assert.equal(model.schema_name, schemas[0]);
    assert.equal(model.table_name, "m_records");

    const categoryModel = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      async client => {
        const result = await client.query(
          "SELECT * FROM feltus_base.create_model($1, $2::jsonb)",
          ["categories", JSON.stringify([{ name: "name", type: "text", nullable: false }])]
        );
        return result.rows[0];
      }
    );
    const relationship = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(
        "SELECT * FROM feltus_base.create_relationship($1, $2, $3, $4, $5)",
        [model.model_id, "category_id", categoryModel.model_id, "many_to_one", "restrict"]
      )
    );
    assert.equal(relationship.rows[0].source_model_id, model.model_id);
    const categoryTable = `${safeIdentifier(categoryModel.schema_name)}.${safeIdentifier(categoryModel.table_name)}`;
    const insertedCategory = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(`INSERT INTO ${categoryTable}(owner_user_id, name) VALUES ($1, $2) RETURNING id`, [users[0].id, "general"])
    );
    const categoryId = insertedCategory.rows[0].id;

    const schemaTable = `${safeIdentifier(model.schema_name)}.${safeIdentifier(model.table_name)}`;
    const rowId = crypto.randomUUID();
    await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(
        `INSERT INTO ${schemaTable}(id, owner_user_id, label, category_id) VALUES ($1, $2, $3, $4)`,
        [rowId, users[0].id, "value with ' SQL-like text; still data", categoryId]
      )
    );

    await assert.rejects(
      database.withProjectTransaction(
        { userId: users[0].id, projectId: projects[0].id },
        client => client.query(`INSERT INTO ${schemaTable}(owner_user_id, label, category_id) VALUES ($1, $2, $3)`, [users[0].id, "bad reference", crypto.randomUUID()])
      ),
      error => error.code === "23503",
      "relationships are enforced by a real PostgreSQL foreign key"
    );

    const ownerRead = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(`SELECT id, label FROM ${schemaTable} WHERE id = $1`, [rowId])
    );
    assert.equal(ownerRead.rows.length, 1);
    assert.equal(ownerRead.rows[0].label, "value with ' SQL-like text; still data");

    const relationJoin = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(
        `SELECT record.label, category.name FROM ${schemaTable} AS record JOIN ${categoryTable} AS category ON category.id = record.category_id WHERE record.id = $1`,
        [rowId]
      )
    );
    assert.deepEqual(relationJoin.rows[0], { label: "value with ' SQL-like text; still data", name: "general" });

    const foreignProjectRead = await database.withProjectTransaction(
      { userId: users[1].id, projectId: projects[1].id },
      client => client.query(`SELECT id FROM ${schemaTable} WHERE id = $1`, [rowId])
    );
    assert.equal(foreignProjectRead.rows.length, 0, "a different project context cannot read this tenant's row");

    const outsiderRead = await database.withProjectTransaction(
      { userId: users[2].id, projectId: projects[0].id },
      client => client.query(`SELECT id FROM ${schemaTable} WHERE id = $1`, [rowId])
    );
    assert.equal(outsiderRead.rows.length, 0, "a non-member cannot read project data");

    const controlPlaneRead = await database.withUserTransaction({ userId: users[1].id }, client =>
      client.query("SELECT id FROM feltus_base.projects WHERE id = $1", [projects[0].id])
    );
    assert.equal(controlPlaneRead.rows.length, 0, "project list RLS hides other tenants");

    await adminPool.query(
      "INSERT INTO feltus_base.project_memberships(project_id, user_id, role) VALUES ($1, $2, 'viewer')",
      [projects[0].id, users[1].id]
    );
    const bucket = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query("INSERT INTO feltus_base.storage_buckets(project_id, name) VALUES ($1, $2) RETURNING id", [projects[0].id, "private-assets"])
    );
    const viewerRead = await database.withProjectTransaction(
      { userId: users[1].id, projectId: projects[0].id },
      client => client.query("SELECT name FROM feltus_base.storage_buckets WHERE id = $1", [bucket.rows[0].id])
    );
    assert.equal(viewerRead.rows.length, 1, "project viewers may inspect bucket metadata");
    const viewerDelete = await database.withProjectTransaction(
      { userId: users[1].id, projectId: projects[0].id },
      client => client.query("DELETE FROM feltus_base.storage_buckets WHERE id = $1", [bucket.rows[0].id])
    );
    assert.equal(viewerDelete.rowCount, 0, "project viewers cannot delete storage buckets");
    await assert.rejects(
      database.withProjectTransaction(
        { userId: users[1].id, projectId: projects[0].id },
        client => client.query("INSERT INTO feltus_base.storage_buckets(project_id, name) VALUES ($1, $2)", [projects[0].id, "viewer-write"])
      ),
      error => error.code === "42501",
      "project viewers cannot create buckets"
    );

    const pepper = process.env.BASE_SERVICE_KEY_PEPPER;
    assert.ok(typeof pepper === "string" && pepper.length >= 32);
    const rawKey = `fb_srv_${crypto.randomBytes(24).toString("hex")}`;
    const keyPrefix = rawKey.slice(0, 15);
    const keyHash = crypto.createHmac("sha256", pepper).update(rawKey).digest("hex");
    const apiKey = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(
        "SELECT * FROM feltus_base.create_api_key($1, $2, $3, $4, $5, $6::text[], NULL)",
        [projects[0].id, "integration service", "service", keyPrefix, keyHash, ["*"]]
      )
    );
    assert.equal(apiKey.rows[0].key_prefix, keyPrefix);
    const keyAuth = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.authenticate_api_key($1)", [keyHash]));
    assert.equal(keyAuth.rows[0].project_id, projects[0].id);
    assert.equal(keyAuth.rows[0].owner_user_id, users[0].id);
    const keyRevocation = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query("SELECT feltus_base.revoke_api_key($1, $2) AS revoked", [projects[0].id, apiKey.rows[0].key_id])
    );
    assert.equal(keyRevocation.rows[0].revoked, true);
    const revokedKey = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.authenticate_api_key($1)", [keyHash]));
    assert.equal(revokedKey.rows.length, 0, "revoked service credentials cannot authenticate");

    const restrictedRole = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query("SELECT current_user AS role_name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
    );
    assert.equal(restrictedRole.rows[0].role_name, "feltus_base_runtime");
    assert.equal(restrictedRole.rows[0].rolsuper, false);
    assert.equal(restrictedRole.rows[0].rolbypassrls, false);

    const adminRole = safeIdentifier(process.env.BASE_POSTGRES_USER || "feltus_base");
    await assert.rejects(
      database.withProjectTransaction(
        { userId: users[0].id, projectId: projects[0].id },
        client => client.query(`SET LOCAL ROLE ${adminRole}`)
      ),
      error => error.code === "42501",
      "the runtime login cannot assume the database owner role"
    );

    await assert.rejects(
      database.withProjectTransaction(
        { userId: users[0].id, projectId: projects[0].id },
        client => client.query("SELECT * FROM feltus_base.create_model($1, $2::jsonb)", ["unsafe", JSON.stringify([{ name: "x;drop_table", type: "text" }])])
      ),
      error => error.code === "22023",
      "invalid model identifiers are rejected before dynamic SQL"
    );

    await assert.rejects(
      database.withProjectTransaction({ userId: users[0].id, projectId: projects[0].id }, async client => {
        await client.query(`INSERT INTO ${schemaTable}(owner_user_id, label) VALUES ($1, $2)`, [users[0].id, "rolled back"]);
        throw new Error("force transaction rollback");
      }),
      /force transaction rollback/
    );
    const rolledBack = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(`SELECT id FROM ${schemaTable} WHERE label = $1`, ["rolled back"])
    );
    assert.equal(rolledBack.rows.length, 0, "callback failure rolls the transaction back");

    await Promise.all(Array.from({ length: 20 }, () => database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query(`SELECT count(*)::integer AS row_count FROM ${schemaTable}`)
    )));

    const leakedContext = await database.withTransaction({}, client =>
      client.query("SELECT current_setting('feltus_base.project_id', true) AS project_id")
    );
    assert.notEqual(leakedContext.rows[0]?.project_id, projects[0].id, "tenant context is transaction-local and cannot leak across pooled requests");

    const nextToken = crypto.randomBytes(32).toString("hex");
    const nextHash = crypto.createHash("sha256").update(nextToken).digest("hex");
    const rotated = await database.withTransaction({}, client => client.query(
      "SELECT * FROM feltus_base.rotate_session($1, $2, now() + interval '1 hour')",
      [sessionHash, nextHash]
    ));
    assert.equal(rotated.rows[0]?.user_id, users[0].id);
    const revokedRead = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.read_session($1)", [sessionHash]));
    assert.equal(revokedRead.rows.length, 0, "rotation revokes the previous session token");
    const rotatedRead = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.read_session($1)", [nextHash]));
    assert.equal(rotatedRead.rows[0]?.user_id, users[0].id, "rotated token remains active");

    const replay = await database.withTransaction({}, client => client.query(
      "SELECT * FROM feltus_base.rotate_session($1, $2, now() + interval '1 hour')",
      [sessionHash, crypto.randomBytes(32).toString("hex")]
    ));
    assert.equal(replay.rows.length, 0, "a consumed refresh token cannot be reused");
    const replayRevokedDescendant = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.read_session($1)", [nextHash]));
    assert.equal(replayRevokedDescendant.rows.length, 0, "refresh-token replay revokes the whole session family");

    const cappedTokenHash = crypto.createHash("sha256").update(crypto.randomBytes(32)).digest("hex");
    await database.withTransaction({}, client => client.query(
      "SELECT * FROM feltus_base.create_session($1, $2, now() + interval '30 days')",
      [users[0].id, cappedTokenHash]
    ));
    const sessionCap = await adminPool.query(
      "SELECT absolute_expires_at <= created_at + interval '90 days' AS capped FROM feltus_base.auth_sessions WHERE token_hash = $1",
      [cappedTokenHash]
    );
    assert.equal(sessionCap.rows[0]?.capped, true, "new session families have a fixed 90-day absolute expiration");
    await adminPool.query(
      "UPDATE feltus_base.auth_sessions SET expires_at = now() - interval '1 second', absolute_expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [cappedTokenHash]
    );
    const beyondAbsoluteCap = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.read_session($1)", [cappedTokenHash]));
    assert.equal(beyondAbsoluteCap.rows.length, 0, "expired absolute session caps are enforced during authentication");

    const profile = await database.withUserTransaction({ userId: users[0].id }, client =>
      client.query("SELECT user_id, display_name FROM feltus_base.user_profiles WHERE user_id = $1", [users[0].id])
    );
    assert.equal(profile.rows[0]?.user_id, users[0].id, "registration creates an RLS-protected profile");
    const profileUpdate = await database.withUserTransaction({ userId: users[0].id }, client =>
      client.query("UPDATE feltus_base.user_profiles SET display_name = $2 WHERE user_id = $1 RETURNING display_name", [users[0].id, "Project Owner"])
    );
    assert.equal(profileUpdate.rows[0]?.display_name, "Project Owner");

    await assert.rejects(
      database.withProjectTransaction(
        { userId: users[0].id, projectId: projects[0].id },
        client => client.query("SELECT * FROM feltus_base.create_relationship($1, $2, $3, $4, $5)", [model.model_id, "category_id", categoryModel.model_id, "many_to_one", "restrict"])
      ),
      error => error.code === "23505",
      "duplicate foreign-key definitions are rejected"
    );

    const deletionConfirmation = await database.withProjectTransaction(
      { userId: users[0].id, projectId: projects[0].id },
      client => client.query("SELECT feltus_base.request_project_deletion($1, $2) AS queued", [projects[0].id, projects[0].name])
    );
    assert.equal(deletionConfirmation.rows[0].queued, true, "project deletion is a confirmed soft-delete request");
    const hiddenDeletingProject = await database.withUserTransaction({ userId: users[0].id }, client =>
      client.query("SELECT id FROM feltus_base.projects WHERE id = $1", [projects[0].id])
    );
    assert.equal(hiddenDeletingProject.rows.length, 0, "deleting projects stop serving tenant API reads");
  } finally {
    for (const schema of schemas) {
      if (!/^feltus_p_[a-f0-9]{32}$/.test(schema)) continue;
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    if (projects.length) {
      await adminPool.query("DELETE FROM feltus_base.projects WHERE id = ANY($1::uuid[])", [projects.map(project => project.id)]).catch(() => {});
    }
    if (users.length) {
      await adminPool.query("DELETE FROM feltus_base.users WHERE id = ANY($1::uuid[])", [users.map(user => user.id)]).catch(() => {});
    }
    await Promise.all([database.close(), adminPool.end()]);
  }
});
