// Query-plan capture for the RLS performance investigation. Runs inside a disposable release-candidate
// environment's operator container (administrator credentials, never a production database). Each case is the
// exact SQL and parameters an API request sends, executed as feltus_base_runtime with the request's identity
// settings, inside a transaction that is always rolled back. The "rls_off" mode disables row-level security on
// the case's tables inside that same rolled-back transaction, to measure what the policies cost.
//
// Output (stdout, JSON): per case and mode, median/p90 planning and execution time over RC_PLAN_RUNS runs,
// buffers, rows returned versus rows scanned, sequential and index scans, InitPlan/SubPlan counts, the number
// of feltus_base function calls one execution makes (track_functions), and one EXPLAIN (ANALYZE, BUFFERS,
// VERBOSE) text plan.
import { connectAdminClient } from "../../../src/database/pool.js";

const RUNS = Number(process.env.RC_PLAN_RUNS || 15);
const client = await connectAdminClient({ env: process.env, applicationName: "feltus-base-rls-plans" });
const q = (sql, params = []) => client.query(sql, params);
const one = async (sql, params) => (await q(sql, params)).rows[0];
const quote = value => `"${value}"`;

const project = await one("SELECT id, schema_name FROM feltus_base.projects WHERE status = 'active' ORDER BY created_at LIMIT 1");
const model = await one("SELECT id, table_name FROM feltus_base.models WHERE project_id = $1 AND name = 'items'", [project.id]);
const owner = await one("SELECT user_id FROM feltus_base.project_memberships WHERE project_id = $1 AND role = 'owner'", [project.id]);
const admin = await one("SELECT user_id FROM feltus_base.project_memberships WHERE project_id = $1 AND role = 'admin' ORDER BY user_id LIMIT 1", [project.id]);
const table = `${quote(project.schema_name)}.${quote(model.table_name)}`;
const ownerRow = await one(`SELECT id FROM ${table} WHERE owner_user_id = $1 ORDER BY id LIMIT 1`, [owner.user_id]);
const session = await one("SELECT token_hash FROM feltus_base.auth_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1", [admin.user_id]);
const object = await one("SELECT object_key FROM feltus_base.storage_objects WHERE project_id = $1 ORDER BY object_key LIMIT 1", [project.id]);
const dataset = await one(`SELECT (SELECT count(*) FROM ${table})::integer AS project_rows,
  (SELECT count(*) FROM ${table} WHERE owner_user_id = $1)::integer AS admin_owned_rows,
  (SELECT count(*) FROM feltus_base.projects)::integer AS projects,
  (SELECT count(*) FROM feltus_base.project_memberships)::integer AS memberships,
  (SELECT count(*) FROM feltus_base.storage_objects WHERE project_id = $2)::integer AS project_objects`, [admin.user_id, project.id]);
const migrationHead = (await one("SELECT max(name) AS name FROM feltus_base_private.schema_migrations")).name;

const columns = ["id", "owner_user_id", "created_at", "updated_at", "title", "quantity", "client_ts", "attributes"];
const selectList = columns.map(name => `base.${quote(name)}`).join(", ");
const returning = columns.map(quote).join(", ");
const modelTables = [table, "feltus_base.models", "feltus_base.model_columns"];
const storageTables = ["feltus_base.storage_objects", "feltus_base.storage_buckets"];

