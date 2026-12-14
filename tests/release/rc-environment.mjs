// Disposable production-mode FELTUS BASE environments for release-candidate validation.
//
// Each environment gets its own Docker network, PostgreSQL 17 cluster (TLS required, SCRAM authentication,
// plaintext TCP rejected), data volume, Mailpit SMTP server (STARTTLS and AUTH required) and an application
// container running NODE_ENV=production as an unprivileged user on a read-only root filesystem, with only
// the runtime database login. Operator commands (migrations, platform backup and restore) run in a separate
// short-lived container that holds the administrator credentials and the PostgreSQL client tools.
//
// Only local images are used. Secrets are generated per run, passed to Docker through the CLI's environment
// (never on a command line) and are never printed. Every Docker resource carries the label
// feltus-base-rc=<run id>; destroy() removes only resources with that label. The developer database, the
// repository's .env and every other container are left untouched.
import crypto from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
export const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const runtimeRoot = path.join(repositoryRoot, ".feltus-runtime");
export const IMAGES = Object.freeze({
  postgres: "postgres:17-alpine",
  node: "node:22-alpine",
  mailpit: "public.ecr.aws/supabase/mailpit:v1.30.2"
});
const APP_UID = "1000:1000";
const DATA_ROOT = "/var/lib/feltus-base";
export const CA_PATH = "/etc/feltus-base/tls/ca.crt";
const SECRET_NAMES = Object.freeze([
  "BASE_POSTGRES_PASSWORD", "BASE_RUNTIME_DB_PASSWORD", "BASE_SERVICE_KEY_PEPPER", "BASE_STORAGE_SIGNING_SECRET",
  "BASE_BACKUP_ENCRYPTION_KEY", "BASE_SMTP_PASSWORD", "BASE_SESSION_SECRET"
]);
const opensslCandidates = process.env.OPENSSL_BIN ? [process.env.OPENSSL_BIN] : process.platform === "win32"
  ? [path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin", "openssl.exe"), "openssl.exe"]
  : ["openssl"];

export const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

/** Number of migration files in the working tree, i.e. what a fresh environment must apply. */
export async function migrationCount({ through = null } = {}) {
  return (await fs.readdir(path.join(repositoryRoot, "migrations")))
    .filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name) && (!through || name.slice(0, 4) <= through)).length;
}

// The Docker CLI never receives FELTUS BASE or PostgreSQL settings from the caller's environment; only the
// values named for one invocation are added, so `-e NAME` forwards exactly those.
function cleanEnvironment(extra = {}) {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(BASE_|PG|POSTGRES_)/i.test(key) || key === "NODE_EXTRA_CA_CERTS") continue;
    environment[key] = value;
  }
  return { ...environment, ...extra };
}

export async function docker(args, { env = {}, timeout = 180000 } = {}) {
  return execFile("docker", args, { cwd: repositoryRoot, env: cleanEnvironment(env), windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout });
}

async function openssl(args) {
  let lastError;
  for (const executable of opensslCandidates) {
    try { return await execFile(executable, args, { windowsHide: true, maxBuffer: 1024 * 1024 }); }
    catch (error) { lastError = error; if (error.code !== "ENOENT") throw error; }
  }
  throw Object.assign(new Error("OpenSSL is required for the release-candidate TLS environment."), { cause: lastError });
}

export function generateSecrets() {
  const hex = () => crypto.randomBytes(32).toString("hex");
  return {
    BASE_POSTGRES_PASSWORD: hex(),
    BASE_RUNTIME_DB_PASSWORD: hex(),
    BASE_SERVICE_KEY_PEPPER: hex(),
    BASE_STORAGE_SIGNING_SECRET: hex(),
    BASE_BACKUP_ENCRYPTION_KEY: hex(),
    BASE_SMTP_PASSWORD: crypto.randomBytes(24).toString("base64url"),
    BASE_SESSION_SECRET: hex()
  };
}

