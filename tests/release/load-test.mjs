// Expected-load test for FELTUS BASE (release candidate). Creates an isolated production-mode environment
// (rc-environment.mjs), seeds the documented load profile, runs the load generator (load/runner.mjs) inside the
// environment's Docker network, injects faults, samples service and database resource use, and writes every
// measurement to RC_LOAD_RESULTS (JSON). It reports what was measured; it does not extrapolate.
//
//   node tests/release/load-test.mjs
//   RC_LOAD_RESULTS=path RC_LOAD_QUICK=1 node tests/release/load-test.mjs   (short smoke run)
//   RC_LOAD_MODE=capacity RC_MIGRATIONS_THROUGH=0016 node tests/release/load-test.mjs   (baseline comparison)
//   RC_LOAD_STAGE=stage1 RC_LOAD_RESULTS=path node tests/release/load-test.mjs (5-minute staged profile)
//   RC_LOAD_STAGE=stage4 RC_LOAD_STAGE1_RESULTS=path RC_LOAD_STAGE2_RESULTS=path RC_LOAD_STAGE3_RESULTS=path ...
import fs from "node:fs/promises";
import os from "node:os";
import { execFile } from "node:child_process";
import { CA_PATH, CODE_MOUNTS, bind, createEnvironment, createRun, docker, envFlags, IMAGES, migrationCount, pause, volume, waitFor } from "./rc-environment.mjs";
import path from "node:path";
import { promisify } from "node:util";

const quick = process.env.RC_LOAD_QUICK === "1";
// RC_LOAD_MODE=capacity runs only the throughput scenarios (warmup, sustained, peak, stress), for comparing
// builds under the same profile. The default runs every scenario, including authentication and faults.
const capacityOnly = process.env.RC_LOAD_MODE === "capacity";
const stagedStage = process.env.RC_LOAD_STAGE || "";
const stagedMode = ["stage1", "stage2", "stage3", "stage4"].includes(stagedStage);
const resultsPath = process.env.RC_LOAD_RESULTS || path.resolve(".feltus-runtime", "rc-load-results.json");
const GIB = 1024 ** 3;
const execFileAsync = promisify(execFile);
const STAGE3_DEFAULT_STEPS = [100, 120, 144, 173, 207, 249, 299, 359, 431, 517, 620, 744, 893, 1072];
const stage3Steps = String(process.env.RC_LOAD_RPS_STEPS || STAGE3_DEFAULT_STEPS.join(","))
  .split(",").map(value => Number(value.trim()));
const stage3StepSeconds = Number(process.env.RC_LOAD_STEP_SECONDS || "180");
const PROFILE = Object.freeze({
  name: "FELTUS BASE RC-1 expected production load (single service instance)",
  tenants: 10,
  active_users: 50,
  users_per_tenant: 5,
  rows_per_tenant: 1000,
  objects_per_tenant: 20,
  realtime_subscriptions: 200,
  sustained_rps: 100,
  peak_rps: 200,
  login_burst: 50,
  mix: { list_rows: 45, get_project: 10, session: 10, insert_row: 20, update_row: 5, download_object_64KiB: 4, upload_object_64KiB: 2, list_objects: 2, storage_usage: 2 },
  targets: { error_rate_max: 0.001, p95_ms_max: 250, p99_ms_max: 1000, realtime_delivery_min: 1, realtime_p95_ms_max: 1000, login_p95_ms_max: 2000 }
});
const log = message => process.stdout.write(`[load ${new Date().toISOString()}] ${message}\n`);

const results = { profile: PROFILE, environment: {}, scenarios: {}, faults: {}, resources: {}, checks: [] };

async function sourceRevision() {
  const [{ stdout: commit }, { stdout: branch }, { stdout: status }] = await Promise.all([
    execFileAsync("git", ["rev-parse", "HEAD"], { cwd: process.cwd() }),
    execFileAsync("git", ["branch", "--show-current"], { cwd: process.cwd() }),
    execFileAsync("git", ["status", "--porcelain"], { cwd: process.cwd() })
  ]);
  return { branch: branch.trim(), commit: commit.trim(), working_tree_clean: status.trim() === "" };
}

function cpuTicks() {
  const values = os.cpus();
  const idle = values.reduce((sum, cpu) => sum + cpu.times.idle, 0);
  const total = values.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((value, time) => value + time, 0), 0);
  return { idle, total, count: values.length };
}

function cpuPercent(previous, current) {
  const total = current.total - previous.total;
  return total > 0 ? Math.round((1 - (current.idle - previous.idle) / total) * 1000) / 10 : null;
}

function memoryBytes(value) {
  const match = /([\d.]+)\s*(B|kB|KB|KiB|MB|MiB|GB|GiB|TB|TiB)/i.exec(String(value || ""));
  if (!match) return null;
  const unit = match[2].toLowerCase();
  const factor = ({ b: 1, kb: 1000, kib: 1024, mb: 1000 ** 2, mib: 1024 ** 2,
    gb: 1000 ** 3, gib: 1024 ** 3, tb: 1000 ** 4, tib: 1024 ** 4 })[unit];
  return Math.round(Number(match[1]) * factor);
}