const CASES = [
  { name: "authenticate (read_session)", user: null, scoped: false, tables: [], sql: "SELECT * FROM feltus_base.read_session($1)", params: [session.token_hash] },
  { name: "model lookup (every data request)", user: "admin", tables: ["feltus_base.models", "feltus_base.model_columns"],
    sql: "SELECT model.id, model.name, model.schema_name, model.table_name, model_column.name AS column_name, model_column.data_type FROM feltus_base.models AS model LEFT JOIN feltus_base.model_columns AS model_column ON model_column.model_id = model.id WHERE model.project_id = $1 AND model.name = $2 ORDER BY model_column.ordinal",
    params: [project.id, "items"] },
  { name: "list rows, admin, quantity >= 450 (load mix)", user: "admin", tables: modelTables,
    sql: `SELECT ${selectList} FROM ${table} AS base WHERE base."quantity" >= $1 ORDER BY base."quantity" DESC LIMIT $2 OFFSET $3`, params: ["450", 20, 0] },
  { name: "list rows, admin, whole table", user: "admin", tables: modelTables,
    sql: `SELECT ${selectList} FROM ${table} AS base ORDER BY base."quantity" DESC LIMIT $1 OFFSET $2`, params: [20, 0] },
  { name: "list rows, owner, quantity >= 450", user: "owner", tables: modelTables,
    sql: `SELECT ${selectList} FROM ${table} AS base WHERE base."quantity" >= $1 ORDER BY base."quantity" DESC LIMIT $2 OFFSET $3`, params: ["450", 20, 0] },
  { name: "insert row, admin", user: "admin", tables: modelTables, write: true,
    sql: `INSERT INTO ${table} ("title", "quantity", "client_ts", "attributes", "owner_user_id") VALUES ($1, $2, $3, $4, $5) RETURNING ${returning}`,
    params: ["plan probe", 7, 1, JSON.stringify({ source: "plan" }), admin.user_id] },
  { name: "update own row, owner", user: "owner", tables: modelTables, write: true,
    sql: `UPDATE ${table} SET "quantity" = $1, "updated_at" = now() WHERE id = $2 RETURNING ${returning}`, params: [7, ownerRow.id] },
  { name: "get project", user: "admin", tables: ["feltus_base.projects"],
    sql: "SELECT id, name, status, created_at, updated_at FROM feltus_base.projects WHERE id = $1", params: [project.id] },
  { name: "storage usage", user: "admin", tables: storageTables,
    sql: "SELECT count(*)::integer AS object_count, COALESCE(sum(size_bytes), 0)::bigint AS bytes_used FROM feltus_base.storage_objects WHERE project_id = $1", params: [project.id] },
  { name: "storage object lookup (download)", user: "admin", tables: storageTables,
    sql: "SELECT object.bucket_id, object.id AS object_id FROM feltus_base.storage_objects AS object JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id WHERE object.project_id = $1 AND bucket.name = $2 AND object.object_key = $3",
    params: [project.id, "assets", object.object_key] },
  { name: "storage list", user: "admin", tables: storageTables,
    sql: `SELECT object.id, object.object_key, object.mime_type, object.size_bytes, object.sha256, object.created_at, object.updated_at
           FROM feltus_base.storage_objects AS object
           JOIN feltus_base.storage_buckets AS bucket ON bucket.id = object.bucket_id AND bucket.project_id = object.project_id
          WHERE object.project_id = $1 AND bucket.name = $2
            AND ($3::text IS NULL OR object.object_key LIKE $3 ESCAPE chr(92))
            AND ($4::timestamptz IS NULL OR (object.created_at, object.id) < ($4::timestamptz, $5::uuid))
          ORDER BY object.created_at DESC, object.id DESC
          LIMIT $6`,
    params: [project.id, "assets", "seed/%", null, null, 21] },
  { name: "realtime authorization", user: "admin", tables: ["feltus_base.models"],
    sql: "SELECT model.table_name, feltus_base.has_project_role($1, $2, ARRAY['owner', 'admin']) AS project_admin FROM feltus_base.models AS model WHERE model.project_id = $1 AND model.name = $3",
    params: [project.id, admin.user_id, "items"] }
];

const users = { owner: owner.user_id, admin: admin.user_id };
const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)] * 1000) / 1000 : null; };
const p90 = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] * 1000) / 1000 : null; };

function walk(plan, visit, depth = 0) {
  visit(plan, depth);
  for (const child of plan.Plans || []) walk(child, visit, depth + 1);
}