/** A private CA and one server certificate for the database and SMTP hosts of one environment. */
async function createTls(directory) {
  const privateDir = path.join(directory, "private");
  const publicDir = path.join(directory, "public");
  await fs.mkdir(privateDir, { recursive: true });
  await fs.mkdir(publicDir, { recursive: true });
  const file = name => path.join(privateDir, name);
  await openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", file("ca.key"), "-out", file("ca.crt"), "-sha256", "-days", "2",
    "-subj", "/CN=FELTUS BASE release-candidate test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
  await openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", file("server.key"), "-out", file("server.csr"), "-subj", "/CN=db"]);
  await fs.writeFile(file("server.ext"), [
    "subjectAltName=DNS:db,DNS:mail,DNS:localhost,IP:127.0.0.1",
    "basicConstraints=CA:FALSE",
    "keyUsage=critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth",
    ""
  ].join("\n"));
  await openssl(["x509", "-req", "-in", file("server.csr"), "-CA", file("ca.crt"), "-CAkey", file("ca.key"), "-CAcreateserial",
    "-out", file("server.crt"), "-days", "2", "-sha256", "-extfile", file("server.ext")]);
  await fs.writeFile(file("pg_hba.conf"), [
    "# Container-internal Unix socket only (initdb scripts and operator diagnostics).",
    "local all all trust",
    "hostssl all all 0.0.0.0/0 scram-sha-256",
    "hostssl all all ::/0 scram-sha-256",
    "hostnossl all all 0.0.0.0/0 reject",
    "hostnossl all all ::/0 reject",
    ""
  ].join("\n"));
  await fs.copyFile(file("ca.crt"), path.join(publicDir, "ca.crt"));
  // A second, unrelated CA used to prove that certificate verification is enforced.
  await openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", file("other-ca.key"), "-out", path.join(publicDir, "other-ca.crt"),
    "-sha256", "-days", "2", "-subj", "/CN=Untrusted test CA"]);
  return { privateDir, publicDir };
}

export function bind(source, target, readonly = true) {
  return ["--mount", `type=bind,source=${source},target=${target}${readonly ? ",readonly" : ""}`];
}

export function volume(name, target, readonly = false) {
  return ["--mount", `type=volume,source=${name},target=${target}${readonly ? ",readonly" : ""}`];
}

// The application code is copied once per run into a read-only volume on the Docker host's Linux filesystem
// (as a deployment would install it), rather than bind-mounted from the Windows working tree.
const CODE_ENTRIES = ["src", "scripts", "migrations", "public", "node_modules", "package.json", "package-lock.json", path.join("tests", "release")];
const codeVolumeName = runId => `feltus-base-rc-${runId}-code`;
export const CODE_MOUNTS = runId => volume(codeVolumeName(runId), "/app", true);

async function populateCodeVolume(runId, { migrationsThrough = null } = {}) {
  const name = codeVolumeName(runId);
  await docker(["volume", "create", "--label", `feltus-base-rc=${runId}`, name]);
  const helper = `feltus-base-rc-${runId}-code-copy`;
  await docker(["create", "--label", `feltus-base-rc=${runId}`, "--name", helper, ...volume(name, "/app"), IMAGES.node, "true"]);
  try {
    await docker(["run", "--rm", "--label", `feltus-base-rc=${runId}`, "--user", "0", ...volume(name, "/app"), "--entrypoint", "mkdir", IMAGES.node, "-p", "/app/tests"]);
    for (const entry of CODE_ENTRIES) await docker(["cp", path.join(repositoryRoot, entry), `${helper}:/app/${entry.replaceAll(path.sep, "/")}`]);
  } finally {
    await docker(["rm", "-f", helper]).catch(() => {});
  }
  await docker(["run", "--rm", "--label", `feltus-base-rc=${runId}`, "--user", "0", ...volume(name, "/app"), "--entrypoint", "sh", IMAGES.node, "-c",
    "chown -R 0:0 /app && find /app -type d -exec chmod 755 {} + && find /app -type f -exec chmod 644 {} +"]);
  if (migrationsThrough) {
    // Baseline measurements: the environment gets only the migrations up to and including this version.
    if (!/^\d{4}$/.test(migrationsThrough)) throw new Error("RC_MIGRATIONS_THROUGH must be a four-digit migration version.");
    await docker(["run", "--rm", "--label", `feltus-base-rc=${runId}`, "--user", "0", ...volume(name, "/app"), "--entrypoint", "sh", IMAGES.node, "-c",
      `for file in /app/migrations/[0-9][0-9][0-9][0-9]_*.sql; do version=$(basename "$file" | cut -c1-4); if [ "$version" -gt ${migrationsThrough} ]; then rm "$file"; fi; done`]);
  }
}