async function stagePreflight() {
  if (process.platform !== "linux") {
    throw new Error("CAPACITY_PREFLIGHT_BLOCKED: staged capacity runs require a dedicated Linux host.");
  }
  if (process.env.DOCKER_HOST && !process.env.DOCKER_HOST.startsWith("unix://")) {
    throw new Error("CAPACITY_PREFLIGHT_BLOCKED: a remote DOCKER_HOST prevents host-pressure monitoring.");
  }
  const { stdout: endpointOutput } = await docker(["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"]);
  const dockerEndpoint = JSON.parse(endpointOutput.trim());
  if (!String(dockerEndpoint).startsWith("unix://")) {
    throw new Error("CAPACITY_PREFLIGHT_BLOCKED: Docker must be local so host pressure metrics cover the Docker host.");
  }
  const { stdout } = await docker(["info", "--format", "{{json .}}"]);
  const info = JSON.parse(stdout);
  if (Number(info.NCPU) < 8 || Number(info.MemTotal) < 16 * GIB) {
    throw new Error("CAPACITY_PREFLIGHT_BLOCKED: Docker must have at least 8 vCPUs and 16 GiB RAM assigned.");
  }
  const samples = [];
  let previous = cpuTicks();
  for (let index = 0; index < 3; index++) {
    await pause(5000);
    const current = cpuTicks();
    samples.push({ available_memory_bytes: os.freemem(), cpu_percent: cpuPercent(previous, current) });
    previous = current;
  }
  const minimumAvailable = Math.min(...samples.map(sample => sample.available_memory_bytes));
  const meanCpu = samples.reduce((sum, sample) => sum + sample.cpu_percent, 0) / samples.length;
  results.preflight = { platform: process.platform, docker_endpoint: dockerEndpoint, docker_host_name: info.Name,
    docker_vcpus: info.NCPU,
    docker_memory_bytes: info.MemTotal, samples, minimum_available_memory_bytes: minimumAvailable,
    mean_host_cpu_percent: Math.round(meanCpu * 10) / 10 };
  if (minimumAvailable < 4 * GIB || meanCpu >= 80) {
    throw new Error("CAPACITY_PREFLIGHT_BLOCKED: require at least 4 GiB available host memory and under 80% mean CPU at idle.");
  }
  return results.preflight;
}

async function requirePreviousStage(resultPath, expectedStage) {
  if (!resultPath) throw new Error(`CAPACITY_STAGE_BLOCKED: provide the successful ${expectedStage} JSON result before continuing.`);
  let previous;
  try { previous = JSON.parse(await fs.readFile(path.resolve(resultPath), "utf8")); }
  catch { throw new Error(`CAPACITY_STAGE_BLOCKED: could not read the ${expectedStage} result at the supplied path.`); }
  if (previous.mode !== expectedStage || previous.failure || previous.capacity?.passed !== true || previous.profile?.name !== PROFILE.name ||
      previous.source?.working_tree_clean !== true || previous.source?.branch !== results.source?.branch || previous.source?.commit !== results.source?.commit ||
      !previous.service_state?.running || previous.service_state?.restarts !== 0 || previous.service_state?.oom_killed ||
      !Array.isArray(previous.checks) || previous.checks.some(entry => !entry.passed)) {
    throw new Error(`CAPACITY_STAGE_BLOCKED: the supplied ${expectedStage} result is not a clean pass for this workload profile.`);
  }
  return { result_path: path.resolve(resultPath), mode: previous.mode, baseline_request_rate_rps: previous.capacity.request_rate_rps,
    pool_max: previous.environment?.service?.pool_max, migration_head: previous.environment?.migrations?.head,
    image_ids: previous.environment?.image_ids, hardware: previous.environment?.hardware };
}

async function requireStableStage3(resultPath) {
  if (!resultPath) throw new Error("CAPACITY_STAGE_BLOCKED: provide the completed Stage 3 JSON result before the 45-minute run.");
  let previous;
  try { previous = JSON.parse(await fs.readFile(path.resolve(resultPath), "utf8")); }
  catch { throw new Error("CAPACITY_STAGE_BLOCKED: could not read the Stage 3 result at the supplied path."); }
  const safeRps = previous.capacity?.recommended_safe_operating_range_rps;
  if (previous.mode !== "stage3" || previous.profile?.name !== PROFILE.name || previous.failure || previous.safety_stop ||
      previous.source?.working_tree_clean !== true || previous.source?.branch !== results.source?.branch || previous.source?.commit !== results.source?.commit ||
      !previous.service_state?.running || previous.service_state?.restarts !== 0 || previous.service_state?.oom_killed ||
      !Array.isArray(previous.checks) || previous.checks.some(entry => !entry.passed) ||
      !Number.isInteger(safeRps) || safeRps < 1 || previous.capacity?.recovery_validation?.status !== "passed") {
    throw new Error("CAPACITY_STAGE_BLOCKED: Stage 3 must finish without a host safety stop and pass recovery before the 45-minute run.");
  }
  return { result_path: path.resolve(resultPath), mode: previous.mode, request_rate_rps: safeRps,
    pool_max: previous.environment?.service?.pool_max, migration_head: previous.environment?.migrations?.head,
    image_ids: previous.environment?.image_ids, hardware: previous.environment?.hardware };
}

function capacityGate(result) {
  const errorRate = result.scheduled ? result.errors / result.scheduled : 1;
  const pressure = findResourcePressure(result.resources);
  return {
    error_rate: errorRate,
    error_rate_pass: errorRate <= PROFILE.targets.error_rate_max,
    p95_ms: result.latency_all?.p95_ms ?? null,
    p95_pass: result.latency_all?.p95_ms <= PROFILE.targets.p95_ms_max,
    p99_ms: result.latency_all?.p99_ms ?? null,
    p99_pass: result.latency_all?.p99_ms <= PROFILE.targets.p99_ms_max,
    realtime_delivery_ratio: result.realtime?.delivery_ratio ?? null,
    realtime_delivery_pass: result.realtime?.delivery_ratio >= PROFILE.targets.realtime_delivery_min,
    realtime_p95_ms: result.realtime?.delivery_latency?.p95_ms ?? null,
    realtime_p95_pass: result.realtime?.delivery_latency?.p95_ms <= PROFILE.targets.realtime_p95_ms_max,
    resource_pressure: pressure,
    resource_pressure_pass: pressure.events.length === 0
  };
}

function firstSustainedSample(samples, predicate, minimumCount) {
  let count = 0;
  for (const sample of samples) {
    count = predicate(sample) ? count + 1 : 0;
    if (count >= minimumCount) return sample;
  }
  return null;
}