function planFacts(plan) {
  const facts = { rows_returned: plan["Actual Rows"], rows_scanned: 0, rows_removed_by_filter: 0, seq_scans: [], index_scans: [], init_plans: 0, sub_plans: 0 };
  walk(plan, node => {
    const loops = node["Actual Loops"] || 1;
    if (/Scan/.test(node["Node Type"]) && node["Node Type"] !== "Function Scan" && node["Node Type"] !== "Bitmap Index Scan") {
      facts.rows_scanned += ((node["Actual Rows"] || 0) + (node["Rows Removed by Filter"] || 0) + (node["Rows Removed by Index Recheck"] || 0)) * loops;
    }
    facts.rows_removed_by_filter += (node["Rows Removed by Filter"] || 0) * loops;
    if (node["Node Type"] === "Seq Scan") facts.seq_scans.push(`${node.Schema}.${node["Relation Name"]}`);
    if (node["Index Name"]) facts.index_scans.push(`${node["Node Type"]}: ${node["Index Name"]}`);
    if (/^InitPlan/.test(node["Subplan Name"] || "") || node["Parent Relationship"] === "InitPlan") facts.init_plans++;
    if (/^SubPlan/.test(node["Subplan Name"] || "") || node["Parent Relationship"] === "SubPlan") facts.sub_plans++;
  });
  return facts;
}

async function functionCalls() {
  await q("RESET ROLE");
  const rows = (await q("SELECT funcname, calls::integer AS calls, total_time FROM pg_catalog.pg_stat_xact_user_functions WHERE schemaname = 'feltus_base'")).rows;
  await q("SET LOCAL ROLE feltus_base_runtime");
  return new Map(rows.map(row => [row.funcname, row]));
}