/** Copies migration files into a run's code volume (an in-place upgrade of an environment built with a cutoff). */
export async function addMigrationsToCodeVolume(runId, names) {
  const name = codeVolumeName(runId);
  const helper = `feltus-base-rc-${runId}-code-upgrade`;
  await docker(["create", "--label", `feltus-base-rc=${runId}`, "--name", helper, ...volume(name, "/app"), IMAGES.node, "true"]);
  try {
    for (const file of names) {
      if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(file)) throw new Error(`Not a migration file name: ${file}`);
      await docker(["cp", path.join(repositoryRoot, "migrations", file), `${helper}:/app/migrations/${file}`]);
    }
  } finally {
    await docker(["rm", "-f", helper]).catch(() => {});
  }
  await docker(["run", "--rm", "--label", `feltus-base-rc=${runId}`, "--user", "0", ...volume(name, "/app"), "--entrypoint", "sh", IMAGES.node, "-c",
    "chown -R 0:0 /app/migrations && chmod 644 /app/migrations/*.sql"]);
}

export function envFlags(values) {
  return Object.keys(values).flatMap(name => ["-e", name]);
}

async function publishedPort(container, target) {
  const { stdout } = await docker(["port", container, target]);
  const match = /127\.0\.0\.1:(\d+)/.exec(stdout);
  if (!match) throw new Error(`Container ${container} did not publish ${target} on loopback.`);
  return Number(match[1]);
}

async function ensureNodeBinaryVolume(runId, name) {
  await docker(["volume", "create", "--label", `feltus-base-rc=${runId}`, name]);
  await docker(["run", "--rm", "--label", `feltus-base-rc=${runId}`, "--user", "0", ...volume(name, "/out"), "--entrypoint", "cp", IMAGES.node, "/usr/local/bin/node", "/out/node"]);
}

/**
 * Creates (but does not start the application of) one isolated environment.
 *   label       short name, e.g. "a" or "b"
 *   runId       shared by environments of one validation run (cleanup scope)
 *   secrets     generateSecrets() output; application secrets can be shared between environments
 *   adminUser   administrator role created by the PostgreSQL image
 */
