import http from "node:http";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthService } from "./auth/service.js";
import { createSmtpEmailDelivery } from "./auth/smtp-mailer.js";
import { createAuthRoutes } from "./api/auth-routes.js";
import { createProjectRoutes } from "./api/project-routes.js";
import { addVaryHeader, makeRequestId, sanitizeError, sendEmpty, sendJson } from "./api/http.js";
import { createAuthRateLimiter } from "./api/rate-limit.js";
import { createDatabase } from "./database/pool.js";
import { createPostgresChangefeed } from "./realtime/pg-changefeed.js";
import { createRealtimeRoutes } from "./realtime/http.js";
import { createStorageRoutes } from "./storage/routes.js";
import { prepareStorageRoot, resolveStorageRoot } from "./storage/local-store.js";
import { createProjectBackupService } from "./backup/project.js";
import { createProjectBackupRoutes } from "./backup/routes.js";
import { createGovernanceRoutes } from "./api/governance-routes.js";

function positivePort(value, fallback) {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

function allowedOrigins(env) {
  const origins = new Set();
  for (const value of String(env.BASE_ALLOWED_ORIGINS || "").split(",")) {
    const origin = value.trim();
    if (!origin) continue;
    const parsed = new URL(origin);
    if (parsed.origin !== origin || !["https:", "http:"].includes(parsed.protocol)) {
      throw Object.assign(new Error("BASE_ALLOWED_ORIGINS must contain exact origins."), { code: "CORS_CONFIG_INVALID" });
    }
    if (env.NODE_ENV === "production" && parsed.protocol !== "https:") {
      throw Object.assign(new Error("Production CORS origins must use HTTPS."), { code: "CORS_TLS_REQUIRED" });
    }
    origins.add(origin);
  }
  return origins;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const APP_ASSET_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public");
const APP_ASSETS = Object.freeze({
  "/": ["app.html", "text/html; charset=utf-8"],
  "/app": ["app.html", "text/html; charset=utf-8"],
  "/app.html": ["app.html", "text/html; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"]
});

async function serveAppAsset(req, res, url) {
  if (url.pathname === "/app.html" && req.method === "GET") {
    res.writeHead(308, { Location: `/app${url.search}` });
    res.end();
    return true;
  }
  const asset = APP_ASSETS[url.pathname];
  if (!asset || !["GET", "HEAD"].includes(req.method || "GET")) return false;
  const filePath = path.join(APP_ASSET_ROOT, asset[0]);
  try {
    const info = await fs.lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    const body = await fs.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": asset[1],
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

const SQL_ERROR_MAPPINGS = Object.freeze({
  "23505": [409, "CONFLICT", "The requested resource already exists."],
  "23503": [409, "REFERENCE_CONFLICT", "The requested resource is still in use."],
  "23514": [400, "CONSTRAINT_VIOLATION", "The supplied data is invalid."],
  "23502": [400, "REQUIRED_FIELD_MISSING", "A required field is missing."],
  "22023": [400, "REQUEST_INVALID", "The request data is invalid."],
  "22P02": [400, "VALUE_INVALID", "A supplied value does not match the field type."],
  "22003": [400, "VALUE_OUT_OF_RANGE", "A supplied number is out of range for the field."],
  "22007": [400, "VALUE_INVALID", "A supplied date or time is invalid."],
  "22008": [400, "VALUE_OUT_OF_RANGE", "A supplied date or time is out of range."],
  "22021": [400, "VALUE_INVALID", "Text values cannot contain NUL characters or invalid encoding."],
  "22001": [400, "VALUE_TOO_LONG", "A supplied value is too long for the field."],
  "42501": [403, "ACCESS_DENIED", "You do not have access to this resource."],
    FBR01: [409, "RESTORE_TARGET_NOT_EMPTY", "Restore as a new project or select an empty target."],
    FBR02: [403, "RESTORE_ACCESS_DENIED", "You do not have access to this restore."],
    FBR03: [409, "PRE_RESTORE_BACKUP_REQUIRED", "A verified pre-restore backup is required before replacing this project."],
  "28000": [401, "AUTH_REQUIRED", "Sign in is required."],
  "P0002": [404, "RESOURCE_NOT_FOUND", "The requested resource was not found."],
  "40001": [409, "TRANSACTION_CONFLICT", "The request conflicted with a concurrent change. Retry it."],
  "40P01": [409, "TRANSACTION_CONFLICT", "The request conflicted with a concurrent change. Retry it."],
  "55P03": [503, "DATABASE_BUSY", "The resource is busy. Retry shortly."],
  "57014": [503, "DATABASE_TIMEOUT", "The database did not respond in time. Retry shortly."]
});

function sqlError(error) {
  const mapped = Object.hasOwn(SQL_ERROR_MAPPINGS, error?.code || "") ? SQL_ERROR_MAPPINGS[error.code] : null;
  if (mapped) return { status: mapped[0], code: mapped[1], message: mapped[2] };
  // Unmapped PostgreSQL errors are internal: never echo their SQLSTATE or server text to clients.
  if (!Number.isInteger(error?.status) && SQLSTATE.test(String(error?.code || ""))) {
    return { status: 500, code: "INTERNAL_ERROR", message: "The request could not be completed." };
  }
  return sanitizeError(error);
}

export function createFeltusBaseServer({ env = process.env, database = createDatabase({ env }), logger = console, emailDelivery = null, realtimeReauthorizeMs = 15000 } = {}) {
  if (!Number.isInteger(realtimeReauthorizeMs) || realtimeReauthorizeMs < 100 || realtimeReauthorizeMs > 300000) {
    throw new TypeError("realtimeReauthorizeMs must be an integer between 100 and 300000.");
  }
  const port = positivePort(env.BASE_PORT || env.PORT, 4310);
  const host = env.BASE_HOST || (env.PORT ? "0.0.0.0" : "127.0.0.1");
  const publicUrl = env.BASE_PUBLIC_URL || `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
  const storageRoot = resolveStorageRoot(env);
  if (env.NODE_ENV === "production" && (!env.BASE_PUBLIC_URL || !/^https:\/\//i.test(env.BASE_PUBLIC_URL))) {
    throw Object.assign(new Error("BASE_PUBLIC_URL must be explicitly configured with HTTPS in production."), { code: "PUBLIC_URL_TLS_REQUIRED" });
  }
  const origins = allowedOrigins(env);
  const sender = emailDelivery ?? createSmtpEmailDelivery({ env });
  const authService = createAuthService({ database, emailDelivery: sender, publicUrl });
  const changefeed = createPostgresChangefeed({ logger });
  const loginLimiter = createAuthRateLimiter({
    database,
    secret: env.BASE_SERVICE_KEY_PEPPER || "",
    namespace: env.BASE_RATE_LIMIT_NAMESPACE || "default"
  });
  const authRoute = createAuthRoutes({
    authService,
    database,
    loginLimiter,
    publicSignup: env.BASE_PUBLIC_SIGNUP !== "false"
  });
  const projectBackupService = createProjectBackupService({ database, env, logger });
  const projectRoute = createProjectRoutes({ database, authService, serviceKeyPepper: env.BASE_SERVICE_KEY_PEPPER || "", projectBackupService });
  const governanceRoute = createGovernanceRoutes({
    database,
    serviceKeyPepper: env.BASE_SERVICE_KEY_PEPPER || "",
    agentKeyPepper: env.BASE_AGENT_KEY_PEPPER || ""
  });
  const realtimeRoute = createRealtimeRoutes({ database, authService, changefeed, reauthorizeMs: realtimeReauthorizeMs });
  const storageRoute = createStorageRoutes({
    database,
    authService,
    serviceKeyPepper: env.BASE_SERVICE_KEY_PEPPER || "",
    signingSecret: env.BASE_STORAGE_SIGNING_SECRET || "",
    storageRoot,
    publicUrl,
    logger
  });
  const projectBackupRoute = createProjectBackupRoutes({ backupService: projectBackupService, authService });

  const server = http.createServer(async (req, res) => {
    const requestId = makeRequestId();
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin) {
      addVaryHeader(res, "Origin");
      if (!origins.has(origin)) return sendJson(res, 403, { error: "Origin is not allowed." });
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Feltus-Key");
        res.setHeader("Access-Control-Max-Age", "600");
        return sendEmpty(res, 204);
      }
    } else if (req.method === "OPTIONS") {
      return sendEmpty(res, 204);
    }

    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      return sendJson(res, 400, { error: "Request URL is invalid." });
    }

    try {
      if (await serveAppAsset(req, res, url)) return;
      if (url.pathname === "/health/live" && req.method === "GET") {
        return sendJson(res, 200, { status: "ok", service: "feltus-base" });
      }
      if (url.pathname === "/health" && req.method === "GET") {
        // The login role is NOINHERIT and holds no privileges itself; readiness must be checked as the runtime role.
        const result = await database.withTransaction({}, client =>
          client.query("SELECT to_regclass('feltus_base.projects') IS NOT NULL AS schema_ready")
        );
        const databaseReady = result.rows[0]?.schema_ready === true;
        let storageReady = false;
        try {
          const preparedRoot = await prepareStorageRoot(storageRoot);
          const storageStat = await fs.lstat(preparedRoot);
          if (storageStat.isDirectory() && !storageStat.isSymbolicLink()) {
            await fs.access(preparedRoot, fsConstants.R_OK | fsConstants.W_OK);
            storageReady = true;
          }
        } catch { storageReady = false; }
        const ready = databaseReady && storageReady;
        return sendJson(res, ready ? 200 : 503, {
          status: ready ? "ready" : "not_ready",
          service: "feltus-base",
          database: databaseReady ? "connected" : "schema_not_migrated",
          storage: storageReady ? "available" : "unavailable",
          connections: {
            total: database.pool.totalCount,
            idle: database.pool.idleCount,
            waiting: database.pool.waitingCount
          },
          realtime: changefeed.status(),
          uptime_seconds: Math.floor(process.uptime())
        });
      }
      if (await authRoute(req, res, url)) return;
      if (await realtimeRoute(req, res, url)) return;
      if (await storageRoute(req, res, url)) return;
      if (await projectBackupRoute(req, res, url)) return;
      if (await governanceRoute(req, res, url)) return;
      if (await projectRoute(req, res, url)) return;
      if (url.pathname === "/" && req.method === "GET") {
        return sendJson(res, 200, { name: "FELTUS BASE", version: "0.1.0", status: "standalone" });
      }
      return sendJson(res, 404, { error: "Route not found." });
    } catch (error) {
      const failure = sqlError(error);
      const sqlstate = SQLSTATE.test(String(error?.code || "")) ? error.code : undefined;
      logger.error?.("FELTUS BASE request failed.", { request_id: requestId, method: req.method, path: url.pathname, code: failure.code, status: failure.status, sqlstate, cause_code: typeof error?.causeCode === "string" ? error.causeCode : undefined });
      return sendJson(res, failure.status, { error: failure.message, code: failure.code });
    }
  });

  return Object.freeze({ server, database, authService, changefeed, projectBackupService, host, port, closeRealtime: () => realtimeRoute.closeAll() });
}

const SHUTDOWN_GRACE_MS = 10000;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let app;
  try {
    app = createFeltusBaseServer();
  } catch (error) {
    // Configuration errors: report the safe validation message once, without a stack trace.
    const code = typeof error?.code === "string" && /^[A-Z0-9_]{2,64}$/.test(error.code) ? error.code : "CONFIG_INVALID";
    process.stderr.write(`${code}: FELTUS BASE could not start. ${String(error?.message || "").slice(0, 300)}\n`);
    process.exit(1);
  }
  app.database.healthCheck().then(healthy => {
    if (!healthy) throw Object.assign(new Error("PostgreSQL is not ready."), { code: "DATABASE_UNAVAILABLE" });
    app.server.listen(app.port, app.host, () => {
      process.stdout.write(`FELTUS BASE listening on ${app.host}:${app.port}.\n`);
    });
  }).catch(error => {
    process.stderr.write(`${error.code || "START_FAILED"}: FELTUS BASE could not start.\n`);
    process.exitCode = 1;
    app.database.close().finally(() => process.exit(1));
  });

  let stopping = false;
  const shutdown = signal => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(`FELTUS BASE received ${signal}; shutting down.\n`);
    // Stop accepting connections, end realtime streams (clients reconnect elsewhere), let in-flight requests
    // finish, then close the database pool. Requests still running after the grace period are cut off.
    app.server.close(() => Promise.all([app.database.close(), app.changefeed.close()]).then(
      () => process.exit(0),
      () => process.exit(1)
    ));
    const streams = app.closeRealtime();
    // Keep-alive connections become idle as their last response finishes; close each one as soon as it does.
    setInterval(() => app.server.closeIdleConnections?.(), 100).unref();
    if (streams) process.stdout.write(`FELTUS BASE closed ${streams} realtime stream(s).\n`);
    setTimeout(() => {
      process.stderr.write("SHUTDOWN_TIMEOUT: requests were still running after the grace period.\n");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}
