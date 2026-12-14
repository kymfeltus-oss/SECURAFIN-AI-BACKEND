import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backupError } from "./archive.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const TOOLS = new Set(["pg_dump", "pg_restore"]);
const SECRET_ENV_KEYS = [
  "BASE_POSTGRES_PASSWORD", "BASE_RUNTIME_DB_PASSWORD", "BASE_SESSION_SECRET", "BASE_SERVICE_KEY_PEPPER",
  "BASE_STORAGE_SIGNING_SECRET", "BASE_BACKUP_ENCRYPTION_KEY", "BASE_SMTP_PASSWORD", "PGPASSWORD"
];

/**
 * How pg_dump and pg_restore are run:
 *   local     (default) binaries from BASE_BACKUP_PG_BIN_DIR or PATH, connecting to BASE_POSTGRES_HOST/PORT;
 *   compose   inside the Compose service BASE_BACKUP_COMPOSE_SERVICE (default "postgres"), over its loopback;
 *   container inside the Docker container BASE_BACKUP_PG_CONTAINER, over its loopback.
 * Passwords are passed only through the child's environment (PGPASSWORD), never as arguments.
 */
export function pgToolsConfig(env = process.env) {
  const mode = String(env.BASE_BACKUP_PG_TOOLS || "local").trim();
  if (mode === "local") {
    const binDir = String(env.BASE_BACKUP_PG_BIN_DIR || "").trim();
    return Object.freeze({ mode, binDir: binDir ? path.resolve(binDir) : "" });
  }
  if (mode === "compose") {
    const service = String(env.BASE_BACKUP_COMPOSE_SERVICE || "postgres").trim();
    const composeFile = path.resolve(String(env.BASE_BACKUP_COMPOSE_FILE || path.join(repositoryRoot, "docker-compose.yml")));
    if (!CONTAINER.test(service)) throw backupError("PG_TOOLS_CONFIG_INVALID", "BASE_BACKUP_COMPOSE_SERVICE is invalid.", 500);
    return Object.freeze({ mode, service, composeFile });
  }
  if (mode === "container") {
    const container = String(env.BASE_BACKUP_PG_CONTAINER || "").trim();
    if (!CONTAINER.test(container)) throw backupError("PG_TOOLS_CONFIG_INVALID", "BASE_BACKUP_PG_CONTAINER is required for container mode.", 500);
    return Object.freeze({ mode, container });
  }
  throw backupError("PG_TOOLS_CONFIG_INVALID", "BASE_BACKUP_PG_TOOLS must be local, compose or container.", 500);
}

/** Removes configured secret values from tool output before it is logged or reported. */
export function redactSecrets(text, env = process.env) {
  let output = String(text || "");
  for (const key of SECRET_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.length >= 4) output = output.split(value).join("[REDACTED]");
  }
  return output.replace(/password=\S+/gi, "password=[REDACTED]").slice(0, 2000);
}

// Child processes get the ambient environment without FELTUS BASE settings, so service secrets are not
// exposed to pg_dump, pg_restore or the Docker CLI. (Docker Compose reads its own .env for interpolation.)
function toolEnvironment() {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^BASE_/i.test(key) || /^PG/i.test(key) || SECRET_ENV_KEYS.includes(key)) continue;
    environment[key] = value;
  }
  return environment;
}

function connectionArgs(config, connection) {
  if (!IDENTIFIER.test(connection.user || "") || !IDENTIFIER.test(connection.database || "")) {
    throw backupError("PG_TOOLS_CONFIG_INVALID", "Database role and database names must be SQL identifiers.", 500);
  }
  const inContainer = config.mode !== "local";
  const host = inContainer ? "127.0.0.1" : connection.host;
  const port = inContainer ? 5432 : connection.port;
  if (typeof host !== "string" || !/^[A-Za-z0-9_.:-]{1,255}$/.test(host) || !Number.isInteger(port)) {
    throw backupError("PG_TOOLS_CONFIG_INVALID", "Database host settings are invalid.", 500);
  }
  return ["--host", host, "--port", String(port), "--username", connection.user, "--dbname", connection.database, "--no-password"];
}

function command(config, tool, toolArgs, { stdin = false } = {}) {
  if (!TOOLS.has(tool)) throw new TypeError("Unsupported PostgreSQL tool.");
  if (config.mode === "local") {
    return { file: config.binDir ? path.join(config.binDir, tool) : tool, args: toolArgs };
  }
  const envArgs = ["-e", "PGPASSWORD", "-e", "PGSSLMODE"];
  if (config.mode === "compose") {
    return { file: "docker", args: ["compose", "-f", config.composeFile, "exec", "-T", ...envArgs, config.service, tool, ...toolArgs] };
  }
  return { file: "docker", args: ["exec", ...(stdin ? ["-i"] : []), ...envArgs, config.container, tool, ...toolArgs] };
}

/**
 * Spawns pg_dump or pg_restore. Returns { child, done } where done resolves when the process exits
 * successfully and rejects with a coded error (redacted stderr kept only on error.detail) otherwise.
 */
export function spawnPgTool(config, tool, args, { connection = null, password = "", sslMode = "", env = process.env, stdin = false } = {}) {
  const { file, args: fullArgs } = command(config, tool, [...(connection ? connectionArgs(config, connection) : []), ...args], { stdin });
  const childEnv = { ...toolEnvironment(), PGPASSWORD: password || "", PGSSLMODE: sslMode || (config.mode === "local" && connection?.ssl ? "verify-full" : "prefer") };
  const child = spawn(file, fullArgs, {
    cwd: config.mode === "compose" ? path.dirname(config.composeFile) : repositoryRoot,
    env: childEnv,
    stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false
  });
  let stderr = "";
  child.stderr.on("data", chunk => {
    if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
  });
  const done = new Promise((resolve, reject) => {
    child.once("error", error => reject(Object.assign(
      backupError("PG_TOOL_UNAVAILABLE", `${tool} could not be started.`, 500),
      { causeCode: typeof error?.code === "string" ? error.code : undefined }
    )));
    child.once("close", (code, signal) => {
      if (code === 0) return resolve();
      reject(Object.assign(backupError(tool === "pg_dump" ? "PG_DUMP_FAILED" : "PG_RESTORE_FAILED", `${tool} failed.`, 500), {
        exitCode: code,
        signal,
        detail: redactSecrets(stderr, { ...env, PGPASSWORD: password })
      }));
    });
  });
  return { child, done };
}

export async function pgToolVersion(config, tool, { env = process.env } = {}) {
  const { file, args } = command(config, tool, ["--version"]);
  const child = spawn(file, args, {
    cwd: config.mode === "compose" ? path.dirname(config.composeFile) : repositoryRoot,
    env: toolEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString("utf8"); });
  const code = await new Promise((resolve, reject) => {
    child.once("error", () => reject(backupError("PG_TOOL_UNAVAILABLE", `${tool} could not be started.`, 500)));
    child.once("close", resolve);
  });
  const match = /\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?/.exec(output);
  if (code !== 0 || !match) throw backupError("PG_TOOL_UNAVAILABLE", `${tool} is not available: ${redactSecrets(output, env)}`, 500);
  return { text: output.trim(), major: Number(match[1]) };
}
