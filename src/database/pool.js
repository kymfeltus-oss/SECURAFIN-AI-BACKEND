import pg from "pg";

const { Pool, Client } = pg;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RETRYABLE_CONNECTION_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "57P01", "57P02", "57P03"]);
// Separate advisory-lock namespace from migration, job and storage locks. Acquired before BEGIN so an
// RR transaction queued behind a deletion fence cannot pin a pre-deletion snapshot while it waits.
const PROJECT_FENCE_NAMESPACE = 1179406164;
// Failures while a new connection is being established. No SQL has run, so another attempt is always safe.
const TRANSIENT_CONNECT_CODES = new Set([...RETRYABLE_CONNECTION_CODES, "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "53300"]);

function isTransientConnectFailure(error) {
  return TRANSIENT_CONNECT_CODES.has(error?.code) || /^Connection terminated/.test(String(error?.message || ""));
}

function isConnectionLoss(error) {
  return RETRYABLE_CONNECTION_CODES.has(error?.code) || /^Connection terminated/.test(String(error?.message || ""));
}

function databaseUnavailable(cause) {
  return Object.assign(new Error("PostgreSQL is temporarily unavailable."), {
    code: "DATABASE_UNAVAILABLE",
    status: 503,
    causeCode: typeof cause?.code === "string" ? cause.code : "DATABASE_CONNECTION_ERROR"
  });
}

const ISOLATION_LEVELS = new Map([
  ["read committed", "READ COMMITTED"],
  ["repeatable read", "REPEATABLE READ"],
  ["serializable", "SERIALIZABLE"]
]);

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function positiveInteger(value, fallback, { min = 1, max = 60000 } = {}) {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function connectionOptions(env, role) {
  const isAdmin = role === "admin";
  const user = isAdmin ? env.BASE_POSTGRES_USER : env.BASE_RUNTIME_DB_USER;
  const password = isAdmin ? env.BASE_POSTGRES_PASSWORD : env.BASE_RUNTIME_DB_PASSWORD;
  if (!env.BASE_POSTGRES_HOST || !user || !password || !env.BASE_POSTGRES_DB) {
    throw Object.assign(new Error(`Database ${role} connection settings are incomplete.`), { code: "DATABASE_CONFIG_INVALID" });
  }
  const ssl = env.BASE_DATABASE_SSL === "true"
    ? { rejectUnauthorized: env.BASE_DATABASE_SSL_VERIFY !== "false" }
    : false;
  if (env.NODE_ENV === "production" && !ssl) {
    throw Object.assign(new Error("TLS must be enabled for PostgreSQL outside local development."), { code: "DATABASE_TLS_REQUIRED" });
  }
  return {
    host: env.BASE_POSTGRES_HOST,
    port: positiveInteger(env.BASE_POSTGRES_PORT, 55432, { max: 65535 }),
    user,
    password,
    database: env.BASE_POSTGRES_DB,
    ssl,
    application_name: `feltus-base-${role}`
  };
}

function reportPoolError(role, error, logger) {
  // Do not log connection strings, server messages, query text, or authentication details.
  logger.error?.("FELTUS BASE PostgreSQL pool connection failed.", {
    role,
    code: typeof error?.code === "string" ? error.code : "DATABASE_CONNECTION_ERROR"
  });
}

export function createPool({ env = process.env, role = "runtime", logger = console, PoolType = Pool } = {}) {
  if (role !== "runtime" && role !== "admin") throw new TypeError("Database pool role is invalid.");
  const config = connectionOptions(env, role);
  const pool = new PoolType({
    ...config,
    max: positiveInteger(env.BASE_DATABASE_POOL_MAX, 10, { min: 1, max: 100 }),
    connectionTimeoutMillis: positiveInteger(env.BASE_DATABASE_CONNECT_TIMEOUT_MS, 5000, { max: 30000 }),
    idleTimeoutMillis: positiveInteger(env.BASE_DATABASE_IDLE_TIMEOUT_MS, 30000, { max: 300000 }),
    maxLifetimeSeconds: positiveInteger(env.BASE_DATABASE_MAX_LIFETIME_SECONDS, 1800, { max: 86400 }),
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    allowExitOnIdle: false,
    onConnect: async client => {
      await client.query("SET statement_timeout = '15s'");
      await client.query("SET lock_timeout = '3s'");
      await client.query("SET idle_in_transaction_session_timeout = '30s'");
    }
  });
  pool.on("error", error => reportPoolError(role, error, logger));
  return pool;
}

export function createDatabase({ env = process.env, logger = console, pool = null, connectRetries = 2, retryDelayMs = 100 } = {}) {
  const runtimePool = pool || createPool({ env, role: "runtime", logger });
  const connectAttempts = 1 + Math.min(Math.max(Number.isInteger(connectRetries) ? connectRetries : 2, 0), 5);

  // Centralized connection acquisition with bounded recovery. Pool exhaustion ("timeout exceeded when
  // trying to connect") is not retried: adding attempts under saturation only lengthens the queue.
  async function acquire() {
    for (let attempt = 1; ; attempt++) {
      try {
        return await runtimePool.connect();
      } catch (error) {
        if (attempt >= connectAttempts || !isTransientConnectFailure(error)) throw databaseUnavailable(error);
        await pause(retryDelayMs * (2 ** (attempt - 1)) + Math.floor(Math.random() * retryDelayMs));
      }
    }
  }

  // pg-pool detaches its idle error listener while a client is checked out, and pg emits 'error' for
  // socket failures and for server FATALs that arrive between queries (administrator termination,
  // idle_in_transaction_session_timeout). Unhandled, that event crashes the process. Every checkout
  // therefore records connection loss itself and discards the client when it is released.
  async function checkout() {
    const client = await acquire();
    let lostError = null;
    const onError = error => {
      if (!lostError) reportPoolError("runtime", error, logger);
      lostError = error;
    };
    client.on("error", onError);
    return {
      client,
      lost: () => lostError !== null,
      release(discard = false) {
        client.off("error", onError);
        const remove = discard || lostError !== null;
        // A discarded client may still report its own shutdown; never let that escape as uncaught.
        if (remove) client.on("error", () => {});
        client.release(remove);
      }
    };
  }

  async function query(text, values = [], { retrySafe = false, retries = 2 } = {}) {
    if (typeof text !== "string" || !text.trim() || !Array.isArray(values)) {
      throw new TypeError("Database queries require SQL text and a parameter array.");
    }
    const limit = retrySafe ? Math.min(positiveInteger(String(retries), 2, { max: 3 }), 3) : 0;
    for (let attempt = 0; ; attempt++) {
      const lease = await checkout();
      let lost = false;
      try {
        return await lease.client.query({ text, values });
      } catch (error) {
        lost = isConnectionLoss(error) || lease.lost();
        // Statements are retried only when the caller marked them idempotent and the connection was lost.
        if (attempt >= limit || !lost) throw error;
      } finally {
        lease.release(lost);
      }
      await pause(50 * (2 ** attempt));
    }
  }

  async function withTransaction(context, callback) {
    if (!context || typeof callback !== "function") throw new TypeError("A transaction context and callback are required.");
    const userId = context.userId == null ? "" : String(context.userId);
    const projectId = context.projectId == null ? "" : String(context.projectId).toLowerCase();
    const agentId = context.agentId == null ? "" : String(context.agentId).toLowerCase();
    if ((userId && !UUID.test(userId)) || (projectId && !UUID.test(projectId)) || (agentId && !UUID.test(agentId))) {
      throw Object.assign(new TypeError("Transaction identity is invalid."), { code: "DATABASE_CONTEXT_INVALID" });
    }
    if (agentId && !projectId) {
      throw Object.assign(new TypeError("An agent transaction requires a project context."), { code: "DATABASE_CONTEXT_INVALID" });
    }
    if ((context.requireUser && !userId) || (context.requireProject && !projectId)) {
      throw Object.assign(new TypeError("A user and project are required for this transaction."), { code: "DATABASE_CONTEXT_REQUIRED" });
    }
    if ((context.deletionBackup === true || context.restoreId != null || context.projectLock != null) && !projectId) {
      throw Object.assign(new TypeError("A deletion backup requires a project context."), { code: "DATABASE_CONTEXT_INVALID" });
    }
    if (context.restoreId != null && !UUID.test(String(context.restoreId))) {
      throw Object.assign(new TypeError("Restore transaction identity is invalid."), { code: "DATABASE_CONTEXT_INVALID" });
    }
    const projectLock = context.projectLock ?? (projectId ? "shared" : null);
    if (projectLock !== null && projectLock !== "shared" && projectLock !== "exclusive") {
      throw Object.assign(new TypeError("Project transaction lock mode is invalid."), { code: "DATABASE_CONTEXT_INVALID" });
    }
    const isolation = context.isolation == null ? null : ISOLATION_LEVELS.get(context.isolation);
    if (context.isolation != null && !isolation) {
      throw Object.assign(new TypeError("Transaction isolation level is invalid."), { code: "DATABASE_CONTEXT_INVALID" });
    }
    const begin = `BEGIN${isolation ? ` ISOLATION LEVEL ${isolation}` : ""}${context.readOnly === true ? " READ ONLY" : ""}`;
    const lease = await checkout();
    const client = lease.client;
    let open = false;
    let discard = false;
    let projectFenceHeld = false;
    try {
      if (projectId) {
        const lockFunction = projectLock === "exclusive" ? "pg_advisory_lock" : "pg_advisory_lock_shared";
        await client.query(`SELECT ${lockFunction}($1::integer, hashtext($2))`, [PROJECT_FENCE_NAMESPACE, projectId]);
        projectFenceHeld = true;
      }
      await client.query(begin);
      open = true;
      await client.query("SET LOCAL ROLE feltus_base_runtime");
      await client.query(
        "SELECT set_config('feltus_base.user_id', $1, true), set_config('feltus_base.project_id', $2, true), set_config('feltus_base.agent_id', $3, true), set_config('feltus_base.deletion_backup', $4, true), set_config('feltus_base.restore_id', $5, true)",
        [userId, projectId, agentId, context.deletionBackup === true ? "true" : "", context.restoreId ?? ""]
      );
      const result = await callback(client);
      await client.query("COMMIT");
      open = false;
      return result;
    } catch (error) {
      discard = isConnectionLoss(error) || lease.lost();
      if (open && !discard) {
        try {
          await client.query("ROLLBACK");
        } catch {
          discard = true;
        }
      }
      // A lost connection needs no ROLLBACK: PostgreSQL aborts the transaction when the session ends.
      throw error;
    } finally {
      if (projectFenceHeld && !lease.lost()) {
        try {
          const unlockFunction = projectLock === "exclusive" ? "pg_advisory_unlock" : "pg_advisory_unlock_shared";
          await client.query(`SELECT ${unlockFunction}($1::integer, hashtext($2))`, [PROJECT_FENCE_NAMESPACE, projectId]);
        } catch {
          // Returning a connection with a session advisory lock would permanently block project deletion.
          discard = true;
        }
      }
      lease.release(discard);
    }
  }

  async function withProjectTransaction({ userId, projectId, agentId = null, isolation, readOnly, deletionBackup = false, restoreId = null, projectLock = null }, callback) {
    return withTransaction({ userId, projectId, agentId, isolation, readOnly, deletionBackup, restoreId, projectLock, requireUser: true, requireProject: true }, callback);
  }

  // Holds a PostgreSQL advisory lock on a dedicated connection until release(). Used as a cross-process
  // fence (for example between backups and physical file deletion). No transaction stays open, so the
  // pool's idle-in-transaction timeout does not apply while the lock is held.
  async function holdAdvisoryLock(key, { shared = false, wait = true } = {}) {
    if (!Number.isSafeInteger(key)) throw new TypeError("Advisory lock keys must be safe integers.");
    const lease = await checkout();
    let released = false;
    try {
      const fn = `pg_${wait ? "" : "try_"}advisory_lock${shared ? "_shared" : ""}`;
      const result = await lease.client.query(`SELECT ${fn}($1::bigint) AS acquired`, [key]);
      if (!wait && result.rows[0]?.acquired !== true) {
        lease.release();
        return null;
      }
    } catch (error) {
      lease.release(isConnectionLoss(error) || lease.lost());
      throw error;
    }
    return Object.freeze({
      async release() {
        if (released) return;
        released = true;
        const unlock = `pg_advisory_unlock${shared ? "_shared" : ""}`;
        let discard = lease.lost();
        if (!discard) {
          // Releasing the connection without unlocking would leave the lock with the pooled session.
          try { await lease.client.query(`SELECT ${unlock}($1::bigint)`, [key]); }
          catch { discard = true; }
        }
        lease.release(discard);
      }
    });
  }

  async function withUserTransaction({ userId }, callback) {
    return withTransaction({ userId, requireUser: true }, callback);
  }

  async function healthCheck() {
    const result = await query("SELECT 1 AS healthy", [], { retrySafe: true });
    return result.rows[0]?.healthy === 1;
  }

  async function close() {
    await runtimePool.end();
  }

  return Object.freeze({ query, withTransaction, withProjectTransaction, withUserTransaction, holdAdvisoryLock, healthCheck, close, pool: runtimePool });
}

// A single administrator connection without the runtime session timeouts, for operator tooling such as
// backups that must hold a snapshot open while pg_dump runs.
export function createAdminClient({ env = process.env, database = null, applicationName = "feltus-base-operator" } = {}) {
  if (typeof applicationName !== "string" || !/^[a-z0-9_-]{1,63}$/.test(applicationName)) {
    throw new TypeError("Administrator application name is invalid.");
  }
  const options = connectionOptions(env, "admin");
  return new Client({
    ...options,
    database: database ?? options.database,
    application_name: applicationName,
    connectionTimeoutMillis: positiveInteger(env.BASE_DATABASE_CONNECT_TIMEOUT_MS, 5000, { max: 30000 }),
    keepAlive: true
  });
}

// Connects an administrator client with the same bounded retries the runtime pool uses for transient
// connection-establishment failures.
export async function connectAdminClient(options = {}, { attempts = 3, retryDelayMs = 200 } = {}) {
  for (let attempt = 1; ; attempt++) {
    const client = createAdminClient(options);
    client.on("error", () => {});
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => {});
      if (attempt >= attempts || !isTransientConnectFailure(error)) throw databaseUnavailable(error);
      await pause(retryDelayMs * attempt);
    }
  }
}

export function databaseConnectionSettings(env = process.env, role = "admin") {
  const { password: _password, ...settings } = connectionOptions(env, role);
  return settings;
}

export function createMigrationPool({ env = process.env, logger = console } = {}) {
  return createPool({ env, role: "admin", logger });
}

export function createChangefeedClient({ env = process.env, applicationName = "feltus-base-realtime" } = {}) {
  if (typeof applicationName !== "string" || !/^[a-z0-9_-]{1,63}$/.test(applicationName)) {
    throw new TypeError("Changefeed application name is invalid.");
  }
  return new Client({
    ...connectionOptions(env, "runtime"),
    application_name: applicationName,
    connectionTimeoutMillis: positiveInteger(env.BASE_DATABASE_CONNECT_TIMEOUT_MS, 5000, { max: 30000 }),
    keepAlive: true
  });
}
