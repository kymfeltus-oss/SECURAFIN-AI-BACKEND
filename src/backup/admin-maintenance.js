import { connectAdminClient } from "../database/pool.js";
import { STORAGE_FENCE_KEY, sweepStorage } from "../storage/maintenance.js";

/** Storage sweep run by the administrator CLI, using an administrator connection for the fence and catalog. */
export async function sweepWithAdministrator({ env = process.env, root, dryRun = false, logger = console, grace } = {}) {
  const client = await connectAdminClient({ env, applicationName: "feltus-base-storage-sweep" });
  try {
    return await sweepStorage({
      root,
      dryRun,
      logger,
      ...(grace ? { grace } : {}),
      acquireFence: async () => {
        const result = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [STORAGE_FENCE_KEY]);
        if (result.rows[0].acquired !== true) return null;
        return { release: () => client.query("SELECT pg_advisory_unlock($1::bigint)", [STORAGE_FENCE_KEY]) };
      },
      catalog: {
        async objects(ids) {
          const result = await client.query("SELECT id, project_id, bucket_id FROM feltus_base.storage_objects WHERE id = ANY($1::uuid[])", [ids]);
          return new Map(result.rows.map(row => [row.id, row]));
        },
        async projects(ids) {
          const result = await client.query("SELECT id FROM feltus_base.projects WHERE id = ANY($1::uuid[])", [ids]);
          return new Set(result.rows.map(row => row.id));
        }
      }
    });
  } finally {
    await client.end().catch(() => {});
  }
}