export async function createEnvironment({ label, runId, secrets = generateSecrets(), adminUser = "feltus_base", runtimeUser = "feltus_base_runtime_login", database = "feltus_base", smtpUser = "rc-smtp", poolMax = "10", extraAppEnv = {} } = {}) {
  if (!/^[a-z][a-z0-9]{0,9}$/.test(label) || !/^[a-f0-9]{12}$/.test(runId)) throw new TypeError("Invalid environment label or run id.");
  const prefix = `feltus-base-rc-${runId}-${label}`;
  const names = {
    network: `${prefix}-net`, db: `${prefix}-db`, mail: `${prefix}-mail`, app: `${prefix}-app`,
    pgdata: `${prefix}-pgdata`, data: `${prefix}-data`, nodebin: `feltus-base-rc-${runId}-nodebin`
  };
  const workDir = path.join(runtimeRoot, `rc-${runId}-${label}`);
  if (!workDir.startsWith(`${runtimeRoot}${path.sep}`)) throw new Error("Release-candidate files must stay under .feltus-runtime.");
  await fs.mkdir(workDir, { recursive: true });
  const tls = await createTls(workDir);
  const labels = ["--label", `feltus-base-rc=${runId}`];
  const state = { appPort: null, mailApiPort: null, appEnv: null, created: [] };

  const baseEnv = {
    NODE_ENV: "production",
    BASE_HOST: "0.0.0.0",
    BASE_PORT: "4310",
    BASE_PUBLIC_URL: "https://base.rc.test",
    BASE_ALLOWED_ORIGINS: "https://app.rc.test",
    BASE_PUBLIC_SIGNUP: "true",
    BASE_POSTGRES_HOST: "db",
    BASE_POSTGRES_PORT: "5432",
    BASE_POSTGRES_DB: database,
    BASE_RUNTIME_DB_USER: runtimeUser,
    BASE_RUNTIME_DB_PASSWORD: secrets.BASE_RUNTIME_DB_PASSWORD,
    BASE_DATABASE_SSL: "true",
    BASE_DATABASE_POOL_MAX: poolMax,
    BASE_STORAGE_ROOT: `${DATA_ROOT}/storage`,
    BASE_BACKUP_ROOT: `${DATA_ROOT}/backups`,
    BASE_SERVICE_KEY_PEPPER: secrets.BASE_SERVICE_KEY_PEPPER,
    BASE_STORAGE_SIGNING_SECRET: secrets.BASE_STORAGE_SIGNING_SECRET,
    BASE_BACKUP_ENCRYPTION_KEY: secrets.BASE_BACKUP_ENCRYPTION_KEY,
    BASE_SMTP_HOST: "mail",
    BASE_SMTP_PORT: "1025",
    BASE_SMTP_SECURE: "false",
    BASE_SMTP_USERNAME: smtpUser,
    BASE_SMTP_PASSWORD: secrets.BASE_SMTP_PASSWORD,
    BASE_SMTP_FROM: "no-reply@rc.test",
    NODE_EXTRA_CA_CERTS: CA_PATH
  };

  async function createInfrastructure() {
    await docker(["network", "create", ...labels, names.network]);
    for (const name of [names.pgdata, names.data]) await docker(["volume", "create", ...labels, name]);
    // Application data volume: owned by the unprivileged application user, private permissions.
    await docker(["run", "--rm", ...labels, "--user", "0", ...volume(names.data, "/data"), "--entrypoint", "sh", IMAGES.node, "-c",
      "mkdir -p /data/storage /data/backups && chown -R 1000:1000 /data && chmod 700 /data /data/storage /data/backups"]);
    const dbEnv = {
      POSTGRES_USER: adminUser, POSTGRES_PASSWORD: secrets.BASE_POSTGRES_PASSWORD, POSTGRES_DB: database,
      BASE_RUNTIME_DB_USER: runtimeUser, BASE_RUNTIME_DB_PASSWORD: secrets.BASE_RUNTIME_DB_PASSWORD
    };
    await docker(["run", "-d", ...labels, "--name", names.db, "--network", names.network, "--network-alias", "db", ...envFlags(dbEnv),
      ...bind(tls.privateDir, "/tls-in"),
      ...bind(path.join(repositoryRoot, "docker", "init-runtime-role.sh"), "/docker-entrypoint-initdb.d/010-runtime-role.sh"),
      ...volume(names.pgdata, "/var/lib/postgresql/data"),
      "--entrypoint", "sh", IMAGES.postgres, "-c",
      "install -d -o postgres -g postgres -m 700 /etc/pgtls && install -o postgres -g postgres -m 600 /tls-in/server.key /etc/pgtls/server.key && " +
      "install -o postgres -g postgres -m 644 /tls-in/server.crt /etc/pgtls/server.crt && install -o postgres -g postgres -m 644 /tls-in/pg_hba.conf /etc/pgtls/pg_hba.conf && " +
      "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_min_protocol_version=TLSv1.2 -c ssl_cert_file=/etc/pgtls/server.crt " +
      "-c ssl_key_file=/etc/pgtls/server.key -c hba_file=/etc/pgtls/pg_hba.conf -c password_encryption=scram-sha-256 -c max_connections=200"
    ], { env: dbEnv });
    await fs.writeFile(path.join(tls.privateDir, "smtp.auth"), `${smtpUser}:${secrets.BASE_SMTP_PASSWORD}\n`, { mode: 0o600 });
    await docker(["run", "-d", ...labels, "--name", names.mail, "--network", names.network, "--network-alias", "mail",
      "--publish", "127.0.0.1::8025/tcp", ...bind(tls.privateDir, "/tls"),
      "-e", "MP_SMTP_TLS_CERT=/tls/server.crt", "-e", "MP_SMTP_TLS_KEY=/tls/server.key", "-e", "MP_SMTP_AUTH_FILE=/tls/smtp.auth",
      "-e", "MP_SMTP_REQUIRE_STARTTLS=true", "-e", "MP_DATABASE=/tmp/mailpit.db", "-e", "MP_MAX_MESSAGES=5000", IMAGES.mailpit]);
    state.mailApiPort = await publishedPort(names.mail, "8025/tcp");
    await waitFor(async () => {
      const { stdout } = await docker(["exec", names.db, "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", adminUser, "-d", database]).catch(() => ({ stdout: "" }));
      return /accepting connections/.test(stdout);
    }, 60000, "PostgreSQL did not become ready.");
    await waitFor(async () => (await fetch(`http://127.0.0.1:${state.mailApiPort}/api/v1/messages?limit=1`).catch(() => null))?.ok === true, 30000, "Mailpit did not become ready.");
  }

  /** Runs a Node script from the repository in the operator container (administrator credentials, pg tools). */
  async function operator(args, { env: extra = {}, timeout = 600000, allowFailure = false } = {}) {
    const values = {
      ...baseEnv,
      BASE_POSTGRES_USER: adminUser,
      BASE_POSTGRES_PASSWORD: secrets.BASE_POSTGRES_PASSWORD,
      BASE_BACKUP_PG_TOOLS: "local",
      BASE_BACKUP_PG_BIN_DIR: "/usr/local/bin",
      HOME: "/home/operator",
      ...extra
    };
    try {
      const result = await docker(["run", "--rm", ...labels, "--network", names.network, "--user", APP_UID, "--read-only", "--tmpfs", "/tmp",
        ...envFlags(values), ...CODE_MOUNTS(runId), ...volume(names.nodebin, "/opt/node", true), ...volume(names.data, DATA_ROOT),
        ...bind(path.join(tls.publicDir, "ca.crt"), CA_PATH), ...bind(path.join(tls.publicDir, "ca.crt"), "/home/operator/.postgresql/root.crt"),
        "-w", "/app", "--entrypoint", "/opt/node/node", IMAGES.postgres, ...args], { env: values, timeout });
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      if (!allowFailure) throw Object.assign(new Error(`Operator command failed: ${args.slice(0, 3).join(" ")}`), { stdout: error.stdout, stderr: error.stderr, exitCode: error.code });
      return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout || "", stderr: error.stderr || "" };
    }
  }

  function applicationEnvironment(overrides = {}) {
    const values = { ...baseEnv, ...extraAppEnv, ...overrides };
    for (const [key, value] of Object.entries(values)) if (value === null) delete values[key];
    return values;
  }

  /** Creates and starts the application container; waits for readiness unless expectFailure is set. */
  async function startApp({ overrides = {}, name = names.app, expectFailure = false, caFile = "ca.crt", ready = "/health", hostPort = null } = {}) {
    if (hostPort !== null && (!Number.isInteger(hostPort) || hostPort < 1024 || hostPort > 65535)) {
      throw new TypeError("The optional app host port must be an integer from 1024 through 65535.");
    }
    const publish = hostPort === null ? "127.0.0.1::4310/tcp" : `127.0.0.1:${hostPort}:4310/tcp`;
    const values = applicationEnvironment(overrides);
    await docker(["rm", "-f", name]).catch(() => {});
    await docker(["run", "-d", ...labels, "--name", name, "--network", names.network, "--network-alias", name === names.app ? "app" : name,
      "--publish", publish, "--user", APP_UID, "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--stop-timeout", "30", ...envFlags(values), ...CODE_MOUNTS(runId), ...volume(names.data, DATA_ROOT),
      ...bind(path.join(tls.publicDir, caFile), CA_PATH), "-w", "/app", IMAGES.node, "node", "src/server.js"], { env: values });
    if (name === names.app) state.appEnv = values;
    if (expectFailure) {
      await waitFor(async () => (await inspect(name)).Status === "exited", 30000, "The misconfigured application did not exit.");
      return { name, state: await inspect(name), logs: await logs(name) };
    }
    const port = await publishedPort(name, "4310/tcp");
    if (name === names.app) state.appPort = port;
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}${ready}`).catch(() => null))?.status === 200, 60000, "The application did not become ready.");
    return { name, port, url: `http://127.0.0.1:${port}` };
  }

  async function inspect(name) {
    const { stdout } = await docker(["inspect", "--format", "{{json .State}}", name]);
    return JSON.parse(stdout);
  }

  async function logs(name = names.app, { timestamps = false } = {}) {
    const { stdout, stderr } = await docker(["logs", ...(timestamps ? ["--timestamps"] : []), name]);
    return `${stdout}${stderr}`;
  }

  /** Sends SIGTERM through `docker stop` and reports how the process ended. */
  async function stopApp({ name = names.app, timeoutSeconds = 30 } = {}) {
    const started = performance.now();
    await docker(["stop", "-t", String(timeoutSeconds), name], { timeout: (timeoutSeconds + 30) * 1000 });
    const elapsedMs = Math.round(performance.now() - started);
    const final = await inspect(name);
    return { elapsedMs, exitCode: final.ExitCode, oomKilled: final.OOMKilled, finishedAt: final.FinishedAt };
  }

  async function restartStoppedApp() {
    await docker(["start", names.app]);
    state.appPort = await publishedPort(names.app, "4310/tcp");
    await waitFor(async () => (await fetch(`http://127.0.0.1:${state.appPort}/health`).catch(() => null))?.status === 200, 60000, "The application did not become ready after restart.");
    return url();
  }

  /** psql as the administrator over the database container's Unix socket. Returns unaligned rows. */
  async function psql(sql, { db = database } = {}) {
    const { stdout } = await docker(["exec", names.db, "psql", "-U", adminUser, "-d", db, "-v", "ON_ERROR_STOP=1", "-At", "-c", sql]);
    return stdout.trim();
  }

  /** Runs a one-off container on this environment's network (for example psql or a load generator). */
  async function runInNetwork(image, args, { env: values = {}, entrypoint = null, mounts = [], timeout = 600000, allowFailure = false, user = null } = {}) {
    try {
      const result = await docker(["run", "--rm", ...labels, "--network", names.network, ...(user ? ["--user", user] : []), ...envFlags(values), ...mounts,
        ...(entrypoint ? ["--entrypoint", entrypoint] : []), image, ...args], { env: values, timeout });
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      if (!allowFailure) throw Object.assign(new Error(`Network command failed in ${image}.`), { stdout: error.stdout, stderr: error.stderr });
      return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout || "", stderr: error.stderr || "" };
    }
  }

  async function appShell(command) {
    const { stdout } = await docker(["exec", names.app, "sh", "-c", command]);
    return stdout;
  }

  async function copyFromData(containerPath, hostPath) {
    // A short-lived helper container reads the data volume; the application container is not required.
    const helper = `${prefix}-copy-${crypto.randomBytes(3).toString("hex")}`;
    await docker(["create", ...labels, "--name", helper, ...volume(names.data, DATA_ROOT, true), IMAGES.node, "true"]);
    try { await docker(["cp", `${helper}:${containerPath}`, hostPath]); }
    finally { await docker(["rm", "-f", helper]).catch(() => {}); }
  }

  async function copyToData(hostPath, containerPath) {
    const helper = `${prefix}-copy-${crypto.randomBytes(3).toString("hex")}`;
    await docker(["create", ...labels, "--name", helper, ...volume(names.data, DATA_ROOT), IMAGES.node, "true"]);
    try {
      await docker(["cp", hostPath, `${helper}:${containerPath}`]);
    } finally {
      await docker(["rm", "-f", helper]).catch(() => {});
    }
    // docker cp writes as root; hand the files to the application user with private permissions.
    await docker(["run", "--rm", ...labels, "--user", "0", ...volume(names.data, DATA_ROOT), "--entrypoint", "sh", IMAGES.node, "-c",
      `chown -R 1000:1000 '${containerPath}' && find '${containerPath}' -type d -exec chmod 700 {} + && find '${containerPath}' -type f -exec chmod 600 {} +`]);
  }

  /** Runs a shell command as the application user against the data volume (no application container needed). */
  async function dataShell(command) {
    const { stdout } = await docker(["run", "--rm", ...labels, "--user", APP_UID, ...volume(names.data, DATA_ROOT), "--entrypoint", "sh", IMAGES.node, "-c", command]);
    return stdout;
  }

  /** Removes this environment's containers, network and volumes (and only those). */
  async function destroy() {
    for (const name of [names.app, names.mail, names.db]) await docker(["rm", "-f", "-v", name]).catch(() => {});
    const { stdout } = await docker(["ps", "-aq", "--filter", `label=feltus-base-rc=${runId}`, "--filter", `name=${prefix}`]).catch(() => ({ stdout: "" }));
    for (const id of stdout.split(/\s+/).filter(Boolean)) await docker(["rm", "-f", "-v", id]).catch(() => {});
    await docker(["network", "rm", names.network]).catch(() => {});
    for (const name of [names.pgdata, names.data]) await docker(["volume", "rm", name]).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true });
  }

  function url() {
    return `http://127.0.0.1:${state.appPort}`;
  }

  await createInfrastructure();
  return Object.freeze({
    label, runId, names, secrets, adminUser, runtimeUser, database, smtpUser, workDir, tls,
    get url() { return url(); },
    get mailApi() { return `http://127.0.0.1:${state.mailApiPort}`; },
    get appEnv() { return state.appEnv; },
    operator, runInNetwork, startApp, stopApp, restartStoppedApp, inspect, logs, psql, appShell, copyFromData, copyToData, dataShell, destroy, applicationEnvironment
  });
}