async function measure(testCase, mode) {
  await q("BEGIN");
  try {
    await q("SET LOCAL track_functions = 'all'");
    if (mode === "rls_off") for (const name of testCase.tables) await q(`ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY`);
    await q("SET LOCAL ROLE feltus_base_runtime");
    const userId = testCase.user ? users[testCase.user] : "";
    await q("SELECT set_config('feltus_base.user_id', $1, true), set_config('feltus_base.project_id', $2, true)", [userId, testCase.scoped === false ? "" : project.id]);
    for (let index = 0; index < 3; index++) await q(testCase.sql, testCase.params);
    const before = await functionCalls();
    const single = await q(testCase.sql, testCase.params);
    const after = await functionCalls();
    const calls = {};
    for (const [name, row] of after) {
      const delta = row.calls - (before.get(name)?.calls || 0);
      if (delta) calls[name] = delta;
    }
    const text = (await q(`EXPLAIN (ANALYZE, BUFFERS, VERBOSE) ${testCase.sql}`, testCase.params)).rows.map(row => row["QUERY PLAN"]).join("\n");
    const planning = [];
    const execution = [];
    const wall = [];
    let last;
    for (let index = 0; index < RUNS; index++) {
      const [entry] = (await q(`EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${testCase.sql}`, testCase.params)).rows[0]["QUERY PLAN"];
      planning.push(entry["Planning Time"]);
      execution.push(entry["Execution Time"]);
      last = entry;
      const started = process.hrtime.bigint();
      await q(testCase.sql, testCase.params);
      wall.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    return {
      rows: single.rowCount,
      planning_ms: { median: median(planning), p90: p90(planning) },
      execution_ms: { median: median(execution), p90: p90(execution) },
      client_round_trip_ms: { median: median(wall), p90: p90(wall) },
      buffers: { shared_hit: last.Plan["Shared Hit Blocks"], shared_read: last.Plan["Shared Read Blocks"], planning_shared_hit: last.Planning?.["Shared Hit Blocks"] ?? null },
      ...planFacts(last.Plan),
      function_calls_per_execution: calls,
      plan_text: text
    };
  } finally {
    await q("ROLLBACK");
  }
}

// How the membership check itself is executed. A handful of memberships always fits in one page, where a
// sequential scan is cheapest, so the lookup is also planned against a realistic membership table: inside a
// transaction that is rolled back, 2000 synthetic projects with 5 members each (10,000 memberships) are added
// and analyzed. Then the case that matters most (list rows) is measured again at that size.
const MEMBERSHIP_LOOKUP = `SELECT membership.role FROM feltus_base.project_memberships AS membership
      JOIN feltus_base.projects AS project ON project.id = membership.project_id
     WHERE membership.project_id = $1 AND membership.user_id = $2 AND membership.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM feltus_base_private.project_write_fences AS fence WHERE fence.project_id = $1)`;

async function membershipLookup() {
  const explain = async () => (await q(`EXPLAIN (ANALYZE, BUFFERS, VERBOSE) ${MEMBERSHIP_LOOKUP}`, [project.id, admin.user_id])).rows.map(row => row["QUERY PLAN"]).join("\n");
  const indexes = (await q("SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = 'feltus_base' AND tablename = 'project_memberships' ORDER BY indexname")).rows.map(row => row.indexdef);
  const result = { indexes, at_current_size: { memberships: dataset.memberships, plan_text: await explain() } };
  await q("BEGIN");
  try {
    const hash = `scrypt$32768$8$1$${"ab".repeat(16)}$${"cd".repeat(32)}`;
    await q(`INSERT INTO feltus_base.users(email, password_hash, email_verified_at)
             SELECT 'synthetic-' || n || '@plans.test', $1, now() FROM generate_series(1, 10000) AS n`, [hash]);
    await q(`INSERT INTO feltus_base.projects(owner_user_id, name, schema_name)
             SELECT user_row.id, 'Synthetic ' || user_row.n, 'feltus_p_' || md5('synthetic' || user_row.n)
               FROM (SELECT id, row_number() OVER (ORDER BY email) AS n FROM feltus_base.users WHERE email LIKE 'synthetic-%') AS user_row
              WHERE user_row.n <= 2000`);
    await q(`INSERT INTO feltus_base.project_memberships(project_id, user_id, role, status)
             SELECT project_row.id, user_row.id, CASE WHEN user_row.n % 5 = 0 THEN 'owner' WHEN user_row.n % 5 = 1 THEN 'admin' WHEN user_row.n % 5 = 2 THEN 'editor' ELSE 'viewer' END,
                    CASE WHEN user_row.n % 50 = 7 THEN 'suspended' ELSE 'active' END
               FROM (SELECT id, row_number() OVER (ORDER BY email) AS n FROM feltus_base.users WHERE email LIKE 'synthetic-%') AS user_row
               JOIN (SELECT id, row_number() OVER (ORDER BY schema_name) AS n FROM feltus_base.projects WHERE name LIKE 'Synthetic %') AS project_row
                 ON project_row.n = ((user_row.n - 1) / 5) + 1`);
    await q("ANALYZE feltus_base.users, feltus_base.projects, feltus_base.project_memberships");
    const count = Number((await one("SELECT count(*) AS count FROM feltus_base.project_memberships")).count);
    result.at_realistic_size = { memberships: count, projects: Number((await one("SELECT count(*) AS count FROM feltus_base.projects")).count), plan_text: await explain() };
    const listRows = CASES.find(entry => entry.name.startsWith("list rows, admin, quantity"));
    await q("SET LOCAL ROLE feltus_base_runtime");
    await q("SELECT set_config('feltus_base.user_id', $1, true), set_config('feltus_base.project_id', $2, true)", [admin.user_id, project.id]);
    for (let index = 0; index < 3; index++) await q(listRows.sql, listRows.params);
    const execution = [];
    for (let index = 0; index < RUNS; index++) {
      execution.push((await q(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${listRows.sql}`, listRows.params)).rows[0]["QUERY PLAN"][0]["Execution Time"]);
    }
    result.at_realistic_size.list_rows_admin_execution_ms = { median: median(execution), p90: p90(execution) };
    await q("RESET ROLE");
  } finally {
    await q("ROLLBACK");
  }
  return result;
}

const output = { migration_head: migrationHead, runs_per_measurement: RUNS, dataset, server: (await one("SHOW server_version")).server_version, cases: [] };
try {
  output.membership_lookup = await membershipLookup();
  for (const testCase of CASES) {
    const entry = { name: testCase.name, role: testCase.user, rls_on: await measure(testCase, "rls_on") };
    if (testCase.tables.length) entry.rls_off = await measure(testCase, "rls_off");
    output.cases.push(entry);
  }
  output.functions = (await q(`SELECT proname, pg_get_function_identity_arguments(oid) AS arguments, prolang::regproc AS language, provolatile, prosecdef
                                  FROM pg_catalog.pg_proc WHERE pronamespace = 'feltus_base'::regnamespace
                                   AND proname IN ('has_project_role', 'current_project_role', 'current_user_id', 'current_project_id') ORDER BY proname`)).rows;
} finally {
  await client.end();
}
process.stdout.write(`${JSON.stringify(output)}\n`);
