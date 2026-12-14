import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMigrationPool } from "../src/database/pool.js";
import { listMigrations } from "../src/database/migration-files.js";

const lockName = "feltus-base-migrations-v1";

export async function migrate({ pool = createMigrationPool(), logger = console } = {}) {
  let client;
  try {
    client = await pool.connect();
    const applied = [];
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [lockName]);
    await client.query("CREATE SCHEMA IF NOT EXISTS feltus_base_private");
    await client.query("REVOKE ALL ON SCHEMA feltus_base_private FROM PUBLIC");
    await client.query(`
      CREATE TABLE IF NOT EXISTS feltus_base_private.schema_migrations (
        name text PRIMARY KEY,
        checksum char(64) NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await client.query("REVOKE ALL ON TABLE feltus_base_private.schema_migrations FROM PUBLIC");

    for (const migration of await listMigrations()) {
      const known = await client.query(
        "SELECT checksum FROM feltus_base_private.schema_migrations WHERE name = $1",
        [migration.name]
      );
      if (known.rowCount) {
        if (known.rows[0].checksum.trim() !== migration.checksum) {
          throw Object.assign(new Error(`Applied migration checksum changed: ${migration.name}`), { code: "MIGRATION_CHECKSUM_MISMATCH" });
        }
        logger.info?.(`SKIP ${migration.name}`);
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(migration.contents);
        await client.query(
          "INSERT INTO feltus_base_private.schema_migrations(name, checksum) VALUES ($1, $2)",
          [migration.name, migration.checksum]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
      applied.push(migration.name);
      logger.info?.(`APPLY ${migration.name}`);
    }
    return { applied };
  } finally {
    if (client) {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockName]).catch(() => {});
      client.release();
    }
    await pool.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  migrate().then(({ applied }) => {
    process.stdout.write(`Migrations complete: ${applied.length} applied.\n`);
  }).catch(error => {
    process.stderr.write(`${error.code || "MIGRATION_FAILED"}: ${error.message}\n`);
    process.exitCode = 1;
  });
}