function findResourcePressure(resources = {}) {
  const samples = resources.sample_data || [];
  const dockerCpus = Number(results.environment?.docker_vm_cpus) || 1;
  const poolUsage = sample => Number.isFinite(sample.pool?.total)
    ? sample.pool.total / Number(results.environment?.service?.pool_max || 10) * 100 : null;
  const events = [];
  const add = (name, sample, trigger) => { if (sample) events.push({ resource: name, at: new Date(sample.t).toISOString(), trigger }); };
  add("host_cpu", firstSustainedSample(samples, sample => sample.host_cpu_percent >= 85, 5), "host CPU >=85% for 5 samples");
  add("node_cpu", firstSustainedSample(samples, sample => sample.app_cpu >= 90, 5), "application container CPU >=90% of one core for 5 samples");
  add("postgres_cpu", firstSustainedSample(samples, sample => sample.db_cpu >= dockerCpus * 85, 5), `PostgreSQL container CPU >=85% of ${dockerCpus} Docker CPUs for 5 samples`);
  add("connection_pool", firstSustainedSample(samples, sample => sample.pool?.waiting > 0, 3), "pool has waiting clients for 3 samples");
  add("connection_pool", firstSustainedSample(samples, sample => poolUsage(sample) >= 90, 5), "pool utilization >=90% for 5 samples");
  return { events, docker_cpu_capacity_cores: dockerCpus,
    thresholds: { host_cpu_percent: 85, node_cpu_percent_of_one_core: 90, postgres_cpu_percent_of_docker_capacity: 85,
      pool_waiting_samples: 3, pool_utilization_percent: 90, sustained_samples: 5 } };
}

function validateStage3Steps() {
  if (!Number.isInteger(stage3StepSeconds) || stage3StepSeconds < 60 || stage3StepSeconds > 300 ||
      stage3Steps.length < 2 || stage3Steps.some(value => !Number.isInteger(value) || value < 1) || stage3Steps[0] !== PROFILE.sustained_rps) {
    throw new Error("CAPACITY_STAGE_CONFIG_INVALID: Stage 3 requires integer RPS steps starting at 100 and 60–300 seconds per step.");
  }
  for (let index = 1; index < stage3Steps.length; index++) {
    if (stage3Steps[index] <= stage3Steps[index - 1] || stage3Steps[index] > Math.ceil(stage3Steps[index - 1] * 1.25)) {
      throw new Error("CAPACITY_STAGE_CONFIG_INVALID: Stage 3 steps must increase gradually by no more than 25% each.");
    }
  }
}

async function hardware() {
  const { stdout } = await docker(["info", "--format", "{{json .}}"]);
  const info = JSON.parse(stdout);
  return {
    host_os: `${os.type()} ${os.release()}`, host_cpu: os.cpus()[0]?.model, host_logical_cpus: os.cpus().length, host_memory_gib: Math.round(os.totalmem() / 1024 ** 3),
    docker_vm_cpus: info.NCPU, docker_vm_memory_gib: Math.round(info.MemTotal / 1024 ** 3 * 10) / 10, docker_kernel: info.KernelVersion, docker_server: info.ServerVersion
  };
}

function runnerArgs(env, workVolume, name, args) {
  const values = { ...env.applicationEnvironment(), RC_TARGET_URL: "http://app:4310", RC_WORK_DIR: "/work" };
  return {
    values,
    argv: ["run", "--label", `feltus-base-rc=${env.runId}`, "--name", name, "--network", env.names.network, "--user", "1000:1000", "--read-only", "--tmpfs", "/tmp",
      ...envFlags(values), ...CODE_MOUNTS(env.runId), ...volume(workVolume, "/work"), ...bind(path.join(env.tls.publicDir, "ca.crt"), CA_PATH),
      "-w", "/app", IMAGES.node, "node", "tests/release/load/runner.mjs", ...args]
  };
}

async function runner(env, workVolume, args, { detach = false, name = `${env.names.app}-load-${Math.random().toString(16).slice(2, 8)}` } = {}) {
  const { values, argv } = runnerArgs(env, workVolume, name, args);
  if (detach) {
    await docker([argv[0], "-d", ...argv.slice(1)], { env: values });
    return name;
  }
  await docker(argv, { env: values, timeout: 1800000 });
  return collect(name);
}

