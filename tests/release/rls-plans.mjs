// RLS query-plan evidence for FELTUS BASE. Builds a disposable production-mode environment (rc-environment.mjs),
// seeds two tenants with the load profile's shape (5 members, 1000 rows and 20 files each), stops the service so
// nothing else runs, and captures the hot request queries with EXPLAIN (ANALYZE, BUFFERS, VERBOSE) through
// rls-plans/capture.mjs, with row-level security on and (inside rolled-back transactions) off.
//
//   RC_PLAN_RESULTS=path node tests/release/rls-plans.mjs
//   RC_MIGRATIONS_THROUGH=0016 RC_PLAN_RESULTS=path node tests/release/rls-plans.mjs   (baseline schema)
import fs from "node:fs/promises";
import path from "node:path";
import { CA_PATH, CODE_MOUNTS, bind, createEnvironment, createRun, docker, envFlags, IMAGES, volume } from "./rc-environment.mjs";

const resultsPath = path.resolve(process.env.RC_PLAN_RESULTS || path.join(".feltus-runtime", "rc-rls-plans.json"));
const log = message => process.stdout.write(`[plans ${new Date().toISOString()}] ${message}\n`);

const run = await createRun();
try {
  const env = await createEnvironment({ label: "plans", runId: run.runId });
  await env.operator(["scripts/migrate.mjs"]);
  await env.startApp();
  const workVolume = `feltus-base-rc-${run.runId}-plans-work`;
  await docker(["volume", "create", "--label", `feltus-base-rc=${run.runId}`, workVolume]);
  await docker(["run", "--rm", "--label", `feltus-base-rc=${run.runId}`, "--user", "0", ...volume(workVolume, "/work"), "--entrypoint", "sh", IMAGES.node, "-c", "chown 1000:1000 /work && chmod 700 /work"]);
  const values = { ...env.applicationEnvironment(), RC_TARGET_URL: "http://app:4310", RC_WORK_DIR: "/work" };
  log("seeding 2 tenants");
  await docker(["run", "--rm", "--label", `feltus-base-rc=${run.runId}`, "--network", env.names.network, "--user", "1000:1000", "--read-only", "--tmpfs", "/tmp",
    ...envFlags(values), ...CODE_MOUNTS(run.runId), ...volume(workVolume, "/work"), ...bind(path.join(env.tls.publicDir, "ca.crt"), CA_PATH),
    "-w", "/app", IMAGES.node, "node", "tests/release/load/runner.mjs", "seed", "--projects", "2", "--users-per-project", "5", "--rows", "1000"], { env: values, timeout: 900000 });
  await env.stopApp();
  await env.psql("VACUUM ANALYZE");
  log("capturing plans");
  const { stdout } = await env.operator(["tests/release/rls-plans/capture.mjs"], { env: { RC_PLAN_RUNS: process.env.RC_PLAN_RUNS || "15" }, timeout: 1800000 });
  const capture = JSON.parse(stdout.trim().split("\n").at(-1));
  capture.migrations_cutoff = run.migrationsThrough;
  await fs.mkdir(path.dirname(resultsPath), { recursive: true });
  await fs.writeFile(resultsPath, `${JSON.stringify(capture, null, 2)}\n`);
  for (const entry of capture.cases) {
    const on = entry.rls_on;
    const off = entry.rls_off;
    log(`${entry.name}: rls_on exec ${on.execution_ms.median} ms (plan ${on.planning_ms.median} ms, scanned ${on.rows_scanned}, returned ${on.rows_returned}, calls ${JSON.stringify(on.function_calls_per_execution)})` +
      (off ? ` | rls_off exec ${off.execution_ms.median} ms (plan ${off.planning_ms.median} ms)` : ""));
  }
  log(`results written to ${resultsPath}`);
} catch (error) {
  log(`plan capture failed: ${error?.stack || error}`);
  process.exitCode = 1;
} finally {
  await run.cleanup();
}
