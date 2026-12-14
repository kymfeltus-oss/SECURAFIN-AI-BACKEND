#!/usr/bin/env node

import crypto from "node:crypto";
import pg from "pg";
import { hashPassword } from "../src/auth/passwords.js";

if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/**
 * Idempotently provisions the SIR. Network application on native FELTUS BASE APIs.
 *
 * Required environment:
 *   SECURAFIN_ADMIN_EMAIL / SECURAFIN_ADMIN_PASSWORD (an already verified owner account)
 *   or SECURAFIN_SESSION_TOKEN (an existing owner session token)
 * Optional:
 *   SECURAFIN_BASE_URL (default http://127.0.0.1:4310)
 *   SECURAFIN_API_KEY (the one-time service key secret from an earlier run)
 */

const BASE_URL = String(process.env.SECURAFIN_BASE_URL || process.env.BASE_URL || "http://127.0.0.1:4310").replace(/\/$/, "");
const PROJECT_NAME = "SIR. Network";
const SERVICE_KEY_NAME = "SIR. Network Service";
const SERVICE_SCOPES = ["data:read", "data:write", "schema:read", "schema:write", "storage:read", "storage:write", "project:admin"];
const LOCAL_OWNER_EMAIL = "owner@sirnetwork.local";
const LOCAL_OWNER_PASSWORD = String(process.env.SECURAFIN_LOCAL_OWNER_PASSWORD || "sir-network-local-owner-2026");

const MODEL_DEFINITIONS = [
  { name: "profiles", columns: [
    { name: "display_name", type: "text", nullable: true },
    { name: "avatar_url", type: "text", nullable: true },
    { name: "bio", type: "text", nullable: true },
    { name: "website", type: "text", nullable: true }
  ] },
  { name: "creator_societies", columns: [
    { name: "name", type: "text", nullable: false },
    { name: "slug", type: "text", nullable: false },
    { name: "description", type: "text", nullable: true },
    { name: "owner_profile_id", type: "uuid", nullable: true }
  ] },
  { name: "society_tiers", columns: [
    { name: "society_id", type: "uuid", nullable: false },
    { name: "name", type: "text", nullable: false },
    { name: "slug", type: "text", nullable: false },
    { name: "price", type: "numeric", nullable: true },
    { name: "benefits", type: "jsonb", nullable: true },
    { name: "is_active", type: "boolean", nullable: true }
  ] },
  { name: "socialite_memberships", columns: [
    { name: "profile_id", type: "uuid", nullable: false },
    { name: "society_id", type: "uuid", nullable: false },
    { name: "tier_id", type: "uuid", nullable: true },
    { name: "status", type: "text", nullable: true },
    { name: "joined_at", type: "timestamptz", nullable: true }
  ] },
  { name: "follows", columns: [
    { name: "follower_profile_id", type: "uuid", nullable: false },
    { name: "followed_profile_id", type: "uuid", nullable: false },
    { name: "created_at_client", type: "timestamptz", nullable: true }
  ] },
  { name: "social_posts", columns: [
    { name: "author_profile_id", type: "uuid", nullable: false },
    { name: "society_id", type: "uuid", nullable: true },
    { name: "body", type: "text", nullable: true },
    { name: "media", type: "jsonb", nullable: true },
    { name: "visibility", type: "text", nullable: true },
    { name: "published_at", type: "timestamptz", nullable: true }
  ] },
  { name: "social_stories", columns: [
    { name: "author_profile_id", type: "uuid", nullable: false },
    { name: "media", type: "jsonb", nullable: true },
    { name: "expires_at", type: "timestamptz", nullable: true }
  ] },
  { name: "direct_messages", columns: [
    { name: "sender_profile_id", type: "uuid", nullable: false },
    { name: "recipient_profile_id", type: "uuid", nullable: false },
    { name: "body", type: "text", nullable: true },
    { name: "media", type: "jsonb", nullable: true },
    { name: "read_at", type: "timestamptz", nullable: true }
  ] },
  { name: "comments", columns: [
    { name: "post_id", type: "uuid", nullable: false },
    { name: "author_profile_id", type: "uuid", nullable: false },
    { name: "body", type: "text", nullable: false }
  ] },
  { name: "broadcasts", columns: [
    { name: "society_id", type: "uuid", nullable: true },
    { name: "host_profile_id", type: "uuid", nullable: false },
    { name: "title", type: "text", nullable: false },
    { name: "description", type: "text", nullable: true },
    { name: "stream_url", type: "text", nullable: true },
    { name: "starts_at", type: "timestamptz", nullable: true },
    { name: "ends_at", type: "timestamptz", nullable: true },
    { name: "status", type: "text", nullable: true }
  ] }
];