export async function waitFor(check, timeoutMs, message) {
  const stopAt = Date.now() + timeoutMs;
  while (Date.now() < stopAt) {
    try { if (await check()) return; } catch { /* not ready yet */ }
    await pause(250);
  }
  throw new Error(message);
}

/** Creates a run: the shared Node binary volume plus a cleanup that removes every resource of the run. */
export async function createRun({ migrationsThrough = process.env.RC_MIGRATIONS_THROUGH || null } = {}) {
  const runId = crypto.randomBytes(6).toString("hex");
  const nodebin = `feltus-base-rc-${runId}-nodebin`;
  await ensureNodeBinaryVolume(runId, nodebin);
  await populateCodeVolume(runId, { migrationsThrough });
  async function cleanup() {
    const { stdout: containers } = await docker(["ps", "-aq", "--filter", `label=feltus-base-rc=${runId}`]).catch(() => ({ stdout: "" }));
    for (const id of containers.split(/\s+/).filter(Boolean)) await docker(["rm", "-f", "-v", id]).catch(() => {});
    const { stdout: networks } = await docker(["network", "ls", "-q", "--filter", `label=feltus-base-rc=${runId}`]).catch(() => ({ stdout: "" }));
    for (const id of networks.split(/\s+/).filter(Boolean)) await docker(["network", "rm", id]).catch(() => {});
    const { stdout: volumes } = await docker(["volume", "ls", "-q", "--filter", `label=feltus-base-rc=${runId}`]).catch(() => ({ stdout: "" }));
    for (const id of volumes.split(/\s+/).filter(Boolean)) await docker(["volume", "rm", id]).catch(() => {});
    for (const entry of await fs.readdir(runtimeRoot).catch(() => [])) {
      if (entry.startsWith(`rc-${runId}-`)) await fs.rm(path.join(runtimeRoot, entry), { recursive: true, force: true });
    }
  }
  return { runId, cleanup, migrationsThrough };
}

/** Every secret value of an environment, for log-redaction scans. */
export function secretValues(secrets) {
  return SECRET_NAMES.map(name => secrets[name]).filter(value => typeof value === "string" && value.length >= 8);
}
