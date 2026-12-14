import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createMigrationPool, createPool } from "../../src/database/pool.js";
import { migrate } from "../../scripts/migrate.mjs";
import { quietLogger } from "../support/database-fixtures.mjs";

// Runs every migration against a fresh, disposable database on the local PostgreSQL server, then drops it.
// The development database is never migrated or modified by this test.

const migrationRoot = path.resolve("migrations");
const TEMP_DATABASE = /^feltus_base_mtest_[a-f0-9]{12}$/;

async function migrationFiles() {
  const names = (await fs.readdir(migrationRoot)).filter(name => name.endsWith(".sql")).sort();
  return Promise.all(names.map(async name => ({
    name,
    checksum: crypto.createHash("sha256").update(await fs.readFile(path.join(migrationRoot, name))).digest("hex")
  })));
}

test("migrations apply once under concurrency, are idempotent, detect tampering, and leave a hardened schema", async () => {
  const databaseName = `feltus_base_mtest_${crypto.randomBytes(6).toString("hex")}`;
  assert.match(databaseName, TEMP_DATABASE);
  const env = { ...process.env, BASE_POSTGRES_DB: databaseName };
  const server = createMigrationPool({ logger: quietLogger });
  let inspector;
  try {
    await server.query(`CREATE DATABASE "${databaseName}"`);
    const files = await migrationFiles();

    const concurrent = await Promise.all([
      migrate({ pool: createPool({ env, role: "admin", logger: quietLogger }), logger: quietLogger }),
      migrate({ pool: createPool({ env, role: "admin", logger: quietLogger }), logger: quietLogger })
    ]);
    const appliedTogether = concurrent.flatMap(result => result.applied).sort();
    assert.deepEqual(appliedTogether, files.map(file => file.name), "the advisory lock lets exactly one runner apply each migration");

    const rerun = await migrate({ pool: createPool({ env, role: "admin", logger: quietLogger }), logger: quietLogger });
    assert.deepEqual(rerun.applied, [], "a second run applies nothing");

    inspector = createPool({ env, role: "admin", logger: quietLogger });
    const history = await inspector.query("SELECT name, trim(checksum) AS checksum FROM feltus_base_private.schema_migrations ORDER BY name");
    assert.deepEqual(history.rows, files, "history records every migration with its file checksum");

    const unprotected = await inspector.query(`
      SELECT c.relname FROM pg_class AS c
       WHERE c.relnamespace = 'feltus_base'::regnamespace AND c.relkind = 'r'
         AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
    assert.deepEqual(unprotected.rows, [], "every control-plane table has forced row-level security");

    const definerWithoutPath = await inspector.query(`
      SELECT p.proname FROM pg_proc AS p
       WHERE p.pronamespace = 'feltus_base'::regnamespace AND p.prosecdef
         AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}')) AS setting WHERE setting LIKE 'search_path=%')`);
    assert.deepEqual(definerWithoutPath.rows, [], "SECURITY DEFINER functions pin search_path");

    const publicExecutable = await inspector.query(`
      SELECT p.proname FROM pg_proc AS p
       WHERE p.pronamespace = 'feltus_base'::regnamespace AND has_function_privilege('public', p.oid, 'EXECUTE')`);
    assert.deepEqual(publicExecutable.rows, [], "PUBLIC cannot execute any FELTUS BASE function");

    const runtimeRole = await inspector.query(`
      SELECT rolsuper, rolbypassrls, rolcanlogin, rolinherit, rolcreaterole, rolcreatedb
        FROM pg_roles WHERE rolname = 'feltus_base_runtime'`);
    assert.deepEqual(runtimeRole.rows[0], { rolsuper: false, rolbypassrls: false, rolcanlogin: false, rolinherit: false, rolcreaterole: false, rolcreatedb: false });

    const directPrivileges = await inspector.query(`
      SELECT table_name, privilege FROM (VALUES
        ('feltus_base.users', 'SELECT'), ('feltus_base.users', 'UPDATE'),
        ('feltus_base.auth_sessions', 'SELECT'), ('feltus_base.auth_tokens', 'SELECT'),
        ('feltus_base.auth_rate_limits', 'SELECT'),
        ('feltus_base.project_api_keys', 'SELECT'), ('feltus_base.projects', 'INSERT'),
        ('feltus_base.project_memberships', 'INSERT'), ('feltus_base.audit_events', 'INSERT'),
        ('feltus_base.models', 'INSERT'), ('feltus_base_private.schema_migrations', 'SELECT')
      ) AS expected(table_name, privilege)
       WHERE has_table_privilege('feltus_base_runtime', table_name, privilege)`);
    assert.deepEqual(directPrivileges.rows, [], "secrets and control-plane writes are reachable only through audited functions");

    await inspector.query("UPDATE feltus_base_private.schema_migrations SET checksum = repeat('0', 64) WHERE name = $1", [files[0].name]);
    await assert.rejects(
      migrate({ pool: createPool({ env, role: "admin", logger: quietLogger }), logger: quietLogger }),
      error => error.code === "MIGRATION_CHECKSUM_MISMATCH",
      "a changed applied migration stops the runner"
    );
  } finally {
    await inspector?.end().catch(() => {});
    if (TEMP_DATABASE.test(databaseName)) await server.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await server.end();
  }
});