async function collect(name) {
  await docker(["wait", name], { timeout: 1800000 });
  const { stdout, stderr } = await docker(["logs", name]);
  const state = JSON.parse((await docker(["inspect", "--format", "{{json .State}}", name])).stdout);
  await docker(["rm", "-f", name]).catch(() => {});
  if (state.ExitCode !== 0) throw new Error(`load runner failed (${state.ExitCode}): ${stderr.split("\n").filter(line => /runner failed/.test(line)).join(" ")}`);
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

/** Samples service, database and host resources; staged runs stop if the host is under pressure. */
function startSampler(env) {
  const samples = [];
  let active = true;
  let runnerName = null;
  let safetyStop = null;
  let stopPromise = null;
  let lowMemorySamples = 0;
  let highCpuSamples = 0;
  let previousCpu = cpuTicks();
  const loop = (async () => {
    while (active) {
      const at = Date.now();
      const currentCpu = cpuTicks();
      const hostCpu = cpuPercent(previousCpu, currentCpu);
      previousCpu = currentCpu;
      const availableMemory = os.freemem();
      const totalMemory = os.totalmem();
      if (stagedMode) {
        lowMemorySamples = availableMemory < Math.max(2 * GIB, totalMemory * 0.15) ? lowMemorySamples + 1 : 0;
        highCpuSamples = hostCpu !== null && hostCpu >= 95 ? highCpuSamples + 1 : 0;
        if (lowMemorySamples >= 2) safetyStop = "available host memory fell below 2 GiB or 15%";
        if (highCpuSamples >= 5) safetyStop = "total host CPU remained at or above 95% for 5 samples";
        if (safetyStop) {
          samples.push({ t: at, host_cpu_percent: hostCpu, host_available_memory_bytes: availableMemory,
            host_total_memory_bytes: totalMemory, host_load_average: os.loadavg(), safety_stop_sample: true });
          active = false;
          log(`SAFETY STOP: ${safetyStop}`);
          if (runnerName) stopPromise = docker(["stop", "-t", "5", runnerName]).catch(() => {});
          break;
        }
      }

      const [health, connections, waits, stats, disk] = await Promise.all([
        fetch(`${env.url}/health`, { signal: AbortSignal.timeout(5000) }).then(response => response.json()).catch(() => null),
        env.psql("SELECT count(*) FILTER (WHERE usename = 'feltus_base_runtime_login'), count(*) FILTER (WHERE usename = 'feltus_base_runtime_login' AND state = 'active') FROM pg_stat_activity").catch(() => ""),
        env.psql("SELECT COALESCE(wait_event_type, 'CPU') || ':' || COALESCE(wait_event, '') || '=' || count(*) FROM pg_stat_activity WHERE usename = 'feltus_base_runtime_login' AND state = 'active' GROUP BY 1 ORDER BY 1").catch(() => ""),
        docker(["stats", "--no-stream", "--format", "{{json .}}", env.names.app, env.names.db]).then(result => result.stdout.trim().split("\n").map(line => JSON.parse(line))).catch(() => []),
        fs.statfs(process.cwd()).then(value => Number(value.bavail) * Number(value.bsize)).catch(() => null)
      ]);
      const [pgTotal, pgActive] = String(connections).split("|").map(Number);
      const app = stats.find(entry => entry.Name === env.names.app);
      const db = stats.find(entry => entry.Name === env.names.db);
      samples.push({
        t: at, host_cpu_percent: hostCpu, host_available_memory_bytes: availableMemory, host_total_memory_bytes: totalMemory,
        host_load_average: os.loadavg(), host_disk_available_bytes: disk,
        pool: health?.connections || null, realtime: health?.realtime || null, pg_runtime_connections: pgTotal, pg_runtime_active: pgActive,
        pg_wait_events: String(waits).split(/\r?\n/).filter(Boolean),
        app_cpu: app ? Number.parseFloat(app.CPUPerc) : null, app_mem: app?.MemUsage?.split(" / ")[0] || null,
        app_mem_bytes: memoryBytes(app?.MemUsage?.split(" / ")[0]), app_block_io: app?.BlockIO || null, app_net_io: app?.NetIO || null,
        db_cpu: db ? Number.parseFloat(db.CPUPerc) : null, db_mem: db?.MemUsage?.split(" / ")[0] || null,
        db_mem_bytes: memoryBytes(db?.MemUsage?.split(" / ")[0]), db_block_io: db?.BlockIO || null, db_net_io: db?.NetIO || null
      });
      await pause(1000);
    }
  })();
  return {
    setRunner(name) {
      runnerName = name;
      if (safetyStop && !stopPromise) stopPromise = docker(["stop", "-t", "5", runnerName]).catch(() => {});
    },
    stopReason() { return safetyStop; },
    async stop() {
      active = false;
      await stopPromise;
      await loop;
      const numeric = key => samples.map(sample => sample[key]).filter(value => Number.isFinite(value));
      const max = values => values.length ? Math.max(...values) : null;
      const mean = values => values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : null;
      const maxPool = max(samples.map(sample => sample.pool?.total).filter(Number.isFinite));
      return {
        samples: samples.length,
        pool_total_max: maxPool,
        pool_utilization_max_percent: Number.isFinite(maxPool) ? Math.round(maxPool / Number(env.appEnv.BASE_DATABASE_POOL_MAX) * 1000) / 10 : null,
        pool_waiting_max: max(samples.map(sample => sample.pool?.waiting).filter(Number.isFinite)),
        pg_runtime_connections_max: max(numeric("pg_runtime_connections")),
        pg_runtime_active_max: max(numeric("pg_runtime_active")),
        realtime_subscriptions_max: max(samples.map(sample => sample.realtime?.subscriptions).filter(Number.isFinite)),
        host_cpu_percent_mean: mean(numeric("host_cpu_percent")), host_cpu_percent_max: max(numeric("host_cpu_percent")),
        host_available_memory_min_bytes: samples.length ? Math.min(...numeric("host_available_memory_bytes")) : null,
        host_disk_available_min_bytes: samples.length ? Math.min(...numeric("host_disk_available_bytes")) : null,
        app_cpu_percent_mean: mean(numeric("app_cpu")), app_cpu_percent_max: max(numeric("app_cpu")),
        db_cpu_percent_mean: mean(numeric("db_cpu")), db_cpu_percent_max: max(numeric("db_cpu")),
        app_memory_peak_bytes: max(numeric("app_mem_bytes")), db_memory_peak_bytes: max(numeric("db_mem_bytes")),
        safety_stop: safetyStop,
        sample_data: samples
      };
    }
  };
}

/** A scenario's numbers mean nothing if the service died during it: stop and record how it ended. */
async function assertServiceRunning(env, key) {
  const state = await env.inspect(env.names.app);
  if (state.Running) return;
  const tail = (await env.logs()).split("\n").slice(-20).join("\n");
  results.service_crash = { scenario: key, exit_code: state.ExitCode, oom_killed: state.OOMKilled, started_at: state.StartedAt, finished_at: state.FinishedAt, log_tail: tail };
  throw new Error(`the service exited during ${key} (exit code ${state.ExitCode}): ${tail.split("\n").filter(Boolean).at(-1)}`);
}

async function scenario(env, workVolume, key, args) {
  log(`scenario ${key}: ${args.join(" ")}`);
  const sampler = startSampler(env);
  let name = null;
  let result;
  try {
    name = await runner(env, workVolume, args, { detach: true });
    sampler.setRunner(name);
    result = await collect(name);
  } catch (error) {
    const resources = await sampler.stop();
    if (resources.safety_stop) {
      results.safety_stop = { scenario: key, reason: resources.safety_stop, resources };
      throw new Error(`CAPACITY_SAFETY_STOP: ${resources.safety_stop}`);
    }
    throw error;
  }
  result.resources = await sampler.stop();
  if (result.resources.safety_stop) {
    results.safety_stop = { scenario: key, reason: result.resources.safety_stop };
    throw new Error(`CAPACITY_SAFETY_STOP: ${result.resources.safety_stop}`);
  }
  results.scenarios[key] = result;
  await assertServiceRunning(env, key);
  const rate = result.scheduled ? result.errors / result.scheduled : 0;
  log(`${key}: ok=${result.completed_ok} errors=${result.errors} achieved=${result.achieved_ok_rps}/s p50=${result.latency_all.p50_ms} p95=${result.latency_all.p95_ms} p99=${result.latency_all.p99_ms} error_rate=${(rate * 100).toFixed(3)}%`);
  return result;
}

function check(name, passed, detail) {
  results.checks.push({ name, passed, detail });
  log(`${passed ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail)}`);
}

function recovery(timeline, faultSecond) {
  // Seconds from the fault until the first full second with no errors that is followed by two more.
  const bySecond = new Map(timeline.map(slot => [slot.second, slot]));
  const errorsAfter = timeline.filter(slot => slot.second >= faultSecond && slot.second < faultSecond + 30).reduce((sum, slot) => sum + slot.errors, 0);
  for (let second = faultSecond; second < faultSecond + 60; second++) {
    const window = [second, second + 1, second + 2].map(value => bySecond.get(value));
    if (window.every(slot => slot && slot.errors === 0 && slot.ok > 0)) return { errors_in_30s_after_fault: errorsAfter, seconds_to_clean_traffic: second - faultSecond };
  }
  return { errors_in_30s_after_fault: errorsAfter, seconds_to_clean_traffic: null };
}

async function recoveryUnderLoad(env, workVolume, { rps, duration, terminateAt, restartAt, label }) {
  const subs = String(PROFILE.realtime_subscriptions / PROFILE.active_users);
  log(`scenario ${label}: ${rps} requests/s with backend termination and database restart`);
  const sampler = startSampler(env);
  try {
    const faultRunner = await runner(env, workVolume, ["mixed", "--rps", String(rps), "--duration", String(duration), "--subscribers", subs,
      "--abort-fraction", "0.05", "--label", label], { detach: true });
    sampler.setRunner(faultRunner);
    let startSeen = null;
    const startDeadline = Date.now() + 120000;
    while (!startSeen && Date.now() < startDeadline) {
      if (sampler.stopReason()) throw new Error(`CAPACITY_SAFETY_STOP: ${sampler.stopReason()}`);
      const { stderr } = await docker(["logs", faultRunner]);
      startSeen = /START (\d+)/.exec(stderr)?.[1] ? performance.now() : null;
      if (!startSeen) await pause(250);
    }
    if (!startSeen) throw new Error("fault runner did not start");
    const waitTo = async seconds => {
      while (performance.now() - startSeen < seconds * 1000) {
        if (sampler.stopReason()) throw new Error(`CAPACITY_SAFETY_STOP: ${sampler.stopReason()}`);
        await pause(100);
      }
    };
    await waitTo(terminateAt);
    const terminated = await env.psql("SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = 'feltus_base_runtime_login'");
    const terminatedOffset = Math.round((performance.now() - startSeen) / 100) / 10;
    log(`terminated ${terminated} runtime backends at +${terminatedOffset}s`);
    await waitTo(restartAt);
    const restartBegin = performance.now();
    await docker(["restart", "-t", "10", env.names.db]);
    const restartOffset = Math.round((restartBegin - startSeen) / 100) / 10;
    const restartSeconds = Math.round((performance.now() - restartBegin) / 100) / 10;
    log(`restarted PostgreSQL at +${restartOffset}s (docker restart took ${restartSeconds}s)`);
    const faultResult = await collect(faultRunner);
    faultResult.resources = await sampler.stop();
    const health = await (await fetch(`${env.url}/health`)).json();
    await pause(1000);
    const afterStreams = await (await fetch(`${env.url}/health`)).json();
    return {
      backend_termination: { at_s: terminatedOffset, backends_terminated: Number(terminated), ...recovery(faultResult.timeline, Math.floor(terminatedOffset)) },
      database_restart: { at_s: restartOffset, docker_restart_s: restartSeconds, ...recovery(faultResult.timeline, Math.floor(restartOffset)) },
      client_aborts: faultResult.client_aborts,
      resources: faultResult.resources,
      post_fault_health: { status: health.status, pool: health.connections, realtime: health.realtime },
      realtime_subscriptions_after_clients_left: afterStreams.realtime?.subscriptions
    };
  } catch (error) {
    const resources = await sampler.stop();
    if (resources.safety_stop) {
      results.safety_stop = { scenario: label, reason: resources.safety_stop, resources };
      throw new Error(`CAPACITY_SAFETY_STOP: ${resources.safety_stop}`);
    }
    throw error;
  }
}

let run;
let env;
try {
  results.source = await sourceRevision();
  if (stagedMode && !results.source.working_tree_clean) throw new Error("CAPACITY_PREFLIGHT_BLOCKED: staged runs require a clean, committed checkout.");
  if (process.env.RC_LOAD_STAGE && !stagedMode) throw new Error("CAPACITY_STAGE_CONFIG_INVALID: RC_LOAD_STAGE must be stage1, stage2, stage3 or stage4.");
  if (stagedMode && (quick || capacityOnly)) throw new Error("CAPACITY_STAGE_CONFIG_INVALID: do not combine RC_LOAD_STAGE with RC_LOAD_QUICK or RC_LOAD_MODE.");
  if (stagedMode && process.env.RC_POOL_MAX && process.env.RC_POOL_MAX !== "10") throw new Error("CAPACITY_STAGE_CONFIG_INVALID: staged runs require the baseline pool size of 10.");
  if (stagedMode && process.env.RC_MIGRATIONS_THROUGH) throw new Error("CAPACITY_STAGE_CONFIG_INVALID: staged runs must apply the full release schema through migration 0020.");
  if (stagedMode && stagedStage === "stage3") validateStage3Steps();
  results.mode = stagedMode ? stagedStage : capacityOnly ? "capacity" : quick ? "quick" : "full";
  if (stagedMode) {
    results.preflight = await stagePreflight();
    if (stagedStage === "stage2") {
      results.prior_stage1 = await requirePreviousStage(process.env.RC_LOAD_STAGE1_RESULTS, "stage1");
    }
    if (stagedStage === "stage3") {
      results.prior_stage1 = await requirePreviousStage(process.env.RC_LOAD_STAGE1_RESULTS, "stage1");
      results.prior_stage2 = await requirePreviousStage(process.env.RC_LOAD_STAGE2_RESULTS, "stage2");
    }
    if (stagedStage === "stage4") {
      results.prior_stage1 = await requirePreviousStage(process.env.RC_LOAD_STAGE1_RESULTS, "stage1");
      results.prior_stage2 = await requirePreviousStage(process.env.RC_LOAD_STAGE2_RESULTS, "stage2");
      results.prior_stage3 = await requireStableStage3(process.env.RC_LOAD_STAGE3_RESULTS);
    }
  }
  run = await createRun();
  results.environment = await hardware();
  results.environment.hardware = { host_os: results.environment.host_os, host_cpu: results.environment.host_cpu,
    host_logical_cpus: results.environment.host_logical_cpus, host_memory_gib: results.environment.host_memory_gib,
    docker_vm_cpus: results.environment.docker_vm_cpus, docker_vm_memory_gib: results.environment.docker_vm_memory_gib,
    docker_kernel: results.environment.docker_kernel, docker_server: results.environment.docker_server };
  // RC_POOL_MAX tests a different BASE_DATABASE_POOL_MAX (configuration only); the default matches production.
  env = await createEnvironment({ label: "load", runId: run.runId, poolMax: process.env.RC_POOL_MAX || "10" });
  const workVolume = `feltus-base-rc-${run.runId}-load-work`;
  await docker(["volume", "create", "--label", `feltus-base-rc=${run.runId}`, workVolume]);
  await docker(["run", "--rm", "--label", `feltus-base-rc=${run.runId}`, "--user", "0", ...volume(workVolume, "/work"), "--entrypoint", "sh", IMAGES.node, "-c", "chown 1000:1000 /work && chmod 700 /work"]);
  const migrated = await env.operator(["scripts/migrate.mjs"]);
  const expectedMigrations = run.migrationsThrough ? await migrationCount({ through: run.migrationsThrough }) : await migrationCount();
  if (!new RegExp(`Migrations complete: ${expectedMigrations} applied`).test(migrated.stdout)) throw new Error("migrations did not apply");
  const appliedHead = await env.psql("SELECT max(name) FROM feltus_base_private.schema_migrations");
  await env.startApp();
  const [nodeVersion, imageIds] = await Promise.all([
    env.appShell("node --version").then(value => value.trim()),
    Promise.all([env.names.app, env.names.db, env.names.mail].map(async name => {
    const { stdout } = await docker(["inspect", "--format", "{{.Image}}", name]);
    return stdout.trim();
    }))
  ]);
  results.environment.service = { node: nodeVersion, app_image: IMAGES.node, postgres_image: IMAGES.postgres,
    pool_max: Number(env.appEnv.BASE_DATABASE_POOL_MAX), database_tls: true, node_env: "production", instances: 1 };
  results.environment.image_ids = { app: imageIds[0], postgres: imageIds[1], mailpit: imageIds[2] };
  const versions = await env.psql("SHOW server_version");
  results.environment.service.postgres = versions;
  results.environment.migrations = { applied: expectedMigrations, head: appliedHead, cutoff: run.migrationsThrough };
  if (stagedMode && (expectedMigrations !== 20 || !String(appliedHead).startsWith("0020_"))) {
    throw new Error("CAPACITY_STAGE_CONFIG_INVALID: staged tests must run against the full migration head 0020.");
  }
  for (const [label, previous] of [["stage1", results.prior_stage1], ["stage2", results.prior_stage2], ["stage3", results.prior_stage3]]) {
    if (previous && (previous.pool_max !== results.environment.service.pool_max || previous.migration_head !== appliedHead ||
        JSON.stringify(previous.image_ids) !== JSON.stringify(results.environment.image_ids) ||
        JSON.stringify(previous.hardware) !== JSON.stringify(results.environment.hardware))) {
      throw new Error(`CAPACITY_STAGE_BLOCKED: ${label} used a different host/runtime, pool, migration head or container image digest.`);
    }
  }
  const seeded = await runner(env, workVolume, ["seed", "--projects", String(PROFILE.tenants), "--users-per-project", String(PROFILE.users_per_tenant), "--rows", String(PROFILE.rows_per_tenant)]);
  results.seed = seeded;
  log(`seeded ${JSON.stringify(seeded)}`);

  const subs = String(PROFILE.realtime_subscriptions / PROFILE.active_users);
  if (stagedMode) {
    await scenario(env, workVolume, "stage_warmup", ["mixed", "--rps", "50", "--duration", "20", "--label", "stage warmup"]);
    if (["stage1", "stage2", "stage4"].includes(stagedStage)) {
      const duration = stagedStage === "stage1" ? 300 : stagedStage === "stage2" ? 900 : 2700;
      const requestRate = stagedStage === "stage4" ? results.prior_stage3.request_rate_rps : PROFILE.sustained_rps;
      const key = `${stagedStage}_${duration}s`;
      const result = await scenario(env, workVolume, key, ["mixed", "--rps", String(requestRate), "--duration", String(duration), "--subscribers", subs, "--label", key]);
      const gate = capacityGate(result);
      const passed = gate.error_rate_pass && gate.p95_pass && gate.p99_pass && gate.realtime_delivery_pass && gate.realtime_p95_pass && gate.resource_pressure_pass;
      results.capacity = { stage: stagedStage, request_rate_rps: requestRate, duration_seconds: duration,
        maximum_tested_rps: requestRate, maximum_observed_achieved_rps: result.achieved_ok_rps,
        passed, thresholds: gate, safe_operating_range_rps: passed ? { observed: requestRate, qualifier: `${duration}s only` } : null };
      for (const [name, keyName] of [["error rate <= 0.1%", "error_rate_pass"], ["p95 <= 250 ms", "p95_pass"],
        ["p99 <= 1000 ms", "p99_pass"], ["realtime delivery 100%", "realtime_delivery_pass"], ["realtime p95 <= 1000 ms", "realtime_p95_pass"]]) {
        check(`${stagedStage}: ${name}`, gate[keyName], gate);
      }
      if (!passed) results.stage_progression_blocked = stagedStage === "stage1" ? "stage2 and later stages require a clean stage1" : stagedStage === "stage2" ? "stage3 and later stages require a clean stage2" : "45-minute validation did not meet the defined acceptance thresholds";
    } else if (stagedStage === "stage3") {
      const steps = [];
      let lastCleanRps = null;
      results.capacity = { stage: "stage3", step_seconds: stage3StepSeconds, requested_rps_steps: stage3Steps,
        recommended_safe_operating_range_rps: null, maximum_tested_rps: null, maximum_observed_achieved_rps: null, first_degradation: null, steps };
      for (const rps of stage3Steps) {
        const key = `stage3_${rps}rps`;
        const result = await scenario(env, workVolume, key, ["mixed", "--rps", String(rps), "--duration", String(stage3StepSeconds), "--subscribers", subs, "--label", key]);
        const gate = capacityGate(result);
        const passed = gate.error_rate_pass && gate.p95_pass && gate.p99_pass && gate.realtime_delivery_pass && gate.realtime_p95_pass && gate.resource_pressure_pass;
        steps.push({ target_rps: rps, achieved_ok_rps: result.achieved_ok_rps, passed, thresholds: gate, resources: result.resources });
        results.capacity.maximum_tested_rps = rps;
        results.capacity.maximum_observed_achieved_rps = Math.max(results.capacity.maximum_observed_achieved_rps || 0, result.achieved_ok_rps || 0);
        if (!passed) {
          results.capacity.first_degradation = { target_rps: rps, thresholds: gate,
            resource_pressure: gate.resource_pressure.events[0] || null };
          results.capacity.recommended_safe_operating_range_rps = lastCleanRps;
          log(`stopping Stage 3 at first meaningful degradation (${rps} target requests/s)`);
          break;
        }
        lastCleanRps = rps;
        results.capacity.recommended_safe_operating_range_rps = lastCleanRps;
      }
      results.capacity.all_steps_clean = results.capacity.first_degradation === null;
      if (lastCleanRps !== null) {
        results.faults = await recoveryUnderLoad(env, workVolume, { rps: lastCleanRps, duration: 90,
          terminateAt: 20, restartAt: 45, label: "stage3_recovery" });
        check("recovery: service recovers after backend termination", results.faults.backend_termination.seconds_to_clean_traffic !== null, results.faults.backend_termination);
        check("recovery: service recovers after database restart", results.faults.database_restart.seconds_to_clean_traffic !== null, results.faults.database_restart);
        check("recovery: pool has no waiting clients", results.faults.post_fault_health.pool?.waiting === 0, results.faults.post_fault_health.pool);
        check("recovery: realtime changefeed reconnects", results.faults.post_fault_health.realtime?.connected === true, results.faults.post_fault_health.realtime);
        check("recovery: abandoned realtime streams are released", results.faults.realtime_subscriptions_after_clients_left === 0, results.faults.realtime_subscriptions_after_clients_left);
        results.capacity.recovery_validation = { status: results.checks.slice(-5).every(entry => entry.passed) ? "passed" : "failed",
          rate_rps: lastCleanRps, backend_termination: results.faults.backend_termination, database_restart: results.faults.database_restart };
      } else {
        results.capacity.recovery_validation = { status: "not_run", reason: "Stage 3 produced no clean rate at which to inject connection faults." };
      }
    }
  } else {
  await scenario(env, workVolume, "warmup", ["mixed", "--rps", "50", "--duration", quick ? "10" : "20", "--label", "warmup"]);
  const sustained = await scenario(env, workVolume, "sustained", ["mixed", "--rps", String(PROFILE.sustained_rps), "--duration", quick ? "20" : "120", "--subscribers", subs, "--label", "sustained"]);
  const peak = await scenario(env, workVolume, "peak", ["mixed", "--rps", String(PROFILE.peak_rps), "--duration", quick ? "15" : "60", "--subscribers", subs, "--label", "peak"]);
  for (const [scenarioKey, result] of [["sustained", sustained], ["peak", peak]]) {
    const errorRate = result.errors / result.scheduled;
    check(`${scenarioKey}: error rate <= 0.1%`, errorRate <= PROFILE.targets.error_rate_max, { error_rate: errorRate, errors: result.errors, scheduled: result.scheduled });
    check(`${scenarioKey}: p95 <= 250 ms`, result.latency_all.p95_ms <= PROFILE.targets.p95_ms_max, result.latency_all);
    check(`${scenarioKey}: p99 <= 1000 ms`, result.latency_all.p99_ms <= PROFILE.targets.p99_ms_max, result.latency_all);
    check(`${scenarioKey}: realtime delivery 100%`, result.realtime?.delivery_ratio >= PROFILE.targets.realtime_delivery_min, result.realtime);
    check(`${scenarioKey}: realtime p95 <= 1000 ms`, result.realtime?.delivery_latency?.p95_ms <= PROFILE.targets.realtime_p95_ms_max, result.realtime?.delivery_latency);
  }

  // Stress steps beyond the profile, to locate the saturation point on this hardware. Not a capacity claim.
  for (const rps of quick ? [400] : [300, 400, 600, 800, 1200]) {
    const result = await scenario(env, workVolume, `stress_${rps}`, ["mixed", "--rps", String(rps), "--duration", quick ? "10" : "45", "--subscribers", subs, "--label", `stress ${rps}`]);
    if (result.errors / result.scheduled > 0.05 || result.latency_all.p95_ms > 5000) { log(`stopping stress steps at ${rps} rps`); break; }
  }

  if (!capacityOnly) {
  // Login burst: 10 generator containers (distinct client addresses), 5 logins each, all at once.
  log("scenario login burst");
  // Each authentication scenario starts from an empty limiter table, so earlier scenarios (or a container that
  // reuses a released address) cannot consume its budget. This is a disposable test database.
  const resetRateLimits = () => env.psql("DELETE FROM feltus_base.auth_rate_limits");
  await resetRateLimits();
  const containers = [];
  const startAt = Date.now() + 20000;
  for (let index = 0; index < PROFILE.login_burst / 5; index++) {
    containers.push(await runner(env, workVolume, ["logins", "--first", String(index * 5), "--count", "5", "--concurrency", "5", "--start-at", String(startAt)], { detach: true }));
  }
  if (Date.now() >= startAt) throw new Error("login burst containers were not all started before the shared start time");
  const loginResults = [];
  for (const name of containers) loginResults.push(await collect(name));
  const loginLatencies = loginResults.map(result => result.latency);
  const statuses = {};
  for (const result of loginResults) for (const [status, count] of Object.entries(result.statuses)) statuses[status] = (statuses[status] || 0) + count;
  results.scenarios.login_burst = { clients: containers.length, logins: loginResults.reduce((sum, result) => sum + result.logins, 0), statuses,
    worst_client_p95_ms: Math.max(...loginLatencies.map(latency => latency.p95_ms)), worst_client_max_ms: Math.max(...loginLatencies.map(latency => latency.max_ms)),
    median_client_p50_ms: loginLatencies.map(latency => latency.p50_ms).sort((a, b) => a - b)[Math.floor(loginLatencies.length / 2)], per_client: loginResults };
  check("login burst: all succeed", statuses["200"] === PROFILE.login_burst, statuses);
  check("login burst: p95 <= 2000 ms", results.scenarios.login_burst.worst_client_p95_ms <= PROFILE.targets.login_p95_ms_max, { worst_client_p95_ms: results.scenarios.login_burst.worst_client_p95_ms });

  await resetRateLimits();
  results.scenarios.refresh_race = await runner(env, workVolume, ["refresh-race", "--user", "1", "--racers", "8"]);
  check("refresh: exactly one concurrent refresh wins", results.scenarios.refresh_race.winners <= 1, results.scenarios.refresh_race.statuses);
  check("refresh: replay revokes the token family", results.scenarios.refresh_race.descendants_still_valid === 0, results.scenarios.refresh_race);

  await resetRateLimits();
  results.scenarios.rate_limit = await runner(env, workVolume, ["rate-limit", "--attempts", "30"]);
  const allowed = (results.scenarios.rate_limit.statuses["401"] || 0) + (results.scenarios.rate_limit.statuses["200"] || 0);
  check("rate limit: exactly 10 of 30 concurrent logins from one address are evaluated", allowed === 10 && results.scenarios.rate_limit.statuses["429"] === 20, results.scenarios.rate_limit.statuses);

  // Faults under sustained load with realtime and 5% client-side aborts.
  log("scenario faults");
  const sampler = startSampler(env);
  const faultRunner = await runner(env, workVolume, ["mixed", "--rps", String(PROFILE.sustained_rps), "--duration", quick ? "40" : "90", "--subscribers", subs, "--abort-fraction", "0.05", "--label", "faults"], { detach: true });
  sampler.setRunner(faultRunner);
  let startSeen = null;
  await waitFor(async () => {
    const { stderr } = await docker(["logs", faultRunner]);
    if (/START \d+/.test(stderr)) { startSeen = performance.now(); return true; }
    return false;
  }, 120000, "fault runner did not start");
  const terminateAt = quick ? 10 : 20;
  const restartAt = quick ? 22 : 45;
  await pause(terminateAt * 1000 - (performance.now() - startSeen));
  const terminated = await env.psql("SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = 'feltus_base_runtime_login'");
  const terminatedOffset = Math.round((performance.now() - startSeen) / 100) / 10;
  log(`terminated ${terminated} runtime backends at +${terminatedOffset}s`);
  await pause(restartAt * 1000 - (performance.now() - startSeen));
  const restartBegin = performance.now();
  await docker(["restart", "-t", "10", env.names.db]);
  const restartOffset = Math.round((restartBegin - startSeen) / 100) / 10;
  const restartSeconds = Math.round((performance.now() - restartBegin) / 100) / 10;
  log(`restarted PostgreSQL at +${restartOffset}s (docker restart took ${restartSeconds}s)`);
  const faultResult = await collect(faultRunner);
  faultResult.resources = await sampler.stop();
  results.scenarios.faults = faultResult;
  const health = await (await fetch(`${env.url}/health`)).json();
  await pause(1000);
  const afterStreams = await (await fetch(`${env.url}/health`)).json();
  results.faults = {
    backend_termination: { at_s: terminatedOffset, backends_terminated: Number(terminated), ...recovery(faultResult.timeline, Math.floor(terminatedOffset)) },
    database_restart: { at_s: restartOffset, docker_restart_s: restartSeconds, ...recovery(faultResult.timeline, Math.floor(restartOffset)) },
    client_aborts: faultResult.client_aborts,
    post_fault_health: { status: health.status, pool: health.connections, realtime: health.realtime },
    realtime_subscriptions_after_clients_left: afterStreams.realtime?.subscriptions
  };
  check("faults: service recovers after backend termination", results.faults.backend_termination.seconds_to_clean_traffic !== null, results.faults.backend_termination);
  check("faults: service recovers after a database restart", results.faults.database_restart.seconds_to_clean_traffic !== null, results.faults.database_restart);
  check("faults: pool has no waiting clients after recovery", health.connections?.waiting === 0, health.connections);
  check("faults: realtime changefeed reconnected", health.realtime?.connected === true, health.realtime);
  check("faults: abandoned realtime streams are released", afterStreams.realtime?.subscriptions === 0, afterStreams.realtime);
  }
  }

  const logs = await env.logs();
  results.service_log = { bytes: logs.length, lines: logs.split("\n").length, request_failures_logged: (logs.match(/request failed/g) || []).length, crashed: /Uncaught|FATAL ERROR|heap out of memory/i.test(logs) };
  const final = await env.inspect(env.names.app);
  results.service_state = { running: final.Running, restarts: final.RestartCount ?? 0, oom_killed: final.OOMKilled };
  check("service never crashed or restarted", final.Running === true && !results.service_log.crashed, results.service_state);
} catch (error) {
  results.failure = String(error?.message || error);
  log(`load test failed: ${results.failure}`);
  process.exitCode = 1;
} finally {
  await fs.mkdir(path.dirname(resultsPath), { recursive: true });
  await fs.writeFile(resultsPath, `${JSON.stringify(results, null, 2)}\n`);
  if (run) await run.cleanup();
  log(`results written to ${resultsPath}`);
  if (results.checks.some(entry => !entry.passed)) process.exitCode = 1;
}
