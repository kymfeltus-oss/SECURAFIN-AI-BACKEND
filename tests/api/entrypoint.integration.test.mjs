import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { createDatabase, createMigrationPool } from "../../src/database/pool.js";
import { createFixtures, quietLogger } from "../support/database-fixtures.mjs";

// Starts the real entrypoint (node --env-file=.env src/server.js) as a separate process, stops it and
// starts it again. Only the port and storage root are overridden; everything else comes from .env.

const root = path.resolve(".");

async function freePort() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

function startServer(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--env-file=.env", "src/server.js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("The server did not report that it was listening.")); }, 30000);
    const onExit = code => { clearTimeout(timer); reject(new Error(`The server exited early with code ${code}.`)); };
    child.stdout.on("data", chunk => {
      output += chunk;
      if (/listening on/.test(output)) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(child);
      }
    });
    child.stderr.on("data", chunk => { output += chunk; });
    child.once("exit", onExit);
  });
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill();
  await exited;
}

test("the production entrypoint starts from .env, reports readiness, and persists data across restarts", async () => {
  const port = await freePort();
  const storageRoot = path.join(root, ".feltus-runtime", `entrypoint-${crypto.randomUUID()}`);
  const env = { ...process.env, BASE_PORT: String(port), BASE_HOST: "127.0.0.1", BASE_STORAGE_ROOT: storageRoot };
  const baseUrl = `http://127.0.0.1:${port}`;
  const admin = createMigrationPool({ logger: quietLogger });
  const database = createDatabase({ logger: quietLogger });
  const fixtures = createFixtures(database, admin);
  let child;
  try {
    const owner = await fixtures.user("entrypoint");
    // A session issued through the same SECURITY DEFINER function used by login (SMTP is not required).
    const token = crypto.randomBytes(32).toString("base64url");
    await database.withTransaction({}, client => client.query(
      "SELECT * FROM feltus_base.create_session($1, $2, now() + interval '1 hour')",
      [owner.id, crypto.createHash("sha256").update(token).digest("hex")]
    ));
    const call = async (pathname, { method = "GET", body } = {}) => {
      const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    };

    child = await startServer(env);
    const live = await call("/health/live");
    assert.equal(live.status, 200);
    const ready = await call("/health");
    assert.equal(ready.status, 200, `readiness must succeed with the runtime login: ${JSON.stringify(ready.body)}`);
    assert.equal(ready.body.status, "ready");
    assert.equal(ready.body.database, "connected");
    assert.equal((await call("/api/auth/health")).body.database, "connected");

    const project = await call("/api/projects", { method: "POST", body: { name: "Entrypoint persistence" } });
    assert.equal(project.status, 201);
    fixtures.trackProject(project.body.project.id);
    const projectId = project.body.project.id;
    assert.equal((await call(`/api/projects/${projectId}/models`, { method: "POST", body: { name: "notes", columns: [{ name: "body", type: "text" }] } })).status, 201);
    assert.equal((await call(`/api/projects/${projectId}/data/notes`, { method: "POST", body: { body: "survives restart" } })).status, 201);
    assert.equal((await call(`/api/projects/${projectId}/storage/buckets`, { method: "POST", body: { name: "files" } })).status, 201);
    const upload = await fetch(`${baseUrl}/api/projects/${projectId}/storage/files/a.txt`, {
      method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" }, body: "file survives restart"
    });
    assert.equal(upload.status, 201);

    await stopServer(child);
    child = await startServer(env);
    const rows = await call(`/api/projects/${projectId}/data/notes`);
    assert.deepEqual(rows.body.data.map(row => row.body), ["survives restart"]);
    const file = await fetch(`${baseUrl}/api/projects/${projectId}/storage/files/a.txt`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(file.status, 200);
    assert.equal(await file.text(), "file survives restart");
    assert.equal((await call("/api/auth/session")).body.authenticated, true, "sessions persist across restarts");
  } finally {
    await stopServer(child);
    await fixtures.cleanup().catch(() => {});
    await Promise.all([database.close(), admin.end()]);
    await fs.rm(storageRoot, { recursive: true, force: true });
  }
});
