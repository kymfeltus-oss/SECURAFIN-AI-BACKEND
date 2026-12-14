import assert from "node:assert/strict";
import crypto from "node:crypto";

export const quietLogger = Object.freeze({ error() {}, info() {}, warn() {} });

export function quoteIdentifier(value) {
  assert.match(value, /^[a-z][a-z0-9_]{0,62}$/);
  return `"${value}"`;
}

function testPasswordHash() {
  return `scrypt$16384$8$1$${crypto.randomBytes(16).toString("hex")}$${crypto.randomBytes(32).toString("hex")}`;
}

/** Creates verified accounts, projects and models through the same SECURITY DEFINER functions the API uses. */
export function createFixtures(database, admin) {
  const users = [];
  const projects = [];

  async function user(label) {
    const email = `base-fixture-${label}-${crypto.randomUUID()}@example.test`;
    const tokenHash = crypto.createHash("sha256").update(crypto.randomBytes(32)).digest("hex");
    const id = await database.withTransaction({}, async client => {
      const created = await client.query("SELECT feltus_base.create_user($1, $2) AS id", [email, testPasswordHash()]);
      await client.query("SELECT feltus_base.issue_auth_token($1, 'email_verification', $2, now() + interval '1 hour')", [created.rows[0].id, tokenHash]);
      const verified = await client.query("SELECT * FROM feltus_base.verify_email($1)", [tokenHash]);
      assert.equal(verified.rows[0]?.user_id, created.rows[0].id);
      return created.rows[0].id;
    });
    users.push(id);
    return { id, email };
  }

  async function project(owner, name = `Fixture ${crypto.randomUUID().slice(0, 8)}`) {
    const row = await database.withUserTransaction({ userId: owner.id }, async client =>
      (await client.query("SELECT * FROM feltus_base.create_project($1)", [name])).rows[0]
    );
    projects.push(row.project_id);
    return { id: row.project_id, name: row.project_name, schema: `feltus_p_${row.project_id.replaceAll("-", "")}` };
  }

  async function model(owner, projectRecord, name, columns) {
    return database.withProjectTransaction({ userId: owner.id, projectId: projectRecord.id }, async client =>
      (await client.query("SELECT * FROM feltus_base.create_model($1, $2::jsonb)", [name, JSON.stringify(columns)])).rows[0]
    );
  }

  async function cleanup() {
    for (const projectId of projects) {
      const schema = `feltus_p_${projectId.replaceAll("-", "")}`;
      if (/^feltus_p_[a-f0-9]{32}$/.test(schema)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    if (projects.length) await admin.query("DELETE FROM feltus_base.projects WHERE id = ANY($1::uuid[])", [projects]);
    if (users.length) await admin.query("DELETE FROM feltus_base.users WHERE id = ANY($1::uuid[])", [users]);
  }

  function trackProject(projectId) {
    assert.match(projectId, /^[0-9a-f-]{36}$/);
    projects.push(projectId);
  }

  return { user, project, model, trackProject, cleanup };
}

export async function waitFor(condition, label, { timeoutMs = 10000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