const RELATIONSHIPS = [
  ["creator_societies", "owner_profile_id", "profiles"],
  ["society_tiers", "society_id", "creator_societies"],
  ["socialite_memberships", "profile_id", "profiles"],
  ["socialite_memberships", "society_id", "creator_societies"],
  ["socialite_memberships", "tier_id", "society_tiers"],
  ["follows", "follower_profile_id", "profiles"],
  ["follows", "followed_profile_id", "profiles"],
  ["social_posts", "author_profile_id", "profiles"],
  ["social_posts", "society_id", "creator_societies"],
  ["social_stories", "author_profile_id", "profiles"],
  ["direct_messages", "sender_profile_id", "profiles"],
  ["direct_messages", "recipient_profile_id", "profiles"],
  ["comments", "post_id", "social_posts"],
  ["comments", "author_profile_id", "profiles"],
  ["broadcasts", "society_id", "creator_societies"],
  ["broadcasts", "host_profile_id", "profiles"]
];

const BUCKETS = [
  { name: "sir-public-media", is_public: true, max_file_bytes: 1073741824, allowed_mime_types: [] },
  { name: "sir-private-drops", is_public: false, max_file_bytes: 1073741824, allowed_mime_types: [] }
];

function fail(message, status = 1) {
  const error = new Error(message);
  error.exitCode = status;
  throw error;
}

