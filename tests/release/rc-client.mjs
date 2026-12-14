// HTTP helpers for release-candidate validation against a running FELTUS BASE environment. Accounts are created
// through the public signup flow; verification links are read from the environment's Mailpit server, so the
// production SMTP path (STARTTLS, AUTH, certificate verification) is exercised for every account.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { pause } from "./rc-environment.mjs";

export function createClient(baseUrl, { mailApi = null } = {}) {
  async function request(pathname, { method = "GET", token = null, key = null, body, headers = {}, raw = false, signal } = {}) {
    const allHeaders = { ...headers };
    if (token) allHeaders.Authorization = `Bearer ${token}`;
    if (key) allHeaders["X-Feltus-Key"] = key;
    let payloadBody = body;
    if (body !== undefined && !(body instanceof Uint8Array) && typeof body !== "string") {
      allHeaders["Content-Type"] = "application/json";
      payloadBody = JSON.stringify(body);
    }
    const response = await fetch(`${baseUrl}${pathname}`, { method, headers: allHeaders, body: payloadBody, signal });
    if (raw) return response;
    const text = await response.text();
    let payload = null;
    if (text) { try { payload = JSON.parse(text); } catch { payload = text; } }
    return { status: response.status, payload, headers: response.headers };
  }

  async function mailFor(email, kind = "verify") {
    assert.ok(mailApi, "A Mailpit API is required to read account email.");
    const stopAt = Date.now() + 20000;
    while (Date.now() < stopAt) {
      const search = await fetch(`${mailApi}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}&limit=20`);
      if (search.ok) {
        const { messages = [] } = await search.json();
        for (const summary of messages) {
          const message = await (await fetch(`${mailApi}/api/v1/message/${encodeURIComponent(summary.ID)}`)).json();
          const match = new RegExp(`/api/auth/${kind === "verify" ? "verify" : "password"}\\?token=([A-Za-z0-9_-]{43})`).exec(message.Text || "");
          if (match) return { token: match[1], message };
        }
      }
      await pause(200);
    }
    throw new Error(`No ${kind} email arrived for the test account.`);
  }

  async function account(label, { password = `A strong ${crypto.randomUUID()} password!` } = {}) {
    const email = `rc-${label}-${crypto.randomUUID().slice(0, 12)}@example.test`;
    const signup = await request("/api/auth/signup", { method: "POST", body: { email, password } });
    assert.equal(signup.status, 202, `signup failed: ${JSON.stringify(signup.payload)}`);
    const { token } = await mailFor(email, "verify");
    const verify = await request(`/api/auth/verify?token=${encodeURIComponent(token)}`);
    assert.equal(verify.status, 200);
    const login = await request("/api/auth/login", { method: "POST", body: { email, password } });
    assert.equal(login.status, 200, `login failed: ${JSON.stringify(login.payload)}`);
    return { id: verify.payload.user.id, email, password, token: login.payload.session_token };
  }

  async function login(email, password) {
    return request("/api/auth/login", { method: "POST", body: { email, password } });
  }

  async function project(owner, name = `RC ${crypto.randomUUID().slice(0, 8)}`) {
    const created = await request("/api/projects", { method: "POST", token: owner.token, body: { name } });
    assert.equal(created.status, 201, `project creation failed: ${JSON.stringify(created.payload)}`);
    return created.payload.project;
  }

  async function model(owner, projectId, name, columns) {
    const created = await request(`/api/projects/${projectId}/models`, { method: "POST", token: owner.token, body: { name, columns } });
    assert.equal(created.status, 201, `model creation failed: ${JSON.stringify(created.payload)}`);
    return created.payload.model;
  }

  async function bucket(owner, projectId, name, { isPublic = false, maxFileBytes = 8 * 1024 * 1024, mimeTypes = ["application/octet-stream", "text/plain"] } = {}) {
    const created = await request(`/api/projects/${projectId}/storage/buckets`, {
      method: "POST", token: owner.token, body: { name, is_public: isPublic, max_file_bytes: maxFileBytes, allowed_mime_types: mimeTypes }
    });
    assert.equal(created.status, 201, `bucket creation failed: ${JSON.stringify(created.payload)}`);
    return created.payload.bucket;
  }

  function objectPath(projectId, bucketName, key) {
    return `/api/projects/${projectId}/storage/${bucketName}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  async function upload(owner, projectId, bucketName, key, content, contentType = "application/octet-stream") {
    return request(objectPath(projectId, bucketName, key), { method: "PUT", token: owner.token, body: content, headers: { "Content-Type": contentType } });
  }

  async function download(token, projectId, bucketName, key) {
    const response = await request(objectPath(projectId, bucketName, key), { token, raw: true });
    const content = Buffer.from(await response.arrayBuffer());
    return { status: response.status, content, sha256: crypto.createHash("sha256").update(content).digest("hex") };
  }

  return Object.freeze({ baseUrl, request, mailFor, account, login, project, model, bucket, objectPath, upload, download });
}

export const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
