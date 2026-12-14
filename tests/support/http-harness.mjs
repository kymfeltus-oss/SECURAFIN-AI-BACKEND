import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createFeltusBaseServer } from "../../src/server.js";
import { createMigrationPool } from "../../src/database/pool.js";

const runtimeRoot = path.resolve(".feltus-runtime");

export async function jsonRequest(baseUrl, pathname, { method = "GET", token = null, key = null, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers["X-Feltus-Key"] = key;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let payload = null;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = text; }
  }
  return { response, status: response.status, payload };
}

/**
 * Starts a real FELTUS BASE server against the local PostgreSQL configured in .env, with test-only
 * email capture and an isolated storage directory under .feltus-runtime. Every account, project and
 * schema it creates is removed by cleanup().
 */
export async function startHarness({ serverOptions = {} } = {}) {
  const pepper = process.env.BASE_SERVICE_KEY_PEPPER;
  assert.ok(typeof pepper === "string" && pepper.length >= 32, "BASE_SERVICE_KEY_PEPPER must be configured");
  const emails = new Map();
  const storageRoot = path.join(runtimeRoot, `storage-${crypto.randomUUID()}`);
  const backupRoot = path.join(runtimeRoot, `backups-${crypto.randomUUID()}`);
  const rateLimitNamespace = serverOptions.env?.BASE_RATE_LIMIT_NAMESPACE || `test-${crypto.randomUUID()}`;
  assert.ok(storageRoot.startsWith(`${runtimeRoot}${path.sep}`));
  assert.ok(backupRoot.startsWith(`${runtimeRoot}${path.sep}`));
  const env = {
    ...process.env,
    ...(serverOptions.env || {}),
    BASE_STORAGE_ROOT: serverOptions.env?.BASE_STORAGE_ROOT || storageRoot,
    BASE_BACKUP_ROOT: serverOptions.env?.BASE_BACKUP_ROOT || backupRoot,
    BASE_RATE_LIMIT_NAMESPACE: rateLimitNamespace
  };
  const app = createFeltusBaseServer({
    emailDelivery: {
      async sendVerification(message) { emails.set(`verify:${message.to}`, message.url); },
      async sendPasswordReset(message) { emails.set(`reset:${message.to}`, message.url); }
    },
    logger: { error() {}, info() {} },
    ...serverOptions,
    env
  });
  const admin = createMigrationPool();
  const users = [];
  const projects = [];
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const request = (pathname, options) => jsonRequest(baseUrl, pathname, options);

  async function account(label) {
    const email = `base-harness-${label}-${crypto.randomUUID()}@example.test`;
    const password = `A strong ${crypto.randomUUID()} password!`;
    const signup = await request("/api/auth/signup", { method: "POST", body: { email, password } });
    assert.equal(signup.status, 202);
    const verificationToken = new URL(emails.get(`verify:${email}`)).searchParams.get("token");
    const verify = await request(`/api/auth/verify?token=${encodeURIComponent(verificationToken)}`);
    assert.equal(verify.status, 200);
    users.push(verify.payload.user.id);
    const login = await request("/api/auth/login", { method: "POST", body: { email, password } });
    assert.equal(login.status, 200);
    return { id: verify.payload.user.id, email, password, token: login.payload.session_token };
  }

  async function project(owner, name = `Harness ${crypto.randomUUID().slice(0, 8)}`) {
    const created = await request("/api/projects", { method: "POST", token: owner.token, body: { name } });
    assert.equal(created.status, 201);
    projects.push(created.payload.project.id);
    return created.payload.project;
  }

  function trackProject(projectId) {
    assert.match(projectId, /^[0-9a-f-]{36}$/);
    projects.push(projectId);
  }

  async function cleanup() {
    if (app.server.listening) {
      app.server.closeAllConnections?.();
      await new Promise(resolve => app.server.close(resolve));
    }
    try {
      for (const projectId of projects) {
        const schema = `feltus_p_${projectId.replaceAll("-", "")}`;
        if (/^feltus_p_[a-f0-9]{32}$/.test(schema)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
      const restoreIds = projects.length ? (await admin.query(
        "SELECT id FROM feltus_base.project_restores WHERE target_project_id = ANY($1::uuid[]) OR backup_id IN (SELECT id FROM feltus_base.backups WHERE project_id = ANY($1::uuid[]))",
        [projects]
      )).rows.map(row => row.id) : [];
      if (restoreIds.length) await admin.query("DELETE FROM feltus_base.project_restores WHERE id = ANY($1::uuid[])", [restoreIds]);
      if (projects.length) await admin.query("DELETE FROM feltus_base.backups WHERE project_id = ANY($1::uuid[])", [projects]);
      if (projects.length) await admin.query("DELETE FROM feltus_base.projects WHERE id = ANY($1::uuid[])", [projects]);
      if (users.length) await admin.query("DELETE FROM feltus_base.users WHERE id = ANY($1::uuid[])", [users]);
    } finally {
      await Promise.all([app.database.close(), app.changefeed.close(), admin.end()]);
      await fs.rm(storageRoot, { recursive: true, force: true });
      await fs.rm(backupRoot, { recursive: true, force: true });
    }
  }

  return { app, admin, baseUrl, request, account, project, trackProject, storageRoot: env.BASE_STORAGE_ROOT, backupRoot: env.BASE_BACKUP_ROOT, rateLimitNamespace, cleanup };
}