function isLoopbackProvisioningTarget() {
  try {
    return new URL(BASE_URL).hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

async function request(path, { method = "GET", token = null, key = null, body } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers["X-Feltus-Key"] = key;
  let payload;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const response = await fetch(`${BASE_URL}${path}`, { method, headers, body: payload });
  const text = await response.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
  return { status: response.status, ok: response.ok, data: data || {} };
}

async function api(path, options = {}) {
  const { method = "GET" } = options;
  const result = await request(path, options);
  if (!result.ok) {
    const detail = result.data?.message || result.data?.error || result.data?.code || `HTTP ${result.status}`;
    fail(`${method} ${path} failed (${result.status}): ${detail}`);
  }
  return result.data;
}

function localDatabaseConfig() {
  const required = ["BASE_POSTGRES_HOST", "BASE_POSTGRES_USER", "BASE_POSTGRES_PASSWORD", "BASE_POSTGRES_DB"];
  if (required.some(name => !String(process.env[name] || "").trim())) {
    fail("The local owner fallback requires the local BASE_POSTGRES_* settings used by FELTUS BASE.");
  }
  const port = Number.parseInt(process.env.BASE_POSTGRES_PORT || "55432", 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("The local PostgreSQL port is invalid.");
  return {
    host: process.env.BASE_POSTGRES_HOST,
    port,
    user: process.env.BASE_POSTGRES_USER,
    password: process.env.BASE_POSTGRES_PASSWORD,
    database: process.env.BASE_POSTGRES_DB,
    ssl: process.env.BASE_DATABASE_SSL === "true" ? { rejectUnauthorized: true } : false,
    application_name: "feltus-base-sir-network-provisioner"
  };
}

async function prepareLocalOwnerAccount() {
  if (!isLoopbackProvisioningTarget()) {
    fail("Automatic local owner registration is allowed only when SECURAFIN_BASE_URL resolves to 127.0.0.1.");
  }
  const verificationToken = randomToken();
  const verificationHash = digest(verificationToken);
  const passwordHash = await hashPassword(LOCAL_OWNER_PASSWORD);
  const client = new pg.Client(localDatabaseConfig());
  let committed = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT id, email_verified_at, disabled_at FROM feltus_base.users WHERE email = $1 FOR UPDATE",
      [LOCAL_OWNER_EMAIL]
    );
    const account = found.rows[0];
    if (account?.disabled_at) fail("The local owner account is disabled; refusing to bypass that state.");
    let userId = account?.id;
    if (!userId) {
      const created = await client.query("SELECT feltus_base.create_user($1, $2) AS id", [LOCAL_OWNER_EMAIL, passwordHash]);
      userId = created.rows[0]?.id;
    } else {
      await client.query(
        "UPDATE feltus_base.users SET password_hash = $2, updated_at = now() WHERE id = $1 AND disabled_at IS NULL",
        [userId, passwordHash]
      );
    }
    const needsVerification = !account?.email_verified_at;
    if (needsVerification) {
      await client.query(
        "SELECT feltus_base.issue_auth_token($1, 'email_verification', $2, $3)",
        [userId, verificationHash, new Date(Date.now() + 24 * 60 * 60 * 1000)]
      );
    }
    await client.query("COMMIT");
    committed = true;
    return { needsVerification, verificationToken };
  } catch (error) {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    if (error?.exitCode) throw error;
    fail("The local owner account could not be prepared in the FELTUS BASE database.");
  } finally {
    await client.end().catch(() => {});
  }
}

async function ensureLocalOwnerAccount() {
  if (!isLoopbackProvisioningTarget()) {
    fail("Automatic local owner registration is allowed only when SECURAFIN_BASE_URL resolves to 127.0.0.1.");
  }

  const signup = await request("/api/auth/signup", {
    method: "POST",
    body: { email: LOCAL_OWNER_EMAIL, password: LOCAL_OWNER_PASSWORD }
  });
  if (!signup.ok && ![403, 429, 500, 502, 503].includes(signup.status)) {
    const detail = signup.data?.message || signup.data?.error || signup.data?.code || `HTTP ${signup.status}`;
    fail(`POST /api/auth/signup failed (${signup.status}): ${detail}`);
  }

  const prepared = await prepareLocalOwnerAccount();
  if (prepared.needsVerification) {
    const verified = await api("/api/auth/verify", {
      method: "POST",
      body: { token: prepared.verificationToken }
    });
    if (verified.verified !== true) fail("The local owner verification flow did not complete.");
  }

  const login = await api("/api/auth/login", {
    method: "POST",
    body: { email: LOCAL_OWNER_EMAIL, password: LOCAL_OWNER_PASSWORD }
  });
  if (!login.session_token) fail("The local owner login response did not include a session token.");
  return login.session_token;
}

function columnsMatch(actual, expected) {
  const byName = new Map((actual || []).map(column => [column.name, column]));
  return expected.every(column => byName.get(column.name)?.type === column.type && Boolean(byName.get(column.name)?.nullable) === Boolean(column.nullable));
}

async function authenticate() {
  if (process.env.SECURAFIN_SESSION_TOKEN) return process.env.SECURAFIN_SESSION_TOKEN;
  const local = isLoopbackProvisioningTarget();
  const email = process.env.SECURAFIN_ADMIN_EMAIL || (!local ? process.env.SIR_NETWORK_OWNER_EMAIL : null);
  const password = process.env.SECURAFIN_ADMIN_PASSWORD || process.env.SIR_NETWORK_OWNER_PASSWORD;
  if (!email) {
    if (local) return ensureLocalOwnerAccount();
    fail("Set SECURAFIN_SESSION_TOKEN or an already verified SECURAFIN_ADMIN_EMAIL and SECURAFIN_ADMIN_PASSWORD.");
  }
  if (!password) fail("SECURAFIN_ADMIN_PASSWORD is required when SECURAFIN_ADMIN_EMAIL is set.");
  const login = await request("/api/auth/login", { method: "POST", body: { email, password } });
  if (login.ok) {
    if (!login.data.session_token) fail("The login response did not include a session token.");
    return login.data.session_token;
  }
  if (login.status === 401 && local) return ensureLocalOwnerAccount();
  const detail = login.data?.message || login.data?.error || login.data?.code || `HTTP ${login.status}`;
  fail(`POST /api/auth/login failed (${login.status}): ${detail}`);
}

async function ensureProject(token) {
  const projects = await api("/api/projects", { token });
  const matches = (projects.projects || []).filter(project => project.name === PROJECT_NAME);
  if (matches.length > 1) fail(`More than one project is named ${PROJECT_NAME}; refusing to guess.`);
  if (matches[0]) return { project: matches[0], created: false };
  const created = await api("/api/projects", { method: "POST", token, body: { name: PROJECT_NAME } });
  return { project: created.project, created: true };
}

async function ensureModels(token, projectId) {
  let listed = await api(`/api/projects/${projectId}/models`, { token });
  const byName = new Map((listed.models || []).map(model => [model.name, model]));
  for (const definition of MODEL_DEFINITIONS) {
    const existing = byName.get(definition.name);
    if (existing) {
      if (!columnsMatch(existing.columns, definition.columns)) fail(`Existing model ${definition.name} has incompatible columns; refusing to alter it.`);
      continue;
    }
    const created = await api(`/api/projects/${projectId}/models`, { method: "POST", token, body: definition });
    byName.set(definition.name, created.model);
  }
  listed = await api(`/api/projects/${projectId}/models`, { token });
  return new Map((listed.models || []).map(model => [model.name, model]));
}

async function ensureRelationships(token, projectId, models) {
  const current = await api(`/api/projects/${projectId}/relationships`, { token });
  const existing = new Set((current.relationships || []).map(relation => `${relation.source_model}:${relation.source_column}:${relation.target_model}`));
  for (const [source, sourceColumn, target] of RELATIONSHIPS) {
    const key = `${source}:${sourceColumn}:${target}`;
    if (existing.has(key)) continue;
    await api(`/api/projects/${projectId}/relationships`, {
      method: "POST",
      token,
      body: {
        source_model_id: models.get(source).id,
        source_column: sourceColumn,
        target_model_id: models.get(target).id,
        relation_type: "many_to_one",
        on_delete: "cascade"
      }
    });
    existing.add(key);
  }
}

async function ensureBuckets(token, projectId) {
  const listed = await api(`/api/projects/${projectId}/storage/buckets`, { token });
  const byName = new Map((listed.buckets || []).map(bucket => [bucket.name, bucket]));
  for (const definition of BUCKETS) {
    const existing = byName.get(definition.name);
    if (existing) {
      if (Boolean(existing.is_public) !== definition.is_public) fail(`Existing bucket ${definition.name} has the wrong visibility; refusing to change it.`);
      continue;
    }
    await api(`/api/projects/${projectId}/storage/buckets`, { method: "POST", token, body: definition });
  }
}

async function ensureServiceKey(token, projectId) {
  const listed = await api(`/api/projects/${projectId}/api-keys`, { token });
  const active = (listed.keys || []).find(key => key.name === SERVICE_KEY_NAME && !key.revoked_at);
  if (active) {
    const activeScopes = Array.isArray(active.scopes) ? active.scopes : [];
    if (!activeScopes.includes("*") && SERVICE_SCOPES.some(scope => !activeScopes.includes(scope))) {
      fail(`Existing ${SERVICE_KEY_NAME} does not have the required enforced scopes; refusing to replace it automatically.`);
    }
    const supplied = process.env.SECURAFIN_API_KEY;
    if (supplied) await api(`/api/projects/${projectId}/models`, { key: supplied });
    return { key: supplied || null, created: false, prefix: active.key_prefix || active.prefix || null };
  }
  const created = await api(`/api/projects/${projectId}/api-keys`, {
    method: "POST",
    token,
    body: { name: SERVICE_KEY_NAME, key_type: "service", scopes: SERVICE_SCOPES }
  });
  return { key: created.secret, created: true, prefix: created.key?.key_prefix || created.key?.prefix || null };
}

async function main() {
  const token = await authenticate();
  const ensured = await ensureProject(token);
  const projectId = ensured.project.id;
  const models = await ensureModels(token, projectId);
  await ensureRelationships(token, projectId, models);
  await ensureBuckets(token, projectId);
  const serviceKey = await ensureServiceKey(token, projectId);

  console.log(`SIR. Network project ${ensured.created ? "created" : "verified"}: ${projectId}`);
  console.log(`Models ready: ${MODEL_DEFINITIONS.length}; relationships ready: ${RELATIONSHIPS.length}; buckets ready: ${BUCKETS.length}.`);
  console.log(`SECURAFIN_BASE_URL=${BASE_URL}`);
  console.log(`SECURAFIN_PROJECT_ID=${projectId}`);
  if (serviceKey.key) {
    console.log(`SECURAFIN_API_KEY=${serviceKey.key}`);
  } else {
    console.log(`SECURAFIN_API_KEY=<existing ${serviceKey.prefix || "service key"} secret is not retrievable; provide SECURAFIN_API_KEY to validate it>`);
  }
  if (serviceKey.created) console.log("The service key secret was printed once; store it in SIR_Network_Application/.env and do not commit it.");
  else console.log("The existing service key was preserved; no duplicate key was created.");
}

main().catch(error => {
  console.error(`SIR. Network provisioning failed: ${error.message}`);
  process.exitCode = error.exitCode || 1;
});
